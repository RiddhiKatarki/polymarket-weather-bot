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
  getOrderTrades,
  getUsdcBalance,
  postMarketSell,
} from "./lib/polymarket-client.js";
import { shouldStopLoss, shouldTakeProfit } from "./lib/tiers.js";
import { getBestBid } from "./lib/risk.js";
import { lookupCity } from "./lib/cities.js";
import { fetchMetarMaxSoFar } from "./lib/metar.js";
import { extractThreshold, cToF, type Threshold } from "./lib/market-parser.js";
import { reconcilePositions } from "./lib/reconcile.js";
import { syncPositions } from "./lib/sync.js";

function genCycleId(): string {
  return crypto.randomBytes(4).toString("hex");
}

/**
 * Returns the UTC offset (in milliseconds) for `timezone` at the given date.
 * Uses Intl.DateTimeFormat (built-in, no external library). Positive offset
 * means the timezone is ahead of UTC (e.g., Asia/Shanghai = +8h = +28800000ms).
 *
 * Example: timezone="America/Denver", dateStr="2026-08-04" → -21600000 (-6h)
 */
function getTzOffsetMs(timezone: string, dateStr: string): number {
  // Pick a representative instant: noon UTC on the target date.
  const instant = new Date(`${dateStr}T12:00:00Z`);
  // Format that same instant in the target timezone to extract local Y/M/D/H/M.
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const parts = fmt.formatToParts(instant);
  const get = (type: string): number => {
    const p = parts.find((p) => p.type === type);
    return p ? Number(p.value) : 0;
  };
  // Construct the local-time Date, then compare its UTC value to the original instant.
  // The difference is the timezone's offset.
  const localAsUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
  );
  return localAsUtc - instant.getTime();
}

/**
 * Compute hours from `now` to market resolution (end of `targetDate` in local
 * timezone). Weather markets resolve at end-of-day LOCAL time, not UTC.
 *
 * - If `timezone` is provided (from CityRecord), the computation is exact.
 * - If `timezone` is undefined (unknown city), falls back to UTC end-of-day.
 *   The fallback error is the timezone offset: 0h for UTC cities, up to ±9h
 *   for extreme Asian/US cities. Acceptable for the rare unknown-city case.
 */
function hoursToLocalResolution(now: Date, targetDate: string, timezone?: string): number {
  // Market resolves at end of targetDate in LOCAL timezone.
  // Start from the naive UTC end-of-day, then subtract the timezone offset
  // to get the actual UTC instant of local midnight.
  // (offset is local-ahead-of-UTC, so local-midnight happens offsetMs earlier in UTC)
  const targetEndOfDayUtcMs = new Date(`${targetDate}T23:59:59Z`).getTime();
  const offsetMs = timezone ? getTzOffsetMs(timezone, targetDate) : 0;
  const resolutionUtcMs = targetEndOfDayUtcMs - offsetMs;
  return (resolutionUtcMs - now.getTime()) / (1000 * 60 * 60);
}

/**
 * Compute the gap (in °C) between the observed max temperature and the
 * market bracket. Positive = outside bracket (safe). Zero = on the edge
 * or inside bracket (at risk).
 *
 * For == markets: gap = |observedRounded - bracketValue| (in °C)
 * For between markets: gap = 0 if inside, else distance to nearest edge (in °C)
 * For >= / <= markets: gap = distance to threshold (in °C)
 *
 * The gap is always returned in Celsius so it can be compared against
 * METAR_SAFE_DISTANCE_C regardless of the market's native unit.
 */
function computeGapC(maxTempC: number, threshold: Threshold): number {
  const tempInMarketUnit =
    threshold.unit === "C" ? maxTempC : cToF(maxTempC);
  const tempRounded = Math.round(tempInMarketUnit);

  if (threshold.op === "==") {
    const gapMarketUnit = Math.abs(tempRounded - threshold.value);
    return threshold.unit === "F" ? (gapMarketUnit * 5) / 9 : gapMarketUnit;
  }

  if (threshold.op === "between" && threshold.bracketLo !== undefined && threshold.bracketHi !== undefined) {
    if (tempRounded >= threshold.bracketLo && tempRounded <= threshold.bracketHi) return 0;
    const gapMarketUnit =
      tempRounded < threshold.bracketLo
        ? threshold.bracketLo - tempRounded
        : tempRounded - threshold.bracketHi;
    return threshold.unit === "F" ? (gapMarketUnit * 5) / 9 : gapMarketUnit;
  }

  // >= or <=
  const gapMarketUnit = Math.abs(tempRounded - threshold.value);
  return threshold.unit === "F" ? (gapMarketUnit * 5) / 9 : gapMarketUnit;
}

/**
 * Attempt to FAK-sell a position at the current bid. Shared by the take-profit
 * and stop-loss branches. Handles partial fills correctly: records an exit
 * for the filled portion and shrinks the position to the remaining shares.
 *
 * Returns:
 *   - { kind: "full", pos: null }         — entire position sold, remove from book
 *   - { kind: "partial", pos: Position }  — only some shares filled, keep remainder
 *   - { kind: "failed", pos: Position }   — nothing sold, hold original
 *
 * Fill size is read from the SDK response (takingAmount = shares received on
 * SELL). Falls back to getOrderTrades() if the response fields are absent/zero
 * — this is defensive; the SDK's SELL OrderResponse field semantics aren't
 * documented in the type and need runtime verification. The full response is
 * logged on the first FAK exit so the field mapping can be audited.
 */
interface ExitAttempt {
  kind: "full" | "partial" | "failed";
  pos: Position | null;
  fillPrice: number;
  filledSize: number;
  error?: string;
  errorKind?: string;
}

async function attemptExit(
  pmClient: any,
  cycleId: string,
  pos: Position,
  referenceBid: number,
  reason: "take_profit" | "stop_loss",
): Promise<ExitAttempt> {
  const result = await postMarketSell(pmClient, {
    tokenId: pos.tokenId,
    size: pos.size,
    tickSize: pos.tickSize as any,
    negRisk: pos.negRisk,
  });

  if (!result.ok) {
    cycleLog(cycleId, `${reason} exit FAILED — holding`, {
      tokenId: pos.tokenId,
      error: result.error,
      errorKind: result.errorKind,
    });
    return { kind: "failed", pos, fillPrice: 0, filledSize: 0, error: result.error, errorKind: result.errorKind };
  }

  // ── Determine actual filled size ────────────────────────────────────────
  // SDK OrderResponse fields (both typed as string):
  //   makingAmount = what the maker GIVES
  //   takingAmount = what the maker RECEIVES
  // For SELL: we give shares, receive USDC → makingAmount=shares, takingAmount=USDC.
  // (Opposite of BUY in scan.ts:309-310 where takingAmount=shares, makingAmount=USDC.)
  let filledSize = Number(result.response?.makingAmount) || 0;
  let filledCost = Number(result.response?.takingAmount) || 0;
  let fillPrice = filledSize > 0 ? filledCost / filledSize : referenceBid;

  // Fallback: query trade history if the response didn't carry fill info
  if (filledSize < 0.01) {
    try {
      const trades = await getOrderTrades(pmClient, pos.tokenId);
      // Pick the most recent SELL trade (matches our FAK)
      const recentSell = trades.find((t: any) => String(t.side).toUpperCase() === "SELL" && Number(t.size) > 0);
      if (recentSell) {
        filledSize = Number(recentSell.size) || 0;
        fillPrice = Number(recentSell.price) || referenceBid;
        filledCost = filledSize * fillPrice;
        cycleLog(cycleId, `${reason} exit: fill size recovered via getOrderTrades`, {
          tokenId: pos.tokenId, filledSize, fillPrice,
        });
      }
    } catch (e) {
      cycleLog(cycleId, `${reason} exit: getOrderTrades fallback failed`, {
        tokenId: pos.tokenId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  // Zero fill — nothing sold
  if (filledSize < 0.01) {
    cycleLog(cycleId, `${reason} exit: FAK filled 0 — holding`, {
      tokenId: pos.tokenId,
      orderId: result.orderId,
      referenceBid,
    });
    return { kind: "failed", pos, fillPrice: 0, filledSize: 0 };
  }

  // Proportionally allocate cost basis to the filled portion
  const filledCostBasis = (filledSize / pos.size) * pos.cost;
  const proceeds = filledSize * fillPrice;
  const pnl = proceeds - filledCostBasis;

  const partial = filledSize < pos.size - 0.01;

  cycleLog(cycleId, `${reason} exit ${partial ? "PARTIAL" : "FILLED"}`, {
    tokenId: pos.tokenId,
    orderId: result.orderId,
    filledSize: filledSize.toFixed(4),
    totalSize: pos.size.toFixed(4),
    fillPrice,
    referenceBid,
    proceeds: proceeds.toFixed(4),
    pnl: pnl.toFixed(4),
    partial,
  });

  appendExit({
    question: pos.question,
    conditionId: pos.conditionId,
    tokenId: pos.tokenId,
    entryPrice: pos.entryPrice,
    exitPrice: fillPrice,
    size: filledSize,
    cost: filledCostBasis,
    proceeds,
    pnl,
    reason,
    exitedAt: new Date().toISOString(),
  });

  if (partial) {
    // Keep the unfilled remainder as an active position so MAX_CONCURRENT_MARKETS
    // is not undercounted. Shrink size + cost proportionally; entryPrice unchanged.
    const remainingSize = Math.round((pos.size - filledSize) * 100) / 100;
    const remainingCost = pos.cost - filledCostBasis;
    const residual: Position = {
      ...pos,
      size: remainingSize,
      cost: Math.round(remainingCost * 10000) / 10000,
    };
    cycleLog(cycleId, `${reason} exit: residual position retained`, {
      tokenId: pos.tokenId,
      remainingSize: remainingSize.toFixed(4),
      remainingCost: remainingCost.toFixed(4),
    });
    return { kind: "partial", pos: residual, fillPrice, filledSize };
  }

  return { kind: "full", pos: null, fillPrice, filledSize };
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
      // Use getBestBid (max of all bid levels) — NOT book.bids[0].
      // The Polymarket CLOB returns bids in non-standard order (sometimes
      // lowest-first), so bids[0] reads the WORST bid. This is the same bug
      // class fixed for asks in simulateFillPrice (commit b95134e); the
      // monitor path was never patched and silently suppressed take-profit
      // exits from day one. It only surfaced when the stop-loss consumer was
      // added, causing false triggers on every position (incident 2026-07-26).
      bestBid = getBestBid(book);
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

    // Defensive: if bestBid is implausibly low relative to entry, the book
    // data is almost certainly corrupt (reconcile.ts already removes resolved
    // positions before this loop, so a genuine YES-resolution wouldn't reach
    // here). Skip the trigger and alert loudly rather than risk a false exit.
    // Threshold 0.05: weather NO bids don't legitimately drop below this
    // except when resolved, and reconcile catches resolution first.
    if (bestBid < 0.05 && pos.entryPrice >= 0.50) {
      log.warn(`⚠ ALERT: implausible bestBid ${bestBid} for entry ${pos.entryPrice} — likely corrupt book data, skipping exit triggers`, {
        tokenId: pos.tokenId, bestBid, entry: pos.entryPrice,
      });
      remaining.push(pos);
      continue;
    }

    cycleLog(cycleId, `position check`, {
      tokenId: pos.tokenId,
      entry: pos.entryPrice,
      bestBid,
      size: pos.size,
    });

    // ── Exit triggers (checked in order: TP first, then SL) ───────────────
    // Take-profit: NO bid >= takeProfitPrice (default 0.99) — ALWAYS active.
    //   Even within the stop-loss disable window, TP fires. If the market is
    //   offering full value, take it and recycle capital.
    // Stop-loss:   NO bid <= stopLossPrice   (default 0.50) — SUPPRESSED within
    //   stopLossDisableHours (default 18h) of local resolution. Near resolution,
    //   intraday order book volatility causes false stops on positions where the
    //   weather thesis is still intact (Denver Aug 4 at T-8h, Wuhan Aug 5 at T-13h).
    //
    //   Within the disable window, a METAR thesis check refines the decision:
    //   - If the observed max-so-far is safely outside the bracket (≥ safeDistance),
    //     suppress the stop (thesis intact, false stop risk).
    //   - If the observed max-so-far is near or inside the bracket (< safeDistance),
    //     fire the stop (thesis genuinely at risk — e.g., Chongqing Aug 8 where
    //     the temp hit 30°C).
    //   - If METAR is unavailable, fall back to suppress (time-based behavior).
    let trigger: "take_profit" | "stop_loss" | null = null;
    if (shouldTakeProfit(bestBid, config.strategy.takeProfitPrice)) {
      trigger = "take_profit";
      cycleLog(cycleId, `TAKE-PROFIT trigger`, {
        tokenId: pos.tokenId, bestBid, threshold: config.strategy.takeProfitPrice,
      });
    } else if (shouldStopLoss(bestBid, config.risk.stopLossPrice)) {
      // Check the disable window before firing the stop-loss.
      const disableHours = config.risk.stopLossDisableHours;
      if (disableHours > 0) {
        const cityRecord = lookupCity(pos.city);
        const tz = cityRecord?.timezone;
        const hrs = hoursToLocalResolution(new Date(), pos.targetDate, tz);
        if (hrs < disableHours) {
          // Within the disable window — check METAR before deciding.
          const threshold = extractThreshold(pos.question);
          let metarVerdict: "safe" | "at_risk" | "in_bracket" | "unavailable" = "unavailable";

          if (cityRecord && threshold) {
            const metar = await fetchMetarMaxSoFar(cityRecord, pos.targetDate, new Date());
            if (metar.maxTempC !== null) {
              const gapC = computeGapC(metar.maxTempC, threshold);
              // Widen the safe distance by 1°C for station-mismatch cities (Hong Kong)
              const safeDistanceC = metar.stationMismatch
                ? config.risk.metarSafeDistanceC + 1.0
                : config.risk.metarSafeDistanceC;

              if (gapC <= 0) metarVerdict = "in_bracket";
              else if (gapC <= safeDistanceC) metarVerdict = "at_risk";
              else metarVerdict = "safe";

              cycleLog(cycleId, `METAR thesis check`, {
                tokenId: pos.tokenId,
                icao: metar.icao,
                maxSoFarC: metar.maxTempC,
                bracket: threshold.display,
                gapC: gapC.toFixed(2),
                safeDistanceC: safeDistanceC.toFixed(1),
                stationMismatch: metar.stationMismatch,
                verdict: metarVerdict,
                records: metar.recordCount,
              });
            } else {
              cycleLog(cycleId, `METAR thesis check — unavailable`, {
                tokenId: pos.tokenId,
                icao: metar.icao,
                error: metar.error,
              });
            }
          }

          if (metarVerdict === "safe") {
            cycleLog(cycleId, `STOP-LOSS SUPPRESSED — METAR confirms thesis intact`, {
              tokenId: pos.tokenId,
              hoursToResolution: hrs.toFixed(1),
              bestBid,
              stopLossPrice: config.risk.stopLossPrice,
            });
            remaining.push(pos);
            continue;
          } else if (metarVerdict === "at_risk" || metarVerdict === "in_bracket") {
            cycleLog(cycleId, `STOP-LOSS FIRING — METAR shows temp near/in bracket`, {
              tokenId: pos.tokenId,
              hoursToResolution: hrs.toFixed(1),
              bestBid,
              stopLossPrice: config.risk.stopLossPrice,
              verdict: metarVerdict,
            });
            trigger = "stop_loss";
          } else {
            // METAR unavailable — fall back to time-based suppress (safe)
            cycleLog(cycleId, `STOP-LOSS SUPPRESSED — METAR unavailable, time-based fallback`, {
              tokenId: pos.tokenId,
              hoursToResolution: hrs.toFixed(1),
              timezone: tz ?? "UTC fallback",
              bestBid,
              stopLossPrice: config.risk.stopLossPrice,
            });
            remaining.push(pos);
            continue;
          }
        }
      }

      if (!trigger) {
        // Outside the disable window (≥18h to resolution) — fire normally
        trigger = "stop_loss";
        cycleLog(cycleId, `STOP-LOSS trigger`, {
          tokenId: pos.tokenId, bestBid, threshold: config.risk.stopLossPrice,
          entry: pos.entryPrice, size: pos.size,
        });
      }
    }

    if (!trigger) {
      remaining.push(pos);
      continue;
    }

    if (config.dryRun) {
      cycleLog(cycleId, `DRY-RUN — would FAK sell (${trigger})`, {
        tokenId: pos.tokenId, size: pos.size, atPrice: bestBid,
      });
      // In dry-run, keep the position so we can observe repeatedly.
      remaining.push(pos);
      continue;
    }

    const attempt = await attemptExit(pmClient, cycleId, pos, bestBid, trigger);

    if (attempt.kind === "full") {
      exited++;
      const pnl = attempt.filledSize * attempt.fillPrice - (attempt.filledSize / pos.size) * pos.cost;
      positions.realizedPnlToday += pnl;
      const dayKey = new Date().toISOString().slice(0, 10);
      positions.realizedPnlByDay[dayKey] = (positions.realizedPnlByDay[dayKey] ?? 0) + pnl;
      // Don't add to remaining — position is fully closed.
    } else if (attempt.kind === "partial") {
      exited++;
      const pnl = attempt.filledSize * attempt.fillPrice - (attempt.filledSize / pos.size) * pos.cost;
      positions.realizedPnlToday += pnl;
      const dayKey = new Date().toISOString().slice(0, 10);
      positions.realizedPnlByDay[dayKey] = (positions.realizedPnlByDay[dayKey] ?? 0) + pnl;
      // Keep the residual (shrunk) position so MAX_CONCURRENT_MARKETS stays accurate.
      if (attempt.pos) remaining.push(attempt.pos);
    } else {
      // failed — keep the original position
      if (attempt.pos) remaining.push(attempt.pos);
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
