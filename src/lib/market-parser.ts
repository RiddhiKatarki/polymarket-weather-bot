import { allCityNames, geocodeCity, isCityBlocked, lookupCity, type CityRecord } from "./cities.js";
import { log } from "./logger.js";

// ── Regex: which questions count as "highest temperature" markets? ──────────
//
// We want questions like:
//   - "Will the highest temperature in NYC on July 20 exceed 95°F?"
//   - "Highest temperature in Denver on May 17 to be 75°F or higher"
//   - "Will the high temperature in Tokyo reach 35°C?"
//
// We do NOT want:
//   - "Lowest temperature" markets
//   - "Will it snow?" / "Will it rain?" markets
//   - "Average temperature" markets

const HIGHEST_TEMP_PATTERNS = [
  /\bhighest temperature\b/i,
  /\bhigh temperature\b/i,
  /\bhigh(?:est)?\s+temp\b/i,
  /\bhigh\s+of\b/i,
  /\bmax(?:imum)?\s+temperature\b/i,
];

export function isHighestTemperatureMarket(question: string): boolean {
  return HIGHEST_TEMP_PATTERNS.some((re) => re.test(question));
}

// ── Threshold extraction ────────────────────────────────────────────────────
//
// Examples handled:
//   "71°F or below"      → (71, F, <=)
//   "37°C or higher"     → (37, C, >=)
//   "exceed 95°F"        → (95, F, >=)
//   "above 35°C"         → (35, C, >=)
//   "below 32°F"         → (32, F, <=)
//   "at least 90°F"      → (90, F, >=)
//   "75°F or higher"     → (75, F, >=)

export interface Threshold {
  value: number;
  unit: "F" | "C";
  op: ">=" | "<=" | "==" | "between";
  display: string;
  /** For "between" ranges: inclusive lower bound (in market unit) */
  bracketLo?: number;
  /** For "between" ranges: inclusive upper bound (in market unit) */
  bracketHi?: number;
}

export function extractThreshold(question: string): Threshold | null {
  // Pattern 1: "X°F or below/higher/above/lower"
  let m = question.match(/(\d+\.?\d*)\s*°?\s*([FC])\s+or\s+(below|lower|higher|above)/i);
  if (m) {
    const value = Number(m[1]);
    const unit = m[2].toUpperCase() as "F" | "C";
    const op = m[3].toLowerCase() === "below" || m[3].toLowerCase() === "lower" ? "<=" : ">=";
    return { value, unit, op, display: formatThreshold(value, unit, op) };
  }

  // Pattern 2: "(at least|at most|above|below|under|over|exceed|not exceed) X°F"
  m = question.match(/(at least|at most|above|below|under|over|exceed|not exceed)\s+(\d+\.?\d*)\s*°?\s*([FC])/i);
  if (m) {
    const direction = m[1].toLowerCase();
    const value = Number(m[2]);
    const unit = m[3].toUpperCase() as "F" | "C";
    const op =
      direction === "at least" || direction === "above" || direction === "over" || direction === "exceed"
        ? ">="
        : "<=";
    return { value, unit, op, display: formatThreshold(value, unit, op) };
  }

  // Pattern 3: range "between X-Y°F" (2-degree Fahrenheit brackets)
  // Must be checked BEFORE Pattern 4 (bare "X°F"), otherwise "between 72-73°F"
  // is parsed as "==73°F" — Pattern 4 matches "73°F" and never sees "between".
  m = question.match(/between\s+(\d+)\s*[-–]\s*(\d+)\s*°?([FC])/i);
  if (m) {
    const lo = Number(m[1]);
    const hi = Number(m[2]);
    const unit = m[3].toUpperCase() as "F" | "C";
    return {
      value: lo,
      unit,
      op: "between",
      display: `${lo}-${hi}${unit === "F" ? "°F" : "°C"}`,
      bracketLo: lo,
      bracketHi: hi,
    };
  }

  // Pattern 4: bare "X°F" near context words
  m = question.match(/(\d+\.?\d*)\s*°([FC])/i);
  if (m) {
    const value = Number(m[1]);
    const unit = m[2].toUpperCase() as "F" | "C";
    const start = Math.max(0, m.index! - 25);
    const end = Math.min(question.length, (m.index ?? 0) + m[0].length + 35);
    const ctx = question.slice(start, end).toLowerCase();
    if (/(or below|or lower|at most|not exceed|under)/.test(ctx)) {
      return { value, unit, op: "<=", display: formatThreshold(value, unit, "<=") };
    }
    if (/(or above|or higher|at least|exceed|over)/.test(ctx)) {
      return { value, unit, op: ">=", display: formatThreshold(value, unit, ">=") };
    }
    // Bare threshold with no direction context → exact-value bracket
    // e.g., "Will the highest temperature in London be 23°C on July 20?"
    // This is a bracket market where only this exact degree resolves YES.
    return { value, unit, op: "==", display: `=${value}${unit === "F" ? "°F" : "°C"}` };
  }

  return null;
}

function formatThreshold(value: number, unit: "F" | "C", op: ">=" | "<=" | "==" | "between"): string {
  const sym = unit === "F" ? "°F" : "°C";
  if (op === ">=") return `≥${value}${sym}`;
  if (op === "<=") return `≤${value}${sym}`;
  if (op === "==") return `=${value}${sym}`;
  return `~${value}${sym}`;
}

// ── Date extraction ─────────────────────────────────────────────────────────

const MONTH_MAP: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

export function extractDate(question: string, now: Date = new Date()): string | null {
  const currentYear = now.getUTCFullYear();

  // "Month DD, YYYY" or "Month DDth, YYYY"
  let m = question.match(
    /(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})/i,
  );
  if (m) {
    const month = MONTH_MAP[m[1].toLowerCase()];
    const day = Number(m[2]);
    const year = Number(m[3]);
    const d = safeDate(year, month, day);
    if (d) return d;
  }

  // "Month DD" without year — infer current or next year
  m = question.match(
    /(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\s+(\d{1,2})(?:st|nd|rd|th)?(?!\s*,?\s*\d{4})/i,
  );
  if (m) {
    const month = MONTH_MAP[m[1].toLowerCase()];
    const day = Number(m[2]);
    for (const year of [currentYear, currentYear + 1]) {
      const d = safeDate(year, month, day);
      if (d) {
        const candidate = new Date(d + "T00:00:00Z");
        if (candidate >= new Date(now.toISOString().slice(0, 10) + "T00:00:00Z")) return d;
      }
    }
  }

  // MM/DD/YYYY
  m = question.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) {
    const d = safeDate(Number(m[3]), Number(m[1]), Number(m[2]));
    if (d) return d;
  }

  // YYYY-MM-DD
  m = question.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;

  return null;
}

function safeDate(year: number, month: number, day: number): string | null {
  try {
    const d = new Date(Date.UTC(year, month - 1, day));
    if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
      return null;
    }
    return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  } catch {
    return null;
  }
}

// ── City extraction ─────────────────────────────────────────────────────────

/**
 * Extracts a city name from a market question, attempting geocoding on miss.
 * Returns (name, record) or null. Caches the result for future runs.
 */
export async function extractCity(
  question: string,
): Promise<{ name: string; record: CityRecord } | null> {
  // First try direct lookup against known cities (longest-match first)
  const lower = question.toLowerCase();
  for (const cityName of allCityNames()) {
    if (lower.includes(cityName.toLowerCase())) {
      // Blocklist check: even if a blocked city is in seeds or has been
      // re-added to the cache by a prior run, refuse to return it.
      if (isCityBlocked(cityName)) {
        log.warn(`Blocked city in question, skipping`, { city: cityName, question: question.slice(0, 60) });
        return null;
      }
      const record = lookupCity(cityName);
      if (record) return { name: cityName, record };
    }
  }

  // Fallback: try to extract a "City"-looking capitalized phrase after "in"
  const m = question.match(/\bin\s+([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+){0,2})/);
  if (m) {
    const candidate = m[1].trim();
    // Filter out obvious non-cities
    if (/^(the|a|an|this|that|which|what|when|where|today|tomorrow|january|february|march|april|may|june|july|august|september|october|november|december)/i.test(candidate)) {
      return null;
    }
    // Blocklist check: refuse to geocode a blocked city (prevents Open-Meteo
    // from re-discovering and caching it — the bypass that caused the BA incident).
    if (isCityBlocked(candidate)) {
      log.warn(`Blocked city in question (geocoder fallback), skipping`, { city: candidate, question: question.slice(0, 60) });
      return null;
    }
    const record = await geocodeCity(candidate);
    if (record) return { name: candidate, record };
  }

  return null;
}

// ── Unit conversion ─────────────────────────────────────────────────────────

export function fToC(f: number): number {
  return ((f - 32) * 5) / 9;
}

export function cToF(c: number): number {
  return (c * 9) / 5 + 32;
}

export function toCelsius(value: number, unit: "F" | "C"): number {
  return unit === "F" ? fToC(value) : value;
}

export function convertTemp(value: number, from: "F" | "C", to: "F" | "C"): number {
  if (from === to) return value;
  return from === "C" ? cToF(value) : fToC(value);
}
