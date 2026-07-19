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
- **`POLYMARKET_FUNDER`** — your Polymarket "Profile Address" (proxy or deposit wallet). Find it at https://polymarket.com/profile. USDC/pUSD for trading lives here.
- **`POLYMARKET_SIGNATURE_TYPE`** — `3` (default, `POLY_1271`) for **deposit wallets**, which is what every new Polymarket account uses since 2026. Use `1` only for older Polymarket Proxy wallets, `2` for Gnosis Safe wallets, `0` if you trade directly from an EOA (rare). If you see `maker address not allowed, please use the deposit wallet flow`, you need `3`.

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

This routes **every** HTTP call — Polymarket API, on-chain RPC reads, Open-Meteo, geocoder — through the proxy.

---

## Mullvad VPN setup

Mullvad is the recommended proxy provider (€5/month, no email required, anonymous account number, cash-payment option). The bot supports two integration patterns.

### Pick a Mullvad exit country

These Mullvad countries are **permitted** by Polymarket (not on the close-only list) and have SOCKS5 relays:

| Country | Code | SOCKS5 hostname |
|---------|------|-----------------|
| Sweden | SE | `se-sto-wg-socks5-001.relays.mullvad.net` |
| Switzerland | CH | `ch-zrh-wg-socks5-001.relays.mullvad.net` |
| Spain | ES | `es-mad-wg-socks5-001.relays.mullvad.net` |
| Austria | AT | `at-vie-wg-socks5-001.relays.mullvad.net` |
| Romania | RO | `ro-buh-wg-socks5-001.relays.mullvad.net` |
| Finland | FI | `fi-hel-wg-socks5-001.relays.mullvad.net` |
| Norway | NO | `no-osl-wg-socks5-001.relays.mullvad.net` |
| Netherlands | NL | `nl-ams-wg-socks5-001.relays.mullvad.net` (frontend-restricted, API OK) |

**Avoid**: DE, FR, GB, IT, PL, BE, AU, SG, TW, TH, US, CA — all on the close-only list.

Full relay list: https://mullvad.net/en/servers

### Option A — Mullvad CLI (system VPN, recommended for dedicated hosts)

Routes all traffic from the host through Mullvad. The bot needs no special configuration — geo-check passes naturally.

```bash
# 1. Add Mullvad's repo and install the daemon (Debian/Ubuntu)
curl -fsSL https://repository.mullvad.net/deb/mullvad-keyring.asc \
  | sudo gpg --dearmor -o /usr/share/keyrings/mullvad-keyring.gpg
echo "deb [signed-by=/usr/share/keyrings/mullvad-keyring.gpg] https://repository.mullvad.net/deb stable main" \
  | sudo tee /etc/apt/sources.list.d/mullvad.list
sudo apt update && sudo apt install mullvad-vpn

# 2. Log in with your Mullvad account number (16-digit, from mullvad.net)
mullvad account login 1234567890123456

# 3. Pick a permitted exit country (Sweden recommended)
mullvad relay set location se

# 4. Connect
mullvad connect

# 5. Verify
mullvad status        # → "Connected to se-sto-wg-..."
curl https://ipinfo.io  # → country: SE

# 6. Test Polymarket geo-check
curl https://polymarket.com/api/geoblock
# Expected: {"blocked":false,...}
```

Then run the bot — no `HTTPS_PROXY` needed. All HTTP calls egress through Sweden.

**Optional — split tunneling** (only route the bot, leave the rest of the host alone):

```bash
# Get the bot process's UID (or use a dedicated user)
sudo useradd -m polymarket-bot
sudo -u polymarket-bot npm run scan

# Tell Mullvad to bypass that user
mullvad split-tunnel add $(id -u polymarket-bot)
# (Wait — that's the opposite. Split tunnel bypasses the UID, so we want
# the OPPOSITE: route ONLY that UID. Mullvad's split-tunnel mode requires
# `mullvad tunnel-endpoint` or network namespace isolation. See:
# https://github.com/mullvad/mullvadvpn-app/blob/master/distrohf/scripts/README.md)
```

For most users, the simple "connect Mullvad, run the bot" flow is sufficient. Use split tunneling only if you need other apps on the host to keep using the local IP.

### Option B — Mullvad SOCKS5 via privoxy (recommended for shared hosts)

If you don't want to route all host traffic through Mullvad (e.g., shared code-server, only the bot should use the proxy), run a local HTTP bridge to Mullvad's SOCKS5 service.

```bash
# 1. Install privoxy (SOCKS-to-HTTP bridge)
sudo apt install privoxy

# 2. Configure it to forward to Mullvad SOCKS5
sudo tee -a /etc/privoxy/config > /dev/null <<'EOF'
# Forward all traffic through Mullvad's SOCKS5 in Sweden
# Replace ACCOUNT_NUMBER with your 16-digit Mullvad account number.
forward-socks5t / se-sto-wg-socks5-001.relays.mullvad.net:1080 .
listen-address 127.0.0.1:8118
EOF

# 3. (Optional) Lock down privoxy to only accept local connections
# The defaults already do this. Skip unless you have a reason.

# 4. Restart privoxy
sudo systemctl restart privoxy
sudo systemctl enable privoxy

# 5. Verify the bridge works
curl --proxy http://127.0.0.1:8118 https://ipinfo.io
# Expected: country: SE

curl --proxy http://127.0.0.1:8118 https://polymarket.com/api/geoblock
# Expected: {"blocked":false,...}
```

Then in the bot's `.env`:

```
HTTPS_PROXY=http://127.0.0.1:8118
```

Run the bot — all HTTP traffic now goes through Mullvad via the local privoxy bridge. Other processes on the host are unaffected.

**Restart privoxy on boot** — `systemctl enable privoxy` handles this.

### Option C — Mullvad WireGuard manually (no Mullvad app)

If you can't install the Mullvad daemon (e.g., restricted environment), set up WireGuard manually:

```bash
# 1. Install WireGuard
sudo apt install wireguard

# 2. Get your WireGuard config from Mullvad's web UI:
#    https://mullvad.net/en/account/#/wireguard/
#    Download the config for a Swedish relay, save as /etc/wireguard/mullvad-se.conf

# 3. Bring the tunnel up
sudo wg-quick up mullvad-se

# 4. Verify
curl https://ipinfo.io  # → country: SE

# 5. Enable on boot
sudo systemctl enable wg-quick@mullvad-se
```

All host traffic now egresses through Sweden. Same effect as Option A.

### Notes on VPN detection

Polymarket uses IP-reputation services that flag known VPN exit nodes. Mullvad's shared SOCKS5 IPs are occasionally blocked even in permitted countries. If you see geo-block errors despite the proxy working:

1. **Try a different exit country** — some Mullvad relays are flagged, others aren't.
2. **Try a different relay within the same country** — `se-sto-wg-socks5-002`, `-003`, etc.
3. **Get a Mullvad dedicated IP** (€5/month extra) — not shared, not flagged.
4. **Switch to a VPS** in a permitted region (Hetzner Finland/Spain, OVH, etc.) — most reliable, similar cost, no Mullvad needed.

### Other proxy providers

The same `HTTPS_PROXY` env var works with any HTTP proxy:

| Provider | Cost | Notes |
|---|---|---|
| **Mullvad** | €5/mo | SOCKS5 via privoxy (Option B) or system VPN (Option A) |
| **BrightData / Smartproxy residential** | ~$15/GB | Rotating residential IPs, very reliable, expensive |
| **Webshare datacenter** | $3–30/mo | Cheaper, some IPs blocked by PM |
| **Own VPS** in permitted region | €4–10/mo | Most reliable; run the bot there directly |

## Risk caps

All configurable via env vars. Defaults tuned for a $50 bankroll:

| Var | Default | Meaning |
|---|---|---|
| STRATEGY_MAX_ENTRY_PRICE | 0.97 | Skip NO candidates priced above this (PM caps fills at 0.99; entries above 0.97 have thin edge and ghost-ask liquidity) |
| MAX_BET_PER_MARKET | 5 | Max notional per single order |
| MAX_POSITION_PER_MARKET | 25 | Max total exposure per market |
| DAILY_LOSS_STOP | 20 | Halts new BUYs once realized P&L today ≤ -stop |
| MAX_CONCURRENT_MARKETS | 5 | Max distinct markets held at once |
| MIN_PRICE / MAX_PRICE | 0.05 / 0.99 | Risk-layer price band (safety net below STRATEGY_MAX_ENTRY_PRICE) |
| MIN_ORDER_SIZE | 5 | Polymarket minimum shares |
| MAX_SLIPPAGE | 0.05 | Reject fills 5¢ worse than intended |
| MAX_HOURS_TO_RESOLUTION | 72 | Skip markets resolving too far out |
| TAKE_PROFIT_PRICE | 0.99 | Sell when NO bid reaches this |
| MIN_BALANCE_USD | 5 | Skip BUY cycle if USDC balance below this |

### Why STRATEGY_MAX_ENTRY_PRICE=0.97 (not 0.99)

PM caps order prices at 0.99. NO candidates near resolution cluster at
0.98–0.99 with best asks at 0.999 (above the cap, unfillable). Tightening
the strategy band to 0.90–0.97 has two benefits:

1. **Better economics** — at 0.95 entry, win = +5.3% vs 1% at 0.99 entry
2. **Real liquidity** — markets in the 0.90–0.97 range have actual
   two-sided books, not ghost asks at 0.999

Trade-off: fewer candidates per scan (~1-3 instead of 7-15), but those
candidates actually fill.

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
