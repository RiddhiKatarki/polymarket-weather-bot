import type { Config } from "../config.js";
import type { OrderIntent } from "./polymarket-client.js";
import type { PositionsState } from "./state.js";
import { log } from "./logger.js";
import { lookupCity } from "./cities.js";

export interface RiskDecision {
  allowed: boolean;
  reasons: string[];
  capped: boolean;
  cappedIntent?: OrderIntent;
}

/**
 * Evaluates a single intended order against all configured risk caps.
 * Returns the decision and (if applicable) a capped version of the intent.
 */
export function evaluateIntent(
  intent: OrderIntent,
  state: PositionsState,
  config: Config,
): RiskDecision {
  const r = config.risk;
  const reasons: string[] = [];

  // 1. Price band
  if (intent.price < r.minPrice || intent.price > r.maxPrice) {
    reasons.push(
      `price ${intent.price} outside band [${r.minPrice}, ${r.maxPrice}]`,
    );
  }

  // 2. Min order size
  if (intent.size < r.minOrderSize) {
    reasons.push(`size ${intent.size} below min ${r.minOrderSize}`);
  }

  // 3. Per-bet cap — also determines the capped size we'd allow.
  const notional = intent.price * intent.size;
  let cappedSize = intent.size;
  if (notional > r.maxBetPerMarket) {
    cappedSize = Math.floor((r.maxBetPerMarket / intent.price) * 100) / 100;
    if (cappedSize < r.minOrderSize) {
      reasons.push(
        `capped size ${cappedSize} fell below min ${r.minOrderSize} (notional ${notional} > ${r.maxBetPerMarket})`,
      );
    }
  }

  // 4. Per-market position cap (BUY only — existing position + new notional)
  if (intent.side === "BUY") {
    const existing = state.positions
      .filter((p) => p.tokenId === intent.tokenId)
      .reduce((sum, p) => sum + p.cost, 0);
    const newNotional = intent.price * cappedSize;
    if (existing + newNotional > r.maxPositionPerMarket) {
      const remaining = Math.max(0, r.maxPositionPerMarket - existing);
      const roomSize = Math.floor((remaining / intent.price) * 100) / 100;
      if (roomSize >= r.minOrderSize) {
        cappedSize = roomSize;
      } else {
        reasons.push(
          `position cap reached: existing $${existing.toFixed(2)} + new $${newNotional.toFixed(2)} > $${r.maxPositionPerMarket}`,
        );
      }
    }
  }

  // 5. Daily loss stop — once realized P&L today is below -stop, no new buys.
  if (intent.side === "BUY" && state.realizedPnlToday <= -r.dailyLossStop) {
    reasons.push(
      `daily loss stop hit: realizedPnlToday ${state.realizedPnlToday} <= -${r.dailyLossStop}`,
    );
  }

  if (reasons.length > 0) {
    return { allowed: false, reasons, capped: false };
  }

  const capped = cappedSize < intent.size;
  return {
    allowed: true,
    reasons: [],
    capped,
    cappedIntent: capped ? { ...intent, size: cappedSize } : intent,
  };
}

/**
 * Enforces maxConcurrentMarkets: if we already hold positions in N markets and
 * a new BUY would open an (N+1)th, reject it.
 */
export function enforceConcurrentMarkets(
  intent: OrderIntent,
  state: PositionsState,
  config: Config,
): RiskDecision {
  if (intent.side !== "BUY") return { allowed: true, reasons: [], capped: false };
  const heldMarkets = new Set(state.positions.map((p) => p.conditionId));
  if (heldMarkets.size >= config.risk.maxConcurrentMarkets) {
    // If this token belongs to a market we already hold, allow; else reject.
    // The strategy layer should attach conditionId so we can check; otherwise reject.
    return {
      allowed: false,
      reasons: [
        `maxConcurrentMarkets (${config.risk.maxConcurrentMarkets}) reached; need conditionId on intent to allow adds`,
      ],
      capped: false,
    };
  }
  return { allowed: true, reasons: [], capped: false };
}

export interface RiskExtendedIntent extends OrderIntent {
  conditionId?: string;
  city?: string;
  targetDate?: string;
  question?: string;
  ourProbYes?: number;
  score?: number;
}

export function evaluateWithConcurrency(
  intent: RiskExtendedIntent,
  state: PositionsState,
  config: Config,
): RiskDecision {
  if (intent.side === "BUY" && intent.conditionId) {
    // Count both filled positions AND resting open orders toward concurrency.
    // A resting GTC order represents committed capital — if it fills later,
    // the bot holds that position. Counting it prevents over-allocation.
    const heldMarkets = new Set<string>([
      ...state.positions.map((p) => p.conditionId),
      ...(state.openOrders ?? []).map((o) => o.conditionId),
    ]);
    const alreadyHeld = heldMarkets.has(intent.conditionId);
    if (!alreadyHeld && heldMarkets.size >= config.risk.maxConcurrentMarkets) {
      return {
        allowed: false,
        reasons: [
          `maxConcurrentMarkets (${config.risk.maxConcurrentMarkets}) reached; cannot open new market ${intent.conditionId}`,
        ],
        capped: false,
      };
    }
  }

  // Per-city/date overlap check: skip if we already hold enough positions
  // for this city on this date.
  if (intent.side === "BUY" && intent.city && intent.targetDate) {
    const key = `${intent.city}|${intent.targetDate}`;
    const heldForCityDate = state.positions.filter(
      (p) => p.city && p.targetDate && `${p.city}|${p.targetDate}` === key,
    ).length;
    if (heldForCityDate >= config.strategy.maxPositionsPerCityDate) {
      return {
        allowed: false,
        reasons: [
          `maxPositionsPerCityDate (${config.strategy.maxPositionsPerCityDate}) reached for ${intent.city} on ${intent.targetDate}`,
        ],
        capped: false,
      };
    }
  }

  // Per-region concurrency cap: limit correlated exposure within a weather
  // region. Cities in the same region share weather systems (heat domes,
  // fronts) — a single model bias event can cause multiple simultaneous
  // losses. Capping per-region prevents one bad weather day from cascading.
  if (intent.side === "BUY" && intent.city && config.risk.maxPerRegion > 0) {
    const cityRecord = lookupCity(intent.city);
    const region = cityRecord?.region;
    if (region) {
      const heldMarketsInRegion = new Set<string>([
        ...state.positions
          .filter((p) => {
            if (!p.city) return false;
            const pr = lookupCity(p.city);
            return pr?.region === region;
          })
          .map((p) => p.conditionId),
        ...(state.openOrders ?? [])
          .filter((o) => {
            if (!o.city) return false;
            const pr = lookupCity(o.city);
            return pr?.region === region;
          })
          .map((o) => o.conditionId),
      ]);
      const alreadyHeldInRegion = intent.conditionId
        ? heldMarketsInRegion.has(intent.conditionId)
        : false;
      if (!alreadyHeldInRegion && heldMarketsInRegion.size >= config.risk.maxPerRegion) {
        return {
          allowed: false,
          reasons: [
            `maxPerRegion (${config.risk.maxPerRegion}) reached for region ${region}; cannot open new market`,
          ],
          capped: false,
        };
      }
    }
  }

  return evaluateIntent(intent, state, config);
}

/**
 * Given an order book and an intended price, simulate what price we'd actually
 * fill at (worst price across the size we need). Returns null if the book
 * can't fill the size at all.
 */
export function simulateFillPrice(
  book: { bids: { price: string; size: string }[]; asks: { price: string; size: string }[] },
  side: "BUY" | "SELL",
  size: number,
): number | null {
  // Sort asks ascending (lowest first) and bids descending (highest first)
  // so we always walk from the best price. The CLOB API may return levels
  // in arbitrary order — sorting ensures we fill at the best available prices.
  const levels = side === "BUY"
    ? [...book.asks].sort((a, b) => Number(a.price) - Number(b.price))
    : [...book.bids].sort((a, b) => Number(b.price) - Number(a.price));
  let remaining = size;
  let weightedSum = 0;
  for (const lvl of levels) {
    const p = Number(lvl.price);
    const s = Number(lvl.size);
    if (!Number.isFinite(p) || !Number.isFinite(s)) continue;
    const take = Math.min(remaining, s);
    weightedSum += p * take;
    remaining -= take;
    if (remaining <= 0) break;
  }
  if (remaining > 0) return null;
  return weightedSum / size;
}

export function rejectOnSlippage(
  intendedPrice: number,
  simulatedFill: number | null,
  config: Config,
): { reject: boolean; reason?: string } {
  if (simulatedFill === null) return { reject: true, reason: "book cannot fill size" };
  const slip = Math.abs(simulatedFill - intendedPrice);
  if (slip > config.risk.maxSlippage) {
    log.warn("slippage exceeded", {
      intendedPrice,
      simulatedFill,
      slip,
      max: config.risk.maxSlippage,
    });
    return { reject: true, reason: `slippage ${slip.toFixed(4)} > ${config.risk.maxSlippage}` };
  }
  return { reject: false };
}

/**
 * Extract the genuine best (highest) bid from an order book.
 *
 * The Polymarket CLOB returns bid levels in non-standard order (sometimes
 * lowest-first) — see commit b95134e for the same class of bug on the asks
 * side. Naive `book.bids[0]` reads the WORST bid, not the best. This helper
 * is the safe way to read top-of-book for trigger logic (take-profit,
 * stop-loss). Mirrors the sort-first pattern of simulateFillPrice above but
 * returns just the max instead of walking levels.
 *
 * Returns null for empty books. Skips NaN/non-finite prices defensively.
 */
export function getBestBid(book: { bids: { price: string }[] }): number | null {
  let best = -Infinity;
  for (const b of book.bids) {
    const p = Number(b.price);
    if (Number.isFinite(p) && p > best) best = p;
  }
  return best === -Infinity ? null : best;
}
