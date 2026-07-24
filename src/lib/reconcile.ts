import { log } from "./logger.js";
import { appendExit, type ExitRecord, type Position } from "./state.js";

const GAMMA_BASE = "https://gamma-api.polymarket.com";

interface GammaMarketResponse {
  conditionId?: string;
  question?: string;
  closed?: boolean;
  outcomes?: string;       // JSON-encoded array of labels
  outcomePrices?: string;  // JSON-encoded array of prices
  clobTokenIds?: string;   // JSON-encoded array of [yesTokenId, noTokenId] per bracket
  closedTime?: string;
}

interface ReconcileResult {
  resolved: Position[];
  remaining: Position[];
  exits: ExitRecord[];
}

/**
 * Checks each position against Gamma to see if its market has closed.
 * Closed positions are removed and their P&L is recorded in exits.json.
 *
 * @param positions  All currently-held positions
 * @returns Object with resolved positions removed and remaining kept
 */
export async function reconcilePositions(
  positions: Position[],
): Promise<ReconcileResult> {
  if (positions.length === 0) {
    return { resolved: [], remaining: [], exits: [] };
  }

  const resolved: Position[] = [];
  const remaining: Position[] = [];
  const exits: ExitRecord[] = [];
  const now = new Date().toISOString();

  for (const pos of positions) {
    // Can't reconcile without a conditionId
    if (!pos.conditionId || pos.conditionId.length < 10) {
      remaining.push(pos);
      continue;
    }

    try {
      // Gamma's /markets endpoint only returns active markets by default.
      // Closed markets need the closed=true filter. Query both if needed.
      let market: GammaMarketResponse | null = null;

      // First try: open market
      const url1 = `${GAMMA_BASE}/markets?condition_ids=${pos.conditionId}`;
      const resp1 = await fetch(url1, {
        headers: { "User-Agent": "polymarket-bot/0.3" },
        signal: AbortSignal.timeout(10_000),
      });
      if (resp1.ok) {
        const markets1 = (await resp1.json()) as GammaMarketResponse[];
        if (markets1 && markets1.length > 0) {
          market = markets1[0];
        }
      }

      // If not found as active, try closed market
      if (!market) {
        const url2 = `${GAMMA_BASE}/markets?condition_ids=${pos.conditionId}&closed=true`;
        const resp2 = await fetch(url2, {
          headers: { "User-Agent": "polymarket-bot/0.3" },
          signal: AbortSignal.timeout(10_000),
        });
        if (resp2.ok) {
          const markets2 = (await resp2.json()) as GammaMarketResponse[];
          if (markets2 && markets2.length > 0) {
            market = markets2[0];
          }
        }
      }

      if (!market) {
        // Market not found on Gamma at all — keep position, don't guess
        remaining.push(pos);
        continue;
      }

      if (!market.closed) {
        // Market still open — keep position for take-profit monitoring
        remaining.push(pos);
        continue;
      }

      // Market is closed — determine the outcome
      const outcome = determineOutcome(market, pos.tokenId);

      if (outcome === "ambiguous") {
        log.warn("reconcile: market closed but outcome ambiguous, keeping position", {
          conditionId: pos.conditionId.slice(0, 20),
          question: (pos.question || market.question || "").slice(0, 60),
          outcomePrices: market.outcomePrices,
        });
        remaining.push(pos);
        continue;
      }

      // Position resolved — compute P&L
      const noWon = outcome === "no";
      const proceeds = noWon ? pos.size : 0;   // NO shares pay $1 each if NO wins
      const pnl = proceeds - pos.cost;

      const exitRecord: ExitRecord = {
        question: pos.question || market.question || "",
        conditionId: pos.conditionId,
        tokenId: pos.tokenId,
        entryPrice: pos.entryPrice,
        exitPrice: noWon ? 1.0 : 0.0,
        size: pos.size,
        cost: pos.cost,
        proceeds,
        pnl,
        reason: noWon ? "resolution_no" : "resolution_yes",
        exitedAt: now,
      };

      exits.push(exitRecord);
      resolved.push(pos);

      log.info("reconcile: position RESOLVED", {
        question: (pos.question || market.question || "").slice(0, 60),
        outcome: noWon ? "NO won (+)" : "YES won (-)",
        pnl: pnl.toFixed(4),
        entryPrice: pos.entryPrice,
      });
    } catch (e) {
      log.warn("reconcile: error checking market, keeping position", {
        conditionId: pos.conditionId.slice(0, 20),
        error: e instanceof Error ? e.message : String(e),
      });
      remaining.push(pos);
    }
  }

  // Write exits to disk
  for (const exit of exits) {
    appendExit(exit);
  }

  if (resolved.length > 0) {
    log.info(`reconcile: ${resolved.length} position(s) resolved, ${remaining.length} remaining`);
  }

  return { resolved, remaining, exits };
}

/**
 * Determines whether our NO position won or lost from a closed Gamma market.
 *
 * Polymarket weather markets have 11 outcomes (temperature brackets), each
 * with its own YES/NO token pair. When the market resolves, one bracket's
 * YES token goes to $1.00 and all others go to $0.00. Our bot holds NO
 * tokens for a specific bracket — if that bracket's YES token is $1.00,
 * our NO is worthless (loss). If our bracket's YES token is $0.00, our NO
 * pays $1 (win).
 *
 * We match the position's tokenId against clobTokenIds to find which bracket
 * we hold, then check that bracket's YES/NO prices.
 *
 * Falls back to the legacy 2-outcome logic for binary (non-weather) markets.
 *
 * Returns "no" (our NO won), "yes" (YES won, our NO is worthless), or "ambiguous".
 */
function determineOutcome(
  market: GammaMarketResponse,
  positionTokenId: string,
): "yes" | "no" | "ambiguous" {
  let prices: number[] = [];
  let labels: string[] = [];
  let clobTokenIds: string[] = [];

  try {
    prices = typeof market.outcomePrices === "string"
      ? JSON.parse(market.outcomePrices)
      : market.outcomePrices ?? [];
  } catch { /* ignore */ }

  try {
    labels = typeof market.outcomes === "string"
      ? JSON.parse(market.outcomes)
      : market.outcomes ?? [];
  } catch { /* ignore */ }

  try {
    clobTokenIds = typeof market.clobTokenIds === "string"
      ? JSON.parse(market.clobTokenIds)
      : market.clobTokenIds ?? [];
  } catch { /* ignore */ }

  if (prices.length < 2) return "ambiguous";

  // Multi-bracket market: 11 outcomes, each with [yesTokenId, noTokenId].
  // clobTokenIds is a flat array: [yes0, no0, yes1, no1, ...]
  // Find the bracket whose NO token matches our position's tokenId.
  if (clobTokenIds.length >= 2) {
    const RESOLVE_THRESHOLD = 0.95; // slightly below 1.0 to catch near-final resolutions
    for (let i = 0; i < clobTokenIds.length; i += 2) {
      const noTokenId = clobTokenIds[i + 1];
      if (noTokenId === positionTokenId) {
        // Found our bracket. Check the YES outcome price.
        // For multi-bracket markets, outcomePrices[i/2] is the YES price
        // for this bracket (or prices[i] if the array is interleaved).
        // Gamma's outcomePrices is flat: [yes0, no0, yes1, no1, ...] matching clobTokenIds.
        const bracketIdx = i; // index into the prices array (yes at even, no at odd)
        const yesPrice = Number(prices[bracketIdx] ?? 0);
        const noPrice = Number(prices[bracketIdx + 1] ?? 0);
        if (Number.isFinite(yesPrice) && yesPrice >= RESOLVE_THRESHOLD) {
          return "yes"; // YES won, our NO is worthless
        }
        if (Number.isFinite(noPrice) && noPrice >= RESOLVE_THRESHOLD) {
          return "no"; // NO won, our shares pay $1
        }
        return "ambiguous";
      }
    }
    // Token not found in clobTokenIds — fall through to legacy logic
  }

  // Legacy 2-outcome binary market (YES at index 0, NO at index 1)
  const yesIdx = labels.findIndex((l) => l.toLowerCase() === "yes");
  const noIdx = labels.findIndex((l) => l.toLowerCase() === "no");

  const yesPrice = Number(prices[yesIdx >= 0 ? yesIdx : 0]);
  const noPrice = Number(prices[noIdx >= 0 ? noIdx : 1]);

  if (!Number.isFinite(yesPrice) || !Number.isFinite(noPrice)) return "ambiguous";

  if (yesPrice >= 0.99) return "yes";
  if (noPrice >= 0.99) return "no";

  return "ambiguous";
}
