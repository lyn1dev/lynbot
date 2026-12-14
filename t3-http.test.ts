import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createT3HttpClient, pollDelayMs, projectionToShown } from "./t3-http.ts";

test("projectionToShown maps active, completed, failed, and pending-request snapshots", () => {
  const running = projectionToShown({
    projection: {
      thread: {
        providerInstanceId: "antigravity",
        modelSelection: { instanceId: "antigravity", model: "gemini-4-hydrogen-medium" },
      },
      runs: [
        { id: "run:1:ordinal:1", ordinal: 1, status: "completed", providerInstanceId: "antigravity" },
        { id: "run:1:ordinal:2", ordinal: 2, status: "running", providerInstanceId: "antigravity" },
      ],
      messages: [
        { role: "user", runId: "run:1:ordinal:1", text: "hi", streaming: false },
        { role: "assistant", runId: "run:1:ordinal:1", text: "hello", streaming: false },
        { role: "assistant", runId: "run:1:ordinal:2", text: "partial...", streaming: true },
      ],
      runtimeRequests: [{ resolvedAt: null }, { resolvedAt: "2026-12-12T22:00:00Z" }],
      turnItems: [],
    },
  });
  assert.ok(running);
  assert.equal(running.thread.status, "running");
  assert.equal(running.thread.activeRunId, "run:1:ordinal:2");
  assert.equal(running.thread.latestRunId, "run:1:ordinal:2");
  assert.equal(running.thread.pendingRequestCount, 1);
  assert.equal(running.thread.model, "gemini-4-hydrogen-medium");
  assert.equal(running.messages.length, 2); // streaming message on active run excluded

  const failed = projectionToShown({
    projection: {
      thread: { providerInstanceId: "claudeAgent" },
      runs: [
        {
          id: "run:2:ordinal:1",
          ordinal: 1,
          status: "failed",
          providerInstanceId: "claudeAgent",
          modelSelection: { model: "claude-sonnet-5-5" },
        },
      ],
      messages: [{ role: "assistant", runId: "run:2:ordinal:1", text: "You've hit your 5-hour limit", streaming: false }],
      runtimeRequests: [],
      turnItems: [
        {
          runId: "run:2:ordinal:1",
          type: "error",
          failure: { message: "Claude API rate limit reached.", resetAt: "2026-12-13T00:50:00.000Z" },
        },
      ],
    },
  });
  assert.ok(failed);
  assert.equal(failed.thread.status, "failed");
  assert.equal(failed.thread.activeRunId, null);
  assert.equal(failed.thread.latestRunId, "run:2:ordinal:1");
  assert.equal(failed.thread.providerInstanceId, "claudeAgent");
  assert.match(failed.runErrors?.["run:2:ordinal:1"] ?? "", /rate limit reached.*2026-12-13T00:50:00\.000Z/);
});

test("pollDelayMs ramps faster over HTTP than CLI fallback", () => {
  assert.equal(pollDelayMs(0, true), 250);
  assert.equal(pollDelayMs(15_000, true), 500);
  assert.equal(pollDelayMs(45_000, true), 1000);
  assert.equal(pollDelayMs(0, false), 1000);
  assert.equal(pollDelayMs(15_000, false), 2000);
  assert.equal(pollDelayMs(45_000, false), 3000);
});

test("createT3HttpClient caches bearer token and refreshes on 401", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lynbot-t3http-"));
  try {
    fs.mkdirSync(path.join(tmp, "userdata"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "userdata", "server-runtime.json"), JSON.stringify({ origin: "http://127.0.0.1:3773" }));
    const sessionFile = path.join(tmp, ".t3-session.json");

    let issues = 0;
    let fetches = 0;
    const client = createT3HttpClient({
      t3Home: tmp,
      sessionFile,
      issueToken: async () => {
        issues++;
        return {
          sessionId: `s-${issues}`,
          token: `tok-${issues}`,
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        };
      },
      fetchImpl: (async (_url, init) => {
        fetches++;
        const auth = (init?.headers as Record<string, string>)?.authorization;
        if (fetches === 1) return new Response("", { status: 401 });
        assert.equal(auth, "Bearer tok-2");
        return new Response(
          JSON.stringify({
            projection: {
              thread: { providerInstanceId: "antigravity", modelSelection: { model: "gemini-4-hydrogen-medium" } },
              runs: [{ id: "r:ordinal:1", ordinal: 1, status: "completed", providerInstanceId: "antigravity" }],
              messages: [{ role: "assistant", runId: "r:ordinal:1", text: "fast!", streaming: false }],
              runtimeRequests: [],
              turnItems: [],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });

    const shown = await client.getThread("mcp:abc");
    assert.equal(issues, 2);
    assert.equal(fetches, 2);
    assert.equal(shown?.messages[0]?.text, "fast!");

    // Subsequent call reuses cached tok-2 without re-issuing.
    const shown2 = await client.getThread("mcp:abc");
    assert.equal(issues, 2);
    assert.equal(shown2?.thread.status, "completed");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
