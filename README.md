<img src="assets/icon.svg" width="64" height="64" alt="">

# assistant (lynbot)

A Discord bot that runs T3 Code on this PC. Ping it from Discord and a Claude agent (Sonnet 5.5, medium effort) does the work here, with this folder as its home.

## Use it
- `@lynbot <anything>` in a server channel Ã¢â€ â€™ new conversation; the bot replies inline.
- Reply to someone's message with `@lynbot is this true?` Ã¢â€ â€™ the quoted message (and its attachments) is sent as context.
- Reply to one of lynbot's messages Ã¢â€ â€™ continues that conversation.
- DMs: just talk; `!new` starts fresh. `!help` lists this.
- Attachments are saved to `.discord-inbox/`. The agent can send files back with `[[attach: <path>]]`.
- Before each run the bot decides how much recent chat the ping needs (`context.ts`: none / small / medium / large, cut at long silences) and prefetches it into the prompt as data. Tune the caps in `CONTEXT` at the top of that file; `npm test` checks the classifier.
- The agent can read channel history and download images (`tools/discord-history.ts`), and look up user and server profiles (`tools/discord-user.ts`). Both are read-only.
- It can make things: markups on images (`tools/annotate.py`), charts, diagrams and cards from HTML (`tools/render.ts`), and screenshots or the wallpaper (`tools/screenshot.ps1`). It uploads files with `[[attach: path]]` or `[[spoiler: path]]`.
- **Privacy:** every server channel is public unless listed in `PRIVATE_GUILD_IDS` / `PRIVATE_CHANNEL_IDS` in `.env`. In public, replies are filtered (`privacy.ts`) for your username, paths, IPs, Wi-Fi name and `PRIVATE_TERMS`. Files are held until you react ✅, with a preview sent to your DMs. The agent's privacy rules are in `CLAUDE.md`.
- Persona and rules live in `CLAUDE.md`: answer first, verdicts for fact-checks, no chatbot filler.

Only the Discord application's owner can use it (override with `ALLOWED_USER_IDS=id1,id2` in `.env`). Each conversation is a normal T3 thread in this project, visible in the app.

**Guests:** the owner (id in `access.ts`) can run `!whitelist add|remove|list @user` (or `!wl`). Whitelisted guests never reach T3: their pings run in a separate `claude -p` in a temp sandbox with only WebSearch/WebFetch (everything else unavailable and denied, no MCP, skills or settings, no bot token in env). Replies are always scrubbed as PUBLIC and can't attach files. The list lives in `.whitelist.json` (gitignored); owners can never be added to or removed from it.

## How it works
`bot.ts` (discord.js) runs `t3 thread start|send - --json` and polls `t3 thread show`, passing your message on stdin. It spawns the T3 desktop app's bundled CLI directly, never through a shell. The default model comes from this project's setting in T3 (Claude Sonnet 5.5); when Claude hits a usage/rate limit, `fallback.ts` automatically retries on Antigravity `gemini-4-hydrogen-medium` (with `CLAUDE.md` instructions and conversation handoff) until Claude's reset window passes. The owner can also pin another model on demand with `!model <name> [12h]` (or by saying `switch to hydrogen` / `use opus`; `!model claude` reverts). The pin lives in `.model-pin.json` (also settable via `node tools/model.ts`), is re-read on every message, auto-expires after 24h by default, and stale standby threads for the old model are dropped on switch, so no restart is needed.

## Run
- Needs T3 Code running (desktop app open, or `t3 up` for the background service).
- `.env` holds `DISCORD_TOKEN` (gitignored).
- `install-autostart.ps1` registers a hidden logon task (`lynbot`) that restarts the bot if it crashes. `uninstall-autostart.ps1` removes it. Logs: `bot.log`.
- **Restart-safe:** runs are tracked in `.bot-state.json`. After a restart the bot finishes in-progress replies and answers pings it missed in the last 10 minutes. `tools/restart-bot.ps1` typechecks, then restarts (lynbot uses it to reload after editing itself).
- Manual: `npm start`. Typecheck: `npm run check`.

> Public copy with private details redacted. Set `OWNER_ID` in `access.ts` to your own Discord user id before running.
