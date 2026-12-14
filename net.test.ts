import assert from "node:assert/strict";
import test from "node:test";
import { isTransientNetworkError, makeResilientRequest, type MakeRequest } from "./net.ts";

test("detects undici ConnectTimeoutError and nested cause network errors", () => {
  const ct = Object.assign(
    new Error("Connect Timeout Error (attempted addresses: 162.159.128.233:443, timeout: 10000ms)"),
    { name: "ConnectTimeoutError", code: "UND_ERR_CONNECT_TIMEOUT" },
  );
  assert.equal(isTransientNetworkError(ct), true);

  const wrapped = new Error("fetch failed", { cause: Object.assign(new Error("dns"), { code: "EAI_AGAIN" }) });
  assert.equal(isTransientNetworkError(wrapped), true);

  const authErr = Object.assign(new Error("Missing Permissions"), { code: 50013 });
  assert.equal(isTransientNetworkError(authErr), false);
});

test("makeResilientRequest converts ConnectTimeoutError into retryable AbortError with cause", async () => {
  const retried: string[] = [];
  const base: MakeRequest = async () => {
    throw Object.assign(new Error("Connect Timeout Error (timeout: 10000ms)"), {
      name: "ConnectTimeoutError",
      code: "UND_ERR_CONNECT_TIMEOUT",
    });
  };
  const req = makeResilientRequest(base, {
    retryDelayMs: 1,
    onRetry: (url) => retried.push(url),
  });
  await assert.rejects(
    () => req("https://discord.com/api/v10/channels/123/messages", { method: "POST" }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.name, "AbortError");
      assert.match(err.message, /Connect Timeout Error/);
      assert.equal(isTransientNetworkError(err), true);
      return true;
    },
  );
  assert.deepEqual(retried, ["https://discord.com/api/v10/channels/123/messages"]);
});

test("makeResilientRequest does not retry /typing or non-network errors", async () => {
  let retryCalls = 0;
  const ct = Object.assign(new Error("Connect Timeout Error"), {
    name: "ConnectTimeoutError",
    code: "UND_ERR_CONNECT_TIMEOUT",
  });
  const reqTyping = makeResilientRequest(
    async () => {
      throw ct;
    },
    { retryDelayMs: 1, onRetry: () => retryCalls++ },
  );
  await assert.rejects(
    () => reqTyping("https://discord.com/api/v10/channels/123/typing", { method: "POST" }),
    (err: unknown) => err === ct,
  );
  assert.equal(retryCalls, 0);

  const bug = new TypeError("invalid payload");
  const reqBug = makeResilientRequest(
    async () => {
      throw bug;
    },
    { retryDelayMs: 1, onRetry: () => retryCalls++ },
  );
  await assert.rejects(
    () => reqBug("https://discord.com/api/v10/channels/123/messages", { method: "POST" }),
    (err: unknown) => err === bug,
  );
  assert.equal(retryCalls, 0);
});
