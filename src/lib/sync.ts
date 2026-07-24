import type { ClobClient } from "@polymarket/clob-client-v2";
import { getOpenOrdersList, cancelOrderById, getOrderTrades } from "./polymarket-client.js";
import type { PositionsState, Position, OpenOrderRecord } from "./state.js";
import { log } from "./logger.js";

const STALE_ORDER_MS = 4 * 60 * 60 * 1000; // 4 hours
const DATA_API = "https://data-api.polymarket.com";

export interface OrderSyncResult {
  cancelled: number;
  lateFillsDetected: number;
  openCount: number;
}

/**
 * Runs at the start of each scan cycle:
 *   1. Cancel resting GTC orders older than 4 hours
 *   2. Detect late fills on resting orders (filled between cycles)
 *   3. Detect untracked open orders (from previous cycles or manual)
 *
 * Mutates positions.openOrders and positions.positions in place.
 */
export async function syncOrders(
  client: ClobClient,
  positions: PositionsState,
): Promise<OrderSyncResult> {
  let cancelled = 0;
  let lateFillsDetected = 0;
  const now = Date.now();

  // 1. Process tracked open orders — check for late fills and stale orders
  const stillOpen: OpenOrderRecord[] = [];
  for (const order of positions.openOrders) {
    const age = now - new Date(order.postedAt).getTime();

    // Get current order status from CLOB
    let liveOrders: Awaited<ReturnType<typeof getOpenOrdersList>>;
    try {
      liveOrders = await getOpenOrdersList(client);
    } catch {
      liveOrders = [];
    }
    const liveOrder = liveOrders.find((o) => o.id === order.orderId);

    if (!liveOrder) {
      // Order not in CLOB anymore — either fully filled, cancelled, or expired.
      // Check for trades to see if it filled after our last check.
      const trades = await getOrderTrades(client, order.tokenId);
      const relevantTrades = trades.filter(
        (t) => t.side?.toUpperCase() === "BUY" || t.side?.toUpperCase() === "SELL",
      );
      if (relevantTrades.length > 0) {
        // Assume the order filled — record as position
        const lastTrade = relevantTrades[0];
        const fillSize = Number(lastTrade.size);
        const fillPrice = Number(lastTrade.price);
        if (fillSize > 0 && Number.isFinite(fillPrice)) {
          const pos: Position = {
            conditionId: order.conditionId,
            marketId: "",
            marketSlug: "",
            eventSlug: "",
            question: order.question,
            city: order.city,
            targetDate: order.targetDate,
            tokenId: order.tokenId,
            side: "NO",
            entryPrice: fillPrice,
            size: fillSize,
            cost: fillPrice * fillSize,
            tickSize: order.tickSize,
            negRisk: order.negRisk,
            openedAt: lastTrade.match_time || new Date().toISOString(),
            orderId: order.orderId,
          };
          positions.positions.push(pos);
          lateFillsDetected++;
          log.info("syncOrders: late fill detected", {
            orderId: order.orderId,
            tokenId: order.tokenId.slice(0, 20),
            size: fillSize,
            price: fillPrice,
          });
        }
      }
      // Order is gone from CLOB — don't track anymore
      continue;
    }

    // Order still exists in CLOB — check for partial fills
    const totalMatched = Number(liveOrder.size_matched) || 0;
    const originalSize = Number(liveOrder.original_size) || (order.size + totalMatched);
    const previouslyMatched = originalSize - order.size;
    const newFills = totalMatched - previouslyMatched;

    if (newFills > 0.01) {
      // Late partial fill — record the newly filled portion
      const trades = await getOrderTrades(client, order.tokenId);
      const recentTrade = trades.find((t) => Number(t.size) > 0);
      const fillPrice = recentTrade ? Number(recentTrade.price) : order.price;
      if (Number.isFinite(fillPrice) && fillPrice > 0) {
        const pos: Position = {
          conditionId: order.conditionId,
          marketId: "",
          marketSlug: "",
          eventSlug: "",
          question: order.question,
          city: order.city,
          targetDate: order.targetDate,
          tokenId: order.tokenId,
          side: "NO",
          entryPrice: fillPrice,
          size: newFills,
          cost: fillPrice * newFills,
          tickSize: order.tickSize,
          negRisk: order.negRisk,
          openedAt: new Date().toISOString(),
          orderId: order.orderId,
        };
        positions.positions.push(pos);
        lateFillsDetected++;
        log.info("syncOrders: late partial fill", {
          orderId: order.orderId,
          newShares: newFills,
          remaining: originalSize - totalMatched,
        });
      }
      // Update remaining size
      order.size = originalSize - totalMatched;
    }

    // Cancel if stale (>4h) and no remaining fills expected
    if (age > STALE_ORDER_MS) {
      const ok = await cancelOrderById(client, order.orderId);
      if (ok) {
        cancelled++;
        log.info("syncOrders: cancelled stale order", {
          orderId: order.orderId,
          ageHours: (age / 3_600_000).toFixed(1),
          remainingSize: order.size,
        });
      }
      continue;
    }

    stillOpen.push(order);
  }
  positions.openOrders = stillOpen;

  // 2. Detect untracked open orders (not in our openOrders list)
  let liveOrders: Awaited<ReturnType<typeof getOpenOrdersList>>;
  try {
    liveOrders = await getOpenOrdersList(client);
  } catch {
    liveOrders = [];
  }
  const trackedIds = new Set(positions.openOrders.map((o) => o.orderId));
  for (const liveOrder of liveOrders) {
    if (trackedIds.has(liveOrder.id)) continue;

    // Untracked order — check if it has fills
    const matched = Number(liveOrder.size_matched) || 0;
    if (matched > 0) {
      const trades = await getOrderTrades(client, liveOrder.asset_id);
      const recentTrade = trades.find((t) => Number(t.size) > 0);
      const fillPrice = recentTrade ? Number(recentTrade.price) : Number(liveOrder.price);
      const pos: Position = {
        conditionId: "",
        marketId: "",
        marketSlug: "",
        eventSlug: "",
        question: "untracked order",
        city: "",
        targetDate: "",
        tokenId: liveOrder.asset_id,
        side: "NO",
        entryPrice: fillPrice,
        size: matched,
        cost: fillPrice * matched,
        tickSize: "0.01",
        negRisk: false,
        openedAt: new Date(liveOrder.created_at * 1000).toISOString(),
        orderId: liveOrder.id,
      };
      positions.positions.push(pos);
      lateFillsDetected++;
      log.warn("syncOrders: untracked order with fills detected", {
        orderId: liveOrder.id,
        tokenId: liveOrder.asset_id.slice(0, 20),
        matched,
      });
    }

    // Cancel if stale
    const orderAge = now - liveOrder.created_at * 1000;
    if (orderAge > STALE_ORDER_MS) {
      const ok = await cancelOrderById(client, liveOrder.id);
      if (ok) {
        cancelled++;
        log.info("syncOrders: cancelled untracked stale order", {
          orderId: liveOrder.id,
          ageHours: (orderAge / 3_600_000).toFixed(1),
        });
      }
    } else {
      // Track it going forward
      positions.openOrders.push({
        orderId: liveOrder.id,
        tokenId: liveOrder.asset_id,
        price: Number(liveOrder.price),
        size: Number(liveOrder.original_size) - matched,
        conditionId: "",
        city: "",
        targetDate: "",
        question: "untracked",
        tickSize: "0.01",
        negRisk: false,
        postedAt: new Date(liveOrder.created_at * 1000).toISOString(),
      });
    }
  }

  return {
    cancelled,
    lateFillsDetected,
    openCount: positions.openOrders.length,
  };
}

interface DataApiPosition {
  asset: string;
  size: number;
  avgPrice: number;
  curPrice: number;
  conditionId: string;
  outcome: string;
  title: string;
  redeemable: boolean;
}

export interface PositionSyncResult {
  added: Position[];
  removed: string[]; // tokenIds removed
  corrected: number; // count of size corrections from API ground truth
  deduplicated: number; // count of duplicate entries merged
}

/**
 * Runs at the start of each monitor cycle:
 *   1. Fetch actual positions from Polymarket Data API
 *   2. Compare with positions.json
 *   3. Add untracked positions (late fills, manual trades)
 *   4. Remove phantom positions (already resolved/closed)
 *   5. Correct size mismatches (phantom sizes from old partial-fill bug)
 *   6. Deduplicate entries (same tokenId appearing more than once)
 */
export async function syncPositions(
  funderAddress: string,
  currentPositions: Position[],
): Promise<PositionSyncResult> {
  const added: Position[] = [];
  const removed: string[] = [];
  let corrected = 0;
  let deduplicated = 0;

  try {
    const resp = await fetch(
      `${DATA_API}/positions?user=${funderAddress}&limit=50`,
      { signal: AbortSignal.timeout(10_000) },
    );
    if (!resp.ok) {
      log.warn("syncPositions: Data API error", { status: resp.status });
      return { added, removed, corrected, deduplicated };
    }
    const apiPositions = (await resp.json()) as DataApiPosition[];

    // Build map of tracked tokenIds
    const trackedTokenIds = new Set(currentPositions.map((p) => p.tokenId));

    // Find untracked positions (in API but not in positions.json)
    for (const apiPos of apiPositions) {
      if (apiPos.redeemable) continue; // skip resolved/redeemable
      if (apiPos.size <= 0) continue;
      if (trackedTokenIds.has(apiPos.asset)) continue;

      // Untracked active position
      added.push({
        conditionId: apiPos.conditionId,
        marketId: "",
        marketSlug: "",
        eventSlug: "",
        question: apiPos.title || "synced from API",
        city: "",
        targetDate: "",
        tokenId: apiPos.asset,
        side: apiPos.outcome === "No" ? "NO" : "NO",
        entryPrice: apiPos.avgPrice,
        size: apiPos.size,
        cost: apiPos.avgPrice * apiPos.size,
        tickSize: "0.01",
        negRisk: false,
        openedAt: new Date().toISOString(),
      });
      log.info("syncPositions: untracked position found", {
        tokenId: apiPos.asset.slice(0, 20),
        title: apiPos.title?.slice(0, 50),
        size: apiPos.size,
      });
    }

    // Find phantom positions (in positions.json but not in API)
    const apiTokenIds = new Set(
      apiPositions.filter((p) => !p.redeemable && p.size > 0).map((p) => p.asset),
    );
    for (const pos of currentPositions) {
      if (!apiTokenIds.has(pos.tokenId) && !pos.tokenId.startsWith("manual")) {
        // Position not in API — either resolved or closed
        removed.push(pos.tokenId);
        log.info("syncPositions: phantom position removed", {
          tokenId: pos.tokenId.slice(0, 20),
          question: pos.question?.slice(0, 50),
        });
      }
    }

    // ── Correct size mismatches from API ground truth ───────────────────
    // Old code recorded full submitted size (e.g., 5.26) when only partial
    // filled (e.g., 2.0). The API shows the true on-chain amount.
    for (const pos of currentPositions) {
      const apiPos = apiPositions.find((a) => a.asset === pos.tokenId);
      if (!apiPos || apiPos.redeemable || apiPos.size <= 0) continue;

      const sizeDiff = Math.abs(apiPos.size - pos.size);
      if (sizeDiff > 0.1) {
        log.info("syncPositions: correcting size mismatch", {
          tokenId: pos.tokenId.slice(0, 20),
          question: pos.question?.slice(0, 50),
          oldSize: pos.size,
          newSize: apiPos.size,
          oldCost: pos.cost.toFixed(4),
          newCost: (apiPos.avgPrice * apiPos.size).toFixed(4),
        });
        pos.size = apiPos.size;
        pos.cost = apiPos.avgPrice * apiPos.size;
        pos.entryPrice = apiPos.avgPrice;
        corrected++;
      }
    }

    // ── Deduplicate: same tokenId appearing more than once ───────────────
    // Can happen when syncOrders detects a late fill and creates a new entry
    // while the old phantom entry (wrong size) is still in positions.json.
    // Keep one entry per tokenId: correct size from API, preserve metadata
    // from whichever entry has the better (non-generic) question/city.
    const seen = new Map<string, Position>();
    const toRemove: number[] = [];
    for (let i = 0; i < currentPositions.length; i++) {
      const pos = currentPositions[i];
      const existing = seen.get(pos.tokenId);
      if (!existing) {
        seen.set(pos.tokenId, pos);
      } else {
        // Duplicate — prefer the entry with richer metadata
        const hasRichMetadata =
          pos.question &&
          pos.question !== "synced from API" &&
          pos.question !== "untracked order";
        if (hasRichMetadata) {
          // Copy metadata from the richer entry into the kept one
          existing.question = pos.question;
          existing.city = pos.city;
          existing.targetDate = pos.targetDate;
          existing.conditionId = pos.conditionId;
          existing.tickSize = pos.tickSize;
          existing.negRisk = pos.negRisk;
        }
        // Re-check API for ground-truth size on the merged entry
        const apiPos = apiPositions.find((a) => a.asset === pos.tokenId);
        if (apiPos && !apiPos.redeemable && apiPos.size > 0) {
          existing.size = apiPos.size;
          existing.cost = apiPos.avgPrice * apiPos.size;
          existing.entryPrice = apiPos.avgPrice;
        }
        toRemove.push(i);
        deduplicated++;
      }
    }
    // Remove duplicates in reverse order to preserve indices
    for (let i = toRemove.length - 1; i >= 0; i--) {
      currentPositions.splice(toRemove[i], 1);
    }
    if (deduplicated > 0) {
      log.info("syncPositions: deduplicated positions", { count: deduplicated });
    }
  } catch (e) {
    log.warn("syncPositions failed", {
      error: e instanceof Error ? e.message : String(e),
    });
  }

  return { added, removed, corrected, deduplicated };
}
