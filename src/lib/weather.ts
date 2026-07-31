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
  std: number; // observed standard deviation across members (in ensemble unit)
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
    const variance = members.reduce((s, v) => s + (v - mean) ** 2, 0) / n;
    const std = Math.sqrt(variance);
    const p10 = members[Math.max(0, Math.floor(n * 0.1))];
    const p90 = members[Math.min(n - 1, Math.floor(n * 0.9))];

    return {
      mean,
      std: Math.round(std * 100) / 100,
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
 * Abramowitz & Stegun 7.1.26 approximation of the error function.
 * Max absolute error ~1.5e-7 — more than sufficient for probability work.
 */
function erf(z: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(z));
  const poly =
    t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return z >= 0 ? 1 - poly * Math.exp(-z * z) : poly * Math.exp(-z * z) - 1;
}

/**
 * Cumulative distribution function of N(mean, sigma) at x.
 * Returns the probability P(T <= x) for a Gaussian.
 */
function gaussianCDF(x: number, mean: number, sigma: number): number {
  if (!Number.isFinite(sigma) || sigma <= 0) {
    // Degenerate: treat as a delta function at the mean.
    return x >= mean ? 1 : 0;
  }
  return 0.5 * (1 + erf((x - mean) / (sigma * Math.SQRT2)));
}

/**
 * Compute the probability that the YES outcome occurs, given ensemble members
 * and the threshold condition. Returns a value in [0, 1].
 *
 * Uses Kernel Density Estimation (KDE) — a sum of per-member Gaussian kernels:
 *   sigma = sqrt(max(observed_std, minStdC)^2 + effectiveMargin^2)
 *   P(YES) = (1/n) × Σ [CDF(hi; member_i, sigma) - CDF(lo; member_i, sigma)]
 *
 * This preserves multimodal structure (when models split into 2+ clusters)
 * while still propagating uncertainty via the error margin. For unimodal
 * ensembles, KDE ≈ single-Gaussian. For bimodal ensembles (e.g., one model
 * predicts a heat wave while others don't), KDE keeps probability mass at
 * both peaks — fixing the Lucknow-type loss where single-Gaussian smeared
 * the main cluster's mass into the gap.
 *
 * The effectiveMargin accounts for systematic bias not captured by 6
 * deterministic model runs. It scales with forecast horizon:
 *   effectiveMargin = modelErrorMarginC × (1 + hoursToResolution / horizonScaleFactor)
 * Near-term forecasts (6h) get a tighter margin; far-out forecasts (72h)
 * get a wider margin reflecting growing model uncertainty.
 *
 * The YES-bracket depends on the operator (all in the threshold's unit):
 *   "=="     → [value - 0.5, value + 0.5)  (1°C wide)
 *   "between"→ [lo - 0.5, hi + 0.5)        (range bracket, 2°F wide)
 *   ">="     → [value, +inf)
 *   "<="     → (-inf, value]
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
  modelErrorMarginC = 2.5,
  minStdC = 1.0,
  hoursToResolution?: number,
  horizonScaleFactor = 96,
): number {
  // Scale error margin by forecast horizon (near-term = tighter, far-out = wider)
  const horizonMultiplier = hoursToResolution !== undefined
    ? 1 + hoursToResolution / horizonScaleFactor
    : 1;
  const effectiveMarginC = modelErrorMarginC * horizonMultiplier;

  // KDE kernel sigma: combine systematic error margin with observed ensemble
  // spread in quadrature. The observed spread adds width to each individual
  // kernel (representing each model's own uncertainty), while the error margin
  // accounts for systematic bias. KDE preserves multimodality through per-member
  // centering — the sigma width doesn't affect that structural advantage.
  //
  // NOTE: use convertDelta (not convertUnit) for std and sigma — these are
  // SPREADS, not absolute temperatures. convertUnit would add the +32 offset,
  // inflating sigma for F markets and making every bracket look equally
  // unlikely. This was the root cause of the NYC 74-75°F loss (P(YES) showed
  // 2.1% when the correct value was 12.9% — ensemble mean was INSIDE the
  // bracket but the +32-inflated sigma smeared probability mass away from it).
  const observedStdC = convertDelta(ensemble.std, ensemble.unit, "C");
  const sigmaC = Math.sqrt(Math.max(observedStdC, minStdC) ** 2 + effectiveMarginC ** 2);
  const sigma = convertDelta(sigmaC, "C", thresholdUnit);

  // Define the YES-bracket [lo, hi] in the threshold's unit
  let lo: number;
  let hi: number;
  if (op === ">=") {
    lo = thresholdValue;
    hi = Number.POSITIVE_INFINITY;
  } else if (op === "<=") {
    lo = Number.NEGATIVE_INFINITY;
    hi = thresholdValue;
  } else if (op === "==") {
    lo = thresholdValue - 0.5;
    hi = thresholdValue + 0.5;
  } else if (op === "between" && bracketLo !== undefined && bracketHi !== undefined) {
    lo = bracketLo - 0.5;
    hi = bracketHi + 0.5;
  } else {
    return 0;
  }

  // KDE: average the CDF difference across all ensemble members.
  // Each member gets its own Gaussian kernel N(member_i, sigma).
  // This preserves multimodal structure that a single-Gaussian fit destroys.
  let p = 0;
  for (const member of ensemble.members) {
    const memberInThreshUnit = convertUnit(member, ensemble.unit, thresholdUnit);
    p += gaussianCDF(hi, memberInThreshUnit, sigma) - gaussianCDF(lo, memberInThreshUnit, sigma);
  }
  p /= ensemble.members.length;

  if (!Number.isFinite(p) || p < 0) p = 0;
  if (p > 1) p = 1;
  return Math.round(p * 10000) / 10000;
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
    // Convert both to Celsius before comparing — MAX_SOURCE_DELTA_C is in °C.
    // Previously delta was computed in ensemble.unit (could be F), so F markets
    // used a tighter 2.0°F (1.1°C) threshold instead of the intended 2.0°C (3.6°F).
    const primaryInC = convertUnit(primary.temp, primary.unit, "C");
    const ensembleMeanInC = convertUnit(ensemble.mean, ensemble.unit, "C");
    const deltaC = Math.abs(primaryInC - ensembleMeanInC);
    if (deltaC > MAX_SOURCE_DELTA_C) return "uncertain";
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

/**
 * Convert a temperature SPREAD (standard deviation, sigma, delta) between
 * units. Unlike convertUnit, spreads do NOT get the +32 offset — only the
 * scale factor (×9/5 or ×5/9). Using convertUnit on a spread is a bug: it
 * adds 32 to what should be a pure scale conversion, inflating sigma for
 * Fahrenheit markets and making every bracket look equally unlikely.
 *
 * Correct usage:
 *   convertDelta(2.0, "F", "C") = 1.11  (a 2°F spread is 1.11°C)
 *   convertDelta(3.28, "C", "F") = 5.90  (a 3.28°C sigma is 5.90°F)
 *   convertUnit(20, "C", "F") = 68     (an absolute temperature)
 */
export function convertDelta(value: number, from: "F" | "C", to: "F" | "C"): number {
  if (from === to) return value;
  if (from === "C" && to === "F") return (value * 9) / 5;
  return (value * 5) / 9;
}
