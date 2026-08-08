import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, "../.env") });

function required(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === "") {
    throw new Error(`Missing required env var: ${name}`);
  }
  return v.trim();
}

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === null || v.trim() === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Env var ${name} must be a number, got: ${v}`);
  return n;
}

function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === null || v.trim() === "") return fallback;
  return v.trim().toLowerCase() === "true" || v.trim() === "1";
}

export interface Config {
  eoaPrivateKey: string;
  polymarketFunder: string;
  polymarketSignatureType: number;
  polymarketHost: string;
  polymarketChainId: number;
  strategy: {
    maxHoursToResolution: number;
    // Minimum hours to resolution before entering. Markets resolving sooner
    // have extreme intraday order book volatility — live temperature readings
    // push bids through stop-loss territory even when the final max temp won't
    // hit the bracket. The Denver 72-73°F false stop (Aug 4) was entered
    // ~1-2h before resolution; the bot was right (actual 74.4°F, NO won) but
    // the stop fired on intraday panic at $0.493.
    minHoursToResolution: number;
    takeProfitPrice: number;
    minBalanceUsd: number;
    maxEntryPrice: number;
    maxPositionsPerCityDate: number;
    // Gaussian probability model: sigma = sqrt(max(observedStd, minStdC)^2 + modelErrorMarginC^2)
    // Captures both ensemble spread (disagreement between models) and systematic
    // bias (model error vs reality). Backtested default 2.5°C saves 5/6 binary
    // losses at the cost of slightly more conservative entries.
    modelErrorMarginC: number;
    minStdC: number;
    // Hours over which the error margin doubles (horizon-aware scaling).
    // effectiveMargin = MODEL_ERROR_MARGIN_C × (1 + hoursToResolution / horizonScaleFactor)
    // At 96h (default), margin grows 75% over a 72h forecast window.
    horizonScaleFactor: number;
  };
  risk: {
    maxBetPerMarket: number;
    maxPositionPerMarket: number;
    dailyLossStop: number;
    maxConcurrentMarkets: number;
    maxPerRegion: number;
    minPrice: number;
    maxPrice: number;
      minOrderSize: number;
      maxSlippage: number;
      // If NO best bid drops to or below this, FAK sell to cap realized loss.
      // Mirror of takeProfitPrice. Default 0.50 = coin-flip threshold (once
      // the market says YES is >=50% likely, the original <=10% thesis is broken).
      stopLossPrice: number;
      // Suppress the stop-loss within this many hours of market resolution.
      // Near resolution, intraday order book volatility causes false stops on
      // positions where the weather thesis is still intact. Denver (Aug 4) was
      // falsely stopped at T-8h; Chongqing (Aug 8) at T-13h. Both NO outcomes
      // won at resolution. The 18h default covers both with margin. Set to 0
      // to disable the feature entirely. Timezone-aware via CityRecord.timezone;
      // falls back to UTC end-of-day for unknown cities.
      stopLossDisableHours: number;
      // Within the stop-loss disable window, fetch live METAR observations to
      // check whether the observed max temperature is approaching or has crossed
      // the market bracket. If the gap (in °C) between observed max and bracket
      // is ≥ this threshold, the stop is suppressed (thesis intact). If the gap
      // is < this threshold, the stop fires (thesis at risk). For station-mismatch
      // cities (Hong Kong), 1°C is added to account for spatial distance.
      // Default 2.0°C aligns with MODEL_ERROR_MARGIN_C (2.5°C).
      metarSafeDistanceC: number;
    };
  dryRun: boolean;
}

let cached: Config | null = null;

export function loadConfig(opts: { allowPartial?: boolean } = {}): Config {
  if (cached) return cached;

  const partial = opts.allowPartial ?? false;

  const need = <T>(parse: () => T): T => {
    try {
      return parse();
    } catch (e) {
      if (partial) return undefined as unknown as T;
      throw e;
    }
  };

  const config: Config = {
    eoaPrivateKey: need(() => required("EOA_PRIVATE_KEY")),
    polymarketFunder: need(() => required("POLYMARKET_FUNDER")),
    polymarketSignatureType: num("POLYMARKET_SIGNATURE_TYPE", 3),
    polymarketHost: process.env.POLYMARKET_HOST?.trim() || "https://clob.polymarket.com",
    polymarketChainId: num("POLYMARKET_CHAIN_ID", 137),
    strategy: {
      maxHoursToResolution: num("MAX_HOURS_TO_RESOLUTION", 72),
      minHoursToResolution: num("MIN_HOURS_TO_RESOLUTION", 12),
      takeProfitPrice: num("TAKE_PROFIT_PRICE", 0.99),
      minBalanceUsd: num("MIN_BALANCE_USD", 5),
      maxEntryPrice: num("STRATEGY_MAX_ENTRY_PRICE", 0.97),
      maxPositionsPerCityDate: num("MAX_POSITIONS_PER_CITY_DATE", 1),
      modelErrorMarginC: num("MODEL_ERROR_MARGIN_C", 2.5),
      minStdC: num("MIN_STD_C", 1.0),
      horizonScaleFactor: num("HORIZON_SCALE_FACTOR", 96),
    },
    risk: {
      maxBetPerMarket: num("MAX_BET_PER_MARKET", 5),
      maxPositionPerMarket: num("MAX_POSITION_PER_MARKET", 25),
      dailyLossStop: num("DAILY_LOSS_STOP", 20),
      maxConcurrentMarkets: num("MAX_CONCURRENT_MARKETS", 5),
      maxPerRegion: num("MAX_PER_REGION", 3),
      minPrice: num("MIN_PRICE", 0.05),
      maxPrice: num("MAX_PRICE", 0.99),
      minOrderSize: num("MIN_ORDER_SIZE", 5),
      maxSlippage: num("MAX_SLIPPAGE", 0.02),
      stopLossPrice: num("STOP_LOSS_PRICE", 0.50),
      stopLossDisableHours: num("STOP_LOSS_DISABLE_HOURS", 18),
      metarSafeDistanceC: num("METAR_SAFE_DISTANCE_C", 2.0),
    },
    dryRun: bool("DRY_RUN", true),
  };

  cached = config;
  return config;
}
