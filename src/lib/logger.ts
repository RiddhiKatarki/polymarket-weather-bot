import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG_DIR = path.resolve(__dirname, "../../logs");
fs.mkdirSync(LOG_DIR, { recursive: true });

const LOG_FILE = path.join(LOG_DIR, "bot.log");

type Level = "DEBUG" | "INFO" | "WARN" | "ERROR";

function ts(): string {
  return new Date().toISOString();
}

function write(level: Level, msg: string, meta?: unknown): void {
  const line =
    meta !== undefined
      ? `${ts()} [${level}] ${msg} ${safeStringify(meta)}\n`
      : `${ts()} [${level}] ${msg}\n`;
  process.stdout.write(line);
  try {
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
