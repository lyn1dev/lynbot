// Run: npm test   (node --test, no extra deps)
import assert from "node:assert/strict";
import { test } from "node:test";
import { CONTEXT, classify, selectWindow, type PingInfo, type Tier } from "./context.ts";

const ping = (text: string, over: Partial<PingInfo> = {}): PingInfo => ({
  text,
  isDM: false,
  hasQuote: false,
  replyToBot: false,
  attachments: 0,
  mentionedUsers: 0,
  ...over,
});

const cases: [string, Partial<PingInfo>, Tier][] = [
  ["what's the population of france?", {}, "none"],
  ["make me a chart of bitcoin's price this year", {}, "none"],
  ["is this true?", { hasQuote: true }, "none"],
  ["", { hasQuote: true }, "small"],
  ["", {}, "medium"],
  ["", { attachments: 1 }, "none"],
  ["is that true?", {}, "small"],
  ["fr?", {}, "small"],
  ["is this real", {}, "small"],
  ["tell me about the history of rome, especially that era's politics", {}, "none"],
  ["lol he's wrong", {}, "small"],
  ["is @bob right", { mentionedUsers: 1 }, "small"],
  ["what did @bob say", { mentionedUsers: 1 }, "medium"],
  ["explain what they said above", {}, "medium"],
  ["who's right here?", {}, "large"],
  ["who's right", { hasQuote: true }, "large"],
  ["summarize the chat", {}, "large"],
  ["tldr", {}, "large"],
  ["what did i miss", {}, "large"],
  ["can you explain that more", { replyToBot: true }, "none"],
  ["", { replyToBot: true }, "none"],
  ["ok now summarize the chat", { replyToBot: true }, "large"],
  ["summarize the chat", { isDM: true }, "small"],
  ["what is this", { attachments: 1 }, "none"],
];

for (const [text, over, want] of cases)
  test(`classify ${JSON.stringify(text)} ${JSON.stringify(over)} -> ${want}`, () => {
    assert.equal(classify(ping(text, over)).tier, want);
  });

test("profiles only when asked about mentioned/quoted people", () => {
  assert.equal(classify(ping("how old is @bob's account", { mentionedUsers: 1 })).profiles, true);
  assert.equal(classify(ping("who is this", { hasQuote: true })).profiles, true);
  assert.equal(classify(ping("nice pfp")).profiles, false); // nobody to look up
  assert.equal(classify(ping("pfp?", { mentionedUsers: 1, isDM: true })).profiles, false);
});

const MIN = 60_000;
const msgs = (agesMin: number[]) => agesMin.map((a, i) => ({ id: String(i), at: 1e12 - a * MIN })); // newest first

test("stops at a conversation boundary (long silence)", () => {
  const w = selectWindow(msgs([1, 2, 3, 5, 60, 61]), 1e12, "medium");
  assert.deepEqual(w.kept.map((m) => m.id), ["3", "2", "1", "0"]);
  assert.match(w.stop, /55-min silence/);
});

test("keeps minKeep messages even across a gap, within max age", () => {
  // "is that true?" 20 minutes after a quiet channel still sees the last message...
  assert.equal(selectWindow(msgs([20]), 1e12, "small").kept.length, 1);
  // ...and once minKeep (2) is reached, an 18-min gap (> 15) ends the window.
  assert.equal(selectWindow(msgs([1, 2, 20]), 1e12, "small").kept.length, 2);
});

test("respects max age and message cap", () => {
  assert.equal(selectWindow(msgs([40, 41]), 1e12, "small").kept.length, 0);
  const many = msgs(Array.from({ length: 100 }, (_, i) => i * 0.5));
  assert.equal(selectWindow(many, 1e12, "large").kept.length, CONTEXT.tiers.large.maxMessages);
  assert.equal(selectWindow(many, 1e12, "none").kept.length, 0);
});

test("oldest first", () => {
  const w = selectWindow(msgs([1, 2, 3]), 1e12, "small");
  assert.ok(w.kept[0].at <= w.kept.at(-1)!.at);
});
