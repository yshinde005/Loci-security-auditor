import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RejectionStore } from './rejection-store.js';
import type { RecordedRejection } from './rejection-store.js';
import type { RejectHypothesisInput } from '../tools/reject-hypothesis.js';
import type { LogEventInput } from '../logging/json-l-logger.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const MINIMAL_INPUT: RejectHypothesisInput = {
  hypothesis_id: 'h_001',
  reason: 'The input passes through html.EscapeString before reaching the template renderer, which neutralises injected markup.',
};

const FULL_INPUT: RejectHypothesisInput = {
  hypothesis_id: 'h_002',
  reason: 'A trust boundary check in the middleware validates the HMAC signature before the request reaches this handler.',
  safe_pattern_detected: 'trust_boundary',
  safe_pattern_citation: {
    file: 'pkg/middleware/auth.go',
    line: 88,
    excerpt: 'validateHMAC(r.Header.Get("X-Signature"), body)',
  },
};

function makeTempFindingsDir(): string {
  return mkdtempSync(join(tmpdir(), 'loci-test-'));
}

function makeStore(opts?: { runId?: string; logger?: { log: (e: LogEventInput) => void; close: () => void } }): RejectionStore {
  return new RejectionStore({
    runId: opts?.runId ?? 'run-abc',
    findingsDir: makeTempFindingsDir(),
    logger: opts?.logger,
  });
}

// ---------------------------------------------------------------------------
// In-memory behaviour (tests 1-10, updated for new constructor)
// ---------------------------------------------------------------------------

describe('RejectionStore', () => {
  it('record() returns a RecordedRejection with all expected fields populated', () => {
    const store = new RejectionStore({ runId: 'run-abc', findingsDir: makeTempFindingsDir() });
    const before = Date.now();
    const r = store.record(MINIMAL_INPUT, { nodeId: 'node-1' });
    const after = Date.now();

    expect(r.id).toBe('rejection-001');
    expect(r.runId).toBe('run-abc');
    expect(r.hypothesisId).toBe('h_001');
    expect(r.nodeId).toBe('node-1');
    expect(r.reason).toBe(MINIMAL_INPUT.reason);
    expect(r.rejectedAt).toBeGreaterThanOrEqual(before);
    expect(r.rejectedAt).toBeLessThanOrEqual(after);
  });

  it('ID generation: first → rejection-001, second → rejection-002, third → rejection-003', () => {
    const store = makeStore({ runId: 'run-id' });
    const r1 = store.record(MINIMAL_INPUT, { nodeId: 'n' });
    const r2 = store.record(MINIMAL_INPUT, { nodeId: 'n' });
    const r3 = store.record(MINIMAL_INPUT, { nodeId: 'n' });
    expect(r1.id).toBe('rejection-001');
    expect(r2.id).toBe('rejection-002');
    expect(r3.id).toBe('rejection-003');
  });

  it('getAll() returns empty array before any record', () => {
    const store = makeStore({ runId: 'run-id' });
    expect(store.getAll()).toEqual([]);
  });

  it('getAll() returns three artifacts in insertion order after three records', () => {
    const store = makeStore({ runId: 'run-id' });
    store.record(MINIMAL_INPUT, { nodeId: 'n1' });
    store.record({ ...MINIMAL_INPUT, hypothesis_id: 'h_002' }, { nodeId: 'n2' });
    store.record({ ...MINIMAL_INPUT, hypothesis_id: 'h_003' }, { nodeId: 'n3' });
    const all = store.getAll();
    expect(all).toHaveLength(3);
    expect(all[0].id).toBe('rejection-001');
    expect(all[1].id).toBe('rejection-002');
    expect(all[2].id).toBe('rejection-003');
  });

  it('getById returns the correct record; returns undefined for unknown id', () => {
    const store = makeStore({ runId: 'run-id' });
    store.record(MINIMAL_INPUT, { nodeId: 'n1' });
    store.record({ ...MINIMAL_INPUT, hypothesis_id: 'h_002' }, { nodeId: 'n2' });
    const found = store.getById('rejection-002');
    expect(found?.id).toBe('rejection-002');
    expect(found?.hypothesisId).toBe('h_002');
    expect(store.getById('rejection-999')).toBeUndefined();
  });

  it('rejectedAt is between the before/after timestamps of the record() call', () => {
    const store = makeStore({ runId: 'run-id' });
    const before = Date.now();
    const r = store.record(MINIMAL_INPUT, { nodeId: 'n' });
    const after = Date.now();
    expect(r.rejectedAt).toBeGreaterThanOrEqual(before);
    expect(r.rejectedAt).toBeLessThanOrEqual(after);
  });

  it('safePatternDetected and safePatternCitation round-trip correctly when set', () => {
    const store = makeStore({ runId: 'run-id' });
    const r = store.record(FULL_INPUT, { nodeId: 'n' });
    expect(r.safePatternDetected).toBe('trust_boundary');
    expect(r.safePatternCitation).toEqual({
      file: 'pkg/middleware/auth.go',
      line: 88,
      excerpt: 'validateHMAC(r.Header.Get("X-Signature"), body)',
    });
  });

  it('safePatternDetected and safePatternCitation are absent when not in input', () => {
    const store = makeStore({ runId: 'run-id' });
    const r = store.record(MINIMAL_INPUT, { nodeId: 'n' });
    expect('safePatternDetected' in r).toBe(false);
    expect('safePatternCitation' in r).toBe(false);
  });

  it('logger receives a rejection_recorded event with id, hypothesisId, safePatternDetected', () => {
    const events: LogEventInput[] = [];
    const logger = { log: (e: LogEventInput) => { events.push(e); }, close: () => {} };
    const store = makeStore({ runId: 'run-id', logger });
    store.record(FULL_INPUT, { nodeId: 'n' });
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('rejection_recorded');
    expect(events[0].id).toBe('rejection-001');
    expect(events[0].hypothesisId).toBe('h_002');
    expect(events[0].safePatternDetected).toBe('trust_boundary');
  });

  it('mutating the array returned by getAll() does not affect the store', () => {
    const store = makeStore({ runId: 'run-id' });
    store.record(MINIMAL_INPUT, { nodeId: 'n' });
    const snapshot = store.getAll();
    snapshot.pop();
    expect(store.getAll()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Disk persistence (tests 11-14)
// ---------------------------------------------------------------------------

describe('RejectionStore — disk persistence', () => {
  it('writes a JSONL line that deep-equals the in-memory RecordedRejection', () => {
    const findingsDir = makeTempFindingsDir();
    const store = new RejectionStore({ runId: 'run-disk', findingsDir });
    const r = store.record(MINIMAL_INPUT, { nodeId: 'node-1' });

    const filePath = join(findingsDir, 'run-disk', 'rejections.jsonl');
    const lines = readFileSync(filePath, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(1);
    const parsed: RecordedRejection = JSON.parse(lines[0]!);
    expect(parsed).toEqual(r);
  });

  it('appends one line per record; three records produce three lines in insertion order', () => {
    const findingsDir = makeTempFindingsDir();
    const store = new RejectionStore({ runId: 'run-disk', findingsDir });
    const r1 = store.record(MINIMAL_INPUT, { nodeId: 'n1' });
    const r2 = store.record({ ...MINIMAL_INPUT, hypothesis_id: 'h_002' }, { nodeId: 'n2' });
    const r3 = store.record({ ...MINIMAL_INPUT, hypothesis_id: 'h_003' }, { nodeId: 'n3' });

    const filePath = join(findingsDir, 'run-disk', 'rejections.jsonl');
    const lines = readFileSync(filePath, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0]!)).toEqual(r1);
    expect(JSON.parse(lines[1]!)).toEqual(r2);
    expect(JSON.parse(lines[2]!)).toEqual(r3);
  });

  it('creates the run subdirectory if it does not yet exist', () => {
    const findingsDir = makeTempFindingsDir();
    const runDir = join(findingsDir, 'run-new');
    expect(existsSync(runDir)).toBe(false);

    const store = new RejectionStore({ runId: 'run-new', findingsDir });
    store.record(MINIMAL_INPUT, { nodeId: 'n' });

    expect(existsSync(join(runDir, 'rejections.jsonl'))).toBe(true);
  });

  it('two store instances with the same runId and findingsDir append to the same file', () => {
    const findingsDir = makeTempFindingsDir();
    const storeA = new RejectionStore({ runId: 'run-shared', findingsDir });
    const storeB = new RejectionStore({ runId: 'run-shared', findingsDir });

    const rA = storeA.record(MINIMAL_INPUT, { nodeId: 'n1' });
    const rB = storeB.record({ ...MINIMAL_INPUT, hypothesis_id: 'h_002' }, { nodeId: 'n2' });

    const filePath = join(findingsDir, 'run-shared', 'rejections.jsonl');
    const lines = readFileSync(filePath, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toEqual(rA);
    expect(JSON.parse(lines[1]!)).toEqual(rB);
  });
});
