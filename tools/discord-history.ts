// Read-only: print messages from a Discord channel, oldest first.
// Usage: node tools/discord-history.ts <channelId> [options]
//   --minutes N         only messages from the last N minutes
//   --limit N           max messages (default 50, max 500)
//   --before <msgId>    messages before this one
//   --around <msgId>    messages around this one (up to --limit, max 100)
//   --download          save image/file attachments and embed images to .discord-inbox/ and print their paths
import { api, args, download } from "./discord-api.ts";

const { opt, flag, positional } = args();
const channelId = positional.find((a) => /^\d{15,25}$/.test(a));
if (!channelId) {
  console.error("Usage: node tools/discord-history.ts <channelId> [--minutes N] [--limit N] [--before id] [--around id] [--download]");
  process.exit(2);
}
const minutes = opt("minutes") ? Number(opt("minutes")) : undefined;
const limit = Math.min(Number(opt("limit") ?? 50), 500);
const cutoff = minutes ? Date.now() - minutes * 60_000 : 0;
const wantDownload = flag("download");

type User = { id: string; username: string; global_name?: string | null; bot?: boolean };
type Msg = {
  id: string;
  content: string;
  timestamp: string;
  author: User;
  mentions: User[];
  attachments: { filename: string; url: string; content_type?: string; size: number }[];
  embeds: { title?: string; description?: string; url?: string; image?: { url: string }; thumbnail?: { url: string } }[];
  sticker_items?: { name: string }[];
  referenced_message?: Msg | null;
};

const name = (u: User) => u.global_name || u.username;
const text = (m: Msg) =>
  m.content.replace(/<@!?(\d+)>/g, (s, id) => {
    const u = m.mentions.find((x) => x.id === id);
    return u ? `@${name(u)}` : s;
  });

let out: Msg[] = [];
const around = opt("around");
if (around) {
  out = (await api<Msg[]>(`/channels/${channelId}/messages`, { around, limit: String(Math.min(limit, 100)) })) ?? [];
} else {
  let before = opt("before");
  outer: while (out.length < limit) {
    const batch = await api<Msg[]>(`/channels/${channelId}/messages`, { limit: "100", before });
    if (!batch?.length) break;
    for (const m of batch) {
      if (Date.parse(m.timestamp) < cutoff || out.length >= limit) break outer;
      out.push(m);
    }
    before = batch.at(-1)!.id;
  }
}
out.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

async function file(url: string, folder: string, label: string, filename?: string) {
  if (!wantDownload) return `    [${label}] ${filename ?? ""} ${url}`.replace(/\s+/g, " ").replace(/^ /, "    ");
  try {
    return `    [${label}] saved: ${await download(url, folder, filename)}`;
  } catch (e) {
    return `    [${label}] ${filename ?? url} (download failed: ${(e as Error).message})`;
  }
}

for (const m of out) {
  const t = new Date(m.timestamp).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const reply = m.referenced_message ? ` (replying to ${name(m.referenced_message.author)}: "${text(m.referenced_message).slice(0, 80)}")` : "";
  const lines = [`[${t}] ${name(m.author)} (@${m.author.username}, id ${m.author.id}${m.author.bot ? ", bot" : ""}) msg ${m.id}${reply}: ${text(m)}`];
  for (const a of m.attachments) lines.push(await file(a.url, m.id, a.content_type?.startsWith("image/") ? "image" : "file", a.filename));
  for (const s of m.sticker_items ?? []) lines.push(`    [sticker] ${s.name}`);
  for (const e of m.embeds) {
    const bits = [e.title, e.description, e.url].filter(Boolean).join(" | ").replace(/\s*\n\s*/g, " ");
    if (bits) lines.push(`    [embed] ${bits}`);
    const img = e.image?.url ?? e.thumbnail?.url;
    if (img) lines.push(await file(img, m.id, "embed image"));
  }
  console.log(lines.join("\n"));
}
if (!out.length) console.log("(no messages in that range)");
