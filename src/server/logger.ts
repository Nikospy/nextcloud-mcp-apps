/**
 * Minimal structured logger. Always writes to stderr: stdout belongs to the
 * stdio transport and any stray byte there corrupts the JSON-RPC stream.
 */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof LEVELS;

let threshold: number = LEVELS.info;

export function setLogLevel(level: Level) {
  threshold = LEVELS[level];
}

function write(level: Level, message: string, meta?: Record<string, unknown>) {
  if (LEVELS[level] < threshold) return;
  const line = { t: new Date().toISOString(), level, message, ...(meta ?? {}) };
  process.stderr.write(JSON.stringify(line) + "\n");
}

export const logger = {
  debug: (m: string, meta?: Record<string, unknown>) => write("debug", m, meta),
  info: (m: string, meta?: Record<string, unknown>) => write("info", m, meta),
  warn: (m: string, meta?: Record<string, unknown>) => write("warn", m, meta),
  error: (m: string, meta?: Record<string, unknown>) => write("error", m, meta),
};
