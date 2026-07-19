# polymarket-bot

Automated Polymarket trading bot for **highest-temperature weather markets**. Buys NO shares when ensemble weather forecasts disagree with the market's YES pricing. Takes profit at 99¢.

## Strategy

Each scan cycle (every 2h):

1. Fetch all active weather markets from Polymarket Gamma API (free).
2. Keep only markets whose question matches "highest temperature" / "high temperature" / "high of".
3. Parse city (dynamic via Open-Meteo geocoder, seeded with 50+ known cities), temperature threshold, and target date from the question text.
4. Skip if resolution is >72 hours out.
5. Fetch Open-Meteo 6-model ensemble forecast (GFS, ECMWF, ICON, GEM, Meteo-France, UKMO) for that city/date — cached per cycle.
6. Compute `our_probability_yes` (fraction of ensemble members satisfying the YES condition) and `verdict` (primary vs ensemble agreement within 2°C).
7. **BUY NO** only when all of these hold:
   - NO priced in `[0.90, 0.99)` (heavily favored)
   - `our_probability_yes ≤ 0.10` (ensemble agrees YES is unlikely)
   - Verdict contradicts YES (primary forecast agrees with ensemble)
8. Post a marketable GTC limit BUY at the live best ask, sized for $5 notional.
9. Record the position; the monitor job will exit it.

Each monitor cycle (every 15 min):

1. For each open NO position, fetch the current order book.
2. If best BID ≥ 0.99, FAK market sell — exit immediately, lock in profit.
3. Else hold.

## File layout

```
polymarket-bot/
├── .env                    # ← your secrets, chmod 600
├── .env.example
├── .gitignore
├── README.md
├── crontab.txt             # install with `crontab crontab.txt`
├── package.json
├── tsconfig.json
├── dist/                   # compiled JS (built)
└── src/
    ├── config.ts           # env loader + typed config
    ├── fetch-markets.ts    # Gamma API (free, paginated)
    ├── strategy.ts         # parse → forecast → tier → intents
    ├── scan.ts             # entry point: every 2h
    ├── monitor.ts          # entry point: every 15 min (take-profit)
    └── lib/
        ├── logger.ts
        ├── state.ts        # creds.json, positions.json, exits.json, health.json
        ├── cities.ts       # 50+ city seed + Open-Meteo geocoder
        ├── market-parser.ts # regex extractors (city/threshold/date)
        ├── weather.ts      # Open-Meteo primary + 6-model ensemble
        ├── tiers.ts        # NO-only decision logic
        ├── polymarket-client.ts # ClobClient v2 wrapper
        └── risk.ts         # caps, slippage, concurrency guards

state/                      # gitignored, chmod 600
  creds.json                # PM API creds — sensitive
  positions.json
  exits.json                # realized P&L log
  health.json
  cities.json               # discovered (non-seed) cities
  data/markets-*.json       # one per scan cycle

logs/                       # gitignored
  bot.log                   # append-only
  cron-scan.log             # cron's own stdout/stderr
  cron-monitor.log
```

## Setup

```bash
npm install
cp .env.example .env
chmod 600 .env
# Edit .env — at minimum set EOA_PRIVATE_KEY and POLYMARKET_FUNDER
npm run build
```

### Wallet credentials

- **`EOA_PRIVATE_KEY`** — your wallet's private key (the one you log into Polymarket with). Controls both your EOA on Polygon.
- **`POLYMARKET_FUNDER`** — your Polymarket "Profile Address" (proxy wallet). Find it at https://polymarket.com/profile. USDC for trading lives here.

### Wallet funding

- **$50 USDC on Polygon deposited into your Polymarket proxy** (visible as "Cash balance" in PM UI)
- **~$2 of MATIC** in your EOA (gas safety for any on-chain approval; PM's relayer usually covers trade gas)

## First run

`DRY_RUN=true` by default. Run a scan once manually to verify wiring:

```bash
npm run scan
```

Inspect `logs/bot.log` and `state/data/markets-*.json`. You should see:
- Total raw markets fetched from Gamma
- Count of "highest temperature" matches
- Strategy stats: how many passed each filter
- DRY-RUN lines for any BUY_NO candidates (likely 0–3 in a typical cycle)

Run the monitor once too:

```bash
npm run monitor
```

With no open positions, it logs "no open positions — nothing to monitor" and exits.

## Going live

1. Set `DRY_RUN=false` in `.env`.
2. Run one scan manually: `npm run scan` — confirm the first real order posts.
3. Install the cron schedule:

   ```bash
   crontab crontab.txt
   ```

4. Watch `logs/bot.log`, `logs/cron-scan.log`, `logs/cron-monitor.log` for the first few live cycles.

## Geo-blocks and proxies

Polymarket restricts order placement from many regions (Belgium, France, Germany, UK, Italy, Australia, Canada, US, and more — see the [full list](https://docs.polymarket.com/developers/CLOB/geoblock)). The bot pre-checks this every cycle and skips with a clear log line if blocked.

If your host is in a restricted region, set `HTTPS_PROXY` in `.env` to route all HTTP through a proxy exiting in a permitted region:

```
HTTPS_PROXY=http://user:pass@proxy.example.com:8080
```

This routes **every** HTTP call — Polymarket API, on-chain RPC reads, Open-Meteo, geocoder — through the proxy. Recommended proxy types:

- **Residential rotating proxies** (BrightData, Smartproxy, Oxylabs) — most reliable for geo-restricted APIs
- **Static datacenter proxies** in a permitted region (cheaper, but PM may flag known datacenter blocks)
- **Personal VPN with port forwarding** (Mullvad, AirVPN) — cheapest, may be detected
- **Your own VPS in a permitted region** (Spain, Ireland, Costa Rica, etc.) running `ssh -D 1080` or squid

The bot logs the proxy URL (with credentials masked) at startup.

## Risk caps

All configurable via env vars. Defaults tuned for a $50 bankroll:

| Var | Default | Meaning |
|---|---|---|
| MAX_BET_PER_MARKET | 5 | Max notional per single order |
| MAX_POSITION_PER_MARKET | 25 | Max total exposure per market |
| DAILY_LOSS_STOP | 20 | Halts new BUYs once realized P&L today ≤ -stop |
| MAX_CONCURRENT_MARKETS | 5 | Max distinct markets held at once |
| MIN_PRICE / MAX_PRICE | 0.05 / 0.95 | Skip near-resolved markets |
| MIN_ORDER_SIZE | 5 | Polymarket minimum shares |
| MAX_SLIPPAGE | 0.02 | Reject fills 2¢ worse than intended |
| MAX_HOURS_TO_RESOLUTION | 72 | Skip markets resolving too far out |
| TAKE_PROFIT_PRICE | 0.99 | Sell when NO bid reaches this |
| MIN_BALANCE_USD | 5 | Skip BUY cycle if USDC balance below this |

## Cron schedule

```cron
# Scan — every 2 hours on the hour
0 */2 * * *

# Monitor — every 15 minutes
*/15 * * * *
```

Both use `flock -n` per entry point to prevent pile-up if a cycle runs long.

## How it handles edge cases

- **$0 balance** — pre-flight check at scan start logs `⚠ BALANCE LOW` once and skips all BUY attempts; cycle still completes for observability.
- **Allowance not set** — `ensureAllowance()` called once at startup; if that fails, error logged.
- **Balance exhausted mid-cycle** — next order fails with `insufficient_balance` from PM API; bot classifies the error and halts further attempts that cycle.
- **Unknown city** — geocoded via Open-Meteo; result cached to `state/cities.json` for future runs.
- **Forecast unavailable** (target >16 days out) — skipped.
- **Ensemble disagrees with primary** — skipped (sources must agree within 2°C).
- **Already held** — won't re-enter a token we have a position in.
- **Geo-block** — bot will get 403 from PM API; ensure non-US access.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `Missing required env var` | Edit `.env` — set `EOA_PRIVATE_KEY` and `POLYMARKET_FUNDER`. |
| `createOrDeriveApiKey` fails | Wrong signatureType, geo-block, or stale creds. Delete `state/creds.json` and retry. |
| Order post 403 | Polymarket geo-block. Run from a non-US IP. |
| `BALANCE LOW` log line | Top up USDC in your Polymarket proxy. |
| Cron doesn't fire | Check `which node` matches the path in crontab.txt; check `logs/cron-*.log`. |
| `geocode: no results` | City name in question doesn't match Open-Meteo's geocoder. Manual addition to `state/cities.json` possible. |
