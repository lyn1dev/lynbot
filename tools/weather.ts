// Weather for the owner, or for any place. The owner's city is never printed: output names only
// the state/region and country, so it's safe to use in public channels.
// Usage: node tools/weather.ts                 # owner's location (from .env, else IP geolocation)
//        node tools/weather.ts --place "Tokyo"  # anywhere else (prints the place name)
//        add --days N for an N-day forecast (default 3, max 7)
import { ownerLocation, geocode } from "./geo.ts";

const argv = process.argv.slice(2);
const opt = (n: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const days = Math.min(Math.max(Number(opt("days") ?? 3), 1), 7);
const place = opt("place");

const loc = place ? await geocode(place) : await ownerLocation();
if (!loc) {
  console.error(place ? `Couldn't find "${place}".` : "Couldn't work out the owner's location.");
  process.exit(1);
}
const label = place ? [loc.city, loc.region, loc.country].filter(Boolean).join(", ") : `${[loc.region, loc.country].filter(Boolean).join(", ")} (owner's area, city hidden)`;

const url = new URL("https://api.open-meteo.com/v1/forecast");
url.search = new URLSearchParams({
  latitude: String(loc.lat),
  longitude: String(loc.lon),
  current: "temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m,is_day",
  daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset,uv_index_max",
  timezone: "auto",
  forecast_days: String(days),
}).toString();
const w = await (await fetch(url, { signal: AbortSignal.timeout(10000) })).json();

const CODES: Record<number, string> = {
  0: "clear", 1: "mostly clear", 2: "partly cloudy", 3: "overcast", 45: "fog", 48: "freezing fog",
  51: "light drizzle", 53: "drizzle", 55: "heavy drizzle", 56: "freezing drizzle", 57: "freezing drizzle",
  61: "light rain", 63: "rain", 65: "heavy rain", 66: "freezing rain", 67: "freezing rain",
  71: "light snow", 73: "snow", 75: "heavy snow", 77: "snow grains", 80: "light showers", 81: "showers",
  82: "violent showers", 85: "snow showers", 86: "heavy snow showers", 95: "thunderstorm", 96: "thunderstorm with hail", 99: "thunderstorm with hail",
};
const f = (c: number) => `${Math.round(c)}°C/${Math.round((c * 9) / 5 + 32)}°F`;
const c = w.current;
console.log(`Weather for ${label}, local time ${c.time.replace("T", " ")}`);
console.log(
  `Now: ${f(c.temperature_2m)} (feels ${f(c.apparent_temperature)}), ${CODES[c.weather_code] ?? `code ${c.weather_code}`}, ` +
    `humidity ${c.relative_humidity_2m}%, wind ${Math.round(c.wind_speed_10m)} km/h, precipitation ${c.precipitation} mm${c.is_day ? "" : ", night"}`,
);
const d = w.daily;
for (let i = 0; i < d.time.length; i++) {
  const day = i === 0 ? "Today" : new Date(d.time[i]).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  console.log(
    `${day}: ${f(d.temperature_2m_min[i])} to ${f(d.temperature_2m_max[i])}, ${CODES[d.weather_code[i]] ?? "?"}, ` +
      `rain chance ${d.precipitation_probability_max[i] ?? "?"}%, UV ${d.uv_index_max[i] ?? "?"}` +
      (i === 0 ? `, sunrise ${d.sunrise[i].slice(11)}, sunset ${d.sunset[i].slice(11)}` : ""),
  );
}
console.log("Source: Open-Meteo");
