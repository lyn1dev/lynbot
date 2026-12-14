import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_PIN_MS, clearPin, parseDuration, parseSwitchCommand, readPin, resolveModel, writePin } from "./model-pin.ts";

test("resolveModel maps aliases, default names, and raw provider/model", () => {
  assert.equal(resolveModel("hydrogen")?.model, "gemini-4-hydrogen-medium");
  assert.equal(resolveModel("Gemini Hydrogen (medium) through antigravity")?.provider, "antigravity");
  assert.equal(resolveModel("hydrogen high")?.model, "gemini-4-hydrogen-high");
  assert.equal(resolveModel("opus")?.model, "claude-opus-5-5");
  assert.equal(resolveModel("claude"), null);
  assert.equal(resolveModel("sonnet"), null);
  assert.deepEqual(resolveModel("antigravity/gemini-4-neon-low"), { provider: "antigravity", model: "gemini-4-neon-low", label: "gemini-4-neon-low" });
  assert.equal(resolveModel("gpt-9"), undefined);
});

test("parseSwitchCommand handles !model and natural imperatives only", () => {
  assert.deepEqual(parseSwitchCommand("!model"), { kind: "status" });
  assert.deepEqual(parseSwitchCommand("!model claude"), { kind: "clear" });
  assert.deepEqual(parseSwitchCommand("!model off"), { kind: "clear" });
  const s = parseSwitchCommand("!model hydrogen 6h");
  assert.ok(s?.kind === "set" && s.target.model === "gemini-4-hydrogen-medium" && s.durationMs === 6 * 3_600_000);
  const nl = parseSwitchCommand("switch yourself to hydrogen through antigravity");
  assert.ok(nl?.kind === "set" && nl.target.provider === "antigravity" && nl.durationMs === DEFAULT_PIN_MS);
  const opus = parseSwitchCommand("please use opus for 2 hours.");
  assert.ok(opus?.kind === "set" && opus.target.model === "claude-opus-5-5" && opus.durationMs === 2 * 3_600_000);
  assert.deepEqual(parseSwitchCommand("back to claude"), { kind: "clear" });
  assert.deepEqual(parseSwitchCommand("switch to sonnet"), { kind: "clear" });
  assert.deepEqual(parseSwitchCommand("!model gpt-9"), { kind: "unknown", name: "gpt-9" });
  assert.equal(parseSwitchCommand("should I use opus for coding?"), null);
  assert.equal(parseSwitchCommand("use the force"), null);
  assert.equal(parseSwitchCommand("is hydrogen better than opus"), null);
});

test("parseDuration", () => {
  assert.equal(parseDuration("90m"), 90 * 60_000);
  assert.equal(parseDuration("1 day"), 86_400_000);
  assert.equal(parseDuration("soon"), null);
});

test("pin file round-trip and expiry", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pin-")), "pin.json");
  const now = 1_000_000;
  writePin({ provider: "antigravity", model: "gemini-4-hydrogen-medium", label: "H" }, 3_600_000, file, now);
  assert.equal(readPin(file, now + 1000)?.model, "gemini-4-hydrogen-medium");
  assert.equal(readPin(file, now + 3_600_000), null); // expired
  assert.ok(clearPin(file));
  assert.equal(readPin(file, now), null);
});
