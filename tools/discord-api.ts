// Shared helpers for the read-only Discord tools. Uses the bot token from .env.
import fs from "node:fs";
import path from "node:path";

export const ROOT = path.resolve(import.meta.dirname, "..");
export const INBOX = path.join(ROOT, ".discord-inbox");
if (fs.existsSync(path.join(ROOT, ".env"))) process.loadEnvFile(path.join(ROOT, ".env"));
const TOKEN = process.env.DISCORD_TOKEN;

export function args() {
  const argv = process.argv.slice(2);
  const opt = (name: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const flag = (name: string) => argv.includes(`--${name}`);
  const positional = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && argv[i - 1].startsWith("--") && !["download"].includes(argv[i - 1].slice(2))));
  return { argv, opt, flag, positional };
}

/** GET a Discord API path. Returns null on 404/403 instead of throwing. */
export async function api<T>(route: string, params: Record<string, string | undefined> = {}): Promise<T | null> {
  if (!TOKEN) throw new Error("DISCORD_TOKEN missing from .env");
  const url = new URL(`https://discord.com/api/v10${route}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  for (;;) {
    const res = await fetch(url, { headers: { Authorization: `Bot ${TOKEN}` } });
    if (res.status === 429) {
      const wait = Number((await res.json()).retry_after ?? 1);
      await new Promise((r) => setTimeout(r, wait * 1000));
      continue;
    }
    if (res.status === 404 || res.status === 403) return null;
    if (!res.ok) throw new Error(`Discord API ${res.status} ${route}: ${await res.text()}`);
    return res.json() as Promise<T>;
  }
}

/** DELETE a Discord API path. Retries on 429; returns the final status and the parsed error body (if any) instead of throwing on 4xx/5xx. */
export async function del(route: string): Promise<{ status: number; message?: string; code?: number }> {
  if (!TOKEN) throw new Error("DISCORD_TOKEN missing from .env");
  for (;;) {
    const res = await fetch(`https://discord.com/api/v10${route}`, { method: "DELETE", headers: { Authorization: `Bot ${TOKEN}` } });
    const raw = res.status === 204 ? "" : await res.text();
    let body: { retry_after?: number; message?: string; code?: number } = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = { message: raw.slice(0, 200) };
    }
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, Number(body.retry_after ?? 1) * 1000));
      continue;
    }
    return { status: res.status, message: body.message, code: body.code };
  }
}

/** Download a URL into .discord-inbox/<folder>/ and return the local path. */
export async function download(url: string, folder: string, filename?: string): Promise<string> {
  const dir = path.join(INBOX, folder);
  fs.mkdirSync(dir, { recursive: true });
  const base = filename ?? (path.basename(new URL(url).pathname) || "file");
  const file = path.join(dir, base.replace(/[^\w.\- ]/g, "_"));
  if (!fs.existsSync(file)) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`download failed (${res.status})`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 25 * 1024 * 1024) throw new Error("over 25 MB");
    fs.writeFileSync(file, buf);
  }
  return file;
}

/** Account creation time is encoded in every Discord snowflake id. */
export const snowflakeDate = (id: string) => new Date(Number((BigInt(id) >> 22n) + 1420070400000n));

export const fmtDate = (d: Date | string) =>
  new Date(d).toLocaleString([], { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
