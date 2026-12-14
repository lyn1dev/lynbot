// Anti-doxx filter: scrubs the owner's identifying details from anything posted in public channels.
// It's a hard backstop under the prompt rules in CLAUDE.md, not a replacement for them.
import { execFileSync } from "node:child_process";
import os from "node:os";
import { ownerLocation } from "./tools/geo.ts";

type Rule = { label: string; re: RegExp; replacement: string };

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const list = (v?: string) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

// Matches the term only as a whole token, not inside a longer word or number.
const whole = (term: string, flags = "gi") => new RegExp(`(?<![\\w.@-])${esc(term)}(?![\\w@-]|\\.\\w)`, flags);

const PRIVATE_IP = [
  /(?<![\d.])192\.168\.\d{1,3}\.\d{1,3}(?![\d])/g,
  /(?<![\d.])10\.\d{1,3}\.\d{1,3}\.\d{1,3}(?![\d])/g,
  /(?<![\d.])172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}(?![\d])/g,
  /(?<![\d.])100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}(?![\d])/g, // CGNAT / Tailscale
];
const MAC = /\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/gi;

function run(cmd: string, args: string[]): string {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", windowsHide: true, timeout: 5000 });
  } catch {
    return "";
  }
}

async function publicIps(): Promise<string[]> {
  const get = async (url: string) => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      return res.ok ? (await res.text()).trim() : "";
    } catch {
      return "";
    }
  };
  return (await Promise.all([get("https://api.ipify.org"), get("https://api64.ipify.org")])).filter(Boolean);
}

export class Redactor {
  private rules: Rule[] = [];
  private secrets: RegExp[] = [];

  constructor(alwaysSecret: string[]) {
    this.secrets = alwaysSecret.filter((s) => s.length >= 8).map((s) => new RegExp(esc(s), "g"));
  }

  /** Collect what identifies this PC/person. Call at startup and periodically (IPs change). */
  async refresh(extraTerms: string[] = []) {
    const rules: Rule[] = [];
    const home = os.homedir();
    const user = os.userInfo().username;
    // Home folder paths first, in every slash style, so "C:\Users\<name>\x" becomes "~\x".
    for (const form of new Set([home, home.replace(/\\/g, "/"), home.replace(/\\/g, "\\\\"), `/c/Users/${user}`]))
      rules.push({ label: "home path", re: new RegExp(esc(form), "gi"), replacement: "~" });

    const terms: { label: string; value: string; exactCase?: boolean }[] = [];
    if (user.length >= 3) terms.push({ label: "username", value: user });
    const host = os.hostname();
    if (host.length >= 4) terms.push({ label: "PC name", value: host });
    for (const key of ["user.email", "user.name"])
      for (const v of run("git", ["config", "--global", "--get-all", key]).split(/\r?\n/))
        if (v.trim().length >= 4) terms.push({ label: `git ${key}`, value: v.trim() });
    const ssid = run("netsh", ["wlan", "show", "interfaces"]).match(/^\s*SSID\s*:\s*(.+)$/m)?.[1]?.trim();
    if (ssid && ssid.length >= 3) terms.push({ label: "Wi-Fi name", value: ssid });
    for (const addrs of Object.values(os.networkInterfaces()))
      for (const a of addrs ?? [])
        if (!a.internal) {
          terms.push({ label: "IP address", value: a.address.split("%")[0] });
          if (a.mac && a.mac !== "00:00:00:00:00:00") terms.push({ label: "MAC address", value: a.mac });
        }
    for (const ip of await publicIps()) terms.push({ label: "public IP", value: ip });
    for (const t of extraTerms) if (t.length >= 2) terms.push({ label: "private term", value: t });
    // City and postcode are private; state/region and country are fine to share. City names can be
    // ordinary words ("Reading", "Mobile"), so they only match when capitalized as a name.
    const loc = await ownerLocation().catch(() => null);
    const region = loc?.region?.toLowerCase();
    for (const city of new Set([loc?.city, process.env.OWNER_CITY].filter((c): c is string => !!c && c.length >= 3)))
      if (city.toLowerCase() !== region) terms.push({ label: "city", value: city, exactCase: true });
    if (loc?.postal && loc.postal.length >= 3) terms.push({ label: "postcode", value: loc.postal });

    // Longest first, so "John Smith" wins over "John".
    const seen = new Set<string>();
    for (const t of terms.sort((a, b) => b.value.length - a.value.length)) {
      const k = t.value.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      rules.push({ label: t.label, re: whole(t.value, t.exactCase ? "g" : "gi"), replacement: "[redacted]" });
    }
    for (const re of PRIVATE_IP) rules.push({ label: "local IP", re, replacement: "[redacted IP]" });
    rules.push({ label: "MAC address", re: MAC, replacement: "[redacted]" });
    this.rules = rules;
    return rules.length;
  }

  /** Secrets (bot token) are always removed; personal details only when `isPublic`. */
  scrub(text: string, isPublic: boolean): { text: string; hits: string[] } {
    const hits: string[] = [];
    let out = text;
    for (const re of this.secrets)
      out = out.replace(re, () => {
        hits.push("secret");
        return "[secret]";
      });
    if (isPublic)
      for (const r of this.rules)
        out = out.replace(r.re, () => {
          hits.push(r.label);
          return r.replacement;
        });
    return { text: out, hits };
  }
}

export const privateTermsFromEnv = () => list(process.env.PRIVATE_TERMS);
export const idsFromEnv = (key: string) => new Set(list(process.env[key]));
