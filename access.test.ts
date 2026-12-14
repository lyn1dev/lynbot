// Run: npm test   (node --test, no extra deps)
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  GUEST_TOOLS,
  OWNER_ID,
  Whitelist,
  guestClaudeArgs,
  guestEnv,
  parseWhitelistCommand,
  runWhitelistCommand,
  stripUploads,
  tierOf,
} from "./access.ts";

const BOT = "999999999999999999";
const GUEST = "111111111111111111";
const OTHER = "222222222222222222";
const owners = new Set([OWNER_ID]);
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wl-test-")), "whitelist.json");

test("owner id is the expected one", () => assert.equal(OWNER_ID, "000000000000000000"));

test("tiers: owner beats whitelist, guests are separate, everyone else is none", () => {
  const wl = { has: (id: string) => id === GUEST || id === OWNER_ID };
  assert.equal(tierOf(OWNER_ID, new Set(), wl), "owner");
  assert.equal(tierOf(OTHER, new Set([OTHER]), wl), "owner");
  assert.equal(tierOf(GUEST, owners, wl), "guest");
  assert.equal(tierOf(OTHER, owners, wl), "none");
});

test("whitelist persists, never stores the owner, rejects junk ids", () => {
  const file = tmpFile();
  const wl = new Whitelist(file);
  assert.equal(wl.add(GUEST), true);
  assert.equal(wl.add(OWNER_ID), false);
  assert.equal(wl.add("not-an-id"), false);
  assert.deepEqual(new Whitelist(file).list(), [GUEST]);
  // A hand-edited file containing the owner is ignored on load.
  fs.writeFileSync(file, JSON.stringify({ users: [OWNER_ID, GUEST, "x"] }));
  assert.deepEqual(new Whitelist(file).list(), [GUEST]);
  assert.equal(wl.remove(GUEST), true);
  assert.deepEqual(new Whitelist(file).list(), []);
});

test("parses commands from raw content, ignoring the bot's own mention", () => {
  assert.deepEqual(parseWhitelistCommand(`<@${BOT}> !whitelist add <@${GUEST}>`, BOT), { action: "add", ids: [GUEST] });
  assert.deepEqual(parseWhitelistCommand(`!wl rm ${GUEST} <@!${OTHER}>`, BOT), { action: "remove", ids: [GUEST, OTHER] });
  assert.deepEqual(parseWhitelistCommand("!whitelist list", BOT), { action: "list", ids: [] });
  assert.deepEqual(parseWhitelistCommand(`!whitelist add <@${BOT}>`, BOT), { action: "add", ids: [] });
  assert.equal(parseWhitelistCommand("please !whitelist add me", BOT), null);
  assert.equal(parseWhitelistCommand("what is a whitelist", BOT), null);
});

test("only the owner id can change the list; owner can't be demoted", () => {
  const wl = new Whitelist(tmpFile());
  const add = parseWhitelistCommand(`!whitelist add <@${GUEST}>`, BOT)!;
  assert.equal(runWhitelistCommand(GUEST, add, wl, owners), null);
  assert.equal(runWhitelistCommand(OTHER, add, wl, new Set([OWNER_ID, OTHER])), null); // other full-access users too
  assert.equal(wl.has(GUEST), false);
  assert.match(runWhitelistCommand(OWNER_ID, add, wl, owners)!, /Added/);
  assert.equal(wl.has(GUEST), true);
  assert.equal(runWhitelistCommand(GUEST, parseWhitelistCommand(`!wl remove ${GUEST}`, BOT)!, wl, owners), null);
  assert.equal(wl.has(GUEST), true);
  const self = runWhitelistCommand(OWNER_ID, parseWhitelistCommand(`!wl add ${OWNER_ID}`, BOT)!, wl, owners)!;
  assert.match(self, /owner/);
  assert.equal(wl.has(OWNER_ID), false);
  assert.equal(tierOf(OWNER_ID, owners, wl), "owner");
});

test("guest claude args: web tools only, everything else denied, no MCP/skills/settings", () => {
  const args = guestClaudeArgs();
  const val = (flag: string) => args[args.indexOf(flag) + 1];
  assert.deepEqual(val("--tools").split(","), [...GUEST_TOOLS]);
  assert.deepEqual(val("--allowedTools").split(","), [...GUEST_TOOLS]);
  assert.equal(val("--permission-mode"), "dontAsk");
  assert.equal(val("--setting-sources"), "");
  for (const f of ["-p", "--strict-mcp-config", "--disable-slash-commands"]) assert.ok(args.includes(f), f);
  const denied = val("--disallowedTools").split(",");
  for (const t of ["Bash", "PowerShell", "Read", "Write", "Edit", "Agent", "Skill", "mcp__*"]) assert.ok(denied.includes(t), t);
  assert.ok(!args.includes("--dangerously-skip-permissions") && !args.includes("bypassPermissions"));
  assert.deepEqual(guestClaudeArgs("abc").slice(-2), ["--resume", "abc"]);
});

test("guest env drops the bot token and private settings", () => {
  const env = guestEnv({ PATH: "x", DISCORD_TOKEN: "t", PRIVATE_TERMS: "a", OWNER_CITY: "c", ALLOWED_USER_IDS: "1", CLAUDECODE: "1" });
  assert.deepEqual(env, { PATH: "x" });
});

test("guest replies can't attach files", () => {
  const r = stripUploads("hi\n[[attach: C:/secret.png]]\n[[SPOILER: x]]\nbye");
  assert.equal(r.dropped, 2);
  assert.equal(r.text, "hi\n\nbye");
});
