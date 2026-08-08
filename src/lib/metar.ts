import { log } from "./logger.js";
import type { CityRecord } from "./cities.js";

const METAR_API = "https://aviationweather.gov/api/data/metar";

export interface MetarRecord {
  icaoId: string;
  obsTime: number;
  reportTime: string;
  temp: number | null;
}

export interface MetarResult {
  maxTempC: number | null;
  recordCount: number;
  icao: string;
  stationMismatch: boolean;
  error?: string;
}

/**
 * Returns the ICAO code to use for METAR API queries. Uses `metarStation` if
 * set (indicating the METAR station differs from the Polymarket resolution
 * station), otherwise falls back to `station`. Returns null if no valid 4-char
 * ICAO code is available.
 */
export function getMetarIcao(city: CityRecord): string | null {
  const code = city.metarStation ?? city.station;
  if (!code) return null;
  if (!/^[A-Z0-9]{4}$/.test(code)) return null;
  return code;
}

/**
 * Returns true if the METAR station differs from the Polymarket resolution
 * station (i.e., `metarStation` is set). The verification script uses this to
 * warn that METAR data may not match the actual Polymarket resolution.
 */
export function hasMetarStationMismatch(city: CityRecord): boolean {
  return city.metarStation !== undefined && city.metarStation !== city.station;
}

function getTzOffsetMs(timezone: string, dateStr: string): number {
  const instant = new Date(`${dateStr}T12:00:00Z`);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const parts = fmt.formatToParts(instant);
  const get = (type: string): number => {
    const p = parts.find((p) => p.type === type);
    return p ? Number(p.value) : 0;
  };
  const localAsUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
  );
  return localAsUtc - instant.getTime();
}

/**
 * Fetch METAR observations for a station on a specific LOCAL date and compute
 * the max temperature.
 *
 * Weather markets resolve at end-of-day LOCAL time. We filter METAR records
 * (which are timestamped in UTC) to the local-day window using the timezone
 * offset, then return the max temperature across all hourly observations.
 *
 * @param city       CityRecord with lat/lon/timezone/station
 * @param targetDate YYYY-MM-DD (the local date the market resolves on)
 * @param now        Current time (used to compute how far back to query)
 */
export async function fetchMetarMaxTemp(
  city: CityRecord,
  targetDate: string,
  now: Date = new Date(),
  partialDay: boolean = false,
): Promise<MetarResult> {
  const icao = getMetarIcao(city);
  if (!icao) {
    return {
      maxTempC: null,
      recordCount: 0,
      icao: city.station ?? "unknown",
      stationMismatch: hasMetarStationMismatch(city),
      error: "no valid ICAO code",
    };
  }

  const offsetMs = getTzOffsetMs(city.timezone, targetDate);
  const localMidnightUtcMs =
    new Date(`${targetDate}T23:59:59Z`).getTime() - offsetMs;

  const hoursUntilResolution = Math.ceil(
    (localMidnightUtcMs - now.getTime()) / (1000 * 60 * 60),
  );

  // How many hours back do we need to query?
  // If the target date is in the past, we need (now - localMidnight) + buffer.
  // If it's today or future, we need enough to cover the full day.
  const hoursBack =
    hoursUntilResolution > 0
      ? Math.max(168, hoursUntilResolution + 24)
      : Math.min(336, Math.max(168, Math.ceil(-hoursUntilResolution / 24) * 24 + 48));

  const url = `${METAR_API}?ids=${icao}&hours=${hoursBack}&format=json`;

  try {
    const resp = await fetch(url, {
      headers: { "User-Agent": "polymarket-bot/0.3" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) {
      return {
        maxTempC: null,
        recordCount: 0,
        icao,
        stationMismatch: hasMetarStationMismatch(city),
        error: `HTTP ${resp.status}`,
      };
    }

    const data = (await resp.json()) as MetarRecord[];
    if (!Array.isArray(data) || data.length === 0) {
      return {
        maxTempC: null,
        recordCount: 0,
        icao,
        stationMismatch: hasMetarStationMismatch(city),
        error: "no METAR records returned",
      };
    }

    // Compute the UTC time range for the local target date
    // Local day: targetDate 00:00 local → targetDate 23:59 local
    // In UTC: (localMidnight - offset) to (localMidnight - offset + 24h)
    const dayStartUtcMs =
      new Date(`${targetDate}T00:00:00Z`).getTime() - offsetMs;
    const dayEndUtcMs = dayStartUtcMs + 24 * 60 * 60 * 1000;

    // Filter records to the local day
    // If partialDay=true, also filter to obsTime <= now (max-so-far for intraday monitoring)
    const nowMs = now.getTime();
    const dayRecords = data.filter((m) => {
      if (!m.obsTime) return false;
      const t = m.obsTime * 1000;
      if (t < dayStartUtcMs || t >= dayEndUtcMs) return false;
      if (partialDay && t > nowMs) return false;
      return true;
    });

    if (dayRecords.length === 0) {
      return {
        maxTempC: null,
        recordCount: 0,
        icao,
        stationMismatch: hasMetarStationMismatch(city),
        error: `no records for ${targetDate} (local ${city.timezone})`,
      };
    }

    const temps = dayRecords
      .map((m) => m.temp)
      .filter((t): t is number => t !== null && t !== undefined && Number.isFinite(t));

    if (temps.length === 0) {
      return {
        maxTempC: null,
        recordCount: dayRecords.length,
        icao,
        stationMismatch: hasMetarStationMismatch(city),
        error: "all records have null temp",
      };
    }

    const maxTempC = Math.max(...temps);

    log.debug("metar fetch ok", {
      icao,
      targetDate,
      records: dayRecords.length,
      maxTempC,
      stationMismatch: hasMetarStationMismatch(city),
    });

    return {
      maxTempC,
      recordCount: dayRecords.length,
      icao,
      stationMismatch: hasMetarStationMismatch(city),
    };
  } catch (e) {
    return {
      maxTempC: null,
      recordCount: 0,
      icao,
      stationMismatch: hasMetarStationMismatch(city),
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/**
 * Fetch the max temperature observed SO FAR today (partial day).
 * Used by the monitor's intraday thesis check: if the observed max is
 * safely outside the bracket, the stop-loss is suppressed even within
 * the 18h disable window. If the observed max is near or inside the
 * bracket, the stop fires — the thesis is genuinely at risk.
 *
 * Same as fetchMetarMaxTemp with partialDay=true: filters METAR records
 * to the local target date AND to obsTime <= now.
 */
export async function fetchMetarMaxSoFar(
  city: CityRecord,
  targetDate: string,
  now: Date = new Date(),
): Promise<MetarResult> {
  return fetchMetarMaxTemp(city, targetDate, now, true);
}
