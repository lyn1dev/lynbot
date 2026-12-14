// Owner location helpers. The city is used for lookups and for the privacy filter, never printed by tools.
// .env overrides (all optional): OWNER_CITY, OWNER_REGION, OWNER_COUNTRY, OWNER_LAT, OWNER_LON.
// Without them, the location comes from IP geolocation (roughly city-level).
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
if (fs.existsSync(path.join(ROOT, ".env"))) process.loadEnvFile(path.join(ROOT, ".env"));

export type Loc = { lat: number; lon: number; city?: string; region?: string; country?: string; postal?: string };

async function json(url: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

export async function ipLocation(): Promise<Loc | null> {
  try {
    const j = await json("https://ipwho.is/");
    if (j.success === false) return null;
    return { lat: j.latitude, lon: j.longitude, city: j.city, region: j.region, country: j.country, postal: j.postal };
  } catch {
    try {
      const j = await json("https://ipapi.co/json/");
      return { lat: j.latitude, lon: j.longitude, city: j.city, region: j.region, country: j.country_name, postal: j.postal };
    } catch {
      return null;
    }
  }
}

export async function geocode(name: string, country?: string): Promise<Loc | null> {
  const url = new URL("https://geocoding-api.open-meteo.com/v1/search");
  url.search = new URLSearchParams({ name, count: "5", language: "en" }).toString();
  const j = await json(url.href).catch(() => null);
  const results: any[] = j?.results ?? [];
  const r = (country && results.find((x) => x.country?.toLowerCase() === country.toLowerCase())) || results[0];
  return r ? { lat: r.latitude, lon: r.longitude, city: r.name, region: r.admin1, country: r.country, postal: r.postcodes?.[0] } : null;
}

export async function ownerLocation(): Promise<Loc | null> {
  const env = process.env;
  let loc: Loc | null = null;
  if (env.OWNER_LAT && env.OWNER_LON) loc = { lat: Number(env.OWNER_LAT), lon: Number(env.OWNER_LON) };
  else if (env.OWNER_CITY) loc = await geocode(env.OWNER_CITY, env.OWNER_COUNTRY);
  loc ??= await ipLocation();
  if (!loc) return null;
  return {
    ...loc,
    city: env.OWNER_CITY || loc.city,
    region: env.OWNER_REGION || loc.region,
    country: env.OWNER_COUNTRY || loc.country,
  };
}
