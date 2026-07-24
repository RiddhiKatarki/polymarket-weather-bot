import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG_DIR = path.resolve(__dirname, "../../logs");
fs.mkdirSync(LOG_DIR, { recursive: true });

const LOG_FILE = path.join(LOG_DIR, "bot.log");
const MAX_LOG_SIZE = 10 * 1024 * 1024; // 10MB — rotate when exceeded

type Level = "DEBUG" | "INFO" | "WARN" | "ERROR";

function ts(): string {
  return new Date().toISOString();
}

/**
 * Rotate the log file if it exceeds MAX_LOG_SIZE. Keeps one backup
 * (bot.log.1) to cap total disk usage at ~20MB. Prevents disk fill
 * over months of autonomous operation.
 */
function maybeRotate(): void {
  try {
    const stats = fs.statSync(LOG_FILE);
    if (stats.size > MAX_LOG_SIZE) {
      const backup = `${LOG_FILE}.1`;
      try { fs.unlinkSync(backup); } catch { /* ignore */ }
      fs.renameSync(LOG_FILE, backup);
    }
  } catch {
    // File doesn't exist yet — nothing to rotate
  }
}

function write(level: Level, msg: string, meta?: unknown): void {
  const line =
    meta !== undefined
      ? `${ts()} [${level}] ${msg} ${safeStringify(meta)}\n`
      : `${ts()} [${level}] ${msg}\n`;
  process.stdout.write(line);
  try {
    maybeRotate();
    fs.appendFileSync(LOG_FILE, line);
  } catch {
    // best-effort; don't crash the bot because the log file is unwritable
  }
}

function safeStringify(v: unknown): string {
  if (v instanceof Error) return JSON.stringify({ error: v.message, stack: v.stack });
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

export const log = {
  debug: (msg: string, meta?: unknown) => write("DEBUG", msg, meta),
  info: (msg: string, meta?: unknown) => write("INFO", msg, meta),
  warn: (msg: string, meta?: unknown) => write("WARN", msg, meta),
  error: (msg: string, meta?: unknown) => write("ERROR", msg, meta),
};

export function cycleLog(id: string, msg: string, meta?: unknown): void {
  write("INFO", `[cycle ${id}] ${msg}`, meta);
}
