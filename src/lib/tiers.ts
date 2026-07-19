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
}

/**
 * NO-only strategy:
 *   We BUY NO when ALL of the following hold:
 *     1. NO is heavily favored: noPrice ∈ [0.90, 0.99)
 *     2. Ensemble agrees YES is unlikely: ourProbabilityYes ≤ 0.10
 *     3. Verdict = "confirmed" (primary + ensemble agree within 2°C, and the
 *        forecast confirms the NO outcome)
 *
 * "Confirmed NO outcome" means: the forecast says the YES condition will NOT
 * occur. For a "highest temp >= X" question, that means forecast < X.
 * (computeVerdict returns "confirmed" when source satisfies the OP — so we
 * need to interpret carefully: for >=, confirmed means YES is likely. To get
 * NO confirmation, we want verdict to be "contradicts" — i.e. the forecast
 * contradicts YES.)
 *
 * To avoid this confusion, we reframe: the strategy wants to BUY NO when the
 * ensemble says YES is unlikely. That is captured by ourProbabilityYes ≤ 0.10.
 * The verdict is an additional sanity check on the primary forecast.
 */
export function decideNOOnly(input: TierInput): TierDecision {
  const { noPrice, ourProbabilityYes, verdict, threshold } = input;

  // 1. NO must be in the tradeable band
  if (noPrice < 0.9) {
    return { action: "SKIP", reason: `noPrice ${noPrice.toFixed(3)} < 0.90` };
  }
  if (noPrice >= 0.99) {
    return { action: "SKIP", reason: `noPrice ${noPrice.toFixed(3)} >= 0.99 (no edge left)` };
  }

  // 2. Ensemble must agree YES is unlikely
  if (ourProbabilityYes === null) {
    return { action: "SKIP", reason: "no ensemble data" };
  }
  if (ourProbabilityYes > 0.1) {
    return {
      action: "SKIP",
      reason: `ensemble says YES is ${Math.round(ourProbabilityYes * 100)}% likely (want ≤10%)`,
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
