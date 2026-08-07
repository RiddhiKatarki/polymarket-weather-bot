import type { Threshold } from "./market-parser.js";

export type TierDecision =
  | { action: "BUY_NO"; reason: string }
  | { action: "SKIP"; reason: string };

export interface TierInput {
  yesPrice: number;
  noPrice: number;
  ourProbabilityYes: number | null; // from ensemble, [0,1]
  verdict: "confirmed" | "contradicts" | "uncertain";
  threshold: Threshold;
  /**
   * Inclusive upper bound on noPrice for the tradeable band. Markets above
   * this are skipped (no edge left / PM cap blocks fills). Default 0.97.
   */
  maxEntryPrice?: number;
  /**
   * Maximum P(YES) to enter. Default 0.10. Tightened to 0.08 for C-market
   * 1°C brackets where the flat sigma distribution makes every bracket
   * look equally marginal (8-11%). The 3 C-market losses (KL 9.2%,
   * HK 8.3%, Wuhan 9.1%) all had P(YES) between 8-9.5%.
   */
  maxProbYes?: number;
}

/**
 * NO-only strategy:
 *   We BUY NO when ALL of the following hold:
 *     1. NO is in the tradeable band: noPrice ∈ [0.90, maxEntryPrice)
 *        Default maxEntryPrice is 0.97. Markets priced higher cluster near
 *        0.99-1.00 where slippage eats the edge and PM's hard cap at 0.99
 *        blocks fills. Lower entries (0.90-0.97) have better economics AND
 *        actual two-sided liquidity.
 *     2. Ensemble agrees YES is unlikely: ourProbabilityYes ≤ 0.10
 *     3. Verdict = "contradicts" (primary + ensemble agree within 2°C, and
 *        the agreed forecast contradicts the YES outcome)
 */
export function decideNOOnly(input: TierInput): TierDecision {
  const { noPrice, ourProbabilityYes, verdict, threshold } = input;
  const maxEntry = input.maxEntryPrice ?? 0.97;

  // 1. NO must be in the tradeable band
  if (noPrice < 0.9) {
    return { action: "SKIP", reason: `noPrice ${noPrice.toFixed(3)} < 0.90` };
  }
  if (noPrice >= maxEntry) {
    return { action: "SKIP", reason: `noPrice ${noPrice.toFixed(3)} >= ${maxEntry} (strategy max entry)` };
  }

  // 2. Ensemble must agree YES is unlikely
  if (ourProbabilityYes === null) {
    return { action: "SKIP", reason: "no ensemble data" };
  }
  const maxProb = input.maxProbYes ?? 0.10;
  if (ourProbabilityYes > maxProb) {
    return {
      action: "SKIP",
      reason: `ensemble says YES is ${Math.round(ourProbabilityYes * 100)}% likely (want ≤${Math.round(maxProb * 100)}%)`,
    };
  }

  // 3. Verdict must confirm NO outcome — for a >= market that means the
  //    forecast contradicts the YES condition (verdict === "contradicts").
  //    For a <= market, YES means "below the threshold", so confirmed means
  //    YES is likely — we'd want contradicts for NO.
  //    In both cases, we want the forecast to contradict YES.
  if (verdict !== "contradicts") {
    return {
      action: "SKIP",
      reason: `verdict=${verdict} (need "contradicts" to confirm NO outcome)`,
    };
  }

  return {
    action: "BUY_NO",
    reason: `NO@${noPrice.toFixed(2)} | ourProb(YES)=${Math.round((ourProbabilityYes ?? 0) * 100)}% | verdict contradicts YES | thresh ${threshold.display}`,
  };
}

/**
 * Take-profit trigger: if NO best bid >= takeProfitPrice (default 0.99), exit.
 */
export function shouldTakeProfit(noBestBid: number, takeProfitPrice: number): boolean {
  return noBestBid >= takeProfitPrice;
}

/**
 * Stop-loss trigger: if NO best bid <= stopLossPrice (default 0.50), exit.
 * Mirror of shouldTakeProfit. At 0.50 the market says YES is a coin-flip —
 * the original <=10% P(YES) thesis is broken, so crystallize and free the slot.
 */
export function shouldStopLoss(noBestBid: number, stopLossPrice: number): boolean {
  return noBestBid <= stopLossPrice;
}
