import { DefaultRestOptions, type RESTOptions } from "discord.js";

const TRANSIENT_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

const TRANSIENT_NAMES = new Set([
  "ConnectTimeoutError",
  "HeadersTimeoutError",
  "BodyTimeoutError",
  "SocketError",
  "AbortError",
]);

const TRANSIENT_MSG = /\b(?:Connect Timeout Error|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|other side closed)\b/i;

/** True if an error (or its cause chain) is a transient network/socket failure worth retrying. */
export function isTransientNetworkError(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== "object" || depth > 4) return false;
  const e = err as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
  if (typeof e.code === "string" && TRANSIENT_CODES.has(e.code)) return true;
  if (typeof e.name === "string" && TRANSIENT_NAMES.has(e.name)) return true;
  if (typeof e.message === "string" && TRANSIENT_MSG.test(e.message)) return true;
  if (e.cause) return isTransientNetworkError(e.cause, depth + 1);
  return false;
}

function abortableSleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export type MakeRequest = NonNullable<RESTOptions["makeRequest"]>;

/**
 * Wrap `@discordjs/rest`'s `makeRequest` so transient undici/network errors like
 * `ConnectTimeoutError` (which `@discordjs/rest`'s `shouldRetry` doesn't catch)
 * trigger its built-in retry loop (reusing the same body & `enforce_nonce`).
 * Skips extra retries for ephemeral `/typing` calls.
 */
export function makeResilientRequest(
  base: MakeRequest = DefaultRestOptions.makeRequest,
  opts: { retryDelayMs?: number; onRetry?: (url: string, err: Error) => void } = {},
): MakeRequest {
  const retryDelayMs = opts.retryDelayMs ?? 1500;
  return async (url, init) => {
    try {
      return await base(url, init);
    } catch (err) {
      const isTyping = typeof url === "string" && url.endsWith("/typing");
      if (isTyping || init.signal?.aborted || !isTransientNetworkError(err)) {
        throw err;
      }
      const original = err instanceof Error ? err : new Error(String(err));
      opts.onRetry?.(url, original);
      await abortableSleep(retryDelayMs, init.signal);
      // `@discordjs/rest` only retries errors with `name === "AbortError"` or `code === "ECONNRESET"`.
      const retryable = new Error(original.message, { cause: original });
      retryable.name = "AbortError";
      throw retryable;
    }
  };
}
