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
    // Also enforce a minimum — markets resolving too soon have extreme
    // intraday order book volatility that can trigger false stop-losses.
    // The Denver 72-73°F false stop (Aug 4) was entered ~1-2h before
    // resolution; the bot was right (actual max 74.4°F, NO won) but the
    // stop-loss fired on intraday panic at $0.493.
    if (hoursToResolution < config.strategy.minHoursToResolution) {
      stats.skipped++;
      stats.skipReasons.too_close = (stats.skipReasons.too_close ?? 0) + 1;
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
      config.strategy.modelErrorMarginC,
      config.strategy.minStdC,
      hoursToResolution ?? undefined,
      config.strategy.horizonScaleFactor,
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
    // C-market 1°C brackets have a flat P(YES) distribution (8-11% across
    // every bracket) because the sigma spreads probability too evenly.
    // Tighten to 8% for C-market brackets to skip marginal candidates.
    // F-market 2°F brackets keep the 10% threshold — they have genuine
    // variation and fewer false-positive losses.
    // The 3 C-market losses (KL 9.2%, HK 8.3%, Wuhan 9.1%) all had
    // P(YES) between 8-9.5% — this threshold would have skipped all three.
    const isCMarketBracket = threshold.unit === "C" && (threshold.op === "==" || threshold.op === "between");
    const maxProbYes = isCMarketBracket ? 0.08 : 0.10;

    const decision = decideNOOnly({
      yesPrice: m.yesPrice,
      noPrice: m.noPrice,
      ourProbabilityYes: ourProbYes,
      verdict,
      threshold,
      maxEntryPrice: ctx.config.strategy.maxEntryPrice,
      maxProbYes,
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
      threshold: threshold.display,
      targetDate,
      ensemble: {
        mean: ensemble.mean,
        std: ensemble.std,
        members: ensemble.members,
        unit: ensemble.unit,
      },
      ourProbYes,
      verdict,
    });

    // 8. Build intent — BUY NO shares at the current noPrice (marketable GTC
    //    at the ask is finalized by the runner after fetching the live book).
    //    Initial size is computed from MAX_BET_PER_MARKET; the risk layer may
    //    cap it further.
    const maxBet = ctx.config.risk.maxBetPerMarket;
    const rawSize = Math.floor((maxBet / m.noPrice) * 100) / 100;
    const score = (1 - m.noPrice) * (1 - ourProbYes);
    intents.push({
      tokenId: m.noTokenId,
      side: Side.BUY, // buying NO shares
      price: m.noPrice,
      size: rawSize,
      tickSize: m.tickSize,
      negRisk: m.negRisk,
      conditionId: m.conditionId,
      city: cityHit.name,
      targetDate,
      question: m.question,
      ourProbYes,
      score,
    });
  }

  // ── Post-processing: deduplicate + rank ──────────────────────────────

  // Step A: Skip city/date combos already held
  const heldCityDates = new Set(
    ctx.positions.positions
      .filter((p) => p.city && p.targetDate)
      .map((p) => `${p.city}|${p.targetDate}`),
  );
  let filtered = intents.filter((i) => {
    if (!i.city || !i.targetDate) return true; // can't check, keep it
    return !heldCityDates.has(`${i.city}|${i.targetDate}`);
  });
  const dedupRemoved = intents.length - filtered.length;
  if (dedupRemoved > 0) {
    log.info(`strategy: removed ${dedupRemoved} candidate(s) for already-held city/date combos`);
  }

  // Step B: Keep only the best candidate per city/date
  // (MAX_POSITIONS_PER_CITY_DATE=1 is enforced by keeping only the
  // highest-scored entry per city|date key)
  const byCityDate = new Map<string, RiskExtendedIntent>();
  for (const intent of filtered) {
    const key = intent.city && intent.targetDate ? `${intent.city}|${intent.targetDate}` : intent.tokenId;
    const existing = byCityDate.get(key);
    if (!existing || (intent.score ?? 0) > (existing.score ?? 0)) {
      byCityDate.set(key, intent);
    }
  }
  filtered = [...byCityDate.values()];

  // Step C: Sort by composite score descending (edge × confidence)
  filtered.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

  if (filtered.length > 0) {
    log.info(`strategy: ${filtered.length} ranked candidate(s) after dedup`, {
      top: filtered.slice(0, 5).map((i) => ({
        city: i.city,
        date: i.targetDate,
        score: i.score?.toFixed(4),
        noPrice: i.price,
      })),
    });
  }

  return {
    intents: filtered,
    notes: `strategy: ${filtered.length} ranked BUY_NO candidate(s) (from ${intents.length} raw, ${dedupRemoved} deduped)`,
    stats,
  };
}

function hoursBetween(from: Date, toDateStr: string): number | null {
  // targetDate is YYYY-MM-DD; assume market resolves at end of that day UTC
  const target = new Date(`${toDateStr}T23:59:59Z`);
  if (isNaN(target.getTime())) return null;
  return (target.getTime() - from.getTime()) / (1000 * 60 * 60);
}
