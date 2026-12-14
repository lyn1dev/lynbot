// Run: npm test   (node --test, no extra deps)
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_COOLDOWN_MS,
  STANDBY_WARMUP_MARKER,
  buildHandoffBlock,
  buildWarmupPrompt,
  claudeCooldownUntil,
  extractPriorMessages,
  isClaudeUsageLimit,
  isStandaloneUsageLimitReply,
  parseResetAt,
  wrapFallbackPrompt,
  wrapHandoffPrompt,
} from "./fallback.ts";

test("detects Claude usage/rate-limit messages", () => {
  assert.equal(isClaudeUsageLimit("You've hit your 5-hour limit · resets 1:50am (Europe/Paris)"), true);
  assert.equal(isClaudeUsageLimit("You've hit your weekly limit · resets Dec 15, 2pm (Europe/Paris)"), true);
  assert.equal(isClaudeUsageLimit("Claude API rate limit reached. Try again later."), true);
  assert.equal(isClaudeUsageLimit("Usage limit reached"), true);
  assert.equal(isClaudeUsageLimit("You are out of extra usage for this billing period."), true);
  assert.equal(isClaudeUsageLimit("Your credit balance is too low to access the Anthropic API."), true);
  assert.equal(isClaudeUsageLimit("rate_limit_error"), true);
  assert.equal(isClaudeUsageLimit("Run ended (failed) without a reply."), false);
  assert.equal(isClaudeUsageLimit("T3 stopped answering."), false);
  assert.equal(isClaudeUsageLimit(""), false);
});

test("standalone usage-limit reply check avoids false positives on normal answers", () => {
  assert.equal(isStandaloneUsageLimitReply("You've hit your 5-hour limit · resets 1:50am (Europe/Paris)"), true);
  assert.equal(isStandaloneUsageLimitReply("Claude API rate limit reached. Try again later."), true);
  assert.equal(
    isStandaloneUsageLimitReply("Sure! When you see 'You've hit your 5-hour limit', it means Claude's rolling window is full."),
    false,
  );
});

test("parses Europe/Paris reset time across midnight accurately", () => {
  // 2026-12-12 22:57:38 Europe/Paris (UTC+1) -> 2026-12-12T21:57:38Z
  const now = Date.parse("2026-12-12T21:57:38Z");
  const parsed = parseResetAt("You've hit your 5-hour limit · resets 1:50am (Europe/Paris)", now);
  // 2026-12-13 01:50:00 Europe/Paris = 2026-12-13T00:50:00Z, plus 60s buffer = 00:51:00Z
  assert.equal(parsed, Date.parse("2026-12-13T00:51:00Z"));
});

test("parses same-day reset time and 12am/12pm", () => {
  const now = Date.parse("2026-12-12T10:00:00Z");
  assert.equal(parseResetAt("You've hit your limit · resets 12pm (UTC)", now), Date.parse("2026-12-12T12:01:00Z"));
  assert.equal(parseResetAt("You've hit your limit · resets 12am (UTC)", now), Date.parse("2026-12-13T00:01:00Z"));
  assert.equal(parseResetAt("resets 14:30 (UTC)", now), Date.parse("2026-12-12T14:31:00Z"));
});

test("parses explicit date reset times and relative durations", () => {
  const now = Date.parse("2026-12-12T21:57:38Z");
  assert.equal(
    parseResetAt("You've hit your weekly limit · resets Dec 15, 2pm (Europe/Paris)", now),
    Date.parse("2026-12-15T13:01:00Z"),
  );
  assert.equal(
    parseResetAt("This turn is paused until the 5-hour limit resets in 2h 53m.", now),
    now + (2 * 60 + 53) * 60 * 1000 + 60 * 1000,
  );
});

test("falls back to default cooldown when no reset time is present", () => {
  const now = Date.parse("2026-12-12T21:57:38Z");
  assert.equal(parseResetAt("Claude API rate limit reached. Try again later.", now), null);
  assert.equal(claudeCooldownUntil("Claude API rate limit reached. Try again later.", now), now + DEFAULT_COOLDOWN_MS);
});

test("extracts clean prior messages and strips instructions/handoff blocks and failed run", () => {
  const prior = extractPriorMessages(
    [
      {
        role: "user",
        runId: "run:1",
        text: "<lynbot_instructions>\nsecret rules\n</lynbot_instructions>\n\n[Discord] owner: hi",
      },
      { role: "assistant", runId: "run:1", text: "hey" },
      { role: "user", runId: "run:2", text: "what's 2+2?" },
      { role: "assistant", runId: "run:2", text: "You've hit your 5-hour limit · resets 1:50am (Europe/Paris)" },
    ],
    "run:2",
  );
  assert.deepEqual(prior, [
    { role: "user", text: "[Discord] owner: hi" },
    { role: "assistant", text: "hey" },
  ]);
  const block = buildHandoffBlock(prior);
  assert.match(block, /Previous conversation/);
  assert.match(block, /\[user\]\n\[Discord\] owner: hi/);
  assert.match(block, /\[lynbot\]\nhey/);
});

test("wraps fallback prompt with CLAUDE.md instructions and optional handoff", () => {
  const wrapped = wrapFallbackPrompt("ping", "# lynbot\nbe short", [{ role: "user", text: "old" }]);
  assert.match(wrapped, /<lynbot_instructions>/);
  assert.match(wrapped, /# lynbot\nbe short/);
  assert.match(wrapped, /Gemini Hydrogen \(medium\)/);
  assert.match(wrapped, /Previous conversation/);
  assert.ok(wrapped.endsWith("ping"));

  const backToClaude = wrapHandoffPrompt("next", [{ role: "assistant", text: "prev reply" }]);
  assert.ok(!backToClaude.includes("<lynbot_instructions>"));
  assert.match(backToClaude, /prev reply/);
  assert.ok(backToClaude.endsWith("next"));
});

test("buildWarmupPrompt includes marker and extractPriorMessages strips standby warm-up turns", () => {
  const fbWarm = buildWarmupPrompt("fallback", "# lynbot\nbe short");
  assert.ok(fbWarm.includes("<lynbot_instructions>"));
  assert.ok(fbWarm.includes(STANDBY_WARMUP_MARKER));

  const defWarm = buildWarmupPrompt("default");
  assert.ok(!defWarm.includes("<lynbot_instructions>"));
  assert.ok(defWarm.includes(STANDBY_WARMUP_MARKER));

  const prior = extractPriorMessages([
    { role: "user", runId: "run:1", text: fbWarm },
    { role: "assistant", runId: "run:1", text: "ready" },
    { role: "user", runId: "run:2", text: "real question" },
    { role: "assistant", runId: "run:2", text: "real answer" },
  ]);
  assert.deepEqual(prior, [
    { role: "user", text: "real question" },
    { role: "assistant", text: "real answer" },
  ]);
});
