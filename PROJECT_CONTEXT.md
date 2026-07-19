# Project Context — polymarket-weather-bot

> Handoff document for AI agents continuing development. Captures the full project state, decisions made, and rationale.

## TL;DR

A TypeScript bot that trades **highest-temperature Polymarket weather markets** with a NO-only strategy. Every 2 hours it scans markets, fetches 6-model weather ensemble forecasts, and places BUY orders on NO shares priced 90¢–99¢ when the ensemble strongly disagrees with the YES outcome. Every 15 minutes it checks open positions and sells at 99¢ bid (take-profit). Targets 1–10% return per resolved market.

**Status**: Functional end-to-end with one blocking issue (geo — see Known Issues). Real order posting was tested against the live Polymarket API on 2026-07-19; strategy correctly identifies candidates, risk layer enforces caps, balance reads accurately via direct pUSD RPC.

**Repo**: https://github.com/RiddhiKatarki/polymarket-weather-bot (private, owner: RiddhiKatarki)

---

## Project Goal

Build an automated trading bot for [Polymarket](https://polymarket.com) weather markets that:
- Identifies **"highest temperature"** markets (e.g., "Will the highest temperature in NYC on July 20 exceed 95°F?")
- Bets on **NO** outcomes when the ensemble weather forecast strongly contradicts an extreme YES outcome
- Runs autonomously via cron, with sensible risk caps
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
│  │  - Fetch markets     │         │  - For each position │             │
│  │  - Run strategy      │         │  - Fetch order book  │             │
│  │  - Risk-check        │         │  - FAK sell if bid   │             │
│  │  - Post BUY orders   │         │    ≥ 0.99            │             │
│  └──────────┬───────────┘         └──────────┬───────────┘             │
│             │                                │                         │
│             └────────────┬───────────────────┘                         │
│                          ▼                                             │
│  ┌──────────────────────────────────────────────────┐                  │
│  │              src/lib/                             │                  │
│  │  logger.ts        state.ts        proxy.ts        │                  │
│  │  cities.ts        market-parser.ts                │                  │
│  │  weather.ts       tiers.ts                        │                  │
│  │  polymarket-client.ts    risk.ts                  │                  │
│  └──────────────────────────────────────────────────┘                  │
└────────────────────────────────────────────────────────────────────────┘
         │                  │                  │
         ▼                  ▼                  ▼
  Polymarket CLOB    Polygon RPC         Open-Meteo
  (clob.polymarket   (1rpc.io)           (geocoding +
   .com)                                   forecasts)
```

### Entry points

| File | Cron | Purpose |
|---|---|---|
| `src/scan.ts` | `0 */2 * * *` | Discover markets, run strategy, post BUY orders |
| `src/monitor.ts` | `*/15 * * * *` | Take-profit exits on open positions |

Both use `flock -n /tmp/polymarket-*.lock` to prevent overlapping runs.

### Data sources (all free)

1. **Polymarket Gamma API** — `gamma-api.polymarket.com/events?tag_slug=weather` — market catalog (questions, prices, token IDs)
2. **Polymarket CLOB API** — `clob.polymarket.com` — order book + order posting (requires L1/L2 auth)
3. **Polygon RPC** — `1rpc.io/matic` — direct pUSD balance/allowance reads (bypasses deprecated SDK endpoint)
4. **Open-Meteo Geocoding API** — `geocoding-api.open-meteo.com` — city name → lat/lon/timezone
5. **Open-Meteo Forecast API** — `api.open-meteo.com` — primary + 6-model ensemble forecasts (GFS, ECMWF, ICON, GEM, Meteo-France, UKMO)

### State files (all in `state/`, gitignored, chmod 600)

| File | Purpose |
|---|---|
| `creds.json` | Polymarket API credentials (after `createOrDeriveApiKey`) — **sensitive** |
| `positions.json` | Open positions + daily realized P&L |
| `exits.json` | Realized exit log (every closed position) |
| `health.json` | Last scan/monitor status, balance, skip reasons |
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
4. **Parses cleanly**: city (via registry or geocoder), threshold (e.g. `≥95°F`), target date (e.g. `July 20, 2026`)
5. **Resolution window**: target date within 72 hours of scan time (`MAX_HOURS_TO_RESOLUTION=72`)

### Entry rule (BUY NO)

A qualifying market triggers a BUY NO intent when ALL of these hold (in `decideNOOnly()`):

1. **NO price in `[0.90, STRATEGY_MAX_ENTRY_PRICE)`** — default `STRATEGY_MAX_ENTRY_PRICE=0.97`. Markets above 0.97 cluster near PM's hard cap at 0.99, have ghost asks at 0.999, and offer <3% edge. Tighter band = better economics + real liquidity.
2. **`our_probability_yes ≤ 0.10`** — ensemble says YES is very unlikely (≤10% of model members satisfy the YES condition)
3. **Verdict = `"contradicts"`** — primary forecast and ensemble mean agree within 2°C AND that agreed forecast contradicts the YES outcome
4. **Not already held** — bot doesn't add to existing positions in the same token

### Position sizing

- **Flat $5 per trade** (`MAX_BET_PER_MARKET=5`)
- Share count = `floor($5 / fill_price × 100) / 100` (rounded to 0.01 share)
- Risk layer caps to fit `MAX_POSITION_PER_MARKET=25` and remaining balance

### Order type

- **Marketable GTC limit at the live best ask** (capped at PM's hard max of 0.99)
- Slippage check before posting: `|fillPrice - intendedPrice| ≤ MAX_SLIPPAGE (default 0.05)`
- If best ask > 0.99 → skip (PM rejects orders priced > 0.99)

### Exit rule (take-profit)

For each open position, every 15 minutes:

1. Fetch order book for the NO token
2. If best BID ≥ `TAKE_PROFIT_PRICE (default 0.99)` → FAK market sell all shares
3. Record realized P&L in `state/exits.json` and `positions.realizedPnlToday`

### Risk caps (defaults, all env-overridable)

| Cap | Default | Effect |
|---|---|---|
| `STRATEGY_MAX_ENTRY_PRICE` | 0.97 | Strategy-level upper bound on NO entry price (below PM's 0.99 cap) |
| `MAX_BET_PER_MARKET` | 5 | Per-order notional ceiling |
| `MAX_POSITION_PER_MARKET` | 25 | Total exposure per market |
| `DAILY_LOSS_STOP` | 20 | Halts new BUYs once realized P&L today ≤ -20 |
| `MAX_CONCURRENT_MARKETS` | 5 | Distinct markets held simultaneously |
| `MIN_PRICE` / `MAX_PRICE` | 0.05 / 0.99 | Risk-layer safety net (post-strategy filter) |
| `MIN_ORDER_SIZE` | 5 | PM minimum shares |
| `MAX_SLIPPAGE` | 0.05 | Reject fills 5¢ worse than intended |

Defaults tuned for a **$50 bankroll**. Scale `MAX_CONCURRENT_MARKETS`,
`MAX_POSITION_PER_MARKET`, and `DAILY_LOSS_STOP` proportionally when
increasing bankroll (e.g. 4× for a $200 bankroll: 35 / 100 / 80).

### Strategy economics (honest assessment)

Reference dashboard backtested at **90-91% hit rate** across YES/NO/contrarian bets. This bot implements strict **NO-only** (per owner direction), which has unfavorable payoff geometry:
- Win: +$0.01–0.10/share (~4% on cost)
- Loss: -$0.90–0.99/share (-100% on cost)
- **Break-even win rate: ~96%**

The strategy filter (`ourProbYes ≤ 0.10` + `verdict contradicts`) is stricter than the dashboard's aggregate output, so 96%+ is plausible but unverified. First 50 live trades in `state/exits.json` are the go/no-go signal:
- ≥ 97%: strategy works at scale, consider scaling bankroll further
- 94-96%: marginal, expect small monthly loss net of VPS
- < 94%: shut down — ensemble isn't reliable enough for NO-only

Contrarian bets (where the actual backtested alpha lives — small losses, big wins) were explicitly excluded per owner direction. If economics force a revisit, contrarian is the path to positive expected value at 90% hit rate.

---

## Implementation State

### ✅ Completed

- **Config loader** (`src/config.ts`) — typed, env-driven, sensible defaults
- **Gamma API fetcher** (`src/fetch-markets.ts`) — paginated events query, JSON parsing, raw-file persistence
- **City registry + geocoder** (`src/lib/cities.ts`) — 50+ seed cities, Open-Meteo geocoding fallback, persistent cache
- **Market parser** (`src/lib/market-parser.ts`) — regex extractors for city/threshold/date from natural-language questions
- **Weather forecasts** (`src/lib/weather.ts`) — Open-Meteo primary + 6-model ensemble, verdict computation
- **Tier decision** (`src/lib/tiers.ts`) — NO-only logic ported from reference repo
- **Strategy orchestration** (`src/strategy.ts`) — parses markets, fetches forecasts (cached per cycle), emits intents
- **Risk layer** (`src/lib/risk.ts`) — caps, slippage simulation, concurrency, daily-loss stop
- **Polymarket client** (`src/lib/polymarket-client.ts`) — auth, balance, allowance, limit orders, market sells, error classification
- **State persistence** (`src/lib/state.ts`) — creds/positions/exits/health with atomic writes + chmod 600
- **Scan entry point** (`src/scan.ts`) — full cycle: geo-check → auth → balance → fetch → strategy → risk → execute
- **Monitor entry point** (`src/monitor.ts`) — take-profit exits
- **Proxy support** (`src/lib/proxy.ts`) — `HTTPS_PROXY` env via undici
- **Logger** (`src/lib/logger.ts`) — stdout + `logs/bot.log` append-only
- **Cron + README** — two-line crontab, full setup/troubleshooting/Mullvad guide

### ⏸ Pending / Blocked

- **Geo-block resolution**: Bot is currently developed/tested from Antwerp, Belgium (BE is on PM's close-only list). Owner plans to deploy to a Vietnam VPS (permitted region, no proxy needed).
- **Live trading first-order verification**: Real order posting has been verified mechanically (request reaches PM API, error classified correctly) but no order has yet posted successfully due to geo-block.

### 🔜 Deferred (not yet implemented)

- **Position reconciliation on resolution**: When a market resolves NO/YES, mark position closed with realized gain/loss. Currently only take-profit exits update `positions.json`. Should query `client.getTrades()` to detect resolution-settled positions.
- **Slippage fallback**: When best ask > 0.99 (current behavior is to skip), could place a resting GTC at 0.99 to catch market-sell fills. Not yet implemented.
- **Contrarian trades**: Strategy explicitly skips them per owner direction. Could be re-enabled in `tiers.ts`.
- **Email/Slack alerting**: Not in scope; user tails `logs/bot.log` manually.
- **Backtesting**: Not in scope; live observation only.

---

## Configuration

### Required environment variables (`.env`, chmod 600)

```
EOA_PRIVATE_KEY=0x...           # wallet that logs into Polymarket
POLYMARKET_FUNDER=0x...         # Polymarket proxy address (deposit target)
```

### Optional (defaults shown)

```
POLYMARKET_HOST=https://clob.polymarket.com
POLYMARKET_CHAIN_ID=137
POLYMARKET_SIGNATURE_TYPE=0     # 0=EOA browser wallet, 1=POLY_PROXY

MAX_HOURS_TO_RESOLUTION=72
TAKE_PROFIT_PRICE=0.99
MIN_BALANCE_USD=5

MAX_BET_PER_MARKET=5
MAX_POSITION_PER_MARKET=25
DAILY_LOSS_STOP=20
MAX_CONCURRENT_MARKETS=5
MIN_PRICE=0.05
MAX_PRICE=0.99
MIN_ORDER_SIZE=5
MAX_SLIPPAGE=0.05

DRY_RUN=true                    # MUST flip to false to trade live

HTTPS_PROXY=                    # Only if host is in geo-blocked region
```

### Wallet funding

- **$50+ USDC on Polygon** deposited into the Polymarket proxy (auto-wrapped to pUSD)
- **~$2 of MATIC** in the EOA for gas (PM relayer usually covers trade gas)
- Owner's wallet: `EOA=0xb78eE6382d6C2937e53751c15eb3971ADb15EE03`, `Funder=0x4Fce0C068Ae9E52e8afAeA51e5902BCc7327CBCF` (verified $50 pUSD on-chain)

---

## Key Technical Decisions

### 1. Drop x402, use free APIs

**Decision**: Removed x402/BlockRun from data path. Use Gamma API directly.

**Rationale**: Reference strategy requires scanning ~2,300 active weather markets. BlockRun via x402 only returns top-by-volume markets. Gamma is free and complete. Saves ~$0.01/cycle and removes a moving part. (x402 scaffolding was deleted in this commit history; see earlier commits if needed for reference.)

### 2. TypeScript, not Python

**Decision**: Ported the Python reference repo to TypeScript.

**Rationale**: Polymarket's official SDK (`@polymarket/clob-client-v2`) is TS-native. Keeps the project single-language. x402 client libraries were also TS-native (though now removed).

### 3. Strict NO-only (no YES-side trades)

**Decision**: Bot only buys NO shares.

**Rationale**: Owner direction. The strategy thesis is "bet against extreme outcomes" — NO captures this naturally. YES-side opportunities skipped even when ensemble confirms them.

### 4. Marketable GTC limit at the ask (not FAK market buy)

**Decision**: Submit BUY orders as GTC limit at the current best ask.

**Rationale**: Caps slippage at the visible ask. If ask vanishes mid-submit, order rests as a normal limit at that price. Better than FAK (unknown slippage) and better than passive limits (too slow for near-resolution markets).

### 5. Take-profit at 99¢ bid (not hold-to-resolution)

**Decision**: Sell at FAK market when NO bid reaches 99¢.

**Rationale**: At 99¢ there's ~1% upside left to resolution but real downside if the weather flips. Selling locks in the gain and recycles capital into new opportunities. Trade-off: small loss vs. waiting for full $1.00 resolution.

### 6. Two-cron architecture (not single runner)

**Decision**: Separate `scan.ts` (2h) and `monitor.ts` (15min).

**Rationale**: Weather forecasts don't move fast (2h cadence fine for scanning), but exit timing matters (15min for take-profit). Single cadence would either waste API calls (frequent scans) or miss exit windows (infrequent monitoring).

### 7. `flock -n` per entry point (not file-level locks)

**Decision**: OS-level mutex via `flock -n /tmp/polymarket-*.lock` in crontab.

**Rationale**: Simplest possible concurrency control. Prevents pile-up if a cycle takes longer than its interval. No code changes needed if cron schedule changes.

### 8. Direct on-chain pUSD reads (not SDK `getBalanceAllowance`)

**Decision**: Read pUSD balance via viem's `publicClient.readContract` against `0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB`.

**Rationale**: Polymarket's July 2026 pUSD migration made the SDK's `getBalanceAllowance` endpoint return 0 (queries deprecated v1 contracts). Direct RPC against the pUSD token contract + v2 `CtfCollateralAdapter` allowance is the source of truth. See "Known Issues" below.

### 9. Pre-flight geo-check (not rely on order rejection)

**Decision**: Call `polymarket.com/api/geoblock` at start of every scan; skip cycle if blocked.

**Rationale**: Avoids burning L2-authenticated order POST calls when the IP is geo-blocked. Returns clear `⚠ GEO-BLOCKED` log line instead of cryptic 403s.

---

## Known Issues & Resolutions

### 1. pUSD migration (July 2026) — RESOLVED

**Symptom**: `getBalanceAllowance` returns `{balance: "0"}` despite $50 deposited.

**Root cause**: Polymarket migrated from USDC to pUSD (ERC-20 wrapper, contract `0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB`) in July 2026. The v1 NegRisk Adapter at `0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296` was retired on July 17, 2026 (two days before this code was written). The SDK's balance endpoint still queries the old contracts.

**Resolution**: `src/lib/polymarket-client.ts::getUsdcBalance()` reads pUSD balance directly via viem's `publicClient.readContract` against the pUSD contract. Allowance check queries the new `CtfCollateralAdapter` at `0xAdA100Db00Ca00073811820692005400218FcE1f` instead of the deprecated v1 contracts.

**Verified**: After fix, bot reports `Polymarket USDC balance: $50.00 { allowanceOk: true }`.

### 2. Geo-block (Belgium close-only) — PENDING

**Symptom**: Order POST returns `{error: "Trading restricted in your region...", status: 403}`.

**Root cause**: Belgium (`BE`) is on Polymarket's close-only list (frontend AND API). Bot host is in Antwerp. The close-only list also includes: AU, BY, BE, BI, BR, CA (BC/ON/AB/QC), CF, CD, ET, FR, DE, IQ, IT, LB, LY, MM, NI, KP, PL, RU, SG, SO, SK, SS, SD, TW, TH, GB, US, UM, VE, YE, ZW. Full list: https://docs.polymarket.com/developers/CLOB/geoblock

**Resolution**: Bot will be deployed to a **Vietnam VPS** (permitted region, no proxy needed). For hosts in restricted regions, `HTTPS_PROXY` env var routes all traffic through a proxy (Mullvad SOCKS5 via local privoxy bridge is documented in README).

**Code support added**:
- `src/lib/proxy.ts` — undici ProxyAgent-based global dispatcher
- Geo pre-check in `src/scan.ts` — calls `/api/geoblock` and skips cycle with clear log line if blocked
- Error classification in `postLimitOrder` detects `geo_block` and halts further attempts

### 3. PM hard price cap at 0.99 — RESOLVED

**Symptom**: Order POST returns `{error: "invalid price (0.999), min: 0.01 - max: 0.99"}`.

**Root cause**: Polymarket rejects any order priced above 0.99 (hard cap). Near-resolution NO markets often have best asks at 0.999 (1 mill below resolution value).

**Resolution**: `src/scan.ts` checks `if (fillPrice > 0.99) skip` after fetching the live order book. This means thin-booked markets where the only ask is 0.999 are untradeable. Future enhancement: place resting GTC at 0.99 to catch market-sell flow (currently not implemented).

### 4. SDK `throwOnError: false` returns error objects, doesn't throw — RESOLVED

**Symptom**: Failed orders logged as `"unknown error"` without the real reason.

**Root cause**: With `throwOnError: false` (set in `ensureAuthenticated`), the SDK returns `{error, status}` objects instead of throwing. Initial code only checked `resp.success` and `resp.errorMsg`, missing the `{error, status}` shape.

**Resolution**: `postLimitOrder` casts response to `OrderResponse & {error?, status?}` and checks `resp.error` first. See `src/lib/polymarket-client.ts:222-260`.

---

## Deployment

### Fresh VPS in permitted region (recommended — Vietnam)

```bash
git clone https://github.com/RiddhiKatarki/polymarket-weather-bot.git
cd polymarket-weather-bot
npm install && npm run build
cp .env.example .env && chmod 600 .env
# Edit .env: set EOA_PRIVATE_KEY, POLYMARKET_FUNDER, DRY_RUN=false
npm run scan       # verify geo OK + balance + first order
crontab crontab.txt
```

No `HTTPS_PROXY` needed.

### Host in restricted region

Set `HTTPS_PROXY` to a local privoxy bridge forwarding to Mullvad SOCKS5. Full instructions in `README.md` → "Mullvad VPN setup".

### First-run checklist

1. `npm run scan` manually — verify:
   - `geo OK {"blocked":false,...}`
   - `Polymarket USDC balance: $XX.XX`
   - Strategy stats: candidates identified
   - First real order: either `POSTED` or skipped with clear reason
2. If order POSTED: check `state/positions.json` and the Polymarket UI for confirmation
3. Run `npm run monitor` once — should log "no open positions" or check existing position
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

1. **Deploy to Vietnam VPS** (owner action) — unblocks live trading
2. **First successful live order** — verify end-to-end real-trade path
3. **Position reconciliation on market resolution** — query `client.getTrades()` for resolved markets; mark positions closed with realized P&L
4. **Resting limit orders at 0.99 fallback** — when best ask > 0.99, place GTC at 0.99 to catch market-sell flow (currently skipped)
5. **Monitor cron verification** — once first position exists, verify take-profit fires correctly
6. **Tune strategy parameters** based on live results — `MAX_HOURS_TO_RESOLUTION`, `MAX_SLIPPAGE`, ensemble threshold (currently 0.10)
7. **Optional: alerting** — email/Slack on errors, balance-low, daily-P&L summary

---

## Important Gotchas

### Polymarket-specific

- **Order price hard cap**: 0.01–0.99. Anything outside rejected.
- **Tick size varies per market** — usually 0.01 but can be 0.001, 0.0001. Bot defaults to 0.01; SDK rounds if wrong.
- **`negRisk` flag matters** — must match the market's flag or order is rejected. Bot reads this from Gamma.
- **Signature type**: 0=EOA browser wallet, 1=POLY_PROXY (email/Magic login), 2=POLY_GNOSIS_SAFE, 3=POLY_1271. Default 0.
- **CLOB v1 → v2 migration**: Old `@polymarket/clob-client` (v5.x) is archived and broken as of May 2026. Use `@polymarket/clob-client-v2`. The v1 NegRisk Adapter was retired July 17, 2026.
- **pUSD vs USDC**: All PM trading now uses pUSD (ERC-20 wrapper at `0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB`). USDC.e deposits auto-wrap via `CollateralOnramp` at `0x93070a847efEf7F70739046A929D47a21F5B8ee`.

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
- **Log rotation**: Not implemented. `logs/bot.log` will grow unbounded. Either add logrotate or trim periodically.

---

## Reference Materials

- **Polymarket docs**: https://docs.polymarket.com
- **Polymarket geo-block list**: https://docs.polymarket.com/developers/CLOB/geoblock
- **Polymarket pUSD**: https://docs.polymarket.com/concepts/pusd
- **Polymarket contracts**: https://docs.polymarket.com/resources/contracts
- **Polymarket CLOB client v2 SDK**: https://github.com/Polymarket/clob-client-v2 (npm: `@polymarket/clob-client-v2`)
- **Reference strategy repo**: https://github.com/RiddhiKatarki/polymarket-weather-dashboard
- **Open-Meteo docs**: https://open-meteo.com/en/docs
- **Open-Meteo geocoding**: https://open-meteo.com/en/docs/geocoding-api
- **Mullvad SOCKS5 relays**: https://mullvad.net/en/servers

---

## Commit History (key milestones)

- `e9f7190` — Initial commit: full bot implementation, x402 dropped, Gamma API used
- `57a18c0` — Mullvad VPN setup guide
- *(this commit)* — Project context handoff document

Earlier history (in conversation logs but not committed):
- x402/BlockRun scaffolding (later removed in favor of Gamma)
- pUSD migration fix (direct on-chain reads)
- Geo pre-check + error classification
- Proxy support via undici

---

## Owner Context

- **GitHub**: RiddhiKatarki (cryptoridz@protonmail.com)
- **Bankroll**: $50 USDC initial deposit (auto-wrapped to pUSD)
- **Wallet**: EOA `0xb78eE6382d6C2937e53751c15eb3971ADb15EE03`, Funder `0x4Fce0C068Ae9E52e8afAeA51e5902BCc7327CBCF`
- **Current host**: code-server in Antwerp, Belgium (geo-blocked)
- **Planned production host**: VPS in Vietnam (permitted region)
- **Strategy author**: same owner, references their own dashboard repo for the strategy logic

---

*Last updated: 2026-07-19. Update this file whenever significant decisions change or new gotchas surface.*
