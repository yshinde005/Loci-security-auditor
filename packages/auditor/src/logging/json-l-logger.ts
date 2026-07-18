import { appendFileSync } from 'node:fs';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Payload passed to log(). The logger adds `ts` before writing. */
export type LogEventInput = { type: string } & Record<string, unknown>;

/** A written/stored entry — the input plus a timestamp. */
export type LogEntry = LogEventInput & { ts: number };

export interface JsonLLogger {
  log(event: LogEventInput): void;
  close(): void;
}

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------

/**
 * File-backed JSON-L logger. Each log() call appends a JSON line.
 * The caller is responsible for ensuring the parent directory exists.
 * close() is idempotent; subsequent log() calls after close() are silently dropped.
 */
export function createJsonLLogger(filePath: string): JsonLLogger {
  let closed = false;
  return {
    log(event) {
      if (closed) return;
      appendFileSync(filePath, JSON.stringify({ ...event, ts: Date.now() }) + '\n', 'utf-8');
    },
    close() {
      closed = true;
    },
  };
}

/** In-memory logger for tests. Exposes the captured entries via `.events`. */
export function createInMemoryLogger(): JsonLLogger & { events: LogEntry[] } {
  const events: LogEntry[] = [];
  return {
    events,
    log(event) {
      events.push({ ...event, ts: Date.now() } as LogEntry);
    },
    close() {},
  };
}

/** No-op logger. Use for code paths that accept an optional logger. */
export const NULL_LOGGER: JsonLLogger = {
  log() {},
  close() {},
};
