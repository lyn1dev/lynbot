// Read-only: show a Discord user's profile, and their server profile if a guild is given.
// Usage: node tools/discord-user.ts <userId | username> [--guild <guildId>] [--download]
//   A username (not an id) needs --guild; it searches that server's members.
//   --download  save avatar/banner images to .discord-inbox/ so you can look at them
import { api, args, download, fmtDate, snowflakeDate } from "./discord-api.ts";

const { opt, flag, positional } = args();
const who = positional[0]?.replace(/^@/, "").replace(/^<@!?(\d+)>$/, "$1");
const guildId = opt("guild");
if (!who) {
  console.error("Usage: node tools/discord-user.ts <userId | username> [--guild <guildId>] [--download]");
  process.exit(2);
}

type User = {
  id: string; username: string; global_name?: string | null; bot?: boolean;
  avatar?: string | null; banner?: string | null; accent_color?: number | null; public_flags?: number;
  avatar_decoration_data?: unknown; clan?: { tag?: string } | null; primary_guild?: { tag?: string } | null;
};
type Member = { user: User; nick?: string | null; avatar?: string | null; roles: string[]; joined_at: string; premium_since?: string | null; communication_disabled_until?: string | null; pending?: boolean };
type Role = { id: string; name: string; position: number; color: number };

let userId = /^\d{15,25}$/.test(who) ? who : null;
if (!userId) {
  if (!guildId) {
    console.error("Looking up by username needs --guild <guildId> (it's in the [Discord] header).");
    process.exit(2);
  }
  const found = (await api<Member[]>(`/guilds/${guildId}/members/search`, { query: who, limit: "5" })) ?? [];
  if (!found.length) {
    console.log(`No member matching "${who}" in that server.`);
    process.exit(1);
  }
  if (found.length > 1) console.log(`Matches: ${found.map((m) => `${m.nick ?? m.user.global_name ?? m.user.username} (@${m.user.username}, ${m.user.id})`).join("; ")}\nShowing the first.\n`);
  userId = found[0].user.id;
}

const user = await api<User>(`/users/${userId}`);
if (!user) {
  console.log(`No user with id ${userId}.`);
  process.exit(1);
}

const BADGES: Record<number, string> = {
  0: "Discord Staff", 1: "Partner", 2: "HypeSquad Events", 3: "Bug Hunter", 6: "HypeSquad Bravery", 7: "HypeSquad Brilliance",
  8: "HypeSquad Balance", 9: "Early Supporter", 14: "Bug Hunter Gold", 16: "Verified Bot", 17: "Early Verified Bot Developer",
  18: "Moderator Programs Alumni", 22: "Active Developer",
};
const badges = Object.entries(BADGES).filter(([bit]) => ((user.public_flags ?? 0) >> Number(bit)) & 1).map(([, n]) => n);
const cdn = (kind: string, id: string, hash: string) => `https://cdn.discordapp.com/${kind}/${id}/${hash}.${hash.startsWith("a_") ? "gif" : "png"}?size=1024`;
const wantDownload = flag("download");
const img = async (label: string, url: string, name: string) => {
  if (!wantDownload) return `${label}: ${url}`;
  try {
    return `${label}: saved ${await download(url, `user-${user.id}`, name)}`;
  } catch (e) {
    return `${label}: ${url} (download failed: ${(e as Error).message})`;
  }
};

const lines = [
  `Display name: ${user.global_name ?? "(none)"}`,
  `Username: @${user.username}${user.bot ? " (bot)" : ""}`,
  `User id: ${user.id}`,
  `Account created: ${fmtDate(snowflakeDate(user.id))}`,
  `Badges: ${badges.join(", ") || "none visible"}`,
];
const tag = user.primary_guild?.tag ?? user.clan?.tag;
if (tag) lines.push(`Server tag: ${tag}`);
if (user.accent_color != null) lines.push(`Profile color: #${user.accent_color.toString(16).padStart(6, "0")}`);
lines.push(user.avatar ? await img("Avatar", cdn("avatars", user.id, user.avatar), `avatar.${user.avatar.startsWith("a_") ? "gif" : "png"}`) : "Avatar: default");
if (user.banner) lines.push(await img("Banner", cdn("banners", user.id, user.banner), `banner.${user.banner.startsWith("a_") ? "gif" : "png"}`));

if (guildId) {
  const member = await api<Member>(`/guilds/${guildId}/members/${user.id}`);
  if (!member) lines.push("", "Not a member of that server.");
  else {
    const roles = (await api<Role[]>(`/guilds/${guildId}/roles`)) ?? [];
    const theirs = roles.filter((r) => member.roles.includes(r.id)).sort((a, b) => b.position - a.position);
    lines.push(
      "",
      "Server profile:",
      `Nickname: ${member.nick ?? "(none)"}`,
      `Joined server: ${fmtDate(member.joined_at)}`,
      `Roles: ${theirs.map((r) => r.name).join(", ") || "none"}`,
    );
    if (member.premium_since) lines.push(`Boosting since: ${fmtDate(member.premium_since)}`);
    if (member.communication_disabled_until && Date.parse(member.communication_disabled_until) > Date.now())
      lines.push(`Timed out until: ${fmtDate(member.communication_disabled_until)}`);
    if (member.avatar) lines.push(await img("Server avatar", `https://cdn.discordapp.com/guilds/${guildId}/users/${user.id}/avatars/${member.avatar}.png?size=1024`, "server-avatar.png"));
  }
}
lines.push("", "(Bots can't see About Me/bio, pronouns, connections, or activity status.)");
console.log(lines.join("\n"));
