import { describe, it, expect } from 'vitest';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, unlinkSync } from 'node:fs';
import {
  createJsonLLogger,
  createInMemoryLogger,
  NULL_LOGGER,
} from './json-l-logger.js';

// ---------------------------------------------------------------------------
// Helper: read a .jsonl file into an array of parsed objects
// ---------------------------------------------------------------------------

async function readJsonL(filePath: string): Promise<Record<string, unknown>[]> {
  const lines: Record<string, unknown>[] = [];
  const rl = createInterface({ input: createReadStream(filePath), crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim().length > 0) {
      lines.push(JSON.parse(line));
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// createJsonLLogger
// ---------------------------------------------------------------------------

describe('createJsonLLogger', () => {
  it('writes one JSON line per log() call with a ts field', async () => {
    const filePath = join(tmpdir(), `loci-logger-test-${Date.now()}.jsonl`);
    try {
      const before = Date.now();
      const logger = createJsonLLogger(filePath);
      logger.log({ type: 'audit_start', runId: 'run-1' });
      logger.log({ type: 'supervisor_turn', turn: 1, phase: 'recon' });
      logger.close();
      const after = Date.now();

      const lines = await readJsonL(filePath);
      expect(lines).toHaveLength(2);

      const [first, second] = lines;
      expect(first!.type).toBe('audit_start');
      expect(first!.runId).toBe('run-1');
      expect(typeof first!.ts).toBe('number');
      expect(first!.ts as number).toBeGreaterThanOrEqual(before);
      expect(first!.ts as number).toBeLessThanOrEqual(after);

      expect(second!.type).toBe('supervisor_turn');
      expect(second!.turn).toBe(1);
    } finally {
      if (existsSync(filePath)) unlinkSync(filePath);
    }
  });

  it('appends to an existing file without overwriting', async () => {
    const filePath = join(tmpdir(), `loci-logger-append-${Date.now()}.jsonl`);
    try {
      createJsonLLogger(filePath).log({ type: 'first' });
      createJsonLLogger(filePath).log({ type: 'second' });

      const lines = await readJsonL(filePath);
      expect(lines).toHaveLength(2);
      expect(lines[0]!.type).toBe('first');
      expect(lines[1]!.type).toBe('second');
    } finally {
      if (existsSync(filePath)) unlinkSync(filePath);
    }
  });

  it('silently drops calls after close()', async () => {
    const filePath = join(tmpdir(), `loci-logger-closed-${Date.now()}.jsonl`);
    try {
      const logger = createJsonLLogger(filePath);
      logger.log({ type: 'before_close' });
      logger.close();
      logger.log({ type: 'after_close' });

      const lines = await readJsonL(filePath);
      expect(lines).toHaveLength(1);
      expect(lines[0]!.type).toBe('before_close');
    } finally {
      if (existsSync(filePath)) unlinkSync(filePath);
    }
  });

  it('close() is idempotent (can be called multiple times without throwing)', async () => {
    const filePath = join(tmpdir(), `loci-logger-idem-${Date.now()}.jsonl`);
    try {
      const logger = createJsonLLogger(filePath);
      logger.log({ type: 'event' });
      expect(() => { logger.close(); logger.close(); logger.close(); }).not.toThrow();
    } finally {
      if (existsSync(filePath)) unlinkSync(filePath);
    }
  });
});

// ---------------------------------------------------------------------------
// createInMemoryLogger
// ---------------------------------------------------------------------------

describe('createInMemoryLogger', () => {
  it('captures events in order with ts fields added', () => {
    const before = Date.now();
    const logger = createInMemoryLogger();
    logger.log({ type: 'phase_advance', from: 'recon', to: 'deep', reason: 'budget' });
    logger.log({ type: 'executor_call', taskSnippet: 'audit auth', toolCallCount: 3 });
    const after = Date.now();

    expect(logger.events).toHaveLength(2);

    const [e0, e1] = logger.events;
    expect(e0!.type).toBe('phase_advance');
    expect(e0!.from).toBe('recon');
    expect(e0!.ts).toBeGreaterThanOrEqual(before);
    expect(e0!.ts).toBeLessThanOrEqual(after);

    expect(e1!.type).toBe('executor_call');
    expect(e1!.toolCallCount).toBe(3);
  });

  it('starts with an empty events array', () => {
    const logger = createInMemoryLogger();
    expect(logger.events).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// NULL_LOGGER
// ---------------------------------------------------------------------------

describe('NULL_LOGGER', () => {
  it('does not throw on log() or close()', () => {
    expect(() => {
      NULL_LOGGER.log({ type: 'finding_recorded', id: 'f-1' });
      NULL_LOGGER.close();
    }).not.toThrow();
  });
});
