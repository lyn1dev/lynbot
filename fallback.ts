// Claude usage-limit detection and Gemini Hydrogen (medium) fallback helpers.

export const FALLBACK_PROVIDER = "antigravity";
export const FALLBACK_MODEL = "gemini-4-hydrogen-medium";
export const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;

const RESET_BUFFER_MS = 60 * 1000;
const MIN_COOLDOWN_MS = 60 * 1000;
const MAX_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

const USAGE_LIMIT_PATTERNS = [
  /\byou've (?:hit|reached) your\b[^.\n]*\blimit\b/i,
  /\b(?:5-hour|five[- ]hour|weekly|daily|session|usage|spending|rate)\s+limit\s+(?:reached|exceeded|hit)\b/i,
  /\bclaude(?:\s+api)?\s+(?:rate|usage)\s+limit\b/i,
  /\brate_limit_error\b/i,
  /\bout of (?:extra )?usage\b/i,
  /\bcredit balance is too low\b/i,
  /\bquota exceeded\b/i,
];

/** True when a failed Claude run detail or error looks like an out-of-usage / rate-limit failure. */
export function isClaudeUsageLimit(text: string): boolean {
  const s = text.trim();
  if (!s) return false;
  return USAGE_LIMIT_PATTERNS.some((re) => re.test(s));
}

/**
 * Stricter check for an assistant message on a run whose thread status wasn't marked failed.
 * Only matches short, standalone Claude limit banners so normal answers discussing limits never trigger fallback.
 */
export function isStandaloneUsageLimitReply(text: string): boolean {
  const s = text.trim();
  if (!s || s.length > 240) return false;
  return /^(?:you've (?:hit|reached) your [^\n]*limit\b|claude(?:\s+api)?\s+(?:rate|usage)\s+limit\b|out of (?:extra )?usage\b|credit balance is too low\b)/i.test(s);
}

const MONTHS: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function wallParts(epochMs: number, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const map: Record<string, number> = {};
  for (const p of fmt.formatToParts(new Date(epochMs))) {
    if (p.type !== "literal") map[p.type] = Number(p.value);
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  };
}

function zonedWallToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): number {
  const desired = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = desired;
  for (let i = 0; i < 3; i++) {
    const p = wallParts(guess, timeZone);
    const actual = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const diff = desired - actual;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

function validTimeZone(tz?: string): string {
  if (tz) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
      return tz;
    } catch {}
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function to24Hour(hour: number, meridiem?: string): number | null {
  if (!meridiem) return hour >= 0 && hour <= 23 ? hour : null;
  if (hour < 1 || hour > 12) return null;
  const pm = meridiem.toLowerCase() === "pm";
  if (hour === 12) return pm ? 12 : 0;
  return pm ? hour + 12 : hour;
}

/**
 * Parses a Claude reset hint into a UTC epoch timestamp (with a small safety buffer).
 * Supports forms like:
 * - "resets 1:50am (Europe/Paris)"
 * - "resets 3pm (UTC)"
 * - "resets Dec 15, 2:30pm (Europe/Paris)"
 * - "resets in 2h 53m"
 */
export function parseResetAt(text: string, now = Date.now()): number | null {
  const rel = text.match(/\bresets?\s+in\s+(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:in(?:ute)?s?)?)?/i);
  if (rel && (rel[1] || rel[2])) {
    const ms = (Number(rel[1] ?? 0) * 60 + Number(rel[2] ?? 0)) * 60 * 1000;
    if (ms > 0) return Math.min(now + MAX_COOLDOWN_MS, now + ms + RESET_BUFFER_MS);
  }

  const abs = text.match(
    /\bresets?(?:\s+at|\s+on)?\s+(?:(?:([A-Za-z]{3,9})\s+(\d{1,2})|(\d{1,2})\s+([A-Za-z]{3,9}))(?:\s*,|\s+at)?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([^)]+)\))?/i,
  );
  if (!abs) return null;

  const monthToken = (abs[1] ?? abs[4])?.toLowerCase();
  const dayToken = abs[2] ?? abs[3];
  const explicitMonth = monthToken ? MONTHS[monthToken] : undefined;
  if (monthToken && !explicitMonth) return null;
  const explicitDay = dayToken ? Number(dayToken) : undefined;
  const minute = abs[6] ? Number(abs[6]) : 0;
  const hour = to24Hour(Number(abs[5]), abs[7]);
  if (hour === null || minute < 0 || minute > 59) return null;
  // Without am/pm or minutes, a bare number like "resets 5" is ambiguous — require ":mm" or "am|pm".
  if (!abs[6] && !abs[7]) return null;

  const tz = validTimeZone(abs[8]?.trim());
  const cur = wallParts(now, tz);
  let year = cur.year;
  let month = explicitMonth ?? cur.month;
  let day = explicitDay ?? cur.day;

  let target = zonedWallToUtc(year, month, day, hour, minute, tz);
  if (explicitMonth !== undefined && explicitDay !== undefined) {
    if (target < now - 24 * 60 * 60 * 1000) {
      year += 1;
      target = zonedWallToUtc(year, month, day, hour, minute, tz);
    }
  } else if (target <= now) {
    const next = new Date(Date.UTC(year, month - 1, day + 1));
    target = zonedWallToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), hour, minute, tz);
  }

  const withBuffer = target + RESET_BUFFER_MS;
  if (!Number.isFinite(withBuffer) || withBuffer <= now) return null;
  return Math.max(now + MIN_COOLDOWN_MS, Math.min(now + MAX_COOLDOWN_MS, withBuffer));
}

export function claudeCooldownUntil(text: string, now = Date.now()): number {
  return parseResetAt(text, now) ?? now + DEFAULT_COOLDOWN_MS;
}

export const STANDBY_WARMUP_MARKER = "[lynbot:standby-warmup]";

const INSTRUCTIONS_BLOCK_RE = /<lynbot_instructions>[\s\S]*?<\/lynbot_instructions>\s*/g;
const HANDOFF_BLOCK_RE = /=== Previous conversation \(continued from earlier thread\) ===[\s\S]*?=== End previous conversation ===\s*/g;

function cleanMessageForHandoff(text: string): string {
  return text.replace(INSTRUCTIONS_BLOCK_RE, "").replace(HANDOFF_BLOCK_RE, "").trim();
}

export type ThreadMessage = { role: string; runId?: string; text: string };

/** Extracts clean prior user/assistant turns from a thread, omitting the failed run, standby warm-ups, and rate-limit banners. */
export function extractPriorMessages(messages: ThreadMessage[], excludeRunId?: string): { role: string; text: string }[] {
  const warmupRunIds = new Set<string>();
  for (const m of messages) {
    if (m.role === "user" && m.text.includes(STANDBY_WARMUP_MARKER) && m.runId) warmupRunIds.add(m.runId);
  }
  const out: { role: string; text: string }[] = [];
  let skipNextAssistant = false;
  for (const m of messages) {
    if (excludeRunId && m.runId === excludeRunId) continue;
    if (m.runId && warmupRunIds.has(m.runId)) continue;
    if (m.role === "user" && m.text.includes(STANDBY_WARMUP_MARKER)) {
      skipNextAssistant = true;
      continue;
    }
    if (m.role === "assistant" && skipNextAssistant) {
      skipNextAssistant = false;
      continue;
    }
    skipNextAssistant = false;
    if (m.role !== "user" && m.role !== "assistant") continue;
    const text = cleanMessageForHandoff(m.text);
    if (!text) continue;
    if (m.role === "assistant" && isClaudeUsageLimit(text)) continue;
    out.push({ role: m.role, text });
  }
  return out;
}

/** Formats recent prior turns within a character budget so a fresh thread keeps conversational context. */
export function buildHandoffBlock(prior: { role: string; text: string }[], maxChars = 8000): string {
  if (!prior.length) return "";
  const chosen: string[] = [];
  let total = 0;
  for (let i = prior.length - 1; i >= 0 && chosen.length < 10; i--) {
    const label = prior[i].role === "assistant" ? "lynbot" : "user";
    const body = prior[i].text.length > 1800 ? prior[i].text.slice(0, 1800) + "…" : prior[i].text;
    const entry = `[${label}]\n${body}`;
    if (chosen.length && total + entry.length > maxChars) break;
    chosen.unshift(entry);
    total += entry.length;
  }
  if (!chosen.length) return "";
  return [
    "=== Previous conversation (continued from earlier thread) ===",
    ...chosen,
    "=== End previous conversation ===",
  ].join("\n\n");
}

export type RuntimeInfo = { label: string; reason?: string };
const DEFAULT_RUNTIME: RuntimeInfo = { label: "Gemini Hydrogen (medium)", reason: "Claude is temporarily out of usage" };

/** One line telling the agent which model it is running on, so it reports its identity correctly. */
export function runtimeNote(rt: RuntimeInfo): string {
  return `[lynbot runtime] You are running on ${rt.label}${rt.reason ? ` (${rt.reason})` : ""}. If asked which model you are, say ${rt.label}.`;
}

/** Prepends lynbot's CLAUDE.md instructions (and optional handoff history) for a new non-Claude thread (fallback or pinned model). */
export function wrapFallbackPrompt(
  prompt: string,
  instructions: string,
  prior: { role: string; text: string }[] = [],
  runtime: RuntimeInfo = DEFAULT_RUNTIME,
): string {
  const parts: string[] = [];
  const trimmedInstructions = instructions.trim();
  if (trimmedInstructions) {
    parts.push(
      [
        "<lynbot_instructions>",
        trimmedInstructions,
        "",
        `Model note: You are running on ${runtime.label}${runtime.reason ? ` because ${runtime.reason}` : ""}, not Claude. Follow the lynbot instructions above strictly (privacy, length, voice, tools, and formatting). Where an instruction names a Claude tool like Read, use your own equivalent tool.`,
        "</lynbot_instructions>",
      ].join("\n"),
    );
  }
  const handoff = buildHandoffBlock(prior);
  if (handoff) parts.push(handoff);
  parts.push(prompt);
  return parts.join("\n\n");
}

/** Prepends optional handoff history when starting a fresh Claude thread after coming back from fallback. */
export function wrapHandoffPrompt(prompt: string, prior: { role: string; text: string }[] = []): string {
  const handoff = buildHandoffBlock(prior);
  return handoff ? `${handoff}\n\n${prompt}` : prompt;
}

/** Builds a minimal warm-up turn that boots the provider session (and caches CLAUDE.md for fallback) before a real Discord message arrives. */
export function buildWarmupPrompt(mode: "default" | "fallback", instructions = "", runtime?: RuntimeInfo): string {
  const standbyLine = `${STANDBY_WARMUP_MARKER} Session warm-up. Do not run any tools. Reply with only: ready`;
  return mode === "fallback" ? wrapFallbackPrompt(standbyLine, instructions, [], runtime) : standbyLine;
}
