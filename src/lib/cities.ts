import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "./logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = path.resolve(__dirname, "../../state");
const CITIES_FILE = path.join(STATE_DIR, "cities.json");
fs.mkdirSync(STATE_DIR, { recursive: true });

export interface CityRecord {
  lat: number;
  lon: number;
  timezone: string;
  unit: "fahrenheit" | "celsius";
}

// Seed registry — same cities as the reference repo. Used as a fast lookup
// cache; unknown cities are geocoded on first sight and persisted.
const SEED_CITIES: Record<string, CityRecord> = {
  // North America
  Denver:        { lat: 39.7392,  lon: -104.9903, timezone: "America/Denver",      unit: "fahrenheit" },
  Chicago:       { lat: 41.8781,  lon: -87.6298,  timezone: "America/Chicago",     unit: "fahrenheit" },
  NYC:           { lat: 40.7128,  lon: -74.006,   timezone: "America/New_York",    unit: "fahrenheit" },
  "New York City": { lat: 40.7128, lon: -74.006,  timezone: "America/New_York",    unit: "fahrenheit" },
  Dallas:        { lat: 32.7767,  lon: -96.797,   timezone: "America/Chicago",     unit: "fahrenheit" },
  Miami:         { lat: 25.7617,  lon: -80.1918,  timezone: "America/New_York",    unit: "fahrenheit" },
  Seattle:       { lat: 47.6062,  lon: -122.3321, timezone: "America/Los_Angeles", unit: "fahrenheit" },
  Atlanta:       { lat: 33.749,   lon: -84.388,   timezone: "America/New_York",    unit: "fahrenheit" },
  "Los Angeles": { lat: 34.0522,  lon: -118.2437, timezone: "America/Los_Angeles", unit: "fahrenheit" },
  Austin:        { lat: 30.2672,  lon: -97.7431,  timezone: "America/Chicago",     unit: "fahrenheit" },
  Houston:       { lat: 29.7604,  lon: -95.3698,  timezone: "America/Chicago",     unit: "fahrenheit" },
  "San Francisco": { lat: 37.7749, lon: -122.4194, timezone: "America/Los_Angeles", unit: "fahrenheit" },
  Toronto:       { lat: 43.6532,  lon: -79.3832,  timezone: "America/Toronto",     unit: "celsius" },
  "Mexico City": { lat: 19.4326,  lon: -99.1332,  timezone: "America/Mexico_City", unit: "celsius" },
  "Panama City": { lat: 8.9936,   lon: -79.5197,  timezone: "America/Panama",      unit: "celsius" },
  "Buenos Aires":{ lat: -34.6037, lon: -58.3816,  timezone: "America/Argentina/Buenos_Aires", unit: "celsius" },
  "Sao Paulo":   { lat: -23.5505, lon: -46.6333,  timezone: "America/Sao_Paulo",   unit: "celsius" },
  // Europe
  London:        { lat: 51.5074,  lon: -0.1278,   timezone: "Europe/London",       unit: "celsius" },
  Paris:         { lat: 48.8566,  lon: 2.3522,    timezone: "Europe/Paris",        unit: "celsius" },
  Istanbul:      { lat: 41.0082,  lon: 28.9784,   timezone: "Europe/Istanbul",     unit: "celsius" },
  Ankara:        { lat: 39.9334,  lon: 32.8597,   timezone: "Europe/Istanbul",     unit: "celsius" },
  Warsaw:        { lat: 52.2297,  lon: 21.0122,   timezone: "Europe/Warsaw",       unit: "celsius" },
  Madrid:        { lat: 40.4168,  lon: -3.7038,   timezone: "Europe/Madrid",       unit: "celsius" },
  Milan:         { lat: 45.4642,  lon: 9.19,      timezone: "Europe/Rome",         unit: "celsius" },
  Munich:        { lat: 48.1351,  lon: 11.582,    timezone: "Europe/Berlin",       unit: "celsius" },
  Amsterdam:     { lat: 52.3676,  lon: 4.9041,    timezone: "Europe/Amsterdam",    unit: "celsius" },
  Helsinki:      { lat: 60.1699,  lon: 24.9384,   timezone: "Europe/Helsinki",     unit: "celsius" },
  Moscow:        { lat: 55.7558,  lon: 37.6176,   timezone: "Europe/Moscow",       unit: "celsius" },
  // Middle East & Africa
  "Tel Aviv":    { lat: 32.0853,  lon: 34.7818,   timezone: "Asia/Jerusalem",      unit: "celsius" },
  Jeddah:        { lat: 21.5433,  lon: 39.1728,   timezone: "Asia/Riyadh",         unit: "celsius" },
  "Cape Town":   { lat: -33.9249, lon: 18.4241,   timezone: "Africa/Johannesburg", unit: "celsius" },
  Karachi:       { lat: 24.8607,  lon: 67.0011,   timezone: "Asia/Karachi",        unit: "celsius" },
  Dubai:         { lat: 25.2048,  lon: 55.2708,   timezone: "Asia/Dubai",          unit: "celsius" },
  // South & Southeast Asia
  Jakarta:       { lat: -6.2088,  lon: 106.8456,  timezone: "Asia/Jakarta",        unit: "celsius" },
  Singapore:     { lat: 1.3521,   lon: 103.8198,  timezone: "Asia/Singapore",      unit: "celsius" },
  "Kuala Lumpur":{ lat: 3.139,    lon: 101.6869,  timezone: "Asia/Kuala_Lumpur",   unit: "celsius" },
  Manila:        { lat: 14.5995,  lon: 120.9842,  timezone: "Asia/Manila",         unit: "celsius" },
  Lucknow:       { lat: 26.8467,  lon: 80.9462,   timezone: "Asia/Kolkata",        unit: "celsius" },
  Delhi:         { lat: 28.6139,  lon: 77.209,    timezone: "Asia/Kolkata",        unit: "celsius" },
  Mumbai:        { lat: 19.076,   lon: 72.8777,   timezone: "Asia/Kolkata",        unit: "celsius" },
  Bangkok:       { lat: 13.7563,  lon: 100.5018,  timezone: "Asia/Bangkok",        unit: "celsius" },
  // East Asia
  Tokyo:         { lat: 35.6762,  lon: 139.6503,  timezone: "Asia/Tokyo",          unit: "celsius" },
  Seoul:         { lat: 37.5665,  lon: 126.978,   timezone: "Asia/Seoul",           unit: "celsius" },
  "Hong Kong":   { lat: 22.3193,  lon: 114.1694,  timezone: "Asia/Hong_Kong",      unit: "celsius" },
  Shanghai:      { lat: 31.2304,  lon: 121.4737,  timezone: "Asia/Shanghai",       unit: "celsius" },
  Beijing:       { lat: 39.9042,  lon: 116.4074,  timezone: "Asia/Shanghai",       unit: "celsius" },
  Taipei:        { lat: 25.033,   lon: 121.5654,  timezone: "Asia/Taipei",         unit: "celsius" },
  Busan:         { lat: 35.1796,  lon: 129.0756,  timezone: "Asia/Seoul",           unit: "celsius" },
  Wuhan:         { lat: 30.5928,  lon: 114.3055,  timezone: "Asia/Shanghai",       unit: "celsius" },
  Chengdu:       { lat: 30.5728,  lon: 104.0668,  timezone: "Asia/Shanghai",       unit: "celsius" },
  Chongqing:     { lat: 29.5637,  lon: 106.5504,  timezone: "Asia/Shanghai",       unit: "celsius" },
  Shenzhen:      { lat: 22.5431,  lon: 114.0579,  timezone: "Asia/Shanghai",       unit: "celsius" },
  Guangzhou:     { lat: 23.1291,  lon: 113.2644,  timezone: "Asia/Shanghai",       unit: "celsius" },
  Qingdao:       { lat: 36.0671,  lon: 120.3826,  timezone: "Asia/Shanghai",       unit: "celsius" },
  // Pacific
  Wellington:    { lat: -41.2866, lon: 174.7756,  timezone: "Pacific/Auckland",    unit: "celsius" },
  Sydney:        { lat: -33.8688, lon: 151.2093,  timezone: "Australia/Sydney",    unit: "celsius" },
  Melbourne:     { lat: -37.8136, lon: 144.9631,  timezone: "Australia/Melbourne", unit: "celsius" },
  Auckland:      { lat: -36.8485, lon: 174.7633,  timezone: "Pacific/Auckland",    unit: "celsius" },
};

function loadCitiesCache(): Record<string, CityRecord> {
  try {
    if (fs.existsSync(CITIES_FILE)) {
      const raw = fs.readFileSync(CITIES_FILE, "utf-8");
      const data = JSON.parse(raw) as Record<string, CityRecord>;
      return { ...SEED_CITIES, ...data };
    }
  } catch (e) {
    log.warn("Failed to load cities cache, using seed only", {
      error: e instanceof Error ? e.message : String(e),
    });
  }
  return { ...SEED_CITIES };
}

function saveCitiesCache(data: Record<string, CityRecord>): void {
  // Only persist the discovered (non-seed) entries — seeds live in code.
  const discovered: Record<string, CityRecord> = {};
  for (const [k, v] of Object.entries(data)) {
    if (!SEED_CITIES[k]) discovered[k] = v;
  }
  try {
    const tmp = `${CITIES_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(discovered, null, 2));
    fs.renameSync(tmp, CITIES_FILE);
    fs.chmodSync(CITIES_FILE, 0o600);
  } catch (e) {
    log.warn("Failed to save cities cache", {
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

let cache: Record<string, CityRecord> | null = null;

function getCache(): Record<string, CityRecord> {
  if (!cache) cache = loadCitiesCache();
  return cache;
}

/**
 * Look up a city by name. Returns undefined if not found in seed or cache.
 * Use `geocodeCity` to attempt discovery first.
 */
export function lookupCity(name: string): CityRecord | undefined {
  const c = getCache();
  // Try exact, then case-insensitive on longest match
  if (c[name]) return c[name];
  const lower = name.toLowerCase();
  for (const k of Object.keys(c)) {
    if (k.toLowerCase() === lower) return c[k];
  }
  return undefined;
}

/**
 * Returns all known city names (seed + geocoded), sorted longest-first so
 * "New York City" wins over "York". Used for substring matching in questions.
 */
export function allCityNames(): string[] {
  return Object.keys(getCache()).sort((a, b) => b.length - a.length);
}

/**
 * Geocode an unknown city via Open-Meteo's free geocoding API.
 * Returns the new CityRecord, or null if not found.
 * Caches the result for future runs.
 */
export async function geocodeCity(name: string): Promise<CityRecord | null> {
  const existing = lookupCity(name);
  if (existing) return existing;

  try {
    const url = new URL("https://geocoding-api.open-meteo.com/v1/search");
    url.searchParams.set("name", name);
    url.searchParams.set("count", "1");
    url.searchParams.set("language", "en");
    url.searchParams.set("format", "json");
    const resp = await fetch(url.toString(), { signal: AbortSignal.timeout(10_000) });
    if (!resp.ok) {
      log.warn("geocode HTTP error", { city: name, status: resp.status });
      return null;
    }
    const data = (await resp.json()) as {
      results?: Array<{
        latitude: number;
        longitude: number;
        timezone?: string;
        country_code?: string;
      }>;
    };
    const hit = data?.results?.[0];
    if (!hit || hit.latitude === undefined || hit.longitude === undefined) {
      log.debug("geocode: no results", { city: name });
      return null;
    }

    // Use US convention (Fahrenheit) only for US; everyone else Celsius
    const isUS = hit.country_code === "US";
    const record: CityRecord = {
      lat: hit.latitude,
      lon: hit.longitude,
      timezone: hit.timezone || "UTC",
      unit: isUS ? "fahrenheit" : "celsius",
    };
    getCache()[name] = record;
    saveCitiesCache(getCache());
    log.info("geocoded new city", { city: name, ...record });
    return record;
  } catch (e) {
    log.warn("geocode failed", { city: name, error: e instanceof Error ? e.message : String(e) });
    return null;
  }
}
