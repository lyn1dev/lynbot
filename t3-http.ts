// Direct local HTTP client for T3 Code's orchestration REST API.
// Avoids spawning T3 Code's Electron binary (~1s) on every poll and cuts
// reply detection latency from ~4s fixed polling down to ~250ms.

import fs from "node:fs";
import path from "node:path";

export type ShownMessage = { role: string; runId: string; text: string };
export type Shown = {
  thread: {
    status: string;
    activeRunId?: string | null;
    latestRunId?: string | null;
    pendingRequestCount: number;
    providerInstanceId?: string | null;
    model?: string | null;
  };
  messages: ShownMessage[];
  runErrors?: Record<string, string>;
};

const ACTIVE_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const REFRESH_MARGIN_MS = 60 * 60 * 1000; // refresh 1h before token expiry

type RawRun = {
  id: string;
  ordinal: number;
  status: string;
  providerInstanceId?: string | null;
  modelSelection?: { instanceId?: string | null; model?: string | null } | null;
};

type RawMessage = {
  role: string;
  runId?: string | null;
  text?: string | null;
  streaming?: boolean;
};

type RawRuntimeRequest = {
  resolvedAt?: string | null;
  status?: string | null;
};

type RawTurnItem = {
  runId?: string | null;
  type?: string;
  title?: string | null;
  failure?: { message?: string | null; class?: string | null; resetAt?: string | null } | null;
};

type RawSnapshot = {
  projection?: {
    thread?: {
      providerInstanceId?: string | null;
      modelSelection?: { instanceId?: string | null; model?: string | null } | null;
    };
    runs?: RawRun[];
    messages?: RawMessage[];
    runtimeRequests?: RawRuntimeRequest[];
    turnItems?: RawTurnItem[];
  };
};

/** Converts T3's GET /api/orchestration/threads/:id JSON response into bot.ts's Shown shape. */
export function projectionToShown(raw: unknown): Shown | null {
  const proj = (raw as RawSnapshot | null)?.projection;
  if (!proj?.thread || !Array.isArray(proj.runs) || !Array.isArray(proj.messages)) return null;

  const runs = [...proj.runs].sort((a, b) => a.ordinal - b.ordinal);
  const activeRun = runs.find((r) => ACTIVE_RUN_STATUSES.has(r.status)) ?? null;
  const latestRun = runs.at(-1) ?? null;

  const pendingRequestCount = Array.isArray(proj.runtimeRequests)
    ? proj.runtimeRequests.filter((r) => r.resolvedAt == null && r.status !== "resolved" && r.status !== "cancelled").length
    : 0;

  const activeIds = new Set(runs.filter((r) => ACTIVE_RUN_STATUSES.has(r.status)).map((r) => r.id));
  const messages: ShownMessage[] = [];
  for (const m of proj.messages) {
    if (!m || typeof m.role !== "string" || typeof m.text !== "string") continue;
    const runId = m.runId ?? "";
    if (m.streaming && activeIds.has(runId)) continue;
    messages.push({ role: m.role, runId, text: m.text });
  }

  const runErrors: Record<string, string> = {};
  if (Array.isArray(proj.turnItems)) {
    for (const item of proj.turnItems) {
      if (item?.type !== "error" || !item.runId) continue;
      const msg = item.failure?.message?.trim() || item.title?.trim() || "";
      const reset = item.failure?.resetAt ? ` (resets ${item.failure.resetAt})` : "";
      if (msg) runErrors[item.runId] = `${msg}${reset}`;
    }
  }

  return {
    thread: {
      status: activeRun ? activeRun.status : (latestRun?.status ?? "idle"),
      activeRunId: activeRun?.id ?? null,
      latestRunId: latestRun?.id ?? null,
      pendingRequestCount,
      providerInstanceId: latestRun?.providerInstanceId ?? proj.thread.providerInstanceId ?? null,
      model: latestRun?.modelSelection?.model ?? proj.thread.modelSelection?.model ?? null,
    },
    messages,
    runErrors,
  };
}

/** Adaptive poll interval: fast when talking over local HTTP (~7ms/req), gentler if falling back to CLI (~1s/req). */
export function pollDelayMs(elapsedMs: number, viaHttp: boolean): number {
  if (viaHttp) {
    if (elapsedMs < 10_000) return 250;
    if (elapsedMs < 30_000) return 500;
    return 1000;
  }
  if (elapsedMs < 10_000) return 1000;
  if (elapsedMs < 30_000) return 2000;
  return 3000;
}

export type IssuedSession = { sessionId: string; token: string; expiresAt: string };

export type T3HttpClient = {
  getThread: (threadId: string) => Promise<Shown | null>;
  warmAuth: () => Promise<boolean>;
};

export function createT3HttpClient(opts: {
  t3Home: string;
  sessionFile: string;
  issueToken: () => Promise<IssuedSession | null>;
  fetchImpl?: typeof fetch;
}): T3HttpClient {
  const fetchFn = opts.fetchImpl ?? fetch;
  const runtimePath = path.join(opts.t3Home, "userdata", "server-runtime.json");

  let cachedOrigin: string | null = null;
  let cachedSession: IssuedSession | null = loadSession(opts.sessionFile);
  let minting: Promise<IssuedSession | null> | null = null;

  function readOrigin(force = false): string | null {
    if (!force && cachedOrigin) return cachedOrigin;
    try {
      const parsed = JSON.parse(fs.readFileSync(runtimePath, "utf8")) as { origin?: string };
      cachedOrigin = typeof parsed.origin === "string" && parsed.origin ? parsed.origin.replace(/\/+$/, "") : null;
    } catch {
      cachedOrigin = null;
    }
    return cachedOrigin;
  }

  function isSessionValid(s: IssuedSession | null): s is IssuedSession {
    if (!s?.token) return false;
    const exp = Date.parse(s.expiresAt);
    return Number.isFinite(exp) && exp - Date.now() > REFRESH_MARGIN_MS;
  }

  async function ensureToken(forceRefresh = false): Promise<string | null> {
    if (!forceRefresh && isSessionValid(cachedSession)) return cachedSession.token;
    if (!minting) {
      minting = opts
        .issueToken()
        .then((issued) => {
          if (issued?.token) {
            cachedSession = issued;
            saveSession(opts.sessionFile, issued);
          }
          return issued;
        })
        .catch(() => null)
        .finally(() => {
          minting = null;
        });
    }
    const session = await minting;
    return session?.token ?? null;
  }

  async function getThread(threadId: string): Promise<Shown | null> {
    const origin = readOrigin();
    if (!origin) return null;
    const token = await ensureToken();
    if (!token) return null;

    const doFetch = async (base: string, bearer: string) =>
      fetchFn(`${base}/api/orchestration/threads/${encodeURIComponent(threadId)}`, {
        headers: {
          authorization: `Bearer ${bearer}`,
          accept: "application/json",
          "x-t3-orchestration-protocol": "2",
        },
        signal: AbortSignal.timeout(4000),
      });

    try {
      let res = await doFetch(origin, token);
      if (res.status === 401 || res.status === 403) {
        const fresh = await ensureToken(true);
        if (!fresh) return null;
        res = await doFetch(origin, fresh);
      }
      if (!res.ok) return null;
      return projectionToShown(await res.json());
    } catch {
      // T3 may have restarted on a new port; refresh origin once and retry.
      const freshOrigin = readOrigin(true);
      if (!freshOrigin || freshOrigin === origin) return null;
      try {
        const res = await doFetch(freshOrigin, token);
        if (!res.ok) return null;
        return projectionToShown(await res.json());
      } catch {
        return null;
      }
    }
  }

  async function warmAuth(): Promise<boolean> {
    if (!readOrigin(true)) return false;
    return (await ensureToken()) !== null;
  }

  return { getThread, warmAuth };
}

function loadSession(file: string): IssuedSession | null {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<IssuedSession>;
    if (typeof data.token === "string" && typeof data.expiresAt === "string" && typeof data.sessionId === "string") {
      return { sessionId: data.sessionId, token: data.token, expiresAt: data.expiresAt };
    }
  } catch {}
  return null;
}

function saveSession(file: string, session: IssuedSession) {
  try {
    fs.writeFileSync(file + ".tmp", JSON.stringify(session, null, 2));
    fs.renameSync(file + ".tmp", file);
  } catch {}
}
