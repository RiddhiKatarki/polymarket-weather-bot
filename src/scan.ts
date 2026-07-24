import crypto from "node:crypto";
import { loadConfig } from "./config.js";
import { setupProxy } from "./lib/proxy.js";
import { cycleLog, log } from "./lib/logger.js";
import {
  loadHealth,
  loadPositions,
  saveHealth,
  savePositions,
  type HealthState,
} from "./lib/state.js";
import {
  ensureAllowance,
  ensureAuthenticated,
  getUsdcBalance,
  postLimitOrder,
  type OrderIntent,
} from "./lib/polymarket-client.js";
import { fetchWeatherMarkets } from "./fetch-markets.js";
import { runStrategy } from "./strategy.js";
import {
  evaluateWithConcurrency,
  rejectOnSlippage,
  simulateFillPrice,
} from "./lib/risk.js";
import { getOrderBook } from "./lib/polymarket-client.js";
import { syncOrders } from "./lib/sync.js";

function genCycleId(): string {
  return crypto.randomBytes(4).toString("hex");
}

async function runScan(): Promise<void> {
  const config = loadConfig();
  const cycleId = genCycleId();
  const startedAt = new Date().toISOString();

  const proxy = setupProxy();
  if (proxy.active) {
    cycleLog(cycleId, `routing all HTTP through proxy`, { proxyUrl: proxy.proxyUrl });
  }

  cycleLog(cycleId, `scan starting — dryRun=${config.dryRun}`);
  cycleLog(cycleId, "risk caps", config.risk);
  cycleLog(cycleId, "strategy params", config.strategy);

  const health = loadHealth();
  let marketsConsidered = 0;
  let candidateCount = 0;
  let ordersIntended = 0;
  let ordersPosted = 0;
  let skipReason: string | undefined;

  try {
    // ── 1. Authenticate + balance pre-flight ─────────────────────────────
    let pmClient = null;
    let balanceUsd: number | undefined;
    try {
      // Geo pre-check: avoid burning an API call if region is blocked.
      try {
        const geoResp = await fetch("https://polymarket.com/api/geoblock", {
          signal: AbortSignal.timeout(5_000),
        });
        if (geoResp.ok) {
          const geo = (await geoResp.json()) as { blocked?: boolean; country?: string; region?: string };
          if (geo.blocked) {
            cycleLog(
              cycleId,
              `⚠ GEO-BLOCKED — Polymarket reports this IP is in ${geo.country} (${geo.region}). New orders not allowed from this region. Skipping cycle.`,
              geo,
            );
            skipReason = `geo_blocked_${geo.country}`;
            const health2 = loadHealth();
            health2.lastScanAt = new Date().toISOString();
            health2.lastScanStatus = "error";
            health2.lastScanSkipReason = skipReason;
            saveHealth(health2);
            return;
          }
          cycleLog(cycleId, `geo OK`, geo);
        }
      } catch (e) {
        cycleLog(cycleId, `geo pre-check failed (continuing)`, {
          error: e instanceof Error ? e.message : String(e),
        });
      }

      pmClient = await ensureAuthenticated(
        config.eoaPrivateKey,
        config.polymarketHost,
        config.polymarketChainId,
        config.polymarketSignatureType,
        config.polymarketFunder,
      );
      const bal = await getUsdcBalance(pmClient, config.polymarketFunder);
      balanceUsd = bal?.usdc;
      cycleLog(cycleId, `Polymarket USDC balance: $${balanceUsd?.toFixed(2) ?? "?"}`, {
        allowanceOk: bal?.allowanceOk,
      });

      if (bal && !bal.allowanceOk && bal.usdc > 0) {
        cycleLog(cycleId, "allowance not set — calling ensureAllowance…");
        await ensureAllowance(pmClient);
      }

      const minBalance = config.strategy.minBalanceUsd;
      if (balanceUsd !== undefined && balanceUsd < minBalance) {
        skipReason = `insufficient_balance_${balanceUsd.toFixed(2)}_below_${minBalance}`;
        cycleLog(
          cycleId,
          `⚠ BALANCE LOW: $${balanceUsd.toFixed(2)} < $${minBalance} — skipping BUY cycle`,
        );
        // Still do the scan + log intents, just skip the actual posting.
      }
    } catch (e) {
      cycleLog(cycleId, "polymarket auth failed", {
        error: e instanceof Error ? e.message : String(e),
      });
    }

    // ── 2. Fetch market data ──────────────────────────────────────────────
    const fetched = await fetchWeatherMarkets();
    marketsConsidered = fetched.totalParsed;

    // ── 3. Strategy ─────────────────────────────────────────────────────────
    const positions = loadPositions();

    // ── 2.5. Order sync — cancel stale orders, detect late fills ──────────
    if (pmClient && !config.dryRun) {
      try {
        const sync = await syncOrders(pmClient, positions);
        if (sync.cancelled > 0 || sync.lateFillsDetected > 0) {
          cycleLog(cycleId, `order sync`, sync);
          savePositions(positions);
        }
      } catch (e) {
        cycleLog(cycleId, `order sync failed (continuing)`, {
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
    const strat = await runStrategy({
      config,
      markets: fetched.markets,
      positions,
      fetchedAt: fetched.fetchedAt,
      now: new Date(),
    });
    candidateCount = strat.stats.tier1Confirmed;

    cycleLog(cycleId, `strategy stats`, strat.stats);

    // ── 4. Risk + execution ─────────────────────────────────────────────────
    let availableUsdc = balanceUsd ?? Number.POSITIVE_INFINITY;

    for (const intent of strat.intents) {
      ordersIntended++;
      const intentConditionId = intent.conditionId ?? "";
      const intentCity = intent.city ?? "";
      const intentTargetDate = intent.targetDate ?? "";
      const intentQuestion = intent.question ?? "";

      const decision = evaluateWithConcurrency(intent, positions, config);
      if (!decision.allowed) {
        cycleLog(cycleId, `intent rejected by risk`, {
          tokenId: intent.tokenId,
          reasons: decision.reasons,
        });
        continue;
      }
      const finalIntent: OrderIntent = decision.cappedIntent ?? intent;

      // 4a. Slippage check against live book + price caps
      let fillPrice = finalIntent.price;
      const PM_MAX_PRICE = 0.99; // Polymarket rejects orders priced > 0.99
      if (pmClient) {
        try {
          const book = await getOrderBook(pmClient, finalIntent.tokenId);
          const sim = simulateFillPrice(book, finalIntent.side, finalIntent.size);
          const slipCheck = rejectOnSlippage(finalIntent.price, sim, config);
          if (slipCheck.reject) {
            cycleLog(cycleId, `intent rejected by slippage check`, {
              tokenId: finalIntent.tokenId,
              reason: slipCheck.reason,
            });
            continue;
          }
          // Use the simulated VWAP fill price (walks the book from best price).
          // Previously this used book.asks[0] (the best ask) which was always
          // 0.99 in weather markets — structurally unprofitable for NO-only.
          // Now we use the simulated price, which finds the cheapest asks in
          // the book (e.g., 0.92-0.96 levels hiding below the 0.99 top-of-book).
          if (finalIntent.side === "BUY" && sim !== null && Number.isFinite(sim)) {
            fillPrice = sim;
          }
          // Hard cap: PM rejects any price > 0.99. If best ask is above that,
          // there's no point submitting — the order can't fill. Skip.
          if (fillPrice > PM_MAX_PRICE) {
            cycleLog(cycleId, `intent rejected — best ask ${fillPrice} > PM max ${PM_MAX_PRICE}`, {
              tokenId: finalIntent.tokenId,
            });
            continue;
          }
          // Strategy cap: enforce STRATEGY_MAX_ENTRY_PRICE on the LIVE fill
          // price, not just Gamma's stale price. The live best ask can drift
          // above the strategy cap between scan and execution. Without this
          // check, the bot enters at prices the strategy explicitly rejected
          // (root cause of the BA Jul 23 loss at $0.98 despite 0.97 cap).
          if (fillPrice >= config.strategy.maxEntryPrice) {
            cycleLog(cycleId, `intent rejected — live ask ${fillPrice} >= strategy max entry ${config.strategy.maxEntryPrice}`, {
              tokenId: finalIntent.tokenId,
              gammaPrice: finalIntent.price,
            });
            continue;
          }
        } catch (e) {
          cycleLog(cycleId, `book fetch failed — using strategy price`, {
            tokenId: finalIntent.tokenId,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
      // Defensive: never submit above PM max even without a book fetch
      if (fillPrice > PM_MAX_PRICE) fillPrice = PM_MAX_PRICE;

      // 4b. Recompute size at live fill price, capped by remaining balance
      const cappedByBet = Math.floor((config.risk.maxBetPerMarket / fillPrice) * 100) / 100;
      let size = Math.min(finalIntent.size, cappedByBet);
      const notional = size * fillPrice;
      if (notional > availableUsdc) {
        size = Math.floor((availableUsdc / fillPrice) * 100) / 100;
        cycleLog(cycleId, `size trimmed to fit remaining balance`, {
          tokenId: finalIntent.tokenId,
          newSize: size,
          availableUsdc,
        });
        if (size < config.risk.minOrderSize) {
          cycleLog(cycleId, `balance exhausted — size below minimum, stopping`, {
            tokenId: finalIntent.tokenId,
          });
          break;
        }
      }

      const liveIntent: OrderIntent = { ...finalIntent, price: fillPrice, size };

      cycleLog(cycleId, `intent cleared`, {
        tokenId: liveIntent.tokenId,
        side: liveIntent.side,
        price: liveIntent.price,
        size: liveIntent.size,
        notional: (liveIntent.price * liveIntent.size).toFixed(4),
        capped: decision.capped,
      });

      // 4c. Dry-run shortcut
      if (config.dryRun) {
        cycleLog(cycleId, `DRY-RUN — would post order`, {
          tokenId: liveIntent.tokenId,
          side: liveIntent.side,
          price: liveIntent.price,
          size: liveIntent.size,
        });
        // Track in-memory so MAX_CONCURRENT_MARKETS is respected across
        // multiple dry-run intents. Don't persist — dry-run shouldn't
        // pollute state/positions.json.
        positions.positions.push({
          conditionId: intentConditionId,
          marketId: "",
          marketSlug: "",
          eventSlug: "",
          question: intentQuestion,
          city: intentCity,
          targetDate: intentTargetDate,
          tokenId: finalIntent.tokenId,
          side: "NO",
          entryPrice: liveIntent.price,
          size: liveIntent.size,
          cost: liveIntent.price * liveIntent.size,
          tickSize: finalIntent.tickSize,
          negRisk: finalIntent.negRisk ?? false,
          openedAt: new Date().toISOString(),
        });
        continue;
      }

      if (!pmClient) {
        cycleLog(cycleId, `no PM client — cannot post`, { tokenId: liveIntent.tokenId });
        continue;
      }

      if (balanceUsd !== undefined && balanceUsd < config.strategy.minBalanceUsd) {
        cycleLog(cycleId, `balance below MIN_BALANCE_USD — skipping post`, {
          tokenId: liveIntent.tokenId,
          balanceUsd,
        });
        continue;
      }

      // 4d. Post for real
      const result = await postLimitOrder(pmClient, liveIntent);
      if (result.ok) {
        ordersPosted++;

        // Extract ACTUAL fill from the response — handles partial fills.
        // makingAmount = USDC spent on IMMEDIATE fill
        // takingAmount = shares received in IMMEDIATE fill
        // If 0 shares filled, the order rests as GTC and we track it in openOrders.
        const filledShares = Number(result.response?.takingAmount) || 0;
        const filledCost = Number(result.response?.makingAmount) || 0;

        if (filledShares > 0 && Number.isFinite(filledCost)) {
          const actualFillPrice = Math.round((filledCost / filledShares) * 10000) / 10000;
          availableUsdc -= filledCost;

          cycleLog(cycleId, `order POSTED`, {
            orderId: result.orderId,
            tokenId: liveIntent.tokenId,
            submittedPrice: liveIntent.price,
            actualFillPrice,
            filledSize: filledShares,
            submittedSize: liveIntent.size,
            cost: filledCost.toFixed(4),
            partial: filledShares < liveIntent.size,
          });

          // Record ONLY the filled portion as a position
          positions.positions.push({
            conditionId: intentConditionId,
            marketId: "",
            marketSlug: "",
            eventSlug: "",
            question: intentQuestion,
            city: intentCity,
            targetDate: intentTargetDate,
            tokenId: finalIntent.tokenId,
            side: "NO",
            entryPrice: actualFillPrice,
            size: filledShares,
            cost: filledCost,
            tickSize: finalIntent.tickSize,
            negRisk: finalIntent.negRisk ?? false,
            openedAt: new Date().toISOString(),
            orderId: result.orderId,
          });
        } else {
          // Zero fill — order is resting, no position to record yet
          cycleLog(cycleId, `order resting (no immediate fill)`, {
            orderId: result.orderId,
            tokenId: liveIntent.tokenId,
            price: liveIntent.price,
            size: liveIntent.size,
          });
        }

        // Track the resting remainder (if any) in openOrders
        const remainingSize = Math.round((liveIntent.size - filledShares) * 100) / 100;
        if (remainingSize > 0.01 && result.orderId) {
          positions.openOrders.push({
            orderId: result.orderId,
            tokenId: finalIntent.tokenId,
            price: liveIntent.price,
            size: remainingSize,
            conditionId: intentConditionId,
            city: intentCity,
            targetDate: intentTargetDate,
            question: intentQuestion,
            tickSize: finalIntent.tickSize,
            negRisk: finalIntent.negRisk ?? false,
            postedAt: new Date().toISOString(),
          });
        }

        if (!config.dryRun) savePositions(positions);
      } else {
        cycleLog(cycleId, `order post FAILED`, {
          tokenId: liveIntent.tokenId,
          error: result.error,
          errorKind: result.errorKind,
        });
        if (result.errorKind === "insufficient_balance") {
          cycleLog(cycleId, `balance exhausted — stopping cycle`);
          skipReason = "balance_exhausted";
          break;
        }
        if (result.errorKind === "geo_block") {
          cycleLog(
            cycleId,
            `⚠ GEO-BLOCK: Polymarket rejected the order from this region. Stopping cycle.`,
          );
          skipReason = "geo_block";
          break;
        }
        if (result.errorKind === "wrong_signature_type") {
          cycleLog(
            cycleId,
            `⚠ WRONG SIGNATURE TYPE: set POLYMARKET_SIGNATURE_TYPE=3 (POLY_1271 / deposit wallet) in .env. Use 1 only for older Polymarket Proxy wallets, 0 for raw EOA. Stopping cycle.`,
          );
          skipReason = "wrong_signature_type";
          break;
        }
        if (result.errorKind === "rate_limit") {
          cycleLog(cycleId, `rate-limited — backing off for 5s`);
          await sleep(5_000);
        }
      }
    }

    if (!config.dryRun) savePositions(positions);

    const status: HealthState["lastScanStatus"] = config.dryRun
      ? "dry_run"
      : skipReason === "balance_exhausted"
      ? "balance_exhausted"
      : "ok";

    finalize(health, {
      cycleId,
      startedAt,
      status,
      marketsConsidered,
      candidateCount,
      ordersIntended,
      ordersPosted,
      balanceUsd,
      skipReason,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.error(`[cycle ${cycleId}] fatal`, {
      error: msg,
      stack: e instanceof Error ? e.stack : undefined,
    });
    finalize(health, {
      cycleId,
      startedAt,
      status: "error",
      marketsConsidered,
      candidateCount,
      ordersIntended,
      ordersPosted,
      balanceUsd: undefined,
      skipReason: msg,
    });
    process.exit(1);
  }
}

function finalize(
  health: HealthState,
  args: {
    cycleId: string;
    startedAt: string;
    status: HealthState["lastScanStatus"];
    marketsConsidered: number;
    candidateCount: number;
    ordersIntended: number;
    ordersPosted: number;
    balanceUsd?: number;
    skipReason?: string;
  },
): void {
  const endedAt = new Date().toISOString();
  health.lastScanAt = endedAt;
  health.lastScanStatus = args.status;
  health.lastScanSkipReason = args.skipReason;
  if (args.balanceUsd !== undefined) health.usdcBalance = args.balanceUsd;

  // Consecutive failure tracking + alerting
  const isError = args.status === "error" || args.status === "balance_exhausted";
  health.consecutiveFailures = isError
    ? (health.consecutiveFailures ?? 0) + 1
    : 0;
  if (health.consecutiveFailures >= 3) {
    log.error(`⚠ ALERT: ${health.consecutiveFailures} consecutive scan failures`, {
      lastSkipReason: args.skipReason,
      balanceUsd: args.balanceUsd,
    });
  }

  // Balance alert
  if (args.balanceUsd !== undefined && args.balanceUsd < 5) {
    log.warn(`⚠ ALERT: balance low ($${args.balanceUsd.toFixed(2)})`);
  }

  saveHealth(health);

  cycleLog(args.cycleId, `scan complete`, {
    startedAt: args.startedAt,
    endedAt,
    status: args.status,
    marketsConsidered: args.marketsConsidered,
    candidateCount: args.candidateCount,
    ordersIntended: args.ordersIntended,
    ordersPosted: args.ordersPosted,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

runScan().catch((e) => {
  log.error("uncaught", { error: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});
