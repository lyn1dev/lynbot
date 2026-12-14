// On-demand model switching: the owner can pin lynbot to another provider/model for a while.
// The pin lives in its own file (not .bot-state.json) so the running bot, `!model`, and
// `node tools/model.ts` all share it; the bot re-reads it on every message, so no restart is needed.
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_PIN_MS = 24 * 60 * 60 * 1000;
const MAX_PIN_MS = 30 * 24 * 60 * 60 * 1000;
export const PIN_FILE = path.join(import.meta.dirname, ".model-pin.json");

export type ModelTarget = { provider: string; model: string; label: string };
export type ModelPin = ModelTarget & { until: number; setAt: number };

/** The project's default model in T3 (used when nothing is pinned). */
export const DEFAULT_TARGET: ModelTarget = { provider: "claudeAgent", model: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" };

const ALIASES: [RegExp, ModelTarget | null][] = [
  [/^(?:claude|default|normal|reset|back|sonnet(?:[\s-]*5\.?5)?|claude[\s-]*sonnet(?:[\s-]*5\.?5)?)$/, null],
  [/^(?:claude[\s-]*)?opus(?:[\s-]*5\.?5)?$/, { provider: "claudeAgent", model: "claude-opus-5-5", label: "Claude Opus 5.5" }],
  [/^(?:claude[\s-]*)?haiku(?:[\s-]*5\.?5)?$/, { provider: "claudeAgent", model: "claude-haiku-5-5", label: "Claude Haiku 5.5" }],
  [/^(?:gemini[\s-]*(?:4[\s-]*)?)?hydrogen(?:[\s-]*(?:\(?medium\)?|med))?$/, { provider: "antigravity", model: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)" }],
  [/^(?:gemini[\s-]*(?:4[\s-]*)?)?hydrogen[\s-]*\(?high\)?$/, { provider: "antigravity", model: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" }],
  [/^(?:gemini[\s-]*(?:4[\s-]*)?)?neon(?:[\s-]*(?:\(?medium\)?|med))?$/, { provider: "antigravity", model: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" }],
  [/^(?:gemini[\s-]*(?:4[\s-]*)?)?neon[\s-]*\(?high\)?$/, { provider: "antigravity", model: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }],
  [/^(?:gemini[\s-]*(?:4[\s-]*)?)?carbon(?:[\s-]*(?:\(?medium\)?|med))?$/, { provider: "antigravity", model: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)" }],
  [/^(?:gemini[\s-]*(?:4[\s-]*)?)?carbon[\s-]*\(?high\)?$/, { provider: "antigravity", model: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" }],
];

/**
 * Resolves a model name to a target. Returns null for "back to default" names (claude, default, sonnet),
 * undefined when unknown. Accepts raw "provider/model" too (e.g. "antigravity/gemini-4-neon-low").
 */
export function resolveModel(name: string): ModelTarget | null | undefined {
  let s = name.trim().toLowerCase().replace(/[.!?]+$/, "").trim();
  // "hydrogen through antigravity", "opus on claude", "neon via antigravity"
  s = s.replace(/\s+(?:through|via|on|using|with|in)\s+(?:the\s+)?(?:antigravity|claude(?:\s*agent)?|anthropic|google)(?:\s+provider)?$/, "").trim();
  s = s.replace(/^(?:the\s+)?/, "").replace(/\s+model$/, "").trim();
  const raw = s.match(/^([a-z][\w-]*)\/(\S+)$/i);
  if (raw) {
    const provider = raw[1] === "claude" ? "claudeAgent" : raw[1] === "claudeagent" ? "claudeAgent" : raw[1];
    if (provider === DEFAULT_TARGET.provider && raw[2] === DEFAULT_TARGET.model) return null;
    return { provider, model: raw[2], label: raw[2] };
  }
  for (const [re, target] of ALIASES) if (re.test(s)) return target;
  return undefined;
}

/** Parses "24h", "2 hours", "90m", "3d", "1 day". Returns ms or null. */
export function parseDuration(text: string): number | null {
  const m = text.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)$/);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2][0];
  const ms = n * (unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000);
  return ms > 0 ? Math.min(ms, MAX_PIN_MS) : null;
}

export type SwitchCommand =
  | { kind: "status" }
  | { kind: "clear" }
  | { kind: "set"; target: ModelTarget; durationMs: number }
  | { kind: "unknown"; name: string };

const DURATION_RE = /\s+for\s+(?:the\s+next\s+)?(\d+(?:\.\d+)?\s*(?:m|min|mins|minutes?|h|hr|hrs|hours?|d|days?))$/i;

function toCommand(name: string, durationMs = DEFAULT_PIN_MS): SwitchCommand {
  const target = resolveModel(name);
  if (target === null) return { kind: "clear" };
  if (target === undefined) return { kind: "unknown", name: name.trim() };
  return { kind: "set", target, durationMs };
}

/**
 * Recognizes owner model-switch commands. Only whole-message imperatives match, so normal
 * questions ("should I use opus for this?") are never hijacked.
 *   !model                  -> status
 *   !model hydrogen [12h]   -> pin
 *   !model claude|off|reset -> clear
 *   "switch (yourself) to hydrogen (through antigravity) (for 6h)", "use opus", "back to claude"
 */
export function parseSwitchCommand(text: string): SwitchCommand | null {
  let s = text.trim().replace(/\s+/g, " ");
  const bang = s.match(/^!model\b\s*(.*)$/i);
  if (bang) {
    let rest = bang[1].trim();
    if (!rest || /^(?:status|\?)$/i.test(rest)) return { kind: "status" };
    if (/^(?:off|clear|reset|unpin|default)$/i.test(rest)) return { kind: "clear" };
    let durationMs = DEFAULT_PIN_MS;
    const dur = rest.match(/\s+(?:for\s+)?(\d+(?:\.\d+)?\s*[a-z]+)$/i);
    if (dur && parseDuration(dur[1]) !== null) {
      durationMs = parseDuration(dur[1])!;
      rest = rest.slice(0, dur.index).trim();
    }
    return toCommand(rest, durationMs);
  }

  s = s.replace(/^(?:hey |ok |okay |yo )?(?:lynbot,? )?(?:please |pls |plz )?/i, "").replace(/[.!]+$/, "").replace(/,? (?:please|pls|plz)$/i, "");
  if (/^(?:go |switch |change |swap )?back to (?:claude|default|normal|sonnet)(?: model)?$/i.test(s)) return { kind: "clear" };
  if (/^(?:unpin|reset) (?:your |the )?model$/i.test(s)) return { kind: "clear" };

  let durationMs = DEFAULT_PIN_MS;
  const dur = s.match(DURATION_RE);
  if (dur) {
    durationMs = parseDuration(dur[1]) ?? DEFAULT_PIN_MS;
    s = s.slice(0, dur.index).trim();
  }
  const m =
    s.match(/^(?:switch|swap|change|move|pin)(?: yourself| your model| the model| model| over)? (?:to|over to) (.+)$/i) ??
    s.match(/^(?:use|run on|go with) (.+?)(?: from now on| for now| instead)?$/i);
  if (!m) return null;
  const cmd = toCommand(m[1], durationMs);
  // For the looser "use X" form, ignore unknown names so ordinary chat isn't treated as a command.
  return cmd.kind === "unknown" ? null : cmd;
}

export function readPin(file = PIN_FILE, now = Date.now()): ModelPin | null {
  try {
    const pin = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ModelPin>;
    if (!pin || typeof pin.provider !== "string" || typeof pin.model !== "string" || typeof pin.until !== "number") return null;
    if (now >= pin.until) return null;
    return { provider: pin.provider, model: pin.model, label: pin.label || pin.model, until: pin.until, setAt: pin.setAt ?? now };
  } catch {
    return null;
  }
}

export function writePin(target: ModelTarget, durationMs = DEFAULT_PIN_MS, file = PIN_FILE, now = Date.now()): ModelPin {
  const pin: ModelPin = { ...target, setAt: now, until: now + Math.min(Math.max(durationMs, 60_000), MAX_PIN_MS) };
  fs.writeFileSync(file + ".tmp", JSON.stringify(pin, null, 2));
  fs.renameSync(file + ".tmp", file);
  return pin;
}

export function clearPin(file = PIN_FILE): boolean {
  try {
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/** "23h 59m" style remaining time. */
export function formatRemaining(ms: number): string {
  const mins = Math.max(1, Math.round(ms / 60_000));
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  return [d ? `${d}d` : "", h ? `${h}h` : "", m && !d ? `${m}m` : ""].filter(Boolean).join(" ") || "1m";
}

export function providerLabel(provider: string): string {
  return provider === "claudeAgent" ? "Claude" : provider === "antigravity" ? "Antigravity" : provider;
}
