import { log } from "./logger.js";
import type { CityRecord } from "./cities.js";

// Six deterministic models from Open-Meteo — same set the reference repo uses.
const MODELS = [
  "gfs_seamless",
  "ecmwf_ifs025",
  "icon_seamless",
  "gem_seamless",
  "meteofrance_seamless",
  "ukmo_seamless",
] as const;

const MAX_SOURCE_DELTA_C = 2.0;

export interface EnsembleData {
  mean: number;
  p10: number;
  p90: number;
  members: number[];
  unit: "F" | "C";
  count: number;
}

export interface PrimaryForecast {
  temp: number;
  unit: "F" | "C";
}

interface OpenMeteoDailyResponse {
  daily: {
    time: string[];
    temperature_2m_max?: number[];
    [modelKey: string]: string[] | number[] | undefined;
  };
}

/**
 * Fetch the primary daily-max forecast for the city on the given date.
 * Returns the temperature in the city's native unit (F for US, C elsewhere).
 */
export async function fetchPrimary(
  city: CityRecord,
  targetDate: string,
): Promise<PrimaryForecast | null> {
  const unitShort: "F" | "C" = city.unit === "fahrenheit" ? "F" : "C";
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.searchParams.set("latitude", String(city.lat));
  url.searchParams.set("longitude", String(city.lon));
  url.searchParams.set("daily", "temperature_2m_max");
  url.searchParams.set("timezone", city.timezone);
  url.searchParams.set("forecast_days", "16");
  url.searchParams.set("temperature_unit", city.unit);

  try {
    const resp = await fetch(url.toString(), { signal: AbortSignal.timeout(10_000) });
    if (!resp.ok) {
      log.warn("open-meteo primary HTTP error", { status: resp.status, targetDate });
      return null;
    }
    const data = (await resp.json()) as OpenMeteoDailyResponse;
    const dates = data.daily?.time ?? [];
    const idx = dates.indexOf(targetDate);
    if (idx < 0) return null;
    const vals = data.daily?.temperature_2m_max;
    if (!vals || idx >= vals.length || vals[idx] === null || vals[idx] === undefined) {
      return null;
    }
    return { temp: Number(vals[idx]), unit: unitShort };
  } catch (e) {
    log.warn("open-meteo primary failed", {
      targetDate,
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

/**
 * Fetch the 6-model ensemble forecast for the city on the given date.
 * Returns mean, p10, p90, and individual member values in the city's unit.
 */
export async function fetchEnsemble(
  city: CityRecord,
  targetDate: string,
): Promise<EnsembleData | null> {
  const unitShort: "F" | "C" = city.unit === "fahrenheit" ? "F" : "C";
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.searchParams.set("latitude", String(city.lat));
  url.searchParams.set("longitude", String(city.lon));
  url.searchParams.set("daily", "temperature_2m_max");
  url.searchParams.set("models", MODELS.join(","));
  url.searchParams.set("timezone", city.timezone);
  url.searchParams.set("forecast_days", "16");
  url.searchParams.set("temperature_unit", city.unit);

  try {
    const resp = await fetch(url.toString(), { signal: AbortSignal.timeout(20_000) });
    if (!resp.ok) {
      log.warn("open-meteo ensemble HTTP error", { status: resp.status, targetDate });
      return null;
    }
    const data = (await resp.json()) as OpenMeteoDailyResponse;
    const dates = data.daily?.time ?? [];
    const idx = dates.indexOf(targetDate);
    if (idx < 0) return null;

    const members: number[] = [];
    for (const model of MODELS) {
      const key = `temperature_2m_max_${model}`;
      const vals = data.daily?.[key] as number[] | undefined;
      if (!vals || idx >= vals.length) continue;
      const v = vals[idx];
      if (v !== null && v !== undefined && Number.isFinite(v)) members.push(Number(v));
    }

    // Fallback to blended key if per-model keys missing
    if (members.length === 0) {
      const vals = data.daily?.temperature_2m_max;
      if (vals && idx < vals.length && vals[idx] !== null && vals[idx] !== undefined) {
        members.push(Number(vals[idx]));
      }
    }

    if (members.length === 0) return null;

    members.sort((a, b) => a - b);
    const n = members.length;
    const mean = Math.round((members.reduce((s, v) => s + v, 0) / n) * 10) / 10;
    const p10 = members[Math.max(0, Math.floor(n * 0.1))];
    const p90 = members[Math.min(n - 1, Math.floor(n * 0.9))];

    return {
      mean,
      p10: Math.round(p10 * 10) / 10,
      p90: Math.round(p90 * 10) / 10,
      members,
      unit: unitShort,
      count: n,
    };
  } catch (e) {
    log.warn("open-meteo ensemble failed", {
      targetDate,
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

/**
 * Compute the probability that the YES outcome occurs, given ensemble members
 * and the threshold condition. Returns a value in [0, 1].
 *
 * For threshold markets (>=, <=): fraction of members satisfying the condition.
 * For bracket markets (==, between): fraction of members whose ROUNDED value
 * falls within the bracket range (since Polymarket resolves on integer degrees).
 *
 * For NO-only trading, the bot wants this probability to be LOW (≤0.10).
 */
export function computeEnsembleProbability(
  ensemble: EnsembleData,
  thresholdValue: number,
  thresholdUnit: "F" | "C",
  op: ">=" | "<=" | "==" | "between",
  bracketLo?: number,
  bracketHi?: number,
): number {
  let satisfying = 0;

  for (const v of ensemble.members) {
    if (op === ">=") {
      if (v >= convertUnit(thresholdValue, thresholdUnit, ensemble.unit)) satisfying++;
    } else if (op === "<=") {
      if (v <= convertUnit(thresholdValue, thresholdUnit, ensemble.unit)) satisfying++;
    } else if (op === "==") {
      // Exact bracket (Celsius): round member to threshold unit, check equality
      const memberInThreshUnit = convertUnit(v, ensemble.unit, thresholdUnit);
      if (Math.round(memberInThreshUnit) === Math.round(thresholdValue)) satisfying++;
    } else if (op === "between" && bracketLo !== undefined && bracketHi !== undefined) {
      // Range bracket (Fahrenheit 2-degree): round member, check range
      const memberInThreshUnit = convertUnit(v, ensemble.unit, thresholdUnit);
      const rounded = Math.round(memberInThreshUnit);
      if (rounded >= bracketLo && rounded <= bracketHi) satisfying++;
    }
  }
  return Math.round((satisfying / ensemble.members.length) * 10000) / 10000;
}

/**
 * Given the primary forecast and the ensemble mean (in their native units),
 * check if they agree within MAX_SOURCE_DELTA_C. Returns 'confirmed',
 * 'contradicts', or 'uncertain'.
 *
 * For threshold markets (>=, <=): checks if the forecast satisfies the condition.
 * For bracket markets (==, between): checks if the forecast's ROUNDED value
 * falls within the bracket.
 */
export function computeVerdict(
  primary: PrimaryForecast | null,
  ensemble: EnsembleData | null,
  thresholdC: number,
  op: ">=" | "<=" | "==" | "between",
  bracketValue?: number,
  bracketUnit?: "F" | "C",
  bracketLo?: number,
  bracketHi?: number,
): "confirmed" | "contradicts" | "uncertain" {
  if (!primary && !ensemble) return "uncertain";

  // Agreement check first
  if (primary && ensemble) {
    const primaryInEns = convertUnit(primary.temp, primary.unit, ensemble.unit);
    const delta = Math.abs(primaryInEns - ensemble.mean);
    if (delta > MAX_SOURCE_DELTA_C) return "uncertain";
  }

  // Use ensemble mean as primary signal (more robust), fall back to primary
  const source = ensemble?.mean ?? (primary ? primary.temp : null);
  const unit: "F" | "C" = ensemble?.unit ?? primary?.unit ?? "C";
  if (source === null) return "uncertain";
  const sourceC = convertUnit(source, unit, "C");

  if (op === ">=") return sourceC >= thresholdC ? "confirmed" : "contradicts";
  if (op === "<=") return sourceC <= thresholdC ? "confirmed" : "contradicts";

  // For bracket markets (== and between), check the rounded value
  if (op === "==" && bracketValue !== undefined && bracketUnit !== undefined) {
    const sourceInBracketUnit = convertUnit(source, unit, bracketUnit);
    const rounded = Math.round(sourceInBracketUnit);
    if (rounded === Math.round(bracketValue)) return "confirmed";
    return "contradicts";
  }

  if (op === "between" && bracketLo !== undefined && bracketHi !== undefined && bracketUnit !== undefined) {
    const sourceInBracketUnit = convertUnit(source, unit, bracketUnit);
    const rounded = Math.round(sourceInBracketUnit);
    if (rounded >= bracketLo && rounded <= bracketHi) return "confirmed";
    return "contradicts";
  }

  // Fallback for old-style "between" without explicit bounds
  const diff = Math.abs(sourceC - thresholdC);
  if (diff <= 1.0) return "uncertain";
  return "contradicts";
}

export function convertUnit(value: number, from: "F" | "C", to: "F" | "C"): number {
  if (from === to) return value;
  if (from === "C" && to === "F") return (value * 9) / 5 + 32;
  return ((value - 32) * 5) / 9;
}
