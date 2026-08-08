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
  // ICAO/Station code for the weather station Polymarket uses to resolve
  // "highest temperature" markets for this city. Undefined for cities where
  // no Polymarket market exists yet or the station is unknown.
  station?: string;
  // ICAO code for METAR API queries (aviationweather.gov). Only set when the
  // METAR station differs from the Polymarket resolution station. Currently
  // only Hong Kong: Polymarket resolves via HKO HQ (weather.gov.hk) but the
  // nearest METAR station is VHHH (HK Intl Airport, 25km away). For all other
  // cities, the METAR API uses `station` directly (same ICAO, same data).
  metarStation?: string;
  // Weather region for per-region concurrency caps. Cities in the same region
  // share correlated weather systems (heat domes, fronts) — capping per-region
  // exposure prevents a single weather event from causing multiple simultaneous
  // losses. See MAX_PER_REGION in config.
  region?: string;
}

// Seed registry of all 49 cities with active Polymarket "highest temperature"
// markets (verified against https://polymarket.com/weather/high-temperature).
// Coordinates are the ACTUAL RESOLUTION STATION listed in each market's
// Wunderground URL (typically the airport), NOT the city center. This
// matters because airports can be 20-40km from downtown and in different
// microclimates — using city-center coords produces systematically biased
// forecasts. The `station` field records the ICAO/station code for
// verification and future-proofing. Cities not in this list fall back to
// the Open-Meteo geocoder (`geocodeCity` below) which looks up the city
// center — but that's the biased fallback, so new markets should be added
// here with their resolution station.
const SEED_CITIES: Record<string, CityRecord> = {
  // North America — US North/West
  Denver:        { lat: 39.7150,  lon: -104.7512, timezone: "America/Denver",      unit: "fahrenheit", station: "KBKF",  region: "USNorth" },
  Chicago:       { lat: 41.9742,  lon: -87.9073,  timezone: "America/Chicago",     unit: "fahrenheit", station: "KORD",  region: "USNorth" },
  NYC:           { lat: 40.7769,  lon: -73.8740,  timezone: "America/New_York",    unit: "fahrenheit", station: "KLGA",  region: "USNorth" },
  "New York City": { lat: 40.7769, lon: -73.8740, timezone: "America/New_York",    unit: "fahrenheit", station: "KLGA",  region: "USNorth" },
  Seattle:       { lat: 47.4502,  lon: -122.3088, timezone: "America/Los_Angeles", unit: "fahrenheit", station: "KSEA",  region: "USNorth" },
  "Los Angeles": { lat: 33.9416,  lon: -118.4085, timezone: "America/Los_Angeles", unit: "fahrenheit", station: "KLAX",  region: "USNorth" },
  "San Francisco": { lat: 37.6213, lon: -122.3790, timezone: "America/Los_Angeles", unit: "fahrenheit", station: "KSFO", region: "USNorth" },
  Toronto:       { lat: 43.6777,  lon: -79.6248,  timezone: "America/Toronto",     unit: "celsius",    station: "CYYZ",  region: "USNorth" },
  // North America — US South (heat dome correlation)
  Dallas:        { lat: 32.8471,  lon: -96.8517,  timezone: "America/Chicago",     unit: "fahrenheit", station: "KDAL",  region: "USSouth" },
  Miami:         { lat: 25.7959,  lon: -80.2870,  timezone: "America/New_York",    unit: "fahrenheit", station: "KMIA",  region: "USSouth" },
  Atlanta:       { lat: 33.6407,  lon: -84.4277,  timezone: "America/New_York",    unit: "fahrenheit", station: "KATL",  region: "USSouth" },
  Austin:        { lat: 30.1945,  lon: -97.6699,  timezone: "America/Chicago",     unit: "fahrenheit", station: "KAUS",  region: "USSouth" },
  Houston:       { lat: 29.6454,  lon: -95.2789,  timezone: "America/Chicago",     unit: "fahrenheit", station: "KHOU",  region: "USSouth" },
  // Latin America
  "Mexico City": { lat: 19.4363,  lon: -99.0721,  timezone: "America/Mexico_City", unit: "celsius",    station: "MMMX",  region: "LatinAmerica" },
  "Panama City": { lat: 8.9733,   lon: -79.5556,  timezone: "America/Panama",      unit: "celsius",    station: "MPMG",  region: "LatinAmerica" },
  // Buenos Aires REMOVED — ensemble models systematically biased for this
  // city (2 losses in 4 days: Jul 20 actual 15°C vs predicted 12.7°C, Jul 23
  // similar). Likely a winter microclimate issue at Ezeiza airport that the
  // 6-model ensemble doesn't capture.
  "Sao Paulo":   { lat: -23.4356, lon: -46.4731,  timezone: "America/Sao_Paulo",   unit: "celsius",    station: "SBGR",  region: "LatinAmerica" },
  // Europe (frontal system correlation)
  London:        { lat: 51.5050,  lon: 0.0550,    timezone: "Europe/London",       unit: "celsius",    station: "EGLC",  region: "Europe" },
  Paris:         { lat: 49.0097,  lon: 2.4433,    timezone: "Europe/Paris",        unit: "celsius",    station: "LFPB",  region: "Europe" },
  Warsaw:        { lat: 52.1667,  lon: 20.9675,   timezone: "Europe/Warsaw",       unit: "celsius",    station: "EPWA",  region: "Europe" },
  Madrid:        { lat: 40.4722,  lon: -3.5608,   timezone: "Europe/Madrid",       unit: "celsius",    station: "LEMD",  region: "Europe" },
  Milan:         { lat: 45.6300,  lon: 8.7247,    timezone: "Europe/Rome",         unit: "celsius",    station: "LIMC",  region: "Europe" },
  Munich:        { lat: 48.3539,  lon: 11.7861,   timezone: "Europe/Berlin",       unit: "celsius",    station: "EDDM",  region: "Europe" },
  Amsterdam:     { lat: 52.3086,  lon: 4.7639,    timezone: "Europe/Amsterdam",    unit: "celsius",    station: "EHAM",  region: "Europe" },
  Helsinki:      { lat: 60.3172,  lon: 24.9633,   timezone: "Europe/Helsinki",     unit: "celsius",    station: "EFHK",  region: "Europe" },
  Moscow:        { lat: 55.5908,  lon: 37.2647,   timezone: "Europe/Moscow",       unit: "celsius",    station: "UUWW",  region: "Europe" },
  // Middle East (shared subtropical high pressure)
  Istanbul:      { lat: 41.2728,  lon: 28.7511,   timezone: "Europe/Istanbul",     unit: "celsius",    station: "LTFM",  region: "MiddleEast" },
  Ankara:        { lat: 40.1281,  lon: 32.9950,   timezone: "Europe/Istanbul",     unit: "celsius",    station: "LTAC",  region: "MiddleEast" },
  "Tel Aviv":    { lat: 32.0114,  lon: 34.8867,   timezone: "Asia/Jerusalem",      unit: "celsius",    station: "LLBG",  region: "MiddleEast" },
  Jeddah:        { lat: 21.6796,  lon: 39.1565,   timezone: "Asia/Riyadh",         unit: "celsius",    station: "OEJN",  region: "MiddleEast" },
  Karachi:       { lat: 24.9067,  lon: 67.1608,   timezone: "Asia/Karachi",        unit: "celsius",    station: "OPKC",  region: "MiddleEast" },
  // Africa
  "Cape Town":   { lat: -33.9694, lon: 18.5972,   timezone: "Africa/Johannesburg", unit: "celsius",    station: "FACT",  region: "Africa" },
  // South & Southeast Asia (monsoon correlation)
  Singapore:     { lat: 1.3644,   lon: 103.9915,  timezone: "Asia/Singapore",      unit: "celsius",    station: "WSSS",  region: "SouthAsia" },
  "Kuala Lumpur":{ lat: 2.7456,   lon: 101.7099,  timezone: "Asia/Kuala_Lumpur",   unit: "celsius",    station: "WMKK",  region: "SouthAsia" },
  Manila:        { lat: 14.5146,  lon: 121.0194,  timezone: "Asia/Manila",         unit: "celsius",    station: "RPLL",  region: "SouthAsia" },
  Lucknow:       { lat: 26.7606,  lon: 80.8903,   timezone: "Asia/Kolkata",        unit: "celsius",    station: "VILK",  region: "SouthAsia" },
  // East Asia (heat dome / monsoon correlation — highest risk region)
  Tokyo:         { lat: 35.5494,  lon: 139.7798,  timezone: "Asia/Tokyo",          unit: "celsius",    station: "RJTT",  region: "EastAsia" },
  Seoul:         { lat: 37.4602,  lon: 126.4407,  timezone: "Asia/Seoul",          unit: "celsius",    station: "RKSI",  region: "EastAsia" },
  "Hong Kong":   { lat: 22.3032,  lon: 114.1736,  timezone: "Asia/Hong_Kong",      unit: "celsius",    station: "HKO",   metarStation: "VHHH", region: "EastAsia" },
  Shanghai:      { lat: 31.1443,  lon: 121.8083,  timezone: "Asia/Shanghai",       unit: "celsius",    station: "ZSPD",  region: "EastAsia" },
  Beijing:       { lat: 40.0801,  lon: 116.5846,  timezone: "Asia/Shanghai",       unit: "celsius",    station: "ZBAA",  region: "EastAsia" },
  Taipei:        { lat: 25.0697,  lon: 121.5519,  timezone: "Asia/Taipei",         unit: "celsius",    station: "RCSS",  region: "EastAsia" },
  Busan:         { lat: 35.1794,  lon: 128.9383,  timezone: "Asia/Seoul",          unit: "celsius",    station: "RKPK",  region: "EastAsia" },
  Wuhan:         { lat: 30.7838,  lon: 114.2081,  timezone: "Asia/Shanghai",       unit: "celsius",    station: "ZHHH",  region: "EastAsia" },
  Chengdu:       { lat: 30.5785,  lon: 103.9471,  timezone: "Asia/Shanghai",       unit: "celsius",    station: "ZUUU",  region: "EastAsia" },
  Chongqing:     { lat: 29.7192,  lon: 106.6422,  timezone: "Asia/Shanghai",       unit: "celsius",    station: "ZUCK",  region: "EastAsia" },
  Shenzhen:      { lat: 22.6395,  lon: 113.8146,  timezone: "Asia/Shanghai",       unit: "celsius",    station: "ZGSZ",  region: "EastAsia" },
  Guangzhou:     { lat: 23.3924,  lon: 113.2988,  timezone: "Asia/Shanghai",       unit: "celsius",    station: "ZGGG",  region: "EastAsia" },
  Qingdao:       { lat: 36.3619,  lon: 120.0883,  timezone: "Asia/Shanghai",       unit: "celsius",    station: "ZSQD",  region: "EastAsia" },
  // Pacific
  Wellington:    { lat: -41.3272, lon: 174.8053,  timezone: "Pacific/Auckland",    unit: "celsius",    station: "NZWN",  region: "Pacific" },
};

// Cities explicitly blocked from trading — known systematic ensemble bias or
// repeated losses that the model can't capture. Checked in extractCity() before
// seed lookup AND geocoding, and filtered from the cache on load so stale cached
// entries don't bypass the block.
//
// IMPORTANT: removing a city from SEED_CITIES is NOT sufficient to block it.
// The Open-Meteo geocoder fallback in extractCity() will re-discover and cache
// the city, bypassing the seed removal (see BA incident: traded 4x after seed
// removal in commit 02cf81c, ~$15 in losses). This blocklist is the only
// reliable mechanism.
const BLOCKED_CITIES = new Set<string>([
  "Buenos Aires",  // Ezeiza airport winter microclimate bias; 2+ ensemble losses (Jul 20, Jul 23)
]);

/**
 * Returns true if the city is on the blocklist (case-insensitive).
 * Use in extractCity() to skip both seed matches and geocoder fallback.
 */
export function isCityBlocked(name: string): boolean {
  const lower = name.toLowerCase();
  for (const blocked of BLOCKED_CITIES) {
    if (blocked.toLowerCase() === lower) return true;
  }
  return false;
}

function loadCitiesCache(): Record<string, CityRecord> {
  try {
    if (fs.existsSync(CITIES_FILE)) {
      const raw = fs.readFileSync(CITIES_FILE, "utf-8");
      const data = JSON.parse(raw) as Record<string, CityRecord>;
      // Drop any blocked cities from the persisted cache. Stale cached entries
      // would bypass the blocklist (cache is spread on top of seeds below).
      // This cleans up entries from previous runs before BLOCKED_CITIES existed.
      const filtered: Record<string, CityRecord> = {};
      let dropped = 0;
      for (const [k, v] of Object.entries(data)) {
        if (isCityBlocked(k)) {
          dropped++;
          continue;
        }
        filtered[k] = v;
      }
      if (dropped > 0) {
        log.warn(`Dropped ${dropped} blocked cities from cache`, {
          cities: Object.keys(data).filter(k => isCityBlocked(k)),
        });
      }
      return { ...SEED_CITIES, ...filtered };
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
