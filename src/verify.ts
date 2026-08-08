import { loadExits } from "./lib/state.js";
import { lookupCity } from "./lib/cities.js";
import {
  extractCity,
  extractThreshold,
  extractDate,
  type Threshold,
} from "./lib/market-parser.js";
import { fetchMetarMaxTemp } from "./lib/metar.js";
import { cToF } from "./lib/market-parser.js";

const WALLET = "0x4fce0c068ae9e52e8afaea51e5902bcc7327cbcf";
const DATA_API = "https://data-api.polymarket.com";

interface PmActivity {
  type: string;
  side: string;
  title: string;
  price: number;
  size: number;
  usdcSize: number;
  timestamp: number;
}

interface TradeRow {
  idx: number;
  question: string;
  city: string;
  targetDate: string;
  threshold: Threshold | null;
  botExit: string;
  entryPrice: number;
  exitPrice: number;
  pnl: number;
  metarIcao: string;
  metarMaxC: number | null;
  metarMaxDisplay: string;
  metarRecords: number;
  metarMismatch: boolean;
  metarError?: string;
  pmResolution: string;
  weatherOutcome: string;
  classification: string;
}

async function fetchPmActivity(): Promise<Map<string, PmActivity[]>> {
  try {
    const resp = await fetch(
      `${DATA_API}/activity?user=${WALLET}&limit=100`,
      { signal: AbortSignal.timeout(15_000) },
    );
    if (!resp.ok) {
      console.error(`Polymarket activity API error: HTTP ${resp.status}`);
      return new Map();
    }
    const data = (await resp.json()) as PmActivity[];
    const byTitle = new Map<string, PmActivity[]>();
    for (const a of data) {
      const key = (a.title || "").trim();
      if (!key) continue;
      if (!byTitle.has(key)) byTitle.set(key, []);
      byTitle.get(key)!.push(a);
    }
    return byTitle;
  } catch (e) {
    console.error(`Failed to fetch Polymarket activity: ${e instanceof Error ? e.message : String(e)}`);
    return new Map();
  }
}

function determinePmResolution(
  activities: PmActivity[],
): { resolved: string; detail: string } {
  const redeem = activities.find((a) => a.type === "REDEEM");
  if (redeem) {
    return {
      resolved: "REDEEM",
      detail: redeem.side === "No" || redeem.side === ""
        ? "NO (redeemed)"
        : "YES (redeemed)",
    };
  }
  const sell = activities.find((a) => a.type === "TRADE" && a.side === "SELL");
  if (sell) {
    if (sell.price >= 0.98) return { resolved: "TP", detail: `sold @${sell.price}` };
    if (sell.price <= 0.60) return { resolved: "SL", detail: `sold @${sell.price}` };
    return { resolved: "SELL", detail: `sold @${sell.price}` };
  }
  return { resolved: "OPEN", detail: "not resolved" };
}

function classifyTrade(
  botExit: string,
  pmResolution: string,
  weatherOutcome: string,
): string {
  if (botExit === "take_profit") {
    if (pmResolution === "TP") return "TP correct";
    if (pmResolution === "REDEEM") return "TP correct (pre-redeem)";
    return "TP before resolution";
  }
  if (botExit === "stop_loss") {
    // For stop-loss exits, the bot sold before resolution. We classify based
    // on the METAR weather outcome (did the temperature actually hit the bracket?).
    // If METAR is unavailable, fall back to PM resolution if it exists.
    if (weatherOutcome === "NO") return "FALSE STOP (NO won per METAR)";
    if (weatherOutcome === "YES") return "Correct stop (YES won per METAR)";
    if (pmResolution === "REDEEM") {
      // METAR unavailable but PM resolved — use REDEEM side
      return "Stop-loss, PM resolved";
    }
    if (pmResolution === "OPEN") return "Pending resolution";
    return "Stop-loss (METAR pending)";
  }
  if (botExit === "resolution_no") return "Hold correct (NO won)";
  if (botExit === "resolution_yes") return "Genuine loss (YES won)";
  return "Unknown";
}

function tempInBracket(
  maxTempC: number | null,
  threshold: Threshold | null,
): string {
  if (maxTempC === null || !threshold) return "unknown";
  const tempC = maxTempC;
  const tempInMarketUnit =
    threshold.unit === "C" ? tempC : cToF(tempC);
  const tempRounded = Math.round(tempInMarketUnit);

  if (threshold.op === "==") {
    return tempRounded === threshold.value ? "YES" : "NO";
  }
  if (threshold.op === "between" && threshold.bracketLo !== undefined && threshold.bracketHi !== undefined) {
    return tempRounded >= threshold.bracketLo && tempRounded <= threshold.bracketHi
      ? "YES" : "NO";
  }
  if (threshold.op === ">=") {
    return tempRounded >= threshold.value ? "YES" : "NO";
  }
  if (threshold.op === "<=") {
    return tempRounded <= threshold.value ? "YES" : "NO";
  }
  return "unknown";
}

function formatTemp(maxTempC: number | null, unit: "F" | "C" | null): string {
  if (maxTempC === null) return "N/A";
  if (unit === "F") return `${cToF(maxTempC).toFixed(0)}°F`;
  return `${maxTempC.toFixed(0)}°C`;
}

function pad(s: string, len: number): string {
  if (s.length > len) return s.slice(0, len - 1) + "…";
  return s + " ".repeat(len - s.length);
}

async function main(): Promise<void> {
  console.log("=== Trade Verification Report ===");
  console.log(`Wallet: ${WALLET}`);
  console.log(`Generated: ${new Date().toISOString()}`);
  console.log("");

  const exits = loadExits().exits;
  if (exits.length === 0) {
    console.log("No exit records found in state/exits.json");
    return;
  }

  console.log(`Loading ${exits.length} exit records...`);

  // Fetch all Polymarket activity for this wallet (ground truth for resolution)
  const pmActivity = await fetchPmActivity();
  console.log(`Polymarket activity: ${pmActivity.size} unique markets\n`);

  const rows: TradeRow[] = [];
  const cityCache = new Map<string, Awaited<ReturnType<typeof extractCity>>>();

  for (let i = 0; i < exits.length; i++) {
    const exit = exits[i];
    const idx = i + 1;

    // Parse the question to extract city, threshold, targetDate
    let cityHit: { name: string; record: any } | null = null;
    if (cityCache.has(exit.question)) {
      cityHit = cityCache.get(exit.question)!;
    } else {
      cityHit = await extractCity(exit.question);
      cityCache.set(exit.question, cityHit);
    }

    const threshold = extractThreshold(exit.question);
    let targetDate = extractDate(exit.question);

    // extractDate infers the year as current or next year (for scan-time use).
    // For verification of historical trades, override the year using the exit
    // timestamp so METAR queries hit the correct date.
    if (targetDate && exit.exitedAt) {
      const exitYear = new Date(exit.exitedAt).getUTCFullYear();
      const parsedYear = parseInt(targetDate.slice(0, 4), 10);
      if (parsedYear !== exitYear) {
        targetDate = exitYear + targetDate.slice(4);
      }
    }

    const cityRecord = cityHit?.record ?? null;
    const cityName = cityHit?.name ?? "unknown";

    // Fetch METAR max temp
    let metarResult: Awaited<ReturnType<typeof fetchMetarMaxTemp>> = {
      maxTempC: null,
      recordCount: 0,
      icao: "N/A",
      stationMismatch: false,
      error: "no city record",
    };

    if (cityRecord) {
      metarResult = await fetchMetarMaxTemp(cityRecord, targetDate ?? "0000-00-00");
      // Rate limit: 500ms between API calls
      await new Promise((r) => setTimeout(r, 500));
    }

    // Determine Polymarket resolution
    const pmEvents = pmActivity.get(exit.question.trim()) ?? [];
    const pmRes = determinePmResolution(pmEvents);

    // Determine weather outcome from METAR
    const weatherOutcome = tempInBracket(metarResult.maxTempC, threshold);

    // Classify
    const classification = classifyTrade(
      exit.reason,
      pmRes.resolved,
      weatherOutcome,
    );

    const metarMaxDisplay = formatTemp(
      metarResult.maxTempC,
      threshold?.unit ?? null,
    );

    rows.push({
      idx,
      question: exit.question,
      city: cityName,
      targetDate: targetDate ?? "?",
      threshold,
      botExit: exit.reason,
      entryPrice: exit.entryPrice,
      exitPrice: exit.exitPrice,
      pnl: exit.pnl,
      metarIcao: metarResult.icao,
      metarMaxC: metarResult.maxTempC,
      metarMaxDisplay,
      metarRecords: metarResult.recordCount,
      metarMismatch: metarResult.stationMismatch,
      metarError: metarResult.error,
      pmResolution: pmRes.detail,
      weatherOutcome,
      classification,
    });
  }

  // Print table
  console.log(
    pad("#", 4) +
    pad("Date", 11) +
    pad("City", 16) +
    pad("Bracket", 12) +
    pad("Bot Exit", 14) +
    pad("METAR Max", 10) +
    pad("PM Resolution", 16) +
    pad("Classification", 24),
  );
  console.log("-".repeat(107));

  for (const r of rows) {
    const bracketStr = r.threshold?.display ?? "?";
    const dateStr = r.targetDate.slice(5);
    const metarStr = r.metarMismatch
      ? r.metarMaxDisplay + "*"
      : r.metarMaxDisplay;
    console.log(
      pad(String(r.idx), 4) +
      pad(dateStr, 11) +
      pad(r.city, 16) +
      pad(bracketStr, 12) +
      pad(r.botExit, 14) +
      pad(metarStr, 10) +
      pad(r.pmResolution, 16) +
      pad(r.classification, 24),
    );
  }

  // Print mismatch warnings
  const mismatches = rows.filter((r) => r.metarMismatch);
  if (mismatches.length > 0) {
    console.log("\n* METAR station differs from Polymarket resolution source:");
    for (const r of mismatches) {
      const cityRecord = lookupCity(r.city);
      console.log(
        `  ${r.city}: METAR=${cityRecord?.metarStation} vs PM=${cityRecord?.station} ` +
        `(METAR data may not match resolution)`,
      );
    }
  }

  // Print errors
  const errors = rows.filter((r) => r.metarError && r.metarMaxC === null);
  if (errors.length > 0) {
    console.log("\nMETAR errors:");
    for (const r of errors) {
      console.log(`  #${r.idx} ${r.city} ${r.targetDate}: ${r.metarError}`);
    }
  }

  // Summary
  console.log("\n=== Summary ===");
  console.log(`Total trades:      ${rows.length}`);

  const wins = rows.filter((r) =>
    r.classification.includes("correct") ||
    r.classification.includes("TP") ||
    (r.botExit === "stop_loss" && r.classification.includes("FALSE")),
  );
  const losses = rows.filter((r) =>
    r.classification.includes("Genuine loss") ||
    (r.botExit === "stop_loss" && r.classification.includes("Correct stop")),
  );
  const pending = rows.filter((r) =>
    r.classification.includes("Pending") || r.classification.includes("METAR pending"),
  );

  const totalPnl = rows.reduce((s, r) => s + r.pnl, 0);

  console.log(`Wins:              ${wins.length}`);
  console.log(`Losses:            ${losses.length}`);
  console.log(`Pending:           ${pending.length}`);
  console.log(`Realized P&L:      $${totalPnl.toFixed(2)}`);

  const hitRate = rows.length > 0
    ? ((wins.length / (wins.length + losses.length)) * 100).toFixed(1)
    : "N/A";
  console.log(`Hit rate:          ${hitRate}% (${wins.length}W / ${losses.length}L of resolved)`);

  // Exit breakdown
  const byExit = new Map<string, number>();
  for (const r of rows) {
    byExit.set(r.botExit, (byExit.get(r.botExit) ?? 0) + 1);
  }
  console.log("\nExit breakdown:");
  for (const [exit, count] of [...byExit.entries()].sort()) {
    console.log(`  ${exit.padEnd(18)} ${count}`);
  }

  // False stops
  const falseStops = rows.filter((r) => r.classification.includes("FALSE STOP"));
  if (falseStops.length > 0) {
    const falseStopCost = falseStops.reduce((s, r) => {
      // Swing value = what we'd have made if we held to resolution (NO won → $1/share)
      // minus what we got from the stop-loss exit
      return s + (r.pnl < 0 ? -r.pnl : 0);
    }, 0);
    console.log(`\nFalse stops:       ${falseStops.length} (≈$${falseStopCost.toFixed(2)} in stopped-out value)`);
    for (const r of falseStops) {
      console.log(`  #${r.idx} ${r.city} ${r.targetDate} — ${r.classification}`);
    }
  }
}

main().catch((e) => {
  console.error("Fatal error:", e instanceof Error ? e.message : String(e));
  process.exit(1);
});
