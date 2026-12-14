// lynbot: a Discord bot that hands your messages to T3 Code on this PC.
// Run with: node bot.ts   (Node 24+ runs TypeScript directly)
import {
  AttachmentBuilder,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  type Message,
} from "discord.js";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  GUEST_SANDBOX,
  OWNER_ID,
  Whitelist,
  guestClaudeArgs,
  guestEnv,
  parseWhitelistCommand,
  runWhitelistCommand,
  stripUploads,
  tierOf,
} from "./access.ts";
import { buildContext } from "./context.ts";
import {
  FALLBACK_MODEL,
  FALLBACK_PROVIDER,
  buildWarmupPrompt,
  claudeCooldownUntil,
  extractPriorMessages,
  isClaudeUsageLimit,
  isStandaloneUsageLimitReply,
  runtimeNote,
  wrapFallbackPrompt,
  wrapHandoffPrompt,
  type RuntimeInfo,
} from "./fallback.ts";
import {
  DEFAULT_TARGET,
  clearPin,
  formatRemaining,
  parseSwitchCommand,
  providerLabel,
  readPin,
  writePin,
  type ModelTarget,
  type SwitchCommand,
} from "./model-pin.ts";
import { isTransientNetworkError, makeResilientRequest } from "./net.ts";
import { Redactor, idsFromEnv, privateTermsFromEnv } from "./privacy.ts";
import { createT3HttpClient, pollDelayMs, type IssuedSession, type Shown } from "./t3-http.ts";

const ROOT = import.meta.dirname;
process.chdir(ROOT);
if (fs.existsSync(path.join(ROOT, ".env"))) process.loadEnvFile(path.join(ROOT, ".env"));

const TOKEN = process.env.DISCORD_TOKEN;
if (!TOKEN) throw new Error("DISCORD_TOKEN is missing from .env");

const T3_HOME = process.env.T3CODE_HOME ?? path.join(os.homedir(), ".t3");
const T3_CMD = path.join(T3_HOME, "bin", "t3.cmd");
const T3_SESSION_FILE = path.join(ROOT, ".t3-session.json");
const INBOX = path.join(ROOT, ".discord-inbox");
const STATE_FILE = path.join(ROOT, ".bot-state.json");
const WHITELIST_FILE = path.join(ROOT, ".whitelist.json");
const CLAUDE_BIN = process.env.CLAUDE_BIN ?? (fs.existsSync(path.join(os.homedir(), ".local", "bin", "claude.exe")) ? path.join(os.homedir(), ".local", "bin", "claude.exe") : "claude");
const GUEST_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const INLINE_REPLY_LIMIT = 6000; // longer replies also get attached as reply.md

// ---------- T3 CLI ----------

// t3.cmd wraps the desktop app's bundled CLI. Spawn that exe directly (no cmd.exe),
// and pass message text on stdin, so nothing from Discord is ever parsed by a shell.
function resolveT3(): { exe: string; script: string } {
  const cmd = fs.readFileSync(T3_CMD, "utf8");
  const m = cmd.match(/"([^"]+\.exe)"\s+"([^"]+bin\.mjs)"/i);
  if (!m) throw new Error(`Could not find the T3 executable in ${T3_CMD}. Open T3 Code once and retry.`);
  return { exe: m[1], script: m[2] };
}

function t3(args: string[], stdin?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const { exe, script } = resolveT3();
  return new Promise((resolve, reject) => {
    const child = spawn(exe, [script, ...args], {
      cwd: ROOT,
      windowsHide: true,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        T3CODE_HOME: T3_HOME,
        T3CODE_CLI_PATH: T3_CMD,
        T3CODE_DESKTOP_CLI_LAUNCHER: "1",
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(stdin ?? "");
  });
}

function lastJson<T>(text: string): T | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const whole = JSON.parse(trimmed);
    if (whole && typeof whole === "object") return whole as T;
  } catch {}
  const lines = trimmed.split(/\r?\n/).reverse();
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") return parsed as T;
    } catch {}
  }
  return null;
}

// Runs are started without --wait and then polled. The thread/run ids are saved the moment
// the run starts, so if the bot restarts mid-run (crash, update, or lynbot editing itself)
// it picks the run back up and still delivers the reply.
type StartOpts = { provider?: string; model?: string };
async function startRun(threadId: string | null, prompt: string, title: string, opts?: StartOpts) {
  const args = threadId
    ? ["thread", "send", threadId, "-", "--json"]
    : [
        "thread",
        "start",
        ROOT,
        "-",
        "--title",
        title,
        ...(opts?.provider ? ["--provider", opts.provider] : []),
        ...(opts?.model ? ["--model", opts.model] : []),
        "--json",
      ];
  const { code, stdout, stderr } = await t3(args, prompt);
  const started = lastJson<{ threadId?: string; runId?: string | null }>(stdout);
  const id = started?.threadId ?? threadId;
  if (code !== 0 || !id) return { error: stderr.trim() || stdout.trim() || `exit ${code}` };
  return { threadId: id, runId: started?.runId ?? "" }; // "" = queued without a run id yet
}

const t3Http = createT3HttpClient({
  t3Home: T3_HOME,
  sessionFile: T3_SESSION_FILE,
  issueToken: async () => {
    const { code, stdout } = await t3([
      "auth",
      "session",
      "issue",
      "--scope",
      "orchestration:read",
      "--label",
      "lynbot",
      "--ttl",
      "30d",
      "--json",
    ]);
    if (code !== 0) return null;
    const issued = lastJson<Partial<IssuedSession>>(stdout);
    if (!issued?.token || !issued.expiresAt || !issued.sessionId) return null;
    return { sessionId: issued.sessionId, token: issued.token, expiresAt: issued.expiresAt };
  },
});

const ordinal = (runId?: string | null) => Number(runId?.match(/ordinal:(\d+)$/)?.[1] ?? -1);

async function showThread(threadId: string, messages = 12): Promise<Shown | null> {
  const fast = await t3Http.getThread(threadId);
  if (fast) return fast;
  const { stdout } = await t3(["thread", "show", threadId, "--messages", String(messages), "--json"]);
  return lastJson<Shown>(stdout);
}

type Outcome = {
  status: "completed" | "failed" | "timeout";
  reply: string | null;
  detail?: string;
  provider?: string;
  messages?: { role: string; runId: string; text: string }[];
};

/** Poll until our run has finished. Calls onWaiting once if it stops for an approval/question. */
async function waitRun(threadId: string, runId: string, onWaiting?: (text: string) => Promise<void>): Promise<Outcome> {
  const mine = runId ? ordinal(runId) : Infinity; // unknown run: wait for the thread to go idle
  const startedAt = Date.now();
  const deadline = startedAt + 3 * 60 * 60 * 1000;
  let notified = false;
  let failures = 0;
  let viaHttp = true;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollDelayMs(Date.now() - startedAt, viaHttp)));
    let shown = await t3Http.getThread(threadId);
    let stderr = "";
    if (shown) {
      viaHttp = true;
    } else {
      viaHttp = false;
      const res = await t3(["thread", "show", threadId, "--messages", "10", "--json"]);
      stderr = res.stderr;
      shown = lastJson<Shown>(res.stdout);
    }
    if (!shown?.thread) {
      if (++failures >= 15) return { status: "failed", reply: null, detail: stderr.trim() || "T3 stopped answering." };
      continue; // T3 restarting or briefly unreachable
    }
    failures = 0;
    const { thread, messages } = shown;
    const active = thread.activeRunId ? ordinal(thread.activeRunId) : -1;
    const stillMine = active !== -1 && active <= mine; // ours, or an earlier run ours is queued behind
    if (stillMine) {
      if (active === mine && thread.pendingRequestCount > 0 && !notified && onWaiting) {
        notified = true;
        await onWaiting(messages.filter((m) => m.role === "assistant").at(-1)?.text ?? "");
      }
      continue;
    }
    const latest = ordinal(thread.latestRunId);
    if (Number.isFinite(mine) && latest < mine) continue; // not started yet
    const isOurLatest = !Number.isFinite(mine) || latest === mine;
    const provider = thread.providerInstanceId ?? undefined;
    const reply = messages.filter((m) => m.role === "assistant" && (!Number.isFinite(mine) || ordinal(m.runId) === mine)).at(-1)?.text ?? null;
    const runErr = (runId && shown.runErrors?.[runId]) || (thread.latestRunId && shown.runErrors?.[thread.latestRunId]) || null;
    if (isOurLatest && thread.status === "failed") {
      return { status: "failed", reply: null, detail: reply ?? runErr ?? `Run ended (${thread.status}) without a reply.`, provider, messages };
    }
    if (reply != null && provider === "claudeAgent" && isStandaloneUsageLimitReply(reply)) {
      return { status: "failed", reply: null, detail: reply, provider, messages };
    }
    return reply != null
      ? { status: "completed", reply, provider, messages }
      : { status: "failed", reply: null, detail: runErr ?? `Run ended (${thread.status}) without a reply.`, provider, messages };
  }
  return { status: "timeout", reply: null };
}

// ---------- state: which Discord conversation maps to which T3 thread ----------

type Held = { threadId: string; files: { file: string; spoiler: boolean }[] };
type GuestRef = { sessionId: string; userId: string }; // a sandboxed claude session owned by one guest
type Inflight = {
  channelId: string;
  threadId: string;
  runId: string;
  at: number;
  prompt?: string;
  title?: string;
  isDM?: boolean;
  fallback?: boolean;
  resumeFallbackThreadId?: string | null;
};
type StandbyEntry = { threadId: string; warmedAt: number };
type State = {
  dm: Record<string, string>; // DM channel id -> T3 thread id
  botMessages: Record<string, string>; // bot reply message id -> T3 thread id (owner only)
  guestDm: Record<string, GuestRef>; // guest DM channel id -> guest session
  guestMessages: Record<string, GuestRef>; // bot reply to a guest -> guest session (never a T3 thread)
  held: Record<string, Held>; // public bot message id -> files waiting for the owner's ✅
  inflight: Record<string, Inflight>; // user message id -> running T3 run
  lastSeen: Record<string, { id: string; at: number }>; // channel id -> newest message the bot saw (for catch-up)
  handled: string[]; // recently handled message ids, so catch-up never double-runs a message
  claudeBlockedUntil?: number; // epoch ms until Claude usage is expected to reset
  fallbackModel?: string; // model used for fallbackThreads; changing FALLBACK_MODEL rotates old threads cleanly
  fallbackThreads: string[]; // T3 threads created on the current fallback model (legacy; see threadRoutes)
  threadRoutes: Record<string, string>; // T3 thread id -> route key, for threads not on the default model
  standby: Record<string, StandbyEntry>; // pre-warmed spare threads keyed by route key ("default" or "<provider>:<model>")
};
const state: State = {
  dm: {},
  botMessages: {},
  guestDm: {},
  guestMessages: {},
  held: {},
  inflight: {},
  lastSeen: {},
  handled: [],
  fallbackThreads: [],
  threadRoutes: {},
  standby: {},
  ...(fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : {}),
};
if (!state.standby || typeof state.standby !== "object") state.standby = {};
if (!state.threadRoutes || typeof state.threadRoutes !== "object") state.threadRoutes = {};
if (state.fallbackModel !== FALLBACK_MODEL) {
  state.fallbackModel = FALLBACK_MODEL;
  state.fallbackThreads = [];
}
// Legacy standby key format ("fallback:<model>") is replaced by "<provider>:<model>".
for (const k of Object.keys(state.standby)) if (k.startsWith("fallback:")) delete state.standby[k];

const INSTRUCTIONS_FILE = path.join(ROOT, "CLAUDE.md");
const readInstructions = () => (fs.existsSync(INSTRUCTIONS_FILE) ? fs.readFileSync(INSTRUCTIONS_FILE, "utf8") : "");
const isClaudeBlocked = () => typeof state.claudeBlockedUntil === "number" && Date.now() < state.claudeBlockedUntil;

// ---------- model routes: default Claude, usage-limit fallback, or an owner-pinned model ----------

type Route = {
  key: string; // "default" or "<provider>:<model>"; also the standby key
  provider?: string;
  model?: string;
  label: string;
  claude: boolean; // Claude reads CLAUDE.md itself; other providers get it injected
  reason: "default" | "fallback" | "pinned";
};
const DEFAULT_ROUTE: Route = { key: "default", label: DEFAULT_TARGET.label, claude: true, reason: "default" };
const routeFor = (t: ModelTarget, reason: Route["reason"]): Route => ({
  key: `${t.provider}:${t.model}`,
  provider: t.provider,
  model: t.model,
  label: t.label,
  claude: t.provider === "claudeAgent",
  reason,
});
const FALLBACK_ROUTE = routeFor({ provider: FALLBACK_PROVIDER, model: FALLBACK_MODEL, label: "Gemini 4 Hydrogen (Medium)" }, "fallback");

/** Which model handles the next message. Re-reads the pin file each time, so switches apply without a restart. */
function currentRoute(): Route {
  const pin = readPin();
  if (pin) {
    const r = routeFor(pin, "pinned");
    return r.claude && isClaudeBlocked() ? FALLBACK_ROUTE : r;
  }
  return isClaudeBlocked() ? FALLBACK_ROUTE : DEFAULT_ROUTE;
}

function runtimeInfo(route: Route): RuntimeInfo {
  const reason =
    route.reason === "pinned" ? "the owner switched lynbot to it" : route.reason === "fallback" ? "Claude is temporarily out of usage" : undefined;
  return { label: `${route.label} on ${providerLabel(route.provider ?? "claudeAgent")}`, reason };
}

/** Route key of a thread we created. Untracked threads are default-model threads. */
function routeOfThread(threadId: string): string {
  return state.threadRoutes[threadId] ?? (state.fallbackThreads.includes(threadId) ? FALLBACK_ROUTE.key : DEFAULT_ROUTE.key);
}
function rememberThreadRoute(threadId: string, route: Route) {
  if (route.key === DEFAULT_ROUTE.key) return;
  delete state.threadRoutes[threadId]; // re-insert so it counts as newest when trimming
  state.threadRoutes[threadId] = route.key;
  if (route.key === FALLBACK_ROUTE.key && !state.fallbackThreads.includes(threadId)) state.fallbackThreads.push(threadId);
}
const rememberFallbackThread = (threadId: string) => rememberThreadRoute(threadId, FALLBACK_ROUTE);

/** True when an existing thread (not tracked by us) already runs on the route's model. */
function threadMatchesRoute(shown: Shown | null, route: Route): boolean {
  const p = shown?.thread.providerInstanceId;
  const m = shown?.thread.model;
  if (!p || !m) return false;
  return route.key === DEFAULT_ROUTE.key ? p === DEFAULT_TARGET.provider && m === DEFAULT_TARGET.model : p === route.provider && m === route.model;
}
function markClaudeBlocked(reason: string) {
  const until = claudeCooldownUntil(reason);
  state.claudeBlockedUntil = until;
  saveState();
  console.log(`Claude out of usage; falling back to ${FALLBACK_PROVIDER}/${FALLBACK_MODEL} until ${new Date(until).toLocaleString()}`);
}
function clearClaudeBlocked() {
  if (state.claudeBlockedUntil !== undefined) {
    delete state.claudeBlockedUntil;
    saveState();
    console.log("Claude usage recovered; returning to default model");
  }
}

// ---------- pre-warmed standby threads: skip 20–30s provider cold-boot on fresh pings ----------

const STANDBY_TTL_MS = 25 * 60 * 1000;
const warmingKeys = new Set<string>();
const warmTimers = new Map<string, NodeJS.Timeout>();

/** Routes worth keeping a warm thread for: the active one, plus the usage-limit fallback while Claude is in use. */
function wantsStandby(route: Route): boolean {
  const active = currentRoute();
  return route.key === active.key || (route.key === FALLBACK_ROUTE.key && active.claude);
}

function claimStandby(route: Route): string | null {
  const entry = state.standby[route.key];
  let threadId: string | null = null;
  if (entry) {
    delete state.standby[route.key];
    saveState();
    if (Date.now() - entry.warmedAt < STANDBY_TTL_MS) threadId = entry.threadId;
  }
  scheduleWarmStandby(route, 1500);
  return threadId;
}

function scheduleWarmStandby(route: Route, delayMs = 0) {
  if (warmTimers.has(route.key)) return;
  const timer = setTimeout(() => {
    warmTimers.delete(route.key);
    void warmStandby(route);
  }, delayMs);
  warmTimers.set(route.key, timer);
}

async function warmStandby(route: Route) {
  const key = route.key;
  if (warmingKeys.has(key)) return;
  const existing = state.standby[key];
  if (existing && Date.now() - existing.warmedAt < STANDBY_TTL_MS) return;
  if (route.claude && isClaudeBlocked()) return;
  if (!wantsStandby(route)) return;

  warmingKeys.add(key);
  const t0 = Date.now();
  try {
    const prompt = buildWarmupPrompt(route.claude ? "default" : "fallback", route.claude ? "" : readInstructions(), runtimeInfo(route));
    const title = route.key === DEFAULT_ROUTE.key ? "Discord: standby" : `Discord: standby (${route.model})`;
    const opts = route.key === DEFAULT_ROUTE.key ? undefined : { provider: route.provider, model: route.model };
    const started = await startRun(null, prompt, title, opts);
    if ("error" in started) {
      const err = started.error ?? "";
      if (route.claude && isClaudeUsageLimit(err)) {
        markClaudeBlocked(err);
        scheduleWarmStandby(FALLBACK_ROUTE, 500);
      } else {
        console.warn(`Standby warm-up (${key}) failed to start: ${err.slice(0, 200)}`);
      }
      return;
    }
    rememberThreadRoute(started.threadId, route);
    const outcome = await waitRun(started.threadId, started.runId);
    if (outcome.status === "completed") {
      if (!wantsStandby(route)) {
        console.log(`Standby thread ${started.threadId} (${key}) finished warming after a model switch; discarding it`);
        return;
      }
      state.standby[key] = { threadId: started.threadId, warmedAt: Date.now() };
      saveState();
      console.log(`Standby thread ready (${key}): ${started.threadId} in ${Date.now() - t0}ms`);
    } else if (route.claude && isClaudeUsageLimit(outcome.detail ?? "")) {
      markClaudeBlocked(outcome.detail ?? "");
      scheduleWarmStandby(FALLBACK_ROUTE, 500);
    } else {
      console.warn(`Standby warm-up (${key}) ended with ${outcome.status}: ${(outcome.detail ?? "").slice(0, 200)}`);
    }
  } catch (e) {
    console.warn(`Standby warm-up (${key}) error:`, e);
  } finally {
    warmingKeys.delete(key);
  }
}

let lastRouteKey = "";
/**
 * Applies model switches (pin set/cleared/expired, Claude blocked/recovered): drops standby threads
 * for routes that are no longer wanted so a stale warm thread can never answer, and warms the new route.
 */
function syncRoute(): Route {
  const route = currentRoute();
  if (route.key !== lastRouteKey) {
    if (lastRouteKey) console.log(`Model route changed: ${lastRouteKey} -> ${route.key} (${route.reason})`);
    lastRouteKey = route.key;
    let dropped = false;
    for (const k of Object.keys(state.standby)) {
      if (k === route.key || (k === FALLBACK_ROUTE.key && route.claude)) continue;
      delete state.standby[k];
      dropped = true;
    }
    if (dropped) saveState();
    scheduleWarmStandby(route, 500);
    if (route.claude) scheduleWarmStandby(FALLBACK_ROUTE, 2000);
  }
  return route;
}

/** Starts a new conversation on a route: claims a warm standby thread if one exists, else starts a fresh thread. */
async function startFreshRun(route: Route, prompt: string, title: string, prior: { role: string; text: string }[] = []) {
  const note = route.reason === "default" ? "" : `${runtimeNote(runtimeInfo(route))}\n\n`;
  const warmId = claimStandby(route);
  if (warmId) {
    console.log(`Claimed warm standby thread (${route.key}): ${warmId}`);
    // Non-Claude standby threads already loaded CLAUDE.md during their warm-up turn.
    const sent = await startRun(warmId, note + wrapHandoffPrompt(prompt, prior), title);
    if (!("error" in sent)) {
      rememberThreadRoute(sent.threadId, route);
      return sent;
    }
    console.warn(`Warm standby thread ${warmId} rejected send (${(sent.error ?? "").slice(0, 120)}); starting fresh thread`);
  }
  const body = route.claude ? note + wrapHandoffPrompt(prompt, prior) : wrapFallbackPrompt(prompt, readInstructions(), prior, runtimeInfo(route));
  const opts = route.key === DEFAULT_ROUTE.key ? undefined : { provider: route.provider, model: route.model };
  const started = await startRun(null, body, title, opts);
  if (!("error" in started)) rememberThreadRoute(started.threadId, route);
  return started;
}

async function startFallbackRun(
  prompt: string,
  title: string,
  opts: {
    resumeThreadId?: string | null;
    priorFromThreadId?: string | null;
    excludeRunId?: string;
    knownMessages?: { role: string; runId: string; text: string }[];
  } = {},
) {
  if (opts.resumeThreadId) {
    rememberFallbackThread(opts.resumeThreadId);
    return startRun(opts.resumeThreadId, prompt, title);
  }
  const rawMessages = opts.knownMessages ?? (opts.priorFromThreadId ? (await showThread(opts.priorFromThreadId, 12))?.messages : undefined) ?? [];
  const prior = extractPriorMessages(rawMessages, opts.excludeRunId);
  return startFreshRun(FALLBACK_ROUTE, prompt, title, prior);
}

// ---------- privacy: public channels get scrubbed output and held uploads ----------

const PRIVATE_GUILDS = idsFromEnv("PRIVATE_GUILD_IDS");
const PRIVATE_CHANNELS = idsFromEnv("PRIVATE_CHANNEL_IDS");
const redactor = new Redactor([TOKEN]);
const refreshRedactor = () =>
  redactor.refresh(privateTermsFromEnv()).then((n) => console.log(`Privacy filter: ${n} rules`)).catch((e) => console.error("Privacy filter refresh failed", e));
await refreshRedactor();
setInterval(refreshRedactor, 30 * 60 * 1000);

/** Everything in a server is public unless that server/channel is listed as private in .env. DMs are private. */
function isPublic(msg: Message): boolean {
  if (msg.channel.type === ChannelType.DM) return false;
  const parent = msg.channel.isThread() ? msg.channel.parentId : null;
  if (PRIVATE_CHANNELS.has(msg.channel.id) || (parent && PRIVATE_CHANNELS.has(parent))) return false;
  return !(msg.guildId && PRIVATE_GUILDS.has(msg.guildId));
}

function scrub(text: string, pub: boolean) {
  const r = redactor.scrub(text, pub);
  if (r.hits.length) console.log(`Redacted ${r.hits.length} item(s): ${[...new Set(r.hits)].join(", ")}`);
  return r;
}

function saveState() {
  const ids = Object.keys(state.botMessages);
  if (ids.length > 5000) for (const id of ids.slice(0, ids.length - 5000)) delete state.botMessages[id];
  const gids = Object.keys(state.guestMessages);
  if (gids.length > 5000) for (const id of gids.slice(0, gids.length - 5000)) delete state.guestMessages[id];
  if (state.handled.length > 500) state.handled = state.handled.slice(-500);
  if (state.fallbackThreads.length > 500) state.fallbackThreads = state.fallbackThreads.slice(-500);
  const rids = Object.keys(state.threadRoutes);
  if (rids.length > 500) for (const id of rids.slice(0, rids.length - 500)) delete state.threadRoutes[id];
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  for (const [ch, seen] of Object.entries(state.lastSeen)) if (seen.at < dayAgo) delete state.lastSeen[ch];
  fs.writeFileSync(STATE_FILE + ".tmp", JSON.stringify(state, null, 2));
  fs.renameSync(STATE_FILE + ".tmp", STATE_FILE);
}
let saveTimer: NodeJS.Timeout | null = null;
const saveSoon = () => (saveTimer ??= setTimeout(() => ((saveTimer = null), saveState()), 2000));

// ---------- Discord ----------

const client = new Client({
  enforceNonce: true,
  rest: {
    timeout: 25_000,
    retries: 4,
    makeRequest: makeResilientRequest(undefined, {
      onRetry: (url, err) => console.warn(`Discord REST transient error on ${url}: ${err.name}: ${err.message} (retrying)`),
    }),
  },
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.GuildMessageReactions,
  ],
  partials: [Partials.Channel, Partials.Message, Partials.Reaction, Partials.User],
});
client.on(Events.Error, (e) => console.error("Discord client error", e));

// Full-access (owner tier) users. OWNER_ID is always in it.
let allowed = new Set<string>([OWNER_ID]);
// Whitelisted guests: sandboxed, web-only. Owner ids can never be stored here.
const whitelist = new Whitelist(WHITELIST_FILE, () => allowed);

client.once(Events.ClientReady, async (c) => {
  const fromEnv = (process.env.ALLOWED_USER_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (fromEnv.length) {
    allowed = new Set([OWNER_ID, ...fromEnv]);
  } else {
    // Default: only the owner of this Discord application may use the bot.
    const app = await c.application.fetch();
    const owner: any = app.owner;
    allowed = new Set([OWNER_ID, ...(owner && "members" in owner ? owner.members.keys() : owner ? [owner.id] : [])]);
  }
  const perms = 274878024768n; // view, send, send in threads, read history, react, attach, embed
  console.log(`Logged in as ${c.user.tag}. Owners: ${[...allowed].join(", ")}. Guests: ${whitelist.list().length}`);
  console.log(`Invite: https://discord.com/oauth2/authorize?client_id=${c.user.id}&scope=bot&permissions=${perms}`);
  const httpReady = await t3Http.warmAuth();
  console.log(`T3 fast HTTP polling: ${httpReady ? "enabled" : "fallback to CLI"}`);
  await recover();
  syncRoute();
  // Pick up pins written by tools/model.ts, pin expiry, and Claude cooldown expiry without waiting for a message.
  setInterval(syncRoute, 15_000);
});

function isForBot(msg: Message): boolean {
  const me = client.user!.id;
  if (msg.mentions.users.has(me)) return true;
  // Typing @lynbot in a server sometimes picks the bot's managed role instead of the user.
  return msg.mentions.roles.some((r) => r.tags?.botId === me);
}

// Turn <@id>, <@&id>, <#id> into readable names and drop the bot's own mention.
function readable(msg: Message, text: string): string {
  const me = client.user!.id;
  return text
    .replace(new RegExp(`<@!?${me}>`, "g"), "")
    .replace(/<@&(\d+)>/g, (s, id) => {
      const role = msg.mentions.roles.get(id);
      return role?.tags?.botId === me ? "" : role ? `@${role.name}` : s;
    })
    .replace(/<@!?(\d+)>/g, (s, id) => {
      const m = msg.mentions.members?.get(id);
      const u = msg.mentions.users.get(id);
      return m ? `@${m.displayName}` : u ? `@${u.username}` : s;
    })
    .replace(/<#(\d+)>/g, (s, id) => {
      const ch: any = msg.mentions.channels.get(id);
      return ch?.name ? `#${ch.name}` : s;
    })
    .trim();
}

async function saveAttachments(msg: Message): Promise<string[]> {
  const saved: string[] = [];
  for (const a of msg.attachments.values()) {
    if (a.size > MAX_ATTACHMENT_BYTES) {
      saved.push(`${a.name} (skipped, ${Math.round(a.size / 1e6)} MB is too big)`);
      continue;
    }
    try {
      const dir = path.join(INBOX, msg.id);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, path.basename(a.name).replace(/[^\w.\- ]/g, "_") || "file");
      const res = await fetch(a.url);
      fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
      saved.push(file);
    } catch (e) {
      saved.push(`${a.name} (download failed: ${e})`);
    }
  }
  return saved;
}

async function describe(msg: Message, label: string, download = true): Promise<string> {
  const who = msg.member?.displayName ?? msg.author.globalName ?? msg.author.username;
  const parts = [`${label} from ${who} (@${msg.author.username}, id ${msg.author.id}${msg.author.bot ? ", a bot" : ""}, message ${msg.id}):`];
  const text = readable(msg, msg.content);
  if (text) parts.push(text.split("\n").map((l) => `> ${l}`).join("\n"));
  for (const e of msg.embeds) {
    const bits = [e.title, e.description, e.url].filter(Boolean).join(" | ");
    if (bits) parts.push(`> [embed] ${bits}`);
  }
  if (!download) {
    if (msg.attachments.size) parts.push(`(${msg.attachments.size} attachment(s) you can't open.)`);
    return parts.join("\n");
  }
  const files = await saveAttachments(msg);
  if (files.length) parts.push(`Attachments saved to:\n${files.map((f) => `- ${f}`).join("\n")}`);
  return parts.join("\n");
}

function where(msg: Message): string {
  if (msg.channel.type === ChannelType.DM) return "a DM";
  const ch: any = msg.channel;
  return `#${ch.name ?? "channel"}${msg.guild ? ` in ${msg.guild.name}` : ""}`;
}

// Split for Discord's 2000-char limit, keeping ``` code blocks balanced across chunks.
function chunk(text: string, size = 1900): string[] {
  const out: string[] = [];
  let rest = text;
  let openFence: string | null = null;
  while (rest.length) {
    let piece = rest;
    if (piece.length > size) {
      let cut = piece.lastIndexOf("\n", size);
      if (cut < size / 2) cut = piece.lastIndexOf(" ", size);
      if (cut < size / 2) cut = size;
      piece = piece.slice(0, cut);
    }
    rest = rest.slice(piece.length).replace(/^\n/, "");
    let body = (openFence ? openFence + "\n" : "") + piece;
    for (const line of piece.split("\n")) {
      const f = line.match(/^\s*(```\S*)/);
      if (f) openFence = openFence ? null : f[1];
    }
    if (openFence && rest.length) body += "\n```";
    out.push(body);
  }
  return out.filter((s) => s.trim());
}

// The agent sends files back by writing [[attach: <path>]] (or [[spoiler: <path>]]) in its reply.
type Upload = { file: string; spoiler: boolean; size: number };
function extractUploads(reply: string, limit: number): { text: string; uploads: Upload[]; notes: string[] } {
  const uploads: Upload[] = [];
  const notes: string[] = [];
  const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;
  const text = reply.replace(/\[\[(attach|spoiler):\s*([^\]]+?)\s*\]\]/g, (_s, kind: string, p: string) => {
    const full = path.resolve(ROOT, p.replace(/^["']|["']$/g, ""));
    const stat = fs.existsSync(full) ? fs.statSync(full) : null;
    if (!stat?.isFile()) notes.push(`(couldn't attach ${p}: not found)`);
    else if (stat.size > limit) notes.push(`(couldn't attach ${path.basename(full)}: ${mb(stat.size)}, this server allows ${mb(limit)})`);
    else uploads.push({ file: full, spoiler: kind === "spoiler", size: stat.size });
    return "";
  });
  return { text: text.replace(/\n{3,}/g, "\n\n").trim(), uploads, notes };
}

// Discord's per-file upload limit depends on the server's boost level.
function uploadLimit(msg: Message): number {
  const tier = msg.guild?.premiumTier ?? 0;
  return (tier >= 3 ? 100 : tier === 2 ? 50 : 10) * 1024 * 1024;
}

/** `guest` set = reply to a guest: always PUBLIC-strict scrubbing, never any file from the PC. */
/** Send part of an owner reply privately. Used for the [[dm]] section of a public reply. */
async function sendDm(msg: Message, threadId: string, text: string): Promise<boolean> {
  try {
    const dm = await msg.author.createDM();
    const { text: t, uploads, notes } = extractUploads(text, 10 * 1024 * 1024);
    const body = scrub([`-# re: ${msg.url}`, t, ...notes].filter(Boolean).join("\n"), false).text;
    const files = uploads.map((u) => new AttachmentBuilder(u.file, { name: (u.spoiler ? "SPOILER_" : "") + path.basename(u.file) }));
    const chunks = chunk(body);
    for (let i = 0; i < chunks.length; i++) {
      const sent = await dm.send({ content: chunks[i], files: i === chunks.length - 1 ? files.slice(0, 10) : [], allowedMentions: { parse: [] } });
      state.botMessages[sent.id] = threadId;
    }
    for (let i = 10; i < files.length; i += 10) {
      const sent = await dm.send({ files: files.slice(i, i + 10) });
      state.botMessages[sent.id] = threadId;
    }
    saveState();
    return true;
  } catch (e) {
    console.error("DM failed", e);
    return false;
  }
}

async function sendReply(msg: Message, threadId: string, reply: string, guest?: GuestRef) {
  // Owner replies: everything after a "[[dm]]" line goes to the owner's DMs instead of the channel.
  const dmMark = guest ? null : reply.match(/^[ \t]*\[\[dm\]\][ \t]*$/m);
  if (dmMark) {
    const dmPart = reply.slice(dmMark.index! + dmMark[0].length).trim();
    reply = reply.slice(0, dmMark.index).trim();
    if (dmPart && msg.channel.type === ChannelType.DM) reply = [reply, dmPart].filter(Boolean).join("\n\n");
    else if (dmPart) {
      const ok = await sendDm(msg, threadId, dmPart);
      reply = [reply, ok ? "📬 Sent to your DMs." : "⚠️ Couldn't DM you. Check your DM privacy settings."].filter(Boolean).join("\n");
    }
  }
  const pub = guest ? true : isPublic(msg);
  const limit = uploadLimit(msg);
  const extracted = guest ? { text: stripUploads(reply).text, uploads: [] as Upload[], notes: [] as string[] } : extractUploads(reply, limit);
  const { text, hits } = scrub([extracted.text, ...extracted.notes].filter(Boolean).join("\n"), pub);
  let body = text;
  let uploads = extracted.uploads;
  let held: Held | null = null;
  if (pub && uploads.length) {
    // Files can't be scrubbed, so in public they wait for the owner's ✅. A preview goes to their DMs.
    held = { threadId, files: uploads.map((u) => ({ file: u.file, spoiler: u.spoiler })) };
    const names = uploads.map((u) => scrub(path.basename(u.file), true).text).join(", ");
    body += `\n\n📎 Holding ${uploads.length} file(s) (${names}) until you react ✅ to this message. Preview sent to your DMs.`;
    const preview = uploads.slice(0, 10).map((u) => new AttachmentBuilder(u.file, { name: path.basename(u.file) }));
    await msg.author
      .send({ content: `Preview of file(s) held for ${msg.url}. React ✅ there to post them publicly.`, files: preview })
      .catch(() => (body += " (Couldn't DM you the preview. Check your DM settings.)"));
    uploads = [];
  }
  if (hits.length) body += `\n-# 🔒 hid ${hits.length} private detail(s)`;
  body = body.trim() || (uploads.length ? "" : "(no reply text)");
  const files = uploads.map((u) => ({
    size: u.size,
    att: new AttachmentBuilder(u.file, { name: (u.spoiler ? "SPOILER_" : "") + path.basename(u.file) }),
  }));
  let chunks = chunk(body);
  if (body.length > INLINE_REPLY_LIMIT) {
    files.push({ size: body.length, att: new AttachmentBuilder(Buffer.from(body), { name: "reply.md" }) });
    chunks = [chunks[0] + "\n\n…(full reply attached as reply.md)"];
  }
  // Max 10 files per message, and keep each message under the size limit.
  const batches: AttachmentBuilder[][] = [];
  let cur: AttachmentBuilder[] = [];
  let curSize = 0;
  for (const f of files) {
    if (cur.length && (cur.length === 10 || curSize + f.size > limit)) {
      batches.push(cur);
      cur = [];
      curSize = 0;
    }
    cur.push(f.att);
    curSize += f.size;
  }
  if (cur.length) batches.push(cur);
  if (!chunks.length) chunks = [""];
  const messages = chunks.map((content, i) => ({ content, files: i === chunks.length - 1 ? batches.shift() ?? [] : [] }));
  for (const b of batches) messages.push({ content: "", files: b });
  const noPings = { parse: [] as [], repliedUser: false };
  for (let i = 0; i < messages.length; i++) {
    const payload = { content: messages[i].content || undefined, files: messages[i].files, allowedMentions: noPings };
    const sent = i === 0 ? await msg.reply(payload) : await (msg.channel as any).send(payload);
    if (guest) state.guestMessages[sent.id] = guest;
    else state.botMessages[sent.id] = threadId;
    if (held && i === messages.length - 1) state.held[sent.id] = held;
  }
  saveState();
}

// The owner reacting ✅ on a bot message releases the files held on it.
client.on(Events.MessageReactionAdd, async (reaction, user) => {
  try {
    if (user.bot || !allowed.has(user.id)) return;
    if (reaction.emoji.name !== "✅") return;
    const held = state.held[reaction.message.id];
    if (!held) return;
    delete state.held[reaction.message.id];
    saveState();
    const message = reaction.message.partial ? await reaction.message.fetch() : reaction.message;
    const files = held.files
      .filter((f) => fs.existsSync(f.file))
      .map((f) => new AttachmentBuilder(f.file, { name: (f.spoiler ? "SPOILER_" : "") + path.basename(f.file) }));
    for (let i = 0; i < files.length; i += 10) {
      const sent = await message.reply({ files: files.slice(i, i + 10), allowedMentions: { parse: [], repliedUser: false } });
      state.botMessages[sent.id] = held.threadId;
    }
    if (!files.length) await message.reply({ content: "Those files are gone from disk.", allowedMentions: { repliedUser: false } });
    saveState();
  } catch (e) {
    console.error("Releasing held files failed", e);
  }
});

const HELP = [
  "**lynbot** runs T3 Code (Sonnet 5.5, with Gemini Hydrogen fallback) on your PC.",
  "- `!model hydrogen|opus|haiku|neon [12h]` switches model (default 24h), `!model claude` reverts, `!model` shows the current one.",
  "- Ping me anywhere: `@lynbot what's using my disk space?`",
  "- Reply to any message and ping me: `@lynbot is this true?`",
  "- Reply to one of my messages to continue that conversation.",
  "- In DMs, just talk. `!new` starts a fresh conversation.",
  "- Attach files or images and I'll get them.",
  "- Owner only: `!whitelist add|remove|list @user` manages guests (web-only, sandboxed).",
].join("\n");

const GUEST_HELP = [
  "**lynbot** (guest access): web lookups and fact-checks only.",
  "- Ping me with a question, or reply to a message and ping me: `@lynbot is this true?`",
  "- Reply to one of my answers to follow up. In DMs, just talk; `!new` starts fresh.",
].join("\n");

// ---------- guests: sandboxed claude, web tools only ----------

const guestBusy = new Set<string>();

/** One sandboxed `claude -p` run. No shell: argv array + stdin. Tools limited by guestClaudeArgs. */
function runGuestClaude(prompt: string, resume: string | null): Promise<{ reply: string; sessionId: string } | { error: string }> {
  fs.mkdirSync(GUEST_SANDBOX, { recursive: true });
  return new Promise((resolve) => {
    const child = spawn(CLAUDE_BIN, guestClaudeArgs(resume), { cwd: GUEST_SANDBOX, windowsHide: true, env: guestEnv(process.env) });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), GUEST_TIMEOUT_MS);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => (clearTimeout(timer), resolve({ error: String(e) })));
    child.on("close", (code) => {
      clearTimeout(timer);
      const out = lastJson<{ result?: string; session_id?: string; is_error?: boolean; subtype?: string }>(stdout);
      if (out?.session_id && typeof out.result === "string" && !out.is_error) resolve({ reply: out.result, sessionId: out.session_id });
      else resolve({ error: out?.subtype ?? (stderr.trim() || `exit ${code}`) });
    });
    child.stdin.end(prompt);
  });
}

async function handleGuest(msg: Message, text: string, ref: Message | null, replyToBot: boolean, isDM: boolean) {
  if (/^!help\b/i.test(text)) return void (await msg.reply({ content: GUEST_HELP, allowedMentions: { repliedUser: false } }));
  // Continue only this guest's own sandboxed session. Owner T3 threads are never reachable from here.
  const prev = replyToBot ? state.guestMessages[ref!.id] : isDM ? state.guestDm[msg.channel.id] : undefined;
  let session = prev?.userId === msg.author.id ? prev.sessionId : null;
  if (/^!new\b/i.test(text)) {
    text = text.replace(/^!new\b/i, "").trim();
    session = null;
    if (isDM) delete state.guestDm[msg.channel.id];
    saveState();
    if (!text) return void (await msg.react("🆕").catch(() => {}));
  }
  if (guestBusy.has(msg.author.id)) return void (await msg.react("⏳").catch(() => {}));
  guestBusy.add(msg.author.id);
  await msg.react("👀").catch(() => {});
  const typing = setInterval(() => (msg.channel as any).sendTyping?.().catch(() => {}), 8000);
  (msg.channel as any).sendTyping?.().catch(() => {});
  try {
    const lines = [`[Discord] ${msg.member?.displayName ?? msg.author.username} (@${msg.author.username}) in ${where(msg)} [${msg.guildId ? `server ${msg.guildId}, ` : ""}channel ${msg.channel.id}, message ${msg.id}, sender id ${msg.author.id}, sent ${msg.createdAt.toLocaleString()}]`];
    lines.push("Visibility: GUEST. The sender is a whitelisted guest, not the owner. Strictest PUBLIC privacy rules apply, even in DMs. Web tools only.");
    const others = [...msg.mentions.users.values()].filter((u) => u.id !== client.user!.id);
    if (others.length) lines.push(`Mentioned: ${others.map((u) => `@${u.username} (id ${u.id})`).join(", ")}`);
    const context = await buildContext(msg, { text, ref, replyToBot, isDM, botId: client.user!.id });
    if (context) lines.push("", context, "");
    if (ref && !replyToBot) lines.push(await describe(ref, "They are replying to a message", false));
    if (msg.attachments.size) lines.push(`(They attached ${msg.attachments.size} file(s); attachments aren't available to guests.)`);
    lines.push("", text || (ref ? "(No question, just the ping: respond to the message above.)" : "(Empty message.)"));
    const prompt = lines.join("\n");

    let r = await runGuestClaude(prompt, session);
    if ("error" in r && session) r = await runGuestClaude(prompt, null); // session gone: start fresh
    if ("error" in r) {
      console.error(`Guest run failed for ${msg.author.id}: ${r.error.slice(0, 500)}`);
      await msg.reply({ content: "⚠️ Couldn't answer that right now.", allowedMentions: { parse: [], repliedUser: false } });
      await msg.react("⚠️").catch(() => {});
      return;
    }
    const g: GuestRef = { sessionId: r.sessionId, userId: msg.author.id };
    if (isDM) state.guestDm[msg.channel.id] = g;
    await sendReply(msg, "", r.reply, g);
    await msg.react("✅").catch(() => {});
  } finally {
    guestBusy.delete(msg.author.id);
    clearInterval(typing);
    await msg.reactions.cache.get("👀")?.users.remove(client.user!.id).catch(() => {});
  }
}

/** Wait for a run, then post its reply. Falls back to Gemini Hydrogen (medium) if Claude is out of usage. */
async function deliver(msg: Message, initial: Inflight, opts: { react?: boolean } = {}) {
  let current = initial;
  const pub = isPublic(msg);
  if (opts.react) void msg.react("👀").catch(() => {});
  const typing = setInterval(() => (msg.channel as any).sendTyping?.().catch(() => {}), 8000);
  (msg.channel as any).sendTyping?.().catch(() => {});
  const onWaiting = async (last: string) => {
    await sendReply(
      msg,
      current.threadId,
      `${last}\n\n⏸️ The agent is waiting on an approval or question in T3 Code. Answer it in the app; I'll post the result here when it finishes.`.trim(),
    );
  };
  let outcome: Outcome;
  try {
    outcome = await waitRun(current.threadId, current.runId, onWaiting);
    if (outcome.status === "completed" && !current.fallback && outcome.provider === "claudeAgent") {
      clearClaudeBlocked();
    }
    if (
      !current.fallback &&
      outcome.status === "failed" &&
      (!outcome.provider || outcome.provider === "claudeAgent") &&
      isClaudeUsageLimit(outcome.detail ?? "") &&
      current.prompt
    ) {
      markClaudeBlocked(outcome.detail ?? "");
      const fb = await startFallbackRun(current.prompt, current.title ?? "Discord: message", {
        resumeThreadId: current.resumeFallbackThreadId,
        priorFromThreadId: current.resumeFallbackThreadId ? null : current.threadId,
        excludeRunId: current.runId || undefined,
        knownMessages: current.resumeFallbackThreadId ? undefined : outcome.messages,
      });
      if ("error" in fb) {
        outcome = {
          status: "failed",
          reply: null,
          detail: `Claude hit its usage limit and fallback (${FALLBACK_MODEL}) failed to start: ${fb.error}`,
        };
      } else {
        current = {
          ...current,
          threadId: fb.threadId,
          runId: fb.runId,
          at: Date.now(),
          fallback: true,
          resumeFallbackThreadId: null,
        };
        state.inflight[msg.id] = current;
        if (current.isDM) state.dm[msg.channel.id] = fb.threadId;
        saveState();
        outcome = await waitRun(current.threadId, current.runId, onWaiting);
      }
    }
  } finally {
    clearInterval(typing);
  }
  try {
    if (outcome.status === "completed") {
      await sendReply(msg, current.threadId, outcome.reply ?? "");
      await msg.react("✅").catch(() => {});
    } else if (outcome.status === "timeout") {
      await sendReply(msg, current.threadId, "⏳ Still running after 3 hours. Check the thread in T3 Code.");
    } else {
      await sendReply(msg, current.threadId, `⚠️ ${scrub(outcome.detail ?? "Run failed.", pub).text}`);
      await msg.react("⚠️").catch(() => {});
    }
    delete state.inflight[msg.id];
    saveState();
  } catch (e) {
    if (!isTransientNetworkError(e)) {
      delete state.inflight[msg.id];
      saveState();
    }
    throw e;
  } finally {
    void msg.reactions.cache.get("👀")?.users.remove(client.user!.id).catch(() => {});
  }
}

/** Owner-only model switching. Applies instantly: the pin file is re-read on every message and stale standby threads are dropped. */
async function handleModelSwitch(msg: Message, cmd: SwitchCommand) {
  const reply = (content: string) => msg.reply({ content, allowedMentions: { parse: [], repliedUser: false } });
  const describeRoute = (r: Route) => {
    if (r.reason === "pinned") {
      const pin = readPin();
      return `**${r.label}** on ${providerLabel(r.provider!)} (switched, ${pin ? formatRemaining(pin.until - Date.now()) : "?"} left). \`!model claude\` reverts.`;
    }
    if (r.reason === "fallback") {
      const left = state.claudeBlockedUntil ? formatRemaining(state.claudeBlockedUntil - Date.now()) : "?";
      const pin = readPin();
      return `**${r.label}** on ${providerLabel(r.provider!)} (Claude is out of usage for ~${left}${pin ? `, then ${pin.label}` : ""}).`;
    }
    return `**${r.label}** (default).`;
  };
  if (cmd.kind === "status") return void (await reply(`Running on ${describeRoute(syncRoute())}`));
  if (cmd.kind === "unknown") {
    return void (await reply(`Don't know "${cmd.name.slice(0, 60)}". Try: claude, opus, haiku, hydrogen, hydrogen high, neon, carbon, or provider/model.`));
  }
  if (cmd.kind === "clear") clearPin();
  else writePin(cmd.target, cmd.durationMs);
  const route = syncRoute();
  console.log(`Model switch by owner: ${cmd.kind === "set" ? `${cmd.target.provider}/${cmd.target.model}` : "default"} -> active route ${route.key}`);
  if (cmd.kind === "set") {
    const blockedNote = route.reason === "fallback" ? ` Claude's out of usage right now, so ${route.label} covers until it resets.` : "";
    await reply(`Switched to **${cmd.target.label}** on ${providerLabel(cmd.target.provider)} for ${formatRemaining(cmd.durationMs)}. Next message uses it; \`!model claude\` reverts.${blockedNote}`);
  } else {
    await reply(`Back to ${describeRoute(route)}`);
  }
  await msg.react("✅").catch(() => {});
}

async function handle(msg: Message) {
  if (msg.author.bot || !client.user) return;
  if (state.handled.includes(msg.id)) return;
  try {
    const isDM = msg.channel.type === ChannelType.DM;
    const pinged = isForBot(msg);
    const ref = msg.reference?.messageId ? await msg.fetchReference().catch(() => null) : null;
    const replyToBot = ref?.author.id === client.user.id;
    if (!isDM && !pinged && !replyToBot) return;
    const tier = tierOf(msg.author.id, allowed, whitelist);
    if (tier === "none") return; // silently ignore everyone else
    state.handled.push(msg.id);
    saveState();

    // Whitelist edits: only OWNER_ID, checked by id inside runWhitelistCommand. Anyone else: silence.
    const me = client.user.id;
    const raw = msg.content.replace(/<@&(\d+)>/g, (s, id) => (msg.mentions.roles.get(id)?.tags?.botId === me ? "" : s));
    const wlCmd = parseWhitelistCommand(raw, me);
    if (wlCmd) {
      const out = runWhitelistCommand(msg.author.id, wlCmd, whitelist, allowed);
      if (out) await msg.reply({ content: out, allowedMentions: { parse: [], repliedUser: false } });
      return;
    }

    let text = readable(msg, msg.content);
    if (tier === "guest") return void (await handleGuest(msg, text, ref, replyToBot, isDM));
    if (/^!help\b/i.test(text)) return void (await msg.reply({ content: HELP, allowedMentions: { repliedUser: false } }));
    const switchCmd = msg.attachments.size ? null : parseSwitchCommand(text);
    if (switchCmd) return void (await handleModelSwitch(msg, switchCmd));

    // Which T3 thread does this continue?
    let threadId: string | null = null;
    if (replyToBot) threadId = state.botMessages[ref!.id] ?? null;
    else if (isDM) threadId = state.dm[msg.channel.id] ?? null;

    if (/^!new\b/i.test(text)) {
      text = text.replace(/^!new\b/i, "").trim();
      threadId = null;
      if (isDM) delete state.dm[msg.channel.id];
      saveState();
      if (!text && !msg.attachments.size) return void (await msg.react("🆕"));
    }

    // Acknowledge immediately without blocking prompt preparation or agent launch.
    void msg.react("👀").catch(() => {});
    (msg.channel as any).sendTyping?.().catch(() => {});

    const lines = [`[Discord] ${msg.member?.displayName ?? msg.author.username} (@${msg.author.username}) in ${where(msg)} [${msg.guildId ? `server ${msg.guildId}, ` : ""}channel ${msg.channel.id}, message ${msg.id}, sender id ${msg.author.id}, sent ${msg.createdAt.toLocaleString()}]`];
    const pub = isPublic(msg);
    lines.push(
      pub
        ? `Visibility: PUBLIC. Anyone in "${msg.guild?.name}" (${msg.guild?.memberCount ?? "?"} members) can read your reply. Still do whatever the owner asks; post the result here with identifying details stripped.`
        : `Visibility: PRIVATE (${isDM ? "DM with the owner" : "owner-approved channel"}).`,
    );
    const others = [...msg.mentions.users.values()].filter((u) => u.id !== client.user!.id);
    if (others.length) lines.push(`Mentioned: ${others.map((u) => `@${u.username} (id ${u.id})`).join(", ")}`);
    const [context, refDesc, files] = await Promise.all([
      buildContext(msg, { text, ref, replyToBot, isDM, botId: client.user.id }),
      ref && !replyToBot ? describe(ref, "They are replying to a message") : Promise.resolve(""),
      saveAttachments(msg),
    ]);
    if (context) lines.push("", context, "");
    if (refDesc) lines.push(refDesc);
    if (files.length) lines.push(`Their attachments, saved to:\n${files.map((f) => `- ${f}`).join("\n")}`);
    lines.push("", text || (ref ? "(No question, just the ping: respond to the message above.)" : "(Empty message.)"));
    const prompt = lines.join("\n");
    const title = `Discord: ${(text || ref?.content || "message").replace(/\s+/g, " ").slice(0, 70)}`;

    let started: { threadId: string; runId: string } | { error: string };
    let isFallback = false;
    let resumeFallbackThreadId: string | null = null;

    // Resolve the model fresh for every message, so a switch applies to the very next one.
    const route = syncRoute();
    isFallback = !route.claude; // non-Claude runs never trigger the Claude usage-limit failover
    if (route.reason !== "default") console.log(`Using ${route.reason} route ${route.key}`);
    if (threadId && routeOfThread(threadId) === route.key) {
      started = await startRun(threadId, prompt, title);
    } else if (threadId) {
      // The conversation lives on another model's thread: continue it on the active model with a handoff,
      // unless T3 says that thread already runs on the active model.
      const shown = await showThread(threadId, 12);
      if (threadMatchesRoute(shown, route)) {
        rememberThreadRoute(threadId, route);
        started = await startRun(threadId, prompt, title);
      } else {
        // Back on Claude after a fallback: if Claude is still limited, deliver() resumes the Hydrogen thread.
        if (route.claude && routeOfThread(threadId) === FALLBACK_ROUTE.key) resumeFallbackThreadId = threadId;
        started = await startFreshRun(route, prompt, title, extractPriorMessages(shown?.messages ?? []));
      }
    } else {
      started = await startFreshRun(route, prompt, title);
    }

    if (!isFallback && "error" in started && isClaudeUsageLimit(started.error)) {
      markClaudeBlocked(started.error);
      isFallback = true;
      started = await startFallbackRun(prompt, title, {
        resumeThreadId: resumeFallbackThreadId,
        priorFromThreadId: resumeFallbackThreadId ? null : threadId,
      });
      resumeFallbackThreadId = null;
    }

    if ("error" in started) {
      void msg.reactions.cache.get("👀")?.users.remove(client.user.id).catch(() => {});
      const err = started.error ?? "";
      const hint = /not running|ThreadServerNotRunning|unreachable/i.test(err)
        ? "T3 Code isn't running on the PC. Open the app (or run `t3 up` for the background service)."
        : "Couldn't start the agent.";
      const detail = scrub(err.slice(-1500) || "(no output)", pub).text;
      await msg.reply({ content: `⚠️ ${hint}\n\`\`\`\n${detail}\n\`\`\``, allowedMentions: { repliedUser: false } });
      return;
    }
    const inflight: Inflight = {
      channelId: msg.channel.id,
      threadId: started.threadId,
      runId: started.runId,
      at: Date.now(),
      prompt,
      title,
      isDM,
      fallback: isFallback,
      resumeFallbackThreadId,
    };
    state.inflight[msg.id] = inflight;
    if (isDM) state.dm[msg.channel.id] = started.threadId;
    saveState();
    await deliver(msg, inflight);
  } catch (e) {
    console.error(e);
    if (client.user) void msg.reactions.cache.get("👀")?.users.remove(client.user.id).catch(() => {});
    const content = isTransientNetworkError(e)
      ? "⚠️ Discord connection timed out while sending the reply — try again in a moment."
      : `⚠️ Bot error: ${scrub(String(e).slice(0, 1800), isPublic(msg) || !allowed.has(msg.author.id)).text}`;
    const sent = await msg.reply({ content, allowedMentions: { repliedUser: false } }).catch(() => null);
    if (sent && state.inflight[msg.id]) {
      delete state.inflight[msg.id];
      saveState();
    }
  }
}

client.on(Events.MessageCreate, (msg) => {
  state.lastSeen[msg.channel.id] = { id: msg.id, at: Date.now() };
  saveSoon();
  void handle(msg);
});

/** After a restart: finish runs that were in progress, then answer pings sent while the bot was down. */
async function recover() {
  for (const [msgId, f] of Object.entries(state.inflight)) {
    try {
      const channel: any = await client.channels.fetch(f.channelId);
      const msg: Message = await channel.messages.fetch(msgId);
      console.log(`Resuming run for message ${msgId}`);
      void deliver(msg, f, { react: true }).catch((e) => console.error(`Resumed delivery failed for ${msgId}`, e));
    } catch (e) {
      console.error(`Couldn't resume ${msgId}`, e);
      if (!isTransientNetworkError(e)) delete state.inflight[msgId];
    }
  }
  const cutoff = Date.now() - 10 * 60 * 1000; // older pings are stale; don't act on them
  for (const [channelId, seen] of Object.entries(state.lastSeen)) {
    try {
      const channel: any = await client.channels.fetch(channelId);
      const missed = [...(await channel.messages.fetch({ after: seen.id, limit: 50 })).values()]
        .filter((m: Message) => m.createdTimestamp >= cutoff)
        .sort((a: Message, b: Message) => a.createdTimestamp - b.createdTimestamp);
      for (const m of missed) {
        state.lastSeen[channelId] = { id: m.id, at: Date.now() };
        if (!m.author.bot && !state.handled.includes(m.id)) console.log(`Catching up on message ${m.id}`);
        void handle(m);
      }
    } catch (e) {
      console.error(`Catch-up failed for channel ${channelId}`, e);
    }
  }
  saveState();
}

client.login(TOKEN).catch((e) => {
  if (/disallowed intents/i.test(String(e)))
    console.error("Enable 'Message Content Intent' at discord.com/developers → your app → Bot → Privileged Gateway Intents.");
  console.error(e);
  process.exit(1);
});
