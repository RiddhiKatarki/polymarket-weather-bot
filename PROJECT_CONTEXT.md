# Project Context — polymarket-weather-bot

> Handoff document for AI agents continuing development. Captures the full project state, decisions made, and rationale.

## TL;DR

A TypeScript bot that trades **highest-temperature Polymarket weather markets** with a NO-only strategy. Every 2 hours it scans markets, fetches a 6-model weather ensemble forecast, and places BUY orders on NO shares priced $0.90–0.97 when the KDE probability model says YES is ≤10% likely and the ensemble contradicts the YES outcome. Every 15 minutes it checks open positions: sells at $0.99 bid (take-profit) or exits at $0.60 bid (stop-loss). Targets single-digit percentage returns per resolved market.

**Status**: Live and trading from a **Finland VPS** (permitted region, no geo-block). Running through iteration 5. Wallet funded with $50 USDC; recovered from ~25% drawdown caused by now-fixed bugs; trending positive daily. ~54 trades all-time, ~15 since the bid-fix in iteration 5.

**Repo**: https://github.com/RiddhiKatarki/polymarket-weather-bot (private, owner: RiddhiKatarki)

---

## Project Goal

Build an automated trading bot for [Polymarket](https://polymarket.com) weather markets that:
- Identifies **"highest temperature"** markets (e.g., "Will the highest temperature in NYC on July 20 exceed 95°F?")
- Bets on **NO** outcomes when the ensemble weather forecast strongly contradicts an extreme YES outcome
- Runs autonomously via cron, with sensible risk caps (concurrency, per-region, per-city/date, daily loss stop)
- **Stop-loss at $0.60** caps realized losses; **take-profit at $0.99** locks in gains early
- Targets consistent single-digit percentage gains per resolved market

Reference strategy was adapted from [RiddhiKatarki/polymarket-weather-dashboard](https://github.com/RiddhiKatarki/polymarket-weather-dashboard) (Python dashboard that identifies mispriced weather markets using multi-model ensemble forecasts).

---

## Architecture

```
┌────────────────────────────────────────────────────────────────────────┐
│                         polymarket-bot                                  │
│                                                                        │
│  ┌──────────────────────┐         ┌──────────────────────┐             │
│  │  scan.ts (cron 2h)   │         │ monitor.ts (cron 15m)│             │
│  │  - Fetch markets     │         │  - Sync positions    │             │
│  │  - Run strategy      │         │  - Reconcile resolved│             │
│  │  - Order sync        │         │  - Take-profit (≥0.99)│             │
│  │  - Risk-check        │         │  - Stop-loss (≤0.60)│             │
│  │  - Post BUY orders   │         │  - Partial FAK handling│           │
│  └──────────┬───────────┘         └──────────┬───────────┘             │
│             │                                │                         │
│             └────────────┬───────────────────┘                         │
│                          ▼                                             │
│  ┌──────────────────────────────────────────────────┐                  │
│  │              src/lib/                             │                  │
│  │  logger.ts      state.ts       proxy.ts           │                  │
│  │  cities.ts      market-parser.ts                  │                  │
│  │  weather.ts     tiers.ts                          │                  │
│  │  risk.ts        reconcile.ts                      │                  │
│  │  sync.ts        polymarket-client.ts              │                  │
│  └──────────────────────────────────────────────────┘                  │
└────────────────────────────────────────────────────────────────────────┘
         │                  │                  │
         ▼                  ▼                  ▼
  Polymarket CLOB    Polygon RPC         Open-Meteo
  (clob.polymarket   (1rpc.io)           (geocoding +
   .com)                                   forecasts)

  Data API
  (data-api.polymarket.com)
```

### Entry points

| File | Cron | Purpose |
|---|---|---|
| `src/scan.ts` | `0 */2 * * *` | Discover markets, run strategy, sync open orders, post BUY orders |
| `src/monitor.ts` | `*/15 * * * *` | Sync positions with Data API, reconcile resolved markets, take-profit exits at ≥0.99, stop-loss exits at ≤0.60 (suppressed within 18h of resolution) |
| `src/verify.ts` | manual | Post-hoc trade verification — fetches METAR actuals + Polymarket resolutions for all exits in `state/exits.json`, classifies each trade (correct, false stop, genuine loss) |

Both use `flock -n /tmp/polymarket-*.lock` to prevent overlapping runs.

### Data sources (all free)

1. **Polymarket Gamma API** — `gamma-api.polymarket.com/events?tag_slug=weather` — market catalog (questions, prices, token IDs)
2. **Polymarket CLOB API** — `clob.polymarket.com` — order book + order posting (requires L1/L2 auth)
3. **Polymarket Data API** — `data-api.polymarket.com` — positions (ground-truth sync), trades, activity
4. **Polygon RPC** — `1rpc.io/matic` — direct pUSD balance/allowance reads (bypasses deprecated SDK endpoint)
5. **Open-Meteo Geocoding API** — `geocoding-api.open-meteo.com` — city name → lat/lon/timezone
6. **Open-Meteo Forecast API** — `api.open-meteo.com` — primary + 6-model ensemble forecasts (GFS, ECMWF, ICON, GEM, Meteo-France, UKMO)
7. **Aviation Weather METAR API** — `aviationweather.gov/api/data/metar` — actual station observations (ICAO code → hourly temps). Free, no API key. Used by the verification script (`src/verify.ts`) to get the ground-truth max temperature that determines Polymarket market resolution. Reads from the same ICAO airport stations that Wunderground and NOAA NWS use for resolution — 44 Wunderground-resolved cities + 3 NOAA NWS-resolved cities (Moscow, Istanbul, Tel Aviv) all match. Hong Kong is the sole exception: Polymarket resolves via HKO HQ (`weather.gov.hk`) directly, but METAR returns VHHH (HK Intl Airport, 25km away) — the script warns and falls back to Polymarket REDEEM events for this city.

### State files (all in `state/`, gitignored, chmod 600)

| File | Purpose |
|---|---|
| `creds.json` | Polymarket API credentials (after `createOrDeriveApiKey`) — **sensitive** |
| `positions.json` | Open positions + `openOrders[]` (resting GTC) + daily realized P&L |
| `exits.json` | Realized exit log (every closed position: take-profit, stop-loss, or resolution) |
| `health.json` | Last scan/monitor status, balance, skip reasons, consecutive-failure counter |
| `cities.json` | Geocoded cities discovered beyond the seed registry |
| `data/markets-*.json` | Raw Gamma response per scan (debugging/audit) |

---

## Strategy Specification

### Market filter (qualifying criteria)

A market must satisfy ALL of these to even be considered:

1. **Tag**: `weather` from Gamma API
2. **Question pattern**: matches one of these regexes (in `isHighestTemperatureMarket()`):
   - `\bhighest temperature\b`
   - `\bhigh temperature\b`
   - `\bhigh(?:est)?\s+temp\b`
   - `\bhigh\s+of\b`
   - `\bmax(?:imum)?\s+temperature\b`
3. **Status**: active (not closed)
4. **Parses cleanly**: city (via registry or Open-Meteo geocoder, checked against `BLOCKED_CITIES`), threshold (e.g. `≥95°F`, `=32°C`, or `between 90-91°F`), target date
5. **Resolution window**: target date within `MAX_HOURS_TO_RESOLUTION` (default 72h) of scan time

### Entry rule (BUY NO)

A qualifying market triggers a BUY NO intent when ALL of these hold (in `decideNOOnly()`):

1. **NO price in `[0.90, STRATEGY_MAX_ENTRY_PRICE)`** — default `STRATEGY_MAX_ENTRY_PRICE=0.97`. Markets above 0.97 cluster near PM's hard cap at 0.99, have ghost asks at 0.999, and offer <3% edge. Tighter band = better economics + real liquidity.
2. **`our_probability_yes ≤ 0.10`** — KDE probability (see weather.ts for the full calculation): `P(YES) = (1/n) × Σ [CDF(hi; member_i, sigma) - CDF(lo; member_i, sigma)]`, where `sigma = sqrt(max(observedStdC, minStdC)² + effectiveMarginC²)`, and `effectiveMarginC = MODEL_ERROR_MARGIN_C × (1 + hoursToResolution / HORIZON_SCALE_FACTOR)`.
3. **Verdict = `"contradicts"`** — primary forecast and ensemble mean agree within 2°C AND that agreed forecast contradicts the YES condition.
4. **Not already held** — bot doesn't add to existing positions in the same token or city/date pair.
5. **City not on blocklist** — `BLOCKED_CITIES` in `cities.ts` (currently: Buenos Aires). Blocked cities are excluded even if the geocoder fallback would re-discover them.

### Position sizing

- **Flat $5 per trade** (`MAX_BET_PER_MARKET=5`)
- Share count = `floor($5 / fill_price × 100) / 100` (rounded to 0.01 share)
- Risk layer caps to fit `MAX_POSITION_PER_MARKET=25`, `MAX_CONCURRENT_MARKETS`, `MAX_PER_REGION`, and remaining balance

### Order type

- **Marketable GTC limit at the live best ask** (capped at PM's hard max of 0.99)
- **Slippage check** uses `simulateFillPrice()` which walks the book sorted by best price (fixes the CLOB non-standard ordering bug — commit `b95134e`)
- If simulated fill price > 0.99 or ≥ `STRATEGY_MAX_ENTRY_PRICE` → skip

### Exit rules

For each open position, evaluated every 15 minutes in order:

1. **Reconcile** — check Gamma for resolved markets; auto-detect and record P&L for closed positions.
2. **Take-profit** — if best BID ≥ `TAKE_PROFIT_PRICE` (default 0.99) → FAK market sell all shares. **Always active**, even within the stop-loss disable window. Records realized P&L in `state/exits.json`.
3. **Stop-loss** — if best BID ≤ `STOP_LOSS_PRICE` (default 0.50, VM runs 0.60) → FAK market sell. Caps maximum realized loss. Records reason `"stop_loss"` in exits. **Suppressed within `STOP_LOSS_DISABLE_HOURS` (default 18h) of local resolution** — near resolution, intraday order book volatility causes false stops on positions where the weather thesis is still intact.
   
   **Within the disable window, a METAR thesis check refines the decision:**
   - Fetches live METAR observations from `aviationweather.gov` for the position's ICAO station
   - Computes max-so-far temperature for the local target date (partial day, up to now)
   - Compares against the market bracket using `METAR_SAFE_DISTANCE_C` (default 2.0°C):
     - **Gap ≥ 2°C** (observed max safely outside bracket) → **suppress stop** (thesis intact)
     - **Gap < 2°C** (observed max near bracket) → **fire stop** (thesis at risk)
     - **Gap ≤ 0** (observed max inside bracket) → **fire stop** (thesis broken)
   - For station-mismatch cities (Hong Kong VHHH vs HKO HQ), the safe distance is widened by 1°C to 3°C
   - If METAR is unavailable (API down, station outage), falls back to time-based suppress (safe)
   - Take-profit remains active during the disable window regardless of METAR verdict
4. **Defensive guard** — if bestBid < 0.05 while entry ≥ 0.50, skip exit triggers and log a WARN ALERT (catches corrupt book data).

Both take-profit and stop-loss use a shared `attemptExit()` helper that correctly handles partial FAK fills: records an exit for the filled portion and shrinks the position to the remaining shares so `MAX_CONCURRENT_MARKETS` stays accurate.

### Risk caps (current VM defaults)

| Cap | Default | VM Value | Effect |
|---|---|---|---|
| `STRATEGY_MAX_ENTRY_PRICE` | 0.97 | 0.97 | Strategy-level upper bound on NO entry price |
| `MAX_BET_PER_MARKET` | 5 | 5 | Per-order notional ceiling |
| `MAX_POSITION_PER_MARKET` | 25 | 25 | Total exposure per market |
| `DAILY_LOSS_STOP` | 20 | 20 | Halts new BUYs once realized P&L today ≤ -20 |
| `MAX_CONCURRENT_MARKETS` | 5 | 5 | Distinct markets held simultaneously |
| `MAX_PER_REGION` | 3 | 3 | Max markets in one weather region |
| `MAX_POSITIONS_PER_CITY_DATE` | 1 | 1 | Max one position per city/date |
| `MIN_PRICE` / `MAX_PRICE` | 0.05 / 0.99 | same | Risk-layer price band |
| `MIN_ORDER_SIZE` | 5 | 5 | PM minimum shares |
| `MAX_SLIPPAGE` | 0.02 | **0.10** (VM) | Reject fills worse than intended (VM runs looser) |
| `TAKE_PROFIT_PRICE` | 0.99 | 0.99 | Exit when NO bid reaches this |
| `STOP_LOSS_PRICE` | 0.50 | **0.60** (VM) | Exit when NO bid drops to this |
| `STOP_LOSS_DISABLE_HOURS` | 18 | 18 | Suppress stop-loss within this many hours of local resolution |
| `METAR_SAFE_DISTANCE_C` | 2.0 | 2.0 | Min gap (°C) between observed max and bracket to suppress stop within disable window |
| `MIN_BALANCE_USD` | 5 | 5 | Skip BUY cycle if balance below |
| `MAX_HOURS_TO_RESOLUTION` | 72 | 72 | Skip markets resolving too far out |
| `MODEL_ERROR_MARGIN_C` | 2.5 | 2.5 | Systematic model error margin (Gaussian bias term) |
| `MIN_STD_C` | 1.0 | 1.0 | Floor on observed ensemble spread |
| `HORIZON_SCALE_FACTOR` | 96 | 96 | Hours over which error margin doubles |

Defaults tuned for a **$50 bankroll**. Scale `MAX_CONCURRENT_MARKETS`, `MAX_POSITION_PER_MARKET`, `DAILY_LOSS_STOP`, and `MAX_PER_REGION` proportionally when scaling bankroll.

### Strategy economics (updated — post stop-loss)

With the stop-loss at $0.60, the payoff geometry has fundamentally changed from the original 96% break-even:

- **Avg win (take-profit at $0.99)**: +$0.08/share on $0.91 entry = **+8.8%**
- **Avg loss (stop-loss at $0.60)**: −$0.34/share on $0.91 entry = **−34%**
- **Full-resolution loss (no stop)**: −$0.91/share = **−100%** (rare — stop caps it first)
- **Break-even win rate**: `0.34 / (0.088 + 0.34) ≈ **79%**` (down from 96% in the pre-stop-loss math)

The post-fix hit rate (~87% over 15 resolved trades) is **above** this break-even and trending positive.

Reference dashboard backtested at **90-91% hit rate** across YES/NO/contrarian bets. This bot implements strict **NO-only** (per owner direction), which has well-understood payoff geometry limits. If economics force a revisit, contrarian is the path to higher expected value.

**Go/no-go gates (updated)**:
- ≥ **90%**: strategy works well, scale concurrency and bankroll
- **80–89%**: positive EV, profitable at current scale, monitor for degradation
- **< 79%**: marginal or negative — re-evaluate after 50 post-fix trades

First 50 live post-fix trades are the definitive signal.

---

## Implementation State

### ✅ Completed (iteration 5)

Core:
- **Config loader** (`src/config.ts`) — typed, env-driven, sensible defaults
- **Gamma API fetcher** (`src/fetch-markets.ts`) — paginated events query, JSON parsing, raw-file persistence
- **City registry + geocoder** (`src/lib/cities.ts`) — 48 seed cities mapped to actual resolution stations, Open-Meteo geocoding fallback, persistent cache, **city blocklist** (`BLOCKED_CITIES`)
- **Market parser** (`src/lib/market-parser.ts`) — regex extractors for city/threshold/date including **bracket markets** (`==`, `between`)
- **Weather forecasts** (`src/lib/weather.ts`) — Open-Meteo primary + 6-model ensemble, **KDE probability model** (replaced binary voting in commit `0f8b084`), **horizon-aware sigma** (commit `67f9d74`), verdict computation, `convertDelta()` fix for Fahrenheit markets (commit `603936f`)
- **Strategy orchestration** (`src/strategy.ts`) — parses markets, fetches forecasts (cached per cycle), per-city/date dedup, composite score ranking, emits intents
- **Risk layer** (`src/lib/risk.ts`) — caps, slippage simulation, **per-region concurrency caps**, per-city/date checks, `getBestBid()` helper

Exit & lifecycle:
- **Stop-loss** (`src/lib/tiers.ts`, `src/lib/monitor.ts`) — configurable `STOP_LOSS_PRICE`, FAK market sell, partial-fill handling, defensive guard at 0.05 for corrupted book data
- **Take-profit** — at `TAKE_PROFIT_PRICE` bid (now correctly reads best bid via `getBestBid()` — commit `6a014cb`)
- **Partial FAK fill handling** — residual position preserved so `MAX_CONCURRENT_MARKETS` stays accurate
- **Order lifecycle** (`src/lib/sync.ts`) — `syncOrders()`: cancel stale >4h, detect late fills, detect untracked orders; `syncPositions()`: ground-truth sync with Data API, size reconciliation, deduplication
- **Position reconciliation** (`src/lib/reconcile.ts`) — Gamma-based resolved-market detection, multi-bracket outcome determination, P&L recording

Client & networking:
- **Polymarket client** (`src/lib/polymarket-client.ts`) — auth, direct on-chain pUSD reads (bypasses deprecated SDK endpoint), GTC limit orders, FAK market sells, order book, open orders, cancellation, trade history, error classification
- **Proxy support** (`src/lib/proxy.ts`) — `HTTPS_PROXY` env via undici
- **State persistence** (`src/lib/state.ts`) — creds, positions (+ openOrders[]), exits, health; atomic writes + chmod 600

Operational:
- **Logger** (`src/lib/logger.ts`) — stdout + `logs/bot.log` append-only, **log rotation at 10MB** (one backup, commit `eb96006`)
- **Cron log rotation** (`scripts/rotate-logs.sh`) — daily 4am rotation of `cron-scan.log` and `cron-monitor.log` at 10MB (commit `fd065f7`)
- **Alerting** — consecutive-failure tracking in health.json, balance-low alerts, ALERT log lines (grepable)
- **Entry points** — `scan.ts` (full cycle: geo-check → auth → balance → sync → fetch → strategy → risk → execute), `monitor.ts` (sync → reconcile → TP → SL → record)
- **Cron + README** — two-line crontab with flock, full setup/troubleshooting/Mullvad guide

### ⏸ Pending / Blocked

- **Slippage fallback**: When best ask > 0.99 (current behavior is to skip), could place a resting GTC at 0.99 to catch market-sell flow. Not yet implemented.
- **Resting-limit-at-0.99 fallback**: When best ask > 0.99, offer a below-cap limit instead of skipping. Not yet implemented.

### 🔜 Deferred (not yet implemented)

- **Contrarian trades**: Strategy explicitly skips them per owner direction. Could be re-enabled in `tiers.ts`.
- **Thesis-break exit**: Re-run ensemble in monitor; exit if P(YES) has climbed significantly since entry. Currently skipped — positions ride to take-profit/stop-loss/resolution.
- **Early take-profit at 0.97**: Captures most edge, faster capital recycling. Considered and deferred in favor of stop-loss-only approach.
- **Email/Slack alerting**: Not in scope; user tails `logs/bot.log` manually.
- **Backtesting**: Not in scope; live observation only.

---

## Configuration

### Required environment variables (`.env`, chmod 600)

```
EOA_PRIVATE_KEY=0x...           # wallet that logs into Polymarket
POLYMARKET_FUNDER=0x...         # Polymarket proxy address (deposit target)
```

### Optional (defaults shown; VM values noted)

```
POLYMARKET_HOST=https://clob.polymarket.com
POLYMARKET_CHAIN_ID=137
POLYMARKET_SIGNATURE_TYPE=3     # 3=POLY_1271 (deposit wallet). 0 for EOA, 1 for old proxy wallets.

# Strategy
MAX_HOURS_TO_RESOLUTION=72
TAKE_PROFIT_PRICE=0.99
MIN_BALANCE_USD=5
STRATEGY_MAX_ENTRY_PRICE=0.97
MAX_POSITIONS_PER_CITY_DATE=1
MODEL_ERROR_MARGIN_C=2.5        # KDE model bias margin (Celsius)
MIN_STD_C=1.0                   # Ensemble spread floor (Celsius)
HORIZON_SCALE_FACTOR=96         # Error-margin doubling horizon (hours)

# Risk caps
MAX_BET_PER_MARKET=5
MAX_POSITION_PER_MARKET=25
DAILY_LOSS_STOP=20
MAX_CONCURRENT_MARKETS=5
MAX_PER_REGION=3
MIN_PRICE=0.05
MAX_PRICE=0.99
MIN_ORDER_SIZE=5
MAX_SLIPPAGE=0.10               # VM runs 0.10 (code default 0.02)
STOP_LOSS_PRICE=0.60            # VM runs 0.60 (code default 0.50)
STOP_LOSS_DISABLE_HOURS=18      # Suppress stop-loss within this many hours of resolution
METAR_SAFE_DISTANCE_C=2.0      # Min gap (°C) to suppress stop within disable window

DRY_RUN=true                    # MUST flip to false to trade live

HTTPS_PROXY=                    # Only if host is in geo-blocked region
```

### Wallet funding

- **$50 USDC on Polygon** deposited into the Polymarket proxy (auto-wrapped to pUSD)
- **~$2 of MATIC** in the EOA for gas (PM relayer usually covers trade gas)
- Current value: ~$44 (recovering from bug-caused ~$10-12 drawdown)
- Owner's wallet: Funder `0x4Fce0C068Ae9E52e8afAeA51e5902BCc7327CBCF`

---

## Key Technical Decisions

### 1. Drop x402, use free APIs

**Decision**: Removed x402/BlockRun from data path. Use Gamma API directly.

**Rationale**: Reference strategy requires scanning ~2,300 active weather markets. BlockRun via x402 only returns top-by-volume markets. Gamma is free and complete.

### 2. TypeScript, not Python

**Decision**: Ported the Python reference repo to TypeScript.

**Rationale**: Polymarket's official SDK (`@polymarket/clob-client-v2`) is TS-native. Keeps the project single-language.

### 3. Strict NO-only (no YES-side trades)

**Decision**: Bot only buys NO shares.

**Rationale**: Owner direction. The strategy thesis is "bet against extreme outcomes" — NO captures this naturally. YES-side opportunities skipped even when ensemble confirms them.

### 4. Marketable GTC limit at the ask (not FAK market buy)

**Decision**: Submit BUY orders as GTC limit at the current simulated VWAP fill price.

**Rationale**: Uses `simulateFillPrice()` which sorts the book by best price before walking (commit `b95134e` — CLOB returns asks in non-standard order). Caps slippage at the visible ask. Better than FAK (unknown slippage) and better than passive limits (too slow for near-resolution markets).

### 5. Take-profit at $0.99 bid + stop-loss at $0.60 bid (not hold-to-resolution)

**Decision**: FAK market sell when NO bid reaches $0.99 (TP) or drops to $0.60 (SL).

**Rationale**: At $0.99 there's ~1% upside left but real downside if weather flips. At $0.60 the market says YES is ~40% likely — the original ≤10% P(YES) thesis is broken. Both crystallize and recycle capital.

### 6. Two-cron architecture (not single runner)

**Decision**: Separate `scan.ts` (2h) and `monitor.ts` (15min).

**Rationale**: Weather forecasts don't move fast (2h cadence fine for scanning), but exit timing matters (15min for take-profit and stop-loss).

### 7. `flock -n` per entry point (not file-level locks)

**Decision**: OS-level mutex via `flock -n /tmp/polymarket-*.lock` in crontab.

**Rationale**: Simplest possible concurrency control. Prevents pile-up if a cycle takes longer than its interval.

### 8. Direct on-chain pUSD reads (not SDK `getBalanceAllowance`)

**Decision**: Read pUSD balance via viem's `publicClient.readContract` against `0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB`.

**Rationale**: Polymarket's July 2026 pUSD migration made the SDK's `getBalanceAllowance` endpoint return 0 (queries deprecated v1 contracts). Direct RPC against the pUSD token contract + v2 `CtfCollateralAdapter` allowance is the source of truth.

### 9. Pre-flight geo-check (not rely on order rejection)

**Decision**: Call `polymarket.com/api/geoblock` at start of every scan; skip cycle if blocked.

**Rationale**: Avoids burning L2-authenticated order POST calls when the IP is geo-blocked.

### 10. Stop-loss at $0.60 (not naked hold-to-resolution)

**Decision**: Configurable `STOP_LOSS_PRICE` (default 0.50, VM runs 0.60) caps per-position loss.

**Rationale**: Changes break-even from 96% (pre-SL) to ~79% (post-SL). The stop fires when the market has revalued YES upward significantly — the thesis is broken. Trade-off: crystallizes some losses that would have been winners, but fundamentally changes the payoff geometry for the better.

### 11. City blocklist (not just seed removal)

**Decision**: `BLOCKED_CITIES` constant in `cities.ts`, checked in `extractCity()` and cache filter.

**Rationale**: Removing a city from `SEED_CITIES` is insufficient — the Open-Meteo geocoder fallback re-discovers and caches it, bypassing the seed removal. The blocklist is the only reliable mechanism (Buenos Aires incident: traded 4x after seed removal in commit `02cf81c`, ~$15 in losses).

### 12. `getBestBid()` not `book.bids[0]`

**Decision**: Use `getBestBid()` helper (returns max of all bid levels) instead of naive `book.bids[0]`.

**Rationale**: The Polymarket CLOB returns bid levels in non-standard order (sometimes lowest-first). `book.bids[0]` reads the WORST bid, not the best. This caused the 07-26 stop-loss incident and silently suppressed take-profit exits since the initial commit. See `getBestBid()` in `risk.ts`.

### 13. `convertDelta()` not `convertUnit()` for spreads

**Decision**: Use `convertDelta()` (scale-only, no +32 offset) for sigma/std/spreads. Use `convertUnit()` (with +32) only for absolute temperatures.

**Rationale**: `convertUnit` adds +32 when converting C→F, which is correct for absolute temperatures but wrong for spreads. Using it on sigma inflated the value from ~5.9°F to 37.9°F for Fahrenheit markets, making every bracket look equally unlikely (~1% P(YES) regardless of position). Fixed in commit `603936f`.

### 14. Stop-loss disable within 18h of resolution + METAR thesis check

**Decision**: Suppress the stop-loss when `hoursToLocalResolution < STOP_LOSS_DISABLE_HOURS` (default 18h). Within that window, a METAR thesis check refines the decision: suppress only if the observed max-so-far is safely outside the bracket (≥ `METAR_SAFE_DISTANCE_C`, default 2.0°C); fire if near or inside the bracket.

**Rationale**: The time-based disable alone can't distinguish "safely outside bracket" (false stop risk) from "bracket already hit" (genuine loss). METAR data from the same ICAO stations Polymarket uses for resolution provides the ground truth. Wuhan Aug 5 (3°C gap at stop time, NO won) would be correctly suppressed; Chongqing Aug 8 (2°C gap, temp later hit 30°C) would correctly fire. Denver Aug 4 (temp was inside bracket at stop time) would also correctly fire — the "false stop" was only false in hindsight because the temp later climbed out. The 2.0°C threshold aligns with `MODEL_ERROR_MARGIN_C` (2.5°C): if the observed max is within 2°C, the model's error margin could push it into the bracket. Hong Kong gets +1°C (3°C total) to account for the VHHH-vs-HKO-HQ spatial gap.

### 15. `extractThreshold` between-market regex order

**Decision**: The `between X-Y°F` pattern must be checked BEFORE the bare `X°F` pattern in `extractThreshold()`.

**Rationale**: The bare `X°F` regex matches `73°F` in `between 72-73°F`, returning `==73°F` instead of `between 72-73°F`. This pre-existing bug didn't affect the probability model (which works regardless of op) but broke the METAR gap calculation for between-markets. Fixed by reordering patterns 3 and 4 in `market-parser.ts`.

---

## Known Issues & Resolutions

### 1. pUSD migration (July 2026) — RESOLVED

**Symptom**: `getBalanceAllowance` returns `{balance: "0"}` despite $50 deposited.

**Root cause**: Polymarket migrated from USDC to pUSD (ERC-20 wrapper, contract `0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB`) in July 2026. The v1 NegRisk Adapter was retired July 17, 2026. The SDK's balance endpoint still queries the old contracts.

**Resolution**: Direct on-chain reads via viem's publicClient. Allowance checks the v2 `CtfCollateralAdapter`. Verified working.

### 2. Geo-block (Finland is permitted) — RESOLVED

**Symptom**: Bot was previously tested from Antwerp, Belgium (close-only). Current host is in **Finland** (permitted region). No geo-block issues.

**Resolution**: Deployed to a Finland VPS with no proxy needed. Geo pre-check passes every cycle. If deploying to a restricted region, use `HTTPS_PROXY` env var.

### 3. PM hard price cap at 0.99 — RESOLVED

**Symptom**: Order POST returns `{error: "invalid price (0.999), min: 0.01 - max: 0.99"}`.

**Resolution**: `scan.ts` checks `if (fillPrice > 0.99) skip` after the live book fetch and `simulateFillPrice()` VWAP. The strategy cap at `STRATEGY_MAX_ENTRY_PRICE=0.97` provides additional headroom.

### 4. SDK `throwOnError: false` returns error objects — RESOLVED

**Symptom**: Failed orders logged as "unknown error" without the real reason.

**Resolution**: `postLimitOrder` casts response to `OrderResponse & {error?, status?}` and checks `resp.error` first. Error classification covers `insufficient_balance`, `allowance`, `geo_block`, `wrong_signature_type`, `rate_limit`, `min_size`, `market_closed`.

### 5. Order book reading — `book.bids[0]` reads worst bid — RESOLVED

**Symptom**: Stop-loss falsely triggered on every position on 2026-07-26 ($1.29 loss across 7 positions). Take-profit silently never fired since initial commit.

**Root cause**: `monitor.ts` read `book.bids[0].price` assuming it was the best bid. The CLOB returns bids in non-standard order — `bids[0]` is often the **worst** bid. Same bug class as `book.asks[0]` (fixed for asks in `simulateFillPrice`, commit `b95134e`), but the monitor path was never patched.

**Resolution**: New `getBestBid()` helper in `risk.ts` (returns max of all bid levels). Defensive guard at 0.05 catches future corrupt-book-data scenarios. Commit `6a014cb`.

### 6. Sigma conversion — `convertUnit` inflates F-market sigma by +32 — RESOLVED

**Symptom**: Every Fahrenheit-market P(YES) computed as ~1% regardless of bracket position. Caused the NYC 74-75°F loss ($1.79) and other borderline F-market entries.

**Root cause**: `computeEnsembleProbability` used `convertUnit()` (which adds +32 for C→F) to convert sigma — a spread — between units. Sigma of 3.28°C was inflated to 37.9°F instead of 5.9°F. Present since the Gaussian model was introduced (commit `0f8b084`).

**Resolution**: New `convertDelta()` helper for spread/delta conversions (scale-only, no offset). Used in `computeEnsembleProbability` for both std and sigma conversions. Also fixed `computeVerdict` agreement check to compare deltas in Celsius. Commit `603936f`.

### 7. Buenos Aires geocoder bypass — RESOLVED

**Symptom**: BA traded 4x (lost ~$15) despite being removed from `SEED_CITIES` in commit `02cf81c`.

**Root cause**: `extractCity()` falls back to Open-Meteo geocoder, which re-discovers BA and caches it to `state/cities.json`. The cache is spread on top of seeds in `loadCitiesCache()` — the seed removal was permanently bypassed.

**Resolution**: `BLOCKED_CITIES` constant in `cities.ts` with case-insensitive `isCityBlocked()` check. Filtered from cache on load. Guarded in `extractCity()` before both seed lookup and geocoder fallback. Commit `0c45593`.

### 8. Polymarket weather station verification — VERIFIED

**Finding**: All 49 seed cities' ICAO station codes were cross-checked against Polymarket's actual resolution criteria (extracted from the `description` field on Gamma API market pages).

**Resolution sources used by Polymarket**:
- **44 cities**: Weather Underground `wunderground.com/history/daily/<cc>/<region>/<city>/<ICAO>` — resolves from the "Daily Observations" table at the ICAO airport station
- **3 cities** (Moscow UUWW, Istanbul LTFM, Tel Aviv LLBG): NOAA NWS `weather.gov/wrh/timeseries?site=<ICAO>` — different web frontend but same ICAO station data
- **1 city** (Hong Kong): Hong Kong Observatory HQ directly at `weather.gov.hk/en/cis/climat.htm` — NOT Wunderground, NOT ICAO. Resolves to 1 decimal place (e.g., 33.2°C) vs whole degrees for all other cities. The HKO HQ is at Tsim Sha Tsui (22.30°N, 114.17°E); the nearest METAR station is VHHH (HK Intl Airport, 25km away).

**METAR API coverage**: All 48 non-Hong Kong stations return data from `aviationweather.gov/api/data/metar`. Hong Kong uses `metarStation: "VHHH"` (a different field from the resolution `station: "HKO"`) — the verification script warns about the mismatch and falls back to the Polymarket REDEEM event.

**Ensemble forecast accuracy**: The ensemble uses `lat`/`lon` from `CityRecord` (not the `station` field), so Hong Kong's forecast is correct (HKO HQ coordinates). The `station` field is documentation only — it does not affect trading decisions.

---

## Deployment

### Current host (Finland VPS)

```bash
cd /config/workspace/polymarket-weather-bot
git pull origin main
npm install && npm run build
cp .env.example .env && chmod 600 .env
# Edit .env: set EOA_PRIVATE_KEY, POLYMARKET_FUNDER, DRY_RUN=false
npm run scan       # verify geo OK + balance
crontab crontab.txt  # install cron schedule
```

No `HTTPS_PROXY` needed — Finland is a permitted region.

### Fresh VPS in permitted region

```bash
git clone https://github.com/RiddhiKatarki/polymarket-weather-bot.git
cd /config/workspace/polymarket-weather-bot
npm install && npm run build
cp .env.example .env && chmod 600 .env
# Edit .env
npm run scan
crontab crontab.txt
```

### First-run checklist

1. `npm run scan` manually — verify:
   - `geo OK {"blocked":false,...}`
   - `Polymarket USDC balance: $XX.XX`
   - Strategy stats: candidates identified
   - First real order: either `POSTED` or skipped with clear reason
2. If order POSTED: check `state/positions.json` and the Polymarket UI for confirmation
3. Run `npm run monitor` once — should log position checks
4. Install cron: `crontab crontab.txt`
5. Tail `logs/bot.log` for 2-3 cycles

### Going from dry-run to live

1. Edit `.env`: `DRY_RUN=true` → `DRY_RUN=false`
2. Run one scan manually: `npm run scan`
3. Watch `logs/bot.log` for `order POSTED` line
4. Install cron once confident

---

## Open Work / Next Steps

Listed in rough priority order:

1. **Reach 50+ post-fix trades** — evaluate hit rate against the ~79% break-even. If sustained ≥85%, scale concurrency and deposit more capital.
2. **Scale concurrency (5→10) and bankroll** — increase `MAX_CONCURRENT_MARKETS`, `MAX_PER_REGION`, and `DAILY_LOSS_STOP` proportionally. Deposit more USDC to support the higher notional.
3. **Thesis-break exit** — re-run the ensemble in the monitor cycle. If P(YES) has climbed significantly since entry (e.g., >25% absolute or >3× entry P(YES)), exit at market. Catches losses earlier and reduces false stop-losses.
4. **Intraday METAR monitoring** — IMPLEMENTED. The monitor now fetches live METAR observations within the 18h stop-loss disable window to check if the observed max temperature is approaching or has crossed the bracket. Replaces the crude time-based-only disable with a temperature-aware decision: suppress if safely outside bracket, fire if near/inside.
5. **Resting limit orders at 0.99 fallback** — when best ask > 0.99, place a passive GTC at 0.99 to catch market-sell flow (currently skipped).
6. **Optional: contrarian trades** — re-enable YES-side bets in `tiers.ts` when the ensemble confirms an outcome. The backtested alpha lives here.
7. **Optional: early take-profit at 0.97** — faster capital recycling at a small marginal cost.
8. **Optional: alerting** — email/Slack on errors, balance-low, daily-P&L summary.

---

## Important Gotchas

### Polymarket-specific

- **Order price hard cap**: 0.01–0.99. Anything outside rejected.
- **Tick size varies per market** — usually 0.01 but can be 0.001, 0.0001. Bot defaults to 0.01; SDK rounds if wrong.
- **`negRisk` flag matters** — must match the market's flag or order is rejected. Bot reads this from Gamma.
- **Signature type**: 3=POLY_1271 (deposit wallet — the correct default since 2026). Use 0 for raw EOA, 1 for older Polymarket Proxy wallets, 2 for Gnosis Safe.
- **CLOB v1 → v2 migration**: Old `@polymarket/clob-client` (v5.x) is archived and broken as of May 2026. Use `@polymarket/clob-client-v2`. The v1 NegRisk Adapter was retired July 17, 2026.
- **pUSD vs USDC**: All PM trading now uses pUSD (ERC-20 wrapper at `0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB`). USDC.e deposits auto-wrap via `CollateralOnramp` at `0x93070a847efEf7F70739046A929D47a21F5B8ee`.
- **CLOB order book ordering**: The CLOB returns bid/ask levels in non-standard order. `book.bids[0]` is often the **worst** bid, not the best. Always use `getBestBid()` (`risk.ts`) or sort before reading. The same applies to asks — `simulateFillPrice()` sorts ascending.
- **Rate limits**: Per-signer token-bucket rate limits on CLOB writes (orders and cancels) were announced July 24, 2026, with warning mode for 2 weeks. Not yet a constraint at the bot's volume.

### Open-Meteo

- **Geocoder rate limit**: 5,000/day free. Bot caches results in `state/cities.json` to minimize calls.
- **Forecast horizon**: 16 days max. Markets resolving beyond that are skipped (`forecast_unavailable`).
- **6-model ensemble**: GFS, ECMWF, ICON, GEM, Meteo-France, UKMO. Sometimes returns fewer than 6 members; bot handles gracefully.

### Node/viem

- **undici fetch**: The bot uses undici's global dispatcher for proxy support. Don't mix in axios or other HTTP clients — they bypass the proxy.
- **viem publicClient**: Reads pUSD balance/allowance via `readContract`. Goes through undici → respects HTTPS_PROXY.
- **AbortSignal.timeout**: Used throughout for fetch timeouts (10-20s).

### Operational

- **cron PATH**: crontab.txt hard-codes PATH to include `/usr/local/bin`. Verify `which node` matches before installing.
- **flock**: Prevents overlapping runs. If a cycle hangs, the lock auto-releases when the process dies.
- **State file atomicity**: All state writes use `tmp` + `rename` for crash safety.
- **Log rotation**: Implemented. `bot.log` rotates at 10MB (one backup, via `logger.ts`). `cron-scan.log` and `cron-monitor.log` rotate at 10MB daily at 4am (via `scripts/rotate-logs.sh` and daily cron entry). Total cap per file: ~20MB.
- **`convertUnit` vs `convertDelta`**: `convertUnit` converts absolute temperatures (includes +32 offset for C↔F). `convertDelta` converts spreads/deltas (scale-only, no offset). Using `convertUnit` on sigma inflates F-market values by +32 — always use `convertDelta` for standard deviations. `convertUnit` is correct for absolute temperatures (member values, thresholds, primary forecast).
- **City blocklist vs seed removal**: Removing a city from `SEED_CITIES` is NOT sufficient to block it — the Open-Meteo geocoder will re-discover and cache it. Use the `BLOCKED_CITIES` constant in `cities.ts`. The blocklist is a code constant (not env-overridable) by design.
- **METAR vs Open-Meteo archive for actuals**: The Open-Meteo archive API (`archive-api.open-meteo.com`) returns model-based data for recent dates, NOT actual station observations. For Denver Aug 4, it showed 23.6°C (74.5°F) while the actual METAR was 32.2°C (90.0°F) — a 15°F error. Always use the METAR API (`aviationweather.gov/api/data/metar`) for post-hoc verification. The METAR API reads from the same ICAO airport stations that Polymarket uses for resolution (verified for all 48 non-Hong Kong cities).
- **Hong Kong resolution source**: Hong Kong is the ONLY city where Polymarket does NOT use Wunderground. It resolves via the Hong Kong Observatory HQ (`weather.gov.hk/en/cis/climat.htm`) directly, with 1-decimal-place precision. The `station: "HKO"` field in `cities.ts` is an agency abbreviation, not an ICAO code. The `metarStation: "VHHH"` field provides the nearest METAR station (HK Intl Airport, 25km away) — data will NOT match the resolution source. The verification script warns and falls back to the Polymarket REDEEM event for Hong Kong trades. The ensemble forecast is unaffected (uses lat/lon, not the station field).

---

## Reference Materials

- **Polymarket docs**: https://docs.polymarket.com
- **Polymarket geo-block list**: https://docs.polymarket.com/developers/CLOB/geoblock
- **Polymarket pUSD**: https://docs.polymarket.com/concepts/pusd
- **Polymarket contracts**: https://docs.polymarket.com/resources/contracts
- **Polymarket rate limits**: https://docs.polymarket.com/api-reference/trading-rate-limits
- **Polymarket CLOB client v2 SDK**: https://github.com/Polymarket/clob-client-v2 (npm: `@polymarket/clob-client-v2`)
- **Reference strategy repo**: https://github.com/RiddhiKatarki/polymarket-weather-dashboard
- **Open-Meteo docs**: https://open-meteo.com/en/docs
- **Open-Meteo geocoding**: https://open-meteo.com/en/docs/geocoding-api
- **Open-Meteo archive**: https://open-meteo.com/en/docs/historical-weather-api
- **Aviation Weather METAR API**: https://aviationweather.gov/data/api (free, no key — used by `src/verify.ts` for actual station observations)

---

## Commit History (key milestones)

### Iteration 1 — Initial bot (Jul 19)
- `3a9113c` — Initial commit: Polymarket weather trading bot (NO-only, 2-cron, Gamma API, pUSD support, proxy, dry-run)
- `70f688b` — Mullvad VPN setup guide
- `a2afbff` — PROJECT_CONTEXT.md handoff document
- `9978d24` — Scale config to $200 bankroll + bump MAX_SLIPPAGE (reverted next commit)
- `2795035` — Revert bankroll scaling, keep $50 defaults
- `bf26649` — Tighten strategy band: STRATEGY_MAX_ENTRY_PRICE=0.97
- `86a6892` / `e36a4b7` — Fix signatureType for deposit wallets (0→1→3)
- `2a5f2f1` — Clearer crontab install instructions

### Iteration 2 — Bracket markets + price fixes (Jul 20)
- `31107ff` — Add bracket-market support (==, between operators — the real NO-betting opportunity)
- `ca9d5a4` — Fix: enforce STRATEGY_MAX_ENTRY_PRICE on live fill price, not just Gamma price
- `3bf375c` — Fix: record ACTUAL fill price, not submitted limit price
- `5929594` — Add per-city/date dedup + composite score ranking

### Iteration 3 — Reconciliation + KDE + station coords (Jul 20-24)
- `d1e7895` — Add position reconciliation — auto-detect and record resolved markets
- `ec4b093` — Fix city coordinates to use actual resolution stations (was using city centers — root cause of BA losses)
- `0f8b084` — Replace binary ensemble voting with Gaussian probability model (saves 5/6 binary losses)
- `d524f1b` — Document MODEL_ERROR_MARGIN_C and MIN_STD_C in .env.example
- `02cf81c` — Fix strategy cap bypass + size bug + remove Buenos Aires (BA removed from seeds only — ultimately insufficient; see Iteration 5)
- `67f9d74` — KDE probability model + horizon-aware sigma + reconcile multi-bracket fix
- `eb96006` — Per-region concurrency caps + log rotation + alerting
- `b95134e` — Fix order book walking to find genuine [0.90, 0.97) NO liquidity (asks sorted non-standard order)
- `fb260aa` — Order lifecycle manager: partial fills, sync, stale cancellation
- `a0fad98` — Add size reconciliation and deduplication to syncPositions

### Iteration 4 — Stop-loss + bid-fix incident (Jul 26)
- `a92e5c8` — Add stop-loss + partial FAK fill handling for exits (STOP_LOSS_PRICE=0.50; exposed latent bid-reading bug)
- `6a014cb` — **Fix monitor reading WORST bid as best bid** — `book.bids[0]` was the lowest bid; caused the 07-26 incident. Added `getBestBid()` helper + defensive guard. Also fixed long-latent take-profit suppression.

### Iteration 5 — Blocklist + sigma conversion fix + operations (Jul 27-Aug 1)
- `0c45593` — Add city blocklist (Buenos Aires) — fixes geocoder bypass (seed removal was insufficient)
- `603936f` — **Fix sigma conversion bug** — `convertUnit` was inflating F-market sigma by +32; added `convertDelta()` helper. Secondary: fixed `computeVerdict` agreement check unit consistency.
- `fd065f7` — Add cron log rotation + fix crontab paths

---

## Owner Context

- **GitHub**: RiddhiKatarki (riddhikatarki@gmail.com)
- **Bankroll**: $50 USDC initial deposit (auto-wrapped to pUSD). Current: ~$44 (recovering from ~25% bug-attributable drawdown; trending positive daily)
- **Wallet**: Funder `0x4Fce0C068Ae9E52e8afAeA51e5902BCc7327CBCF`
- **Current host**: Finland VPS (permitted region, no geo-block, no proxy needed)
- **Strategy author**: same owner, references their own Python dashboard repo for the strategy logic

---

*Last updated: 2026-08-08. Update this file whenever significant decisions change or new gotchas surface.*
