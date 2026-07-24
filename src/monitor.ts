import crypto from "node:crypto";
import { loadConfig } from "./config.js";
import { setupProxy } from "./lib/proxy.js";
import { cycleLog, log } from "./lib/logger.js";
import {
  appendExit,
  loadHealth,
  loadPositions,
  saveHealth,
  savePositions,
  type HealthState,
  type Position,
} from "./lib/state.js";
import {
  ensureAuthenticated,
  getOrderBook,
  getUsdcBalance,
  postMarketSell,
} from "./lib/polymarket-client.js";
import { shouldTakeProfit } from "./lib/tiers.js";
import { reconcilePositions } from "./lib/reconcile.js";
import { syncPositions } from "./lib/sync.js";

function genCycleId(): string {
  return crypto.randomBytes(4).toString("hex");
}

/**
 * Position monitor — runs every 15 min via cron.
 *
 * For each open NO position:
 *   1. Fetch order book for the NO token.
 *   2. If best BID >= TAKE_PROFIT_PRICE → FAK market sell.
 *   3. Record the exit + realized P&L.
 */
async function runMonitor(): Promise<void> {
  const config = loadConfig();
  const cycleId = genCycleId();
  const startedAt = new Date().toISOString();

  const proxy = setupProxy();
  if (proxy.active) {
    cycleLog(cycleId, `routing all HTTP through proxy`, { proxyUrl: proxy.proxyUrl });
  }

  cycleLog(cycleId, `monitor starting — dryRun=${config.dryRun}`);

  const positions = loadPositions();
  const health = loadHealth();

  if (positions.positions.length === 0) {
    cycleLog(cycleId, "no open positions — nothing to monitor");
    finalizeMonitor(health, cycleId, startedAt, config.dryRun ? "dry_run" : "ok", 0, 0, undefined, 0);
    return;
  }

  let pmClient = null;
  let balanceUsd: number | undefined;
  try {
    pmClient = await ensureAuthenticated(
      config.eoaPrivateKey,
      config.polymarketHost,
      config.polymarketChainId,
      config.polymarketSignatureType,
      config.polymarketFunder,
    );
    const bal = await getUsdcBalance(pmClient, config.polymarketFunder);
    balanceUsd = bal?.usdc;
    cycleLog(cycleId, `Polymarket USDC balance: $${balanceUsd?.toFixed(2) ?? "?"}`);
  } catch (e) {
    cycleLog(cycleId, "polymarket auth failed", {
      error: e instanceof Error ? e.message : String(e),
    });
    finalizeMonitor(health, cycleId, startedAt, "error", positions.positions.length, 0, undefined, 0);
    return;
  }

  let checked = 0;
  let exited = 0;
  let resolved = 0;

  // ── Ground-truth sync: compare positions.json with Polymarket API ───
  try {
    const posSync = await syncPositions(config.polymarketFunder, positions.positions);
    if (posSync.added.length > 0) {
      cycleLog(cycleId, `position sync: ${posSync.added.length} untracked position(s) detected`);
      positions.positions.push(...posSync.added);
    }
    if (posSync.removed.length > 0) {
      cycleLog(cycleId, `position sync: ${posSync.removed.length} phantom position(s) removed`);
      positions.positions = positions.positions.filter(
        (p) => !posSync.removed.includes(p.tokenId),
      );
    }
    if (posSync.corrected > 0) {
      cycleLog(cycleId, `position sync: ${posSync.corrected} size correction(s) from API ground truth`);
    }
    if (posSync.deduplicated > 0) {
      cycleLog(cycleId, `position sync: ${posSync.deduplicated} duplicate(s) merged`);
    }
    if ((posSync.added.length > 0 || posSync.removed.length > 0 || posSync.corrected > 0 || posSync.deduplicated > 0) && !config.dryRun) {
      savePositions(positions);
    }
  } catch (e) {
    cycleLog(cycleId, `position sync failed (continuing to reconcile)`, {
      error: e instanceof Error ? e.message : String(e),
    });
  }

  // ── Reconciliation: check for resolved markets ──────────────────────
  // Before monitoring for take-profit, check if any positions' markets
  // have closed. Remove resolved positions and record their P&L.
  try {
    const reconResult = await reconcilePositions(positions.positions);
    if (reconResult.resolved.length > 0) {
      resolved = reconResult.resolved.length;
      // Update positions to only include remaining (non-resolved)
      positions.positions = reconResult.remaining;

      // Update daily P&L tracking for resolved positions
      for (const exit of reconResult.exits) {
        positions.realizedPnlToday += exit.pnl;
        const dayKey = new Date().toISOString().slice(0, 10);
        positions.realizedPnlByDay[dayKey] = (positions.realizedPnlByDay[dayKey] ?? 0) + exit.pnl;
      }

      // Persist the cleaned-up positions immediately
      if (!config.dryRun) savePositions(positions);

      cycleLog(cycleId, `reconcile: ${resolved} resolved, ${positions.positions.length} remaining`);
    }
  } catch (e) {
    cycleLog(cycleId, `reconcile: error (continuing to take-profit checks)`, {
      error: e instanceof Error ? e.message : String(e),
    });
  }

  // If all positions resolved, nothing left to monitor
  if (positions.positions.length === 0) {
    cycleLog(cycleId, "all positions resolved — nothing to monitor");
    finalizeMonitor(health, cycleId, startedAt, config.dryRun ? "dry_run" : "ok", 0, 0, balanceUsd, resolved);
    return;
  }

  const remaining: Position[] = [];

  for (const pos of positions.positions) {
    checked++;

    let bestBid: number | null = null;
    try {
      const book = await getOrderBook(pmClient, pos.tokenId);
      if (book.bids.length > 0) {
        bestBid = Number(book.bids[0].price);
      }
    } catch (e) {
      cycleLog(cycleId, `book fetch failed for position`, {
        tokenId: pos.tokenId,
        error: e instanceof Error ? e.message : String(e),
      });
      remaining.push(pos);
      continue;
    }

    if (bestBid === null) {
      cycleLog(cycleId, `no bids on book — holding`, { tokenId: pos.tokenId });
      remaining.push(pos);
      continue;
    }

    cycleLog(cycleId, `position check`, {
      tokenId: pos.tokenId,
      entry: pos.entryPrice,
      bestBid,
      size: pos.size,
    });

    if (!shouldTakeProfit(bestBid, config.strategy.takeProfitPrice)) {
      remaining.push(pos);
      continue;
    }

    cycleLog(cycleId, `TAKE-PROFIT trigger`, {
      tokenId: pos.tokenId,
      bestBid,
      threshold: config.strategy.takeProfitPrice,
    });

    if (config.dryRun) {
      cycleLog(cycleId, `DRY-RUN — would FAK sell`, {
        tokenId: pos.tokenId,
        size: pos.size,
        atPrice: bestBid,
      });
      // In dry-run, keep the position so we can observe repeatedly.
      remaining.push(pos);
      continue;
    }

    const result = await postMarketSell(pmClient, {
      tokenId: pos.tokenId,
      size: pos.size,
      tickSize: pos.tickSize as any,
      negRisk: pos.negRisk,
    });

    if (result.ok) {
      exited++;
      const proceeds = pos.size * bestBid;
      const pnl = proceeds - pos.cost;
      cycleLog(cycleId, `exit FILLED`, {
        tokenId: pos.tokenId,
        orderId: result.orderId,
        proceeds: proceeds.toFixed(4),
        pnl: pnl.toFixed(4),
      });

      appendExit({
        question: pos.question,
        conditionId: pos.conditionId,
        tokenId: pos.tokenId,
        entryPrice: pos.entryPrice,
        exitPrice: bestBid,
        size: pos.size,
        cost: pos.cost,
        proceeds,
        pnl,
        reason: "take_profit",
        exitedAt: new Date().toISOString(),
      });

      positions.realizedPnlToday += pnl;
      const dayKey = new Date().toISOString().slice(0, 10);
      positions.realizedPnlByDay[dayKey] = (positions.realizedPnlByDay[dayKey] ?? 0) + pnl;
      // Don't add to remaining — position is closed.
    } else {
      cycleLog(cycleId, `exit FAILED — holding`, {
        tokenId: pos.tokenId,
        error: result.error,
        errorKind: result.errorKind,
      });
      remaining.push(pos);
    }
  }

  positions.positions = remaining;
  savePositions(positions);

  finalizeMonitor(health, cycleId, startedAt, config.dryRun ? "dry_run" : "ok", checked, exited, balanceUsd, resolved);
}

function finalizeMonitor(
  health: HealthState,
  cycleId: string,
  startedAt: string,
  status: HealthState["lastMonitorStatus"],
  checked: number,
  exited: number,
  balanceUsd?: number,
  resolved?: number,
): void {
  const endedAt = new Date().toISOString();
  health.lastMonitorAt = endedAt;
  health.lastMonitorStatus = status;
  if (balanceUsd !== undefined) health.usdcBalance = balanceUsd;
  health.openPositions = checked;

  // Consecutive failure tracking + alerting
  const isError = status === "error";
  health.consecutiveFailures = isError
    ? (health.consecutiveFailures ?? 0) + 1
    : 0;
  if (health.consecutiveFailures >= 3) {
    log.error(`⚠ ALERT: ${health.consecutiveFailures} consecutive monitor failures`);
  }

  saveHealth(health);
  cycleLog(cycleId, "monitor complete", {
    startedAt,
    endedAt,
    status,
    checked,
    exited,
    resolved: resolved ?? 0,
  });
}

runMonitor().catch((e) => {
  log.error("uncaught", { error: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});
