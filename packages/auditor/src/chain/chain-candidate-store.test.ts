import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChainCandidateStore } from './chain-candidate-store.js';
import type { EmitChainCandidatesInput } from '../tools/emit-chain-candidates.js';
import type { LogEventInput } from '../logging/json-l-logger.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const VALID_INPUT: EmitChainCandidatesInput = {
  candidates: [
    {
      candidate_id: 'cc_001',
      component_finding_ids: ['run-test-finding-1', 'run-test-finding-4'],
      rationale:
        'Finding-1 establishes nil ValidMethods as the precondition that enables ' +
        "finding-4's RS256→HS256 key-confusion exploit.",
      estimated_combined_severity: 'critical',
    },
    {
      candidate_id: 'cc_002',
      component_finding_ids: ['run-test-finding-1', 'run-test-finding-5'],
      rationale:
        'Finding-1 allows any registered algorithm; finding-5 registers the ' +
        "'none' algorithm globally via init(). Together: unsigned-token bypass.",
      estimated_combined_severity: 'critical',
    },
  ],
  analysis_summary:
    'Algorithm confusion cluster dominates. Two candidates proposed from ' +
    'the nil ValidMethods precondition hub. Claims cluster excluded — no ' +
    'algorithm confusion precondition required.',
};

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'loci-chain-test-'));
}

function makeStore(opts?: { runId?: string; logger?: { log: (e: LogEventInput) => void; close: () => void } }): { store: ChainCandidateStore; findingsDir: string } {
  const findingsDir = makeTempDir();
  const store = new ChainCandidateStore({
    runId: opts?.runId ?? 'run-test',
    findingsDir,
    logger: opts?.logger,
  });
  return { store, findingsDir };
}

// ---------------------------------------------------------------------------
// In-memory behaviour
// ---------------------------------------------------------------------------

describe('ChainCandidateStore — in-memory', () => {
  it('getAll() returns empty array before record() is called', () => {
    const { store } = makeStore();
    expect(store.getAll()).toEqual([]);
  });

  it('get() returns undefined before flushToDisk() is called', () => {
    const { store } = makeStore();
    store.record(VALID_INPUT);
    expect(store.get()).toBeUndefined();
  });

  it('record() stores all candidates and they are returned by getAll()', () => {
    const { store } = makeStore();
    store.record(VALID_INPUT);
    const all = store.getAll();
    expect(all).toHaveLength(2);
    expect(all[0]?.candidate_id).toBe('cc_001');
    expect(all[1]?.candidate_id).toBe('cc_002');
  });

  it('getAll() returns a copy — mutating the result does not affect the store', () => {
    const { store } = makeStore();
    store.record(VALID_INPUT);
    const snapshot = store.getAll();
    snapshot.pop();
    expect(store.getAll()).toHaveLength(2);
  });

  it('record() with empty candidates stores an empty list', () => {
    const { store } = makeStore();
    store.record({ ...VALID_INPUT, candidates: [] });
    expect(store.getAll()).toHaveLength(0);
  });

  it('second record() call replaces the first (supervisor runs once)', () => {
    const { store } = makeStore();
    store.record(VALID_INPUT);
    store.record({
      candidates: [
        {
          candidate_id: 'cc_001',
          component_finding_ids: ['finding-a', 'finding-b'],
          rationale: 'Replacement candidate rationale text with enough characters.',
          estimated_combined_severity: 'high',
        },
      ],
      analysis_summary: 'Replacement analysis summary with enough characters here.',
    });
    const all = store.getAll();
    expect(all).toHaveLength(1);
    expect(all[0]?.candidate_id).toBe('cc_001');
    expect(all[0]?.component_finding_ids).toEqual(['finding-a', 'finding-b']);
  });

  it('logger receives chain_candidates_recorded event with correct candidateCount', () => {
    const events: LogEventInput[] = [];
    const logger = { log: (e: LogEventInput) => { events.push(e); }, close: () => {} };
    const { store } = makeStore({ logger });
    store.record(VALID_INPUT);
    const evt = events.find((e) => e.type === 'chain_candidates_recorded');
    expect(evt).toBeDefined();
    expect(evt?.candidateCount).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Disk persistence via flushToDisk()
// ---------------------------------------------------------------------------

describe('ChainCandidateStore — flushToDisk()', () => {
  it('no file is written before flushToDisk() is called', () => {
    const { store, findingsDir } = makeStore({ runId: 'run-nodisk' });
    store.record(VALID_INPUT);
    expect(existsSync(join(findingsDir, 'run-nodisk', 'chain-candidates.json'))).toBe(false);
  });

  it('flushToDisk() writes chain-candidates.json to <findingsDir>/<runId>/', () => {
    const { store, findingsDir } = makeStore({ runId: 'run-flush' });
    store.record(VALID_INPUT);
    store.flushToDisk();
    const filePath = join(findingsDir, 'run-flush', 'chain-candidates.json');
    expect(existsSync(filePath)).toBe(true);
  });

  it('written artifact contains correct runId, candidates, analysisSummary', () => {
    const { store, findingsDir } = makeStore({ runId: 'run-artifact' });
    store.record(VALID_INPUT);
    const list = store.flushToDisk();

    const filePath = join(findingsDir, 'run-artifact', 'chain-candidates.json');
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    expect(parsed.runId).toBe('run-artifact');
    expect(parsed.candidates).toHaveLength(2);
    expect(parsed.analysisSummary).toBe(VALID_INPUT.analysis_summary);
    expect(parsed).toMatchObject(list);
  });

  it('flushToDisk() before record() writes an empty candidates list', () => {
    const { store, findingsDir } = makeStore({ runId: 'run-empty' });
    const list = store.flushToDisk();
    const filePath = join(findingsDir, 'run-empty', 'chain-candidates.json');
    expect(existsSync(filePath)).toBe(true);
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    expect(parsed.candidates).toHaveLength(0);
    expect(list.candidates).toHaveLength(0);
  });

  it('get() returns the persisted list after flushToDisk()', () => {
    const { store } = makeStore({ runId: 'run-get' });
    store.record(VALID_INPUT);
    const list = store.flushToDisk();
    expect(store.get()).toBe(list);
  });

  it('flushToDisk() creates the run subdirectory if it does not exist', () => {
    const findingsDir = makeTempDir();
    const runDir = join(findingsDir, 'run-new');
    expect(existsSync(runDir)).toBe(false);
    const store = new ChainCandidateStore({ runId: 'run-new', findingsDir });
    store.flushToDisk();
    expect(existsSync(join(runDir, 'chain-candidates.json'))).toBe(true);
  });

  it('createdAt is a recent unix millisecond timestamp', () => {
    const { store } = makeStore({ runId: 'run-ts' });
    const before = Date.now();
    const list = store.flushToDisk();
    const after = Date.now();
    expect(list.createdAt).toBeGreaterThanOrEqual(before);
    expect(list.createdAt).toBeLessThanOrEqual(after);
  });

  it('logger receives chain_candidates_flushed event', () => {
    const events: LogEventInput[] = [];
    const logger = { log: (e: LogEventInput) => { events.push(e); }, close: () => {} };
    const { store } = makeStore({ runId: 'run-log', logger });
    store.record(VALID_INPUT);
    store.flushToDisk();
    const evt = events.find((e) => e.type === 'chain_candidates_flushed');
    expect(evt).toBeDefined();
    expect(evt?.candidateCount).toBe(2);
  });
});
