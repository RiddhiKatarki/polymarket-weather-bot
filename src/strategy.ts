import type { Config } from "./config.js";
import type { ParsedMarket } from "./fetch-markets.js";
import type { PositionsState } from "./lib/state.js";
import type { RiskExtendedIntent } from "./lib/risk.js";
import { log } from "./lib/logger.js";
import {
  extractCity,
  extractDate,
  extractThreshold,
  isHighestTemperatureMarket,
  toCelsius,
} from "./lib/market-parser.js";
import {
  computeEnsembleProbability,
  computeVerdict,
  fetchEnsemble,
  fetchPrimary,
} from "./lib/weather.js";
import { decideNOOnly } from "./lib/tiers.js";
import { Side } from "./lib/polymarket-client.js";

export interface StrategyContext {
  config: Config;
  markets: ParsedMarket[];
  positions: PositionsState;
  fetchedAt: string;
  now: Date;
}

export interface StrategyResult {
  intents: RiskExtendedIntent[];
  notes?: string;
  stats: {
    totalRaw: number;
    highestTempMatches: number;
    parsedOk: number;
    tier1Confirmed: number;
    skipped: number;
    skipReasons: Record<string, number>;
  };
}

const cache = new Map<string, { primary: any; ensemble: any }>();

async function getForecasts(cityRecord: any, targetDate: string) {
  const key = `${cityRecord.lat},${cityRecord.lon}@${targetDate}`;
  if (cache.has(key)) return cache.get(key)!;
  const primary = await fetchPrimary(cityRecord, targetDate);
  const ensemble = await fetchEnsemble(cityRecord, targetDate);
  const result = { primary, ensemble };
  cache.set(key, result);
  return result;
}

/**
 * The strategy:
 *   1. Keep only "highest temperature" markets
 *   2. Parse city, threshold, target date
 *   3. Skip if resolution >72h away
 *   4. Fetch forecasts (cached per city/date)
 *   5. Compute our_probability_yes + verdict
 *   6. Apply NO-only tier logic: BUY NO if noPrice ∈ [0.90, 0.99) AND
 *      our_probability_yes ≤ 0.10 AND verdict contradicts YES
 */
export async function runStrategy(ctx: StrategyContext): Promise<StrategyResult> {
  const { config, now } = ctx;
  const stats = {
    totalRaw: ctx.markets.length,
    highestTempMatches: 0,
    parsedOk: 0,
    tier1Confirmed: 0,
    skipped: 0,
    skipReasons: {} as Record<string, number>,
  };

  const intents: RiskExtendedIntent[] = [];
  const heldTokens = new Set(ctx.positions.positions.map((p) => p.tokenId));

  for (const m of ctx.markets) {
    // 1. Highest-temp filter
    if (!isHighestTemperatureMarket(m.question)) continue;
    stats.highestTempMatches++;

    // 2. Parse city + threshold + date
    const cityHit = await extractCity(m.question);
    if (!cityHit) {
      stats.skipped++;
      stats.skipReasons.city_not_found = (stats.skipReasons.city_not_found ?? 0) + 1;
      continue;
    }
    const threshold = extractThreshold(m.question);
    if (!threshold) {
      stats.skipped++;
      stats.skipReasons.threshold_not_parsed = (stats.skipReasons.threshold_not_parsed ?? 0) + 1;
      continue;
    }
    const targetDate = extractDate(m.question, now);
    if (!targetDate) {
      stats.skipped++;
      stats.skipReasons.date_not_parsed = (stats.skipReasons.date_not_parsed ?? 0) + 1;
      continue;
    }

    // 3. Resolution window check
    const hoursToResolution = hoursBetween(now, targetDate);
    if (hoursToResolution === null || hoursToResolution > config.strategy.maxHoursToResolution) {
      stats.skipped++;
      stats.skipReasons.too_far_out = (stats.skipReasons.too_far_out ?? 0) + 1;
      continue;
    }
    if (hoursToResolution < 0) {
      stats.skipped++;
      stats.skipReasons.already_past = (stats.skipReasons.already_past ?? 0) + 1;
      continue;
    }

    stats.parsedOk++;

    // 4. Fetch forecasts (cached)
    const { primary, ensemble } = await getForecasts(cityHit.record, targetDate);
    if (!ensemble) {
      stats.skipped++;
      stats.skipReasons.forecast_unavailable = (stats.skipReasons.forecast_unavailable ?? 0) + 1;
      continue;
    }

    // 5. Compute our_probability_yes + verdict
    const ourProbYes = computeEnsembleProbability(
      ensemble,
      threshold.value,
      threshold.unit,
      threshold.op,
      threshold.bracketLo,
      threshold.bracketHi,
    );
    const thresholdC = toCelsius(threshold.value, threshold.unit);
    const verdict = computeVerdict(
      primary,
      ensemble,
      thresholdC,
      threshold.op,
      threshold.value,
      threshold.unit,
      threshold.bracketLo,
      threshold.bracketHi,
    );

    // 6. NO-only tier decision
    const decision = decideNOOnly({
      yesPrice: m.yesPrice,
      noPrice: m.noPrice,
      ourProbabilityYes: ourProbYes,
      verdict,
      threshold,
      maxEntryPrice: ctx.config.strategy.maxEntryPrice,
    });

    if (decision.action !== "BUY_NO") {
      stats.skipped++;
      const key = decision.reason.split(" ")[0] ?? "other";
      stats.skipReasons[key] = (stats.skipReasons[key] ?? 0) + 1;
      log.debug("strategy skip", { question: m.question.slice(0, 60), reason: decision.reason });
      continue;
    }

    // 7. Skip if we already hold this token
    if (m.noTokenId && heldTokens.has(m.noTokenId)) {
      stats.skipped++;
      stats.skipReasons.already_held = (stats.skipReasons.already_held ?? 0) + 1;
      continue;
    }

    if (!m.noTokenId || !m.conditionId) {
      stats.skipped++;
      stats.skipReasons.missing_token = (stats.skipReasons.missing_token ?? 0) + 1;
      continue;
    }

    stats.tier1Confirmed++;
    log.info("strategy BUY_NO candidate", {
      city: cityHit.name,
      question: m.question.slice(0, 80),
      noPrice: m.noPrice,
      ourProbYes,
      verdict,
      threshold: threshold.display,
      targetDate,
    });

    // 8. Build intent — BUY NO shares at the current noPrice (marketable GTC
    //    at the ask is finalized by the runner after fetching the live book).
    //    Initial size is computed from MAX_BET_PER_MARKET; the risk layer may
    //    cap it further.
    const maxBet = ctx.config.risk.maxBetPerMarket;
    const rawSize = Math.floor((maxBet / m.noPrice) * 100) / 100;
    intents.push({
      tokenId: m.noTokenId,
      side: Side.BUY, // buying NO shares
      price: m.noPrice,
      size: rawSize,
      tickSize: m.tickSize,
      negRisk: m.negRisk,
      conditionId: m.conditionId,
    });
  }

  return {
    intents,
    notes: `strategy: ${intents.length} BUY_NO candidate(s)`,
    stats,
  };
}

function hoursBetween(from: Date, toDateStr: string): number | null {
  // targetDate is YYYY-MM-DD; assume market resolves at end of that day UTC
  const target = new Date(`${toDateStr}T23:59:59Z`);
  if (isNaN(target.getTime())) return null;
  return (target.getTime() - from.getTime()) / (1000 * 60 * 60);
}
