// DESTRUCTIVE and irreversible: delete messages from a Discord channel (needs Manage Messages for other people's messages).
// Usage: node tools/discord-delete.ts <channelId> <messageId> [<messageId>...]
// Exit codes: 0 all deleted, 1 at least one deletion failed, 2 bad usage.
import { args, del } from "./discord-api.ts";

const SNOWFLAKE = /^\d{15,25}$/;
const { positional } = args();
const [channelId, ...messageIds] = positional;
if (!channelId || !messageIds.length || ![channelId, ...messageIds].every((id) => SNOWFLAKE.test(id))) {
  console.error("Usage: node tools/discord-delete.ts <channelId> <messageId> [<messageId>...]  (all ids are numeric Discord snowflakes)");
  process.exit(2);
}

function describe(status: number, message?: string, code?: number): string {
  if (status === 403) return `403 Missing Permissions (bot needs Manage Messages / access to the channel)${message ? `: ${message}` : ""}`;
  if (status === 404) return `404 ${code === 10003 ? "Unknown Channel" : code === 10008 ? "Unknown Message (already deleted?)" : "Not Found"}${message ? `: ${message}` : ""}`;
  return `${status}${message ? ` ${message}` : ""}`;
}

let failed = 0;
for (const id of new Set(messageIds)) {
  try {
    const { status, message, code } = await del(`/channels/${channelId}/messages/${id}`);
    if (status === 204 || status === 200) console.log(`deleted ${id}`);
    else {
      failed++;
      console.error(`FAILED ${id}: ${describe(status, message, code)}`);
    }
  } catch (e) {
    failed++;
    console.error(`FAILED ${id}: ${(e as Error).message}`);
  }
}
if (failed) {
  console.error(`${failed} of ${new Set(messageIds).size} deletion(s) failed`);
  process.exit(1);
}
