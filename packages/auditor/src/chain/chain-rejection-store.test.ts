import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChainRejectionStore } from './chain-rejection-store.js';
import type { RejectChainInput } from '../tools/reject-chain.js';
import type { RecordedChainRejection } from './types.js';
import type { LogEventInput } from '../logging/json-l-logger.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const MINIMAL_INPUT: RejectChainInput = {
  candidate_id: 'cc_003',
  reason:
    'Finding-5 requires the application keyFunc to return UnsafeAllowNoneSignatureType, ' +
    'an application-level precondition not stated in any confirmed finding. ' +
    'Components are independent under the findings-as-given constraint.',
  incompatibility_type: 'components_independent',
};

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'loci-chain-rej-test-'));
}

function makeStore(opts?: {
  runId?: string;
  logger?: { log: (e: LogEventInput) => void; close: () => void };
}): { store: ChainRejectionStore; findingsDir: string } {
  const findingsDir = makeTempDir();
  const store = new ChainRejectionStore({
    runId: opts?.runId ?? 'run-rej-test',
    findingsDir,
    logger: opts?.logger,
  });
  return { store, findingsDir };
}

// ---------------------------------------------------------------------------
// In-memory behaviour
// ---------------------------------------------------------------------------

describe('ChainRejectionStore — in-memory', () => {
  it('record() returns a RecordedChainRejection with all expected fields', () => {
    const { store } = makeStore({ runId: 'run-abc' });
    const before = Date.now();
    const r = store.record(MINIMAL_INPUT, { nodeId: 'node-1' });
    const after = Date.now();

    expect(r.id).toBe('chain-rejection-001');
    expect(r.runId).toBe('run-abc');
    expect(r.candidateId).toBe('cc_003');
    expect(r.nodeId).toBe('node-1');
    expect(r.reason).toBe(MINIMAL_INPUT.reason);
    expect(r.incompatibilityType).toBe('components_independent');
    expect(r.rejectedAt).toBeGreaterThanOrEqual(before);
    expect(r.rejectedAt).toBeLessThanOrEqual(after);
  });

  it('ID generation: first → chain-rejection-001, second → chain-rejection-002', () => {
    const { store } = makeStore();
    const r1 = store.record(MINIMAL_INPUT, { nodeId: 'n' });
    const r2 = store.record({ ...MINIMAL_INPUT, candidate_id: 'cc_004' }, { nodeId: 'n' });
    expect(r1.id).toBe('chain-rejection-001');
    expect(r2.id).toBe('chain-rejection-002');
  });

  it('getAll() returns empty array before any record', () => {
    const { store } = makeStore();
    expect(store.getAll()).toEqual([]);
  });

  it('getAll() returns rejections in insertion order', () => {
    const { store } = makeStore();
    store.record(MINIMAL_INPUT, { nodeId: 'n1' });
    store.record({ ...MINIMAL_INPUT, candidate_id: 'cc_004' }, { nodeId: 'n2' });
    const all = store.getAll();
    expect(all).toHaveLength(2);
    expect(all[0]?.id).toBe('chain-rejection-001');
    expect(all[1]?.id).toBe('chain-rejection-002');
  });

  it('getById() returns the correct record; returns undefined for unknown id', () => {
    const { store } = makeStore();
    store.record(MINIMAL_INPUT, { nodeId: 'n1' });
    store.record({ ...MINIMAL_INPUT, candidate_id: 'cc_004' }, { nodeId: 'n2' });
    const found = store.getById('chain-rejection-002');
    expect(found?.candidateId).toBe('cc_004');
    expect(store.getById('chain-rejection-999')).toBeUndefined();
  });

  it('mutating the array returned by getAll() does not affect the store', () => {
    const { store } = makeStore();
    store.record(MINIMAL_INPUT, { nodeId: 'n' });
    const snapshot = store.getAll();
    snapshot.pop();
    expect(store.getAll()).toHaveLength(1);
  });

  it('logger receives chain_rejected event with correct fields', () => {
    const events: LogEventInput[] = [];
    const logger = { log: (e: LogEventInput) => { events.push(e); }, close: () => {} };
    const { store } = makeStore({ logger });
    store.record(MINIMAL_INPUT, { nodeId: 'n' });
    const evt = events.find((e) => e.type === 'chain_rejected');
    expect(evt).toBeDefined();
    expect(evt?.id).toBe('chain-rejection-001');
    expect(evt?.candidateId).toBe('cc_003');
    expect(evt?.incompatibilityType).toBe('components_independent');
  });
});

// ---------------------------------------------------------------------------
// Disk persistence
// ---------------------------------------------------------------------------

describe('ChainRejectionStore — disk persistence', () => {
  it('writes a JSONL line that deep-equals the in-memory RecordedChainRejection', () => {
    const findingsDir = makeTempDir();
    const store = new ChainRejectionStore({ runId: 'run-disk', findingsDir });
    const r = store.record(MINIMAL_INPUT, { nodeId: 'node-1' });

    const filePath = join(findingsDir, 'run-disk', 'chain-rejections.jsonl');
    const lines = readFileSync(filePath, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(1);
    const parsed: RecordedChainRejection = JSON.parse(lines[0]!);
    expect(parsed).toEqual(r);
  });

  it('appends one line per record; two records produce two lines in insertion order', () => {
    const findingsDir = makeTempDir();
    const store = new ChainRejectionStore({ runId: 'run-disk2', findingsDir });
    const r1 = store.record(MINIMAL_INPUT, { nodeId: 'n1' });
    const r2 = store.record({ ...MINIMAL_INPUT, candidate_id: 'cc_004' }, { nodeId: 'n2' });

    const filePath = join(findingsDir, 'run-disk2', 'chain-rejections.jsonl');
    const lines = readFileSync(filePath, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toEqual(r1);
    expect(JSON.parse(lines[1]!)).toEqual(r2);
  });

  it('creates the run subdirectory if it does not yet exist', () => {
    const findingsDir = makeTempDir();
    const runDir = join(findingsDir, 'run-new-rej');
    expect(existsSync(runDir)).toBe(false);
    const store = new ChainRejectionStore({ runId: 'run-new-rej', findingsDir });
    store.record(MINIMAL_INPUT, { nodeId: 'n' });
    expect(existsSync(join(runDir, 'chain-rejections.jsonl'))).toBe(true);
  });
});
