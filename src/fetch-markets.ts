import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "./lib/logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, "../state/data");
fs.mkdirSync(DATA_DIR, { recursive: true });

const GAMMA_EVENTS_API = "https://gamma-api.polymarket.com/events";

// ── Types (subset of Gamma's response shape that we care about) ─────────────

export interface GammaOutcomePrice {
  token_id?: string;
  outcome?: string;
  price?: number;
}

export interface GammaMarket {
  id: string;
  question: string;
  slug: string;
  outcomes: string;          // JSON-encoded array of labels e.g. ["Yes","No"]
  outcomePrices: string;     // JSON-encoded array of floats e.g. ["0.95","0.05"]
  outcomeTokens?: string;    // sometimes a JSON-encoded array of token IDs
  clobTokenIds?: string;     // JSON-encoded array of token IDs (alt field)
  conditionId?: string;
  endDate?: string;
  endDateIso?: string;
  volume?: string | number;
  liquidity?: string | number;
  active?: boolean;
  closed?: boolean;
  archieved?: boolean;
  negRisk?: boolean;
  // Event-context fields (filled in by events fetcher)
  _event_title?: string;
  _event_slug?: string;
}

export interface ParsedMarket {
  id: string;
  question: string;
  slug: string;
  eventSlug: string;
  eventTitle: string;
  conditionId: string | null;
  yesTokenId: string | null;
  noTokenId: string | null;
  yesPrice: number;
  noPrice: number;
  tickSize: "0.1" | "0.01" | "0.005" | "0.0025" | "0.001" | "0.0001";
  negRisk: boolean;
  endDate: string | null;
  volume: number;
  url: string;
}

export interface FetchedMarkets {
  fetchedAt: string;
  totalRaw: number;
  totalParsed: number;
  markets: ParsedMarket[];
  rawFile: string;
}

/**
 * Fetch all active weather markets from Polymarket Gamma events API.
 * Pagination via offset.
 */
export async function fetchWeatherMarkets(): Promise<FetchedMarkets> {
  log.info("Fetching weather markets from Gamma API…");

  const allRaw: GammaMarket[] = [];
  let offset = 0;
  const limit = 100;
  const headers = { "User-Agent": "polymarket-bot/0.2 (research)" };

  // Cap pages defensively — normally 5-25 pages for ~2300 weather markets
  const MAX_PAGES = 50;

  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(GAMMA_EVENTS_API);
    url.searchParams.set("tag_slug", "weather");
    url.searchParams.set("active", "true");
    url.searchParams.set("closed", "false");
    url.searchParams.set("limit", String(limit));
    url.searchParams.set("offset", String(offset));

    let batch: any[] = [];
    try {
      const resp = await fetch(url.toString(), {
        headers,
        signal: AbortSignal.timeout(15_000),
      });
      if (!resp.ok) {
        log.warn("Gamma events HTTP error", { status: resp.status, offset });
        break;
      }
      batch = (await resp.json()) as any[];
    } catch (e) {
      log.warn("Gamma events fetch failed", {
        offset,
        error: e instanceof Error ? e.message : String(e),
      });
      break;
    }

    if (!Array.isArray(batch) || batch.length === 0) break;

    // Flatten: each event has a .markets array
    for (const event of batch) {
      const eventTitle = event?.title ?? "";
      const eventSlug = event?.slug ?? "";
      const innerMarkets = Array.isArray(event?.markets) ? event.markets : [];
      for (const m of innerMarkets) {
        allRaw.push({
          ...m,
          _event_title: eventTitle,
          _event_slug: eventSlug,
        });
      }
    }

    if (batch.length < limit) break;
    offset += limit;
  }

  const parsed: ParsedMarket[] = [];
  for (const m of allRaw) parseMarket(m, parsed);

  const fetchedAt = new Date().toISOString();
  const ts = fetchedAt.replace(/[:.]/g, "-");
  const rawFile = path.join(DATA_DIR, `markets-${ts}.json`);
  try {
    fs.writeFileSync(
      rawFile,
      JSON.stringify({ fetchedAt, totalRaw: allRaw.length, raw: allRaw }, null, 2),
    );
  } catch (e) {
    log.warn("Failed to write raw markets file", {
      error: e instanceof Error ? e.message : String(e),
    });
  }

  log.info(`Fetched ${allRaw.length} raw markets, parsed ${parsed.length} valid`, {
    pages: Math.ceil(allRaw.length / limit),
  });

  return {
    fetchedAt,
    totalRaw: allRaw.length,
    totalParsed: parsed.length,
    markets: parsed,
    rawFile,
  };
}

function parseMarket(m: GammaMarket, out: ParsedMarket[]): void {
  const question = m.question ?? "";
  if (!question) return;
  if (m.active === false || m.closed === true) return;

  // Parse outcome labels to find the YES/NO slots (usually [Yes, No] = [0, 1])
  let yesIndex = 0;
  let noIndex = 1;
  try {
    const labels =
      typeof m.outcomes === "string" ? JSON.parse(m.outcomes) : m.outcomes;
    if (Array.isArray(labels)) {
      const lowerLabels = labels.map((l: string) => String(l).toLowerCase());
      const yesIdx = lowerLabels.findIndex((l: string) => l === "yes");
      const noIdx = lowerLabels.findIndex((l: string) => l === "no");
      if (yesIdx >= 0 && noIdx >= 0) {
        yesIndex = yesIdx;
        noIndex = noIdx;
      }
    }
  } catch {
    // ignore — default to 0/1
  }

  // Parse outcome prices (usually ["0.95","0.05"] for [Yes, No])
  let prices: number[] = [];
  try {
    const raw =
      typeof m.outcomePrices === "string" ? JSON.parse(m.outcomePrices) : m.outcomePrices;
    if (Array.isArray(raw)) prices = raw.map(Number).filter((n) => Number.isFinite(n));
  } catch {
    return;
  }
  if (prices.length < 1) return;
  const yesPrice = prices[yesIndex] ?? prices[0];
  let noPrice = prices[noIndex] ?? null;
  if (noPrice === null || !Number.isFinite(noPrice)) noPrice = 1 - yesPrice;

  // Parse token IDs — two fields exist in different Gamma responses
  let tokenIds: string[] = [];
  try {
    const raw =
      typeof m.clobTokenIds === "string"
        ? JSON.parse(m.clobTokenIds)
        : m.clobTokenIds ??
          (typeof m.outcomeTokens === "string" ? JSON.parse(m.outcomeTokens) : m.outcomeTokens);
    if (Array.isArray(raw)) tokenIds = raw.map(String);
  } catch {
    // ignore
  }
  const yesTokenId = tokenIds[yesIndex] ?? null;
  const noTokenId = tokenIds[noIndex] ?? null;

  const tickSize = pickTickSize(question);
  const volume = Number(m.volume ?? 0) || 0;
  const endDate = m.endDate ?? m.endDateIso ?? null;
  const eventSlug = m._event_slug ?? m.slug ?? "";
  const eventTitle = m._event_title ?? "";

  out.push({
    id: String(m.id ?? m.slug ?? ""),
    question,
    slug: m.slug ?? "",
    eventSlug,
    eventTitle,
    conditionId: m.conditionId ?? null,
    yesTokenId,
    noTokenId,
    yesPrice,
    noPrice,
    tickSize,
    negRisk: Boolean(m.negRisk),
    endDate,
    volume,
    url: eventSlug ? `https://polymarket.com/event/${eventSlug}` : "",
  });
}

function pickTickSize(question: string): ParsedMarket["tickSize"] {
  // Default for most weather markets. Higher-priced (>5¢) markets use 0.01.
  // Polymarket uses smaller ticks for low-priced longshots.
  // We can't know for sure without a /markets API call, but the SDK will
  // round for us if we get it wrong. Default 0.01 is safest.
  void question;
  return "0.01";
}
