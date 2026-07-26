import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ApiKeyCreds, CreateOrderOptions } from "@polymarket/clob-client-v2";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE_DIR = path.resolve(__dirname, "../../state");
fs.mkdirSync(STATE_DIR, { recursive: true });

const CREDS_FILE = path.join(STATE_DIR, "creds.json");
const POSITIONS_FILE = path.join(STATE_DIR, "positions.json");
const EXITS_FILE = path.join(STATE_DIR, "exits.json");
const HEALTH_FILE = path.join(STATE_DIR, "health.json");

function readJson<T>(file: string, fallback: T): T {
  try {
    if (!fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file, "utf-8");
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJson(file: string, data: unknown): void {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // not all filesystems support chmod
  }
}

// ===== API creds =====

export function loadCreds(): ApiKeyCreds | null {
  const data = readJson<{ key: string; secret: string; passphrase: string } | null>(
    CREDS_FILE,
    null,
  );
  if (!data || !data.key || !data.secret || !data.passphrase) return null;
  return data;
}

export function saveCreds(creds: ApiKeyCreds): void {
  writeJson(CREDS_FILE, creds);
}

// ===== Positions =====

export interface Position {
  conditionId: string;
  marketId: string;
  marketSlug: string;
  eventSlug: string;
  question: string;
  city: string;          // e.g., "Seoul" — used for per-city/date dedup
  targetDate: string;    // e.g., "2026-07-21" — used for per-city/date dedup
  tokenId: string;       // NO token we hold
  side: "NO";            // always NO for this strategy
  entryPrice: number;
  size: number;          // shares
  cost: number;          // USDC spent
  tickSize: string;
  negRisk: boolean;
  openedAt: string;      // ISO
  orderId?: string;
}

export interface OpenOrderRecord {
  orderId: string;
  tokenId: string;
  price: number;
  size: number;           // remaining unfilled shares
  conditionId: string;
  city: string;
  targetDate: string;
  question: string;
  tickSize: CreateOrderOptions["tickSize"];
  negRisk: boolean;
  postedAt: string;       // ISO timestamp
}

export interface PositionsState {
  positions: Position[];
  openOrders: OpenOrderRecord[];   // resting GTC orders not yet fully filled
  realizedPnlToday: number;
  realizedPnlByDay: Record<string, number>;
  dayKey: string;
}

function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

export function loadPositions(): PositionsState {
  const data = readJson<PositionsState | null>(POSITIONS_FILE, null);
  const today = todayKey();
  if (!data) {
    return { positions: [], openOrders: [], realizedPnlToday: 0, realizedPnlByDay: {}, dayKey: today };
  }
  if (data.dayKey !== today) {
    data.dayKey = today;
    data.realizedPnlToday = 0;
  }
  if (!data.openOrders) data.openOrders = [];
  return data;
}

export function savePositions(state: PositionsState): void {
  state.dayKey = todayKey();
  writeJson(POSITIONS_FILE, state);
}

// ===== Exits (realized P&L log) =====

export interface ExitRecord {
  question: string;
  conditionId: string;
  tokenId: string;
  entryPrice: number;
  exitPrice: number;
  size: number;
  cost: number;
  proceeds: number;
  pnl: number;
  reason: "take_profit" | "resolution_no" | "resolution_yes" | "stop_loss" | "manual";
  exitedAt: string;
}

export interface ExitsState {
  exits: ExitRecord[];
}

export function loadExits(): ExitsState {
  return readJson<ExitsState | null>(EXITS_FILE, null) ?? { exits: [] };
}

export function appendExit(rec: ExitRecord): void {
  const state = loadExits();
  state.exits.push(rec);
  writeJson(EXITS_FILE, state);
}

// ===== Health (last-run summary per entry point) =====

export interface HealthState {
  lastScanAt?: string;
  lastScanStatus?: "ok" | "dry_run" | "error" | "balance_low" | "balance_exhausted";
  lastScanSkipReason?: string;
  lastMonitorAt?: string;
  lastMonitorStatus?: "ok" | "dry_run" | "error";
  usdcBalance?: number;
  allowanceOk?: boolean;
  openPositions?: number;
  consecutiveFailures?: number;
}

export function loadHealth(): HealthState {
  return readJson<HealthState | null>(HEALTH_FILE, null) ?? {};
}

export function saveHealth(state: HealthState): void {
  writeJson(HEALTH_FILE, state);
}
