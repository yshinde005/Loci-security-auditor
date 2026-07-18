import { describe, it, expect, beforeEach } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { validateToolInput } from '../tool-router/validate.js';
import { EMIT_HYPOTHESIS_LIST_TOOL } from './emit-hypothesis-list.js';
import type { EmitHypothesisListInput } from './emit-hypothesis-list.js';
import { HypothesisStore } from '../hypothesis-store.js';
import { SupervisorToolRouter } from '../tool-router/supervisor.js';
import { FindingTracker } from '../findings/tracker.js';
import { createEngine } from '@loci/engine';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const VALID_INPUT: EmitHypothesisListInput = {
  hypotheses: [
    {
      subsystem: 'auth',
      vulnClass: 'JWT signature bypass via algorithm confusion',
      location: { file: 'pkg/auth/verify.go', symbol: 'VerifyToken', lineHint: 42 },
      whySuspicious: 'RS256/HS256 alg confusion pattern — key reuse visible in config.',
      evidencePointers: [{ reconTurn: 3, description: 'Found alg field read from JWT header.' }],
      confidence: 'high',
      estimatedSeverity: 'critical',
    },
  ],
  reconSummary: 'Mapped 4 subsystems: auth, api, db, config.',
  unexplored: [{ subsystem: 'admin panel', whySkipped: 'Budget exhausted before reaching it.' }],
};

const schema = EMIT_HYPOTHESIS_LIST_TOOL.input_schema;

// ---------------------------------------------------------------------------
// Schema validation
// ---------------------------------------------------------------------------

describe('emit_hypothesis_list schema validation', () => {
  it('accepts a well-formed list', () => {
    const result = validateToolInput('emit_hypothesis_list', schema, VALID_INPUT);
    expect(result.ok).toBe(true);
  });

  it('accepts an empty hypotheses array', () => {
    const result = validateToolInput('emit_hypothesis_list', schema, {
      ...VALID_INPUT,
      hypotheses: [],
    });
    expect(result.ok).toBe(true);
  });

  it('rejects missing hypotheses field', () => {
    const { hypotheses: _h, ...rest } = VALID_INPUT;
    const result = validateToolInput('emit_hypothesis_list', schema, rest);
    expect(result.ok).toBe(false);
    expect((result as { ok: false; errors: string[] }).errors.join(' ')).toContain('hypotheses');
  });

  it('rejects missing reconSummary field', () => {
    const { reconSummary: _r, ...rest } = VALID_INPUT;
    const result = validateToolInput('emit_hypothesis_list', schema, rest);
    expect(result.ok).toBe(false);
  });

  it('rejects missing unexplored field', () => {
    const { unexplored: _u, ...rest } = VALID_INPUT;
    const result = validateToolInput('emit_hypothesis_list', schema, rest);
    expect(result.ok).toBe(false);
  });

  it('rejects hypothesis with missing required fields', () => {
    const result = validateToolInput('emit_hypothesis_list', schema, {
      ...VALID_INPUT,
      hypotheses: [{ subsystem: 'auth' }], // missing most required fields
    });
    expect(result.ok).toBe(false);
  });

  it('rejects evidencePointers with reconTurn = 0 (minimum is 1)', () => {
    const result = validateToolInput('emit_hypothesis_list', schema, {
      ...VALID_INPUT,
      hypotheses: [
        {
          ...VALID_INPUT.hypotheses[0],
          evidencePointers: [{ reconTurn: 0, description: 'invalid' }],
        },
      ],
    });
    expect(result.ok).toBe(false);
    // ajv renders "must be >= 1" for minimum constraints
    expect((result as { ok: false; errors: string[] }).errors.join(' ')).toContain('reconTurn');
  });

  it('rejects evidencePointers with negative reconTurn', () => {
    const result = validateToolInput('emit_hypothesis_list', schema, {
      ...VALID_INPUT,
      hypotheses: [
        {
          ...VALID_INPUT.hypotheses[0],
          evidencePointers: [{ reconTurn: -1, description: 'invalid' }],
        },
      ],
    });
    expect(result.ok).toBe(false);
  });

  it('rejects empty evidencePointers array (minItems: 1)', () => {
    const result = validateToolInput('emit_hypothesis_list', schema, {
      ...VALID_INPUT,
      hypotheses: [
        {
          ...VALID_INPUT.hypotheses[0],
          evidencePointers: [],
        },
      ],
    });
    expect(result.ok).toBe(false);
  });

  it('accepts arbitrary vulnClass strings', () => {
    const result = validateToolInput('emit_hypothesis_list', schema, {
      ...VALID_INPUT,
      hypotheses: [
        {
          ...VALID_INPUT.hypotheses[0],
          vulnClass: 'weird custom class with spaces and numbers 123',
        },
      ],
    });
    expect(result.ok).toBe(true);
  });

  it('rejects invalid confidence enum', () => {
    const result = validateToolInput('emit_hypothesis_list', schema, {
      ...VALID_INPUT,
      hypotheses: [
        {
          ...VALID_INPUT.hypotheses[0],
          confidence: 'certain', // not in enum
        },
      ],
    });
    expect(result.ok).toBe(false);
  });

  it('rejects invalid estimatedSeverity enum', () => {
    const result = validateToolInput('emit_hypothesis_list', schema, {
      ...VALID_INPUT,
      hypotheses: [
        {
          ...VALID_INPUT.hypotheses[0],
          estimatedSeverity: 'extreme', // not in enum
        },
      ],
    });
    expect(result.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// HypothesisStore
// ---------------------------------------------------------------------------

describe('HypothesisStore', () => {
  let tmpDir: string;
  let store: HypothesisStore;
  const runId = 'run-test-001';

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'loci-test-'));
    store = new HypothesisStore(tmpDir);
  });

  it('assigns sequential h_NNN IDs', () => {
    const list = store.save(runId, VALID_INPUT);
    expect(list.hypotheses[0].id).toBe('h_001');
  });

  it('preserves hypothesis fields', () => {
    const list = store.save(runId, VALID_INPUT);
    const h = list.hypotheses[0];
    expect(h.vulnClass).toBe(VALID_INPUT.hypotheses[0].vulnClass);
    expect(h.confidence).toBe('high');
    expect(h.estimatedSeverity).toBe('critical');
  });

  it('writes recon-output.json to findings/<runId>/', () => {
    store.save(runId, VALID_INPUT);
    const outPath = join(tmpDir, runId, 'recon-output.json');
    expect(existsSync(outPath)).toBe(true);
    const parsed = JSON.parse(readFileSync(outPath, 'utf-8'));
    expect(parsed.runId).toBe(runId);
    expect(parsed.hypotheses).toHaveLength(1);
  });

  it('includes reconSummary and unexplored in persisted artifact', () => {
    store.save(runId, VALID_INPUT);
    const parsed = JSON.parse(readFileSync(join(tmpDir, runId, 'recon-output.json'), 'utf-8'));
    expect(parsed.reconSummary).toBe(VALID_INPUT.reconSummary);
    expect(parsed.unexplored).toHaveLength(1);
  });

  it('get() returns undefined before save', () => {
    expect(store.get()).toBeUndefined();
  });

  it('get() returns the saved list after save', () => {
    const list = store.save(runId, VALID_INPUT);
    expect(store.get()).toBe(list);
  });

  it('handles empty hypotheses list', () => {
    const list = store.save(runId, { ...VALID_INPUT, hypotheses: [] });
    expect(list.hypotheses).toHaveLength(0);
    expect(existsSync(join(tmpDir, runId, 'recon-output.json'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Router dispatch
// ---------------------------------------------------------------------------

describe('SupervisorToolRouter emit_hypothesis_list dispatch', () => {
  function makeRouter(
    store?: HypothesisStore,
    runId?: string,
  ): SupervisorToolRouter {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('start');
    const findings = new FindingTracker({ runId: 'run-test' });
    return new SupervisorToolRouter({
      engine,
      conversationId: conv.id,
      findings,
      hypothesisStore: store,
      runId,
    });
  }

  it('returns error when called outside recon phase', async () => {
    const router = makeRouter();
    router.advancePhaseInternal('deep');
    const result = await router.dispatch(
      { id: 'tc-1', name: 'emit_hypothesis_list', input: VALID_INPUT },
      'node-1',
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('only valid during recon');
    expect(result.content).toContain('deep');
  });

  it('returns error when hypothesisStore is not configured', async () => {
    const router = makeRouter(); // no store
    const result = await router.dispatch(
      { id: 'tc-1', name: 'emit_hypothesis_list', input: VALID_INPUT },
      'node-1',
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('hypothesisStore not configured');
  });

  it('succeeds, advances phase to deep, and returns artifact path', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'loci-test-'));
    const store = new HypothesisStore(tmpDir);
    const router = makeRouter(store, 'run-dispatch-test');
    expect(router.currentPhase).toBe('recon');

    const result = await router.dispatch(
      { id: 'tc-1', name: 'emit_hypothesis_list', input: VALID_INPUT },
      'node-1',
    );

    expect(result.isError).toBe(false);
    expect(router.currentPhase).toBe('deep');
    expect(result.content).toContain('recon-output.json');
    expect(result.content).toContain('1 hypothesis');
  });

  it('validates input and returns error for malformed call', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'loci-test-'));
    const store = new HypothesisStore(tmpDir);
    const router = makeRouter(store, 'run-dispatch-test');

    const result = await router.dispatch(
      { id: 'tc-2', name: 'emit_hypothesis_list', input: { hypotheses: 'not-an-array' } },
      'node-1',
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Invalid input');
  });
});

// ---------------------------------------------------------------------------
// advance_phase hard-block in recon
// ---------------------------------------------------------------------------

describe('advance_phase blocked during recon', () => {
  function makeRouter(): SupervisorToolRouter {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('start');
    const findings = new FindingTracker({ runId: 'run-test' });
    return new SupervisorToolRouter({ engine, conversationId: conv.id, findings });
  }

  const LONG_RATIONALE = 'A'.repeat(50);

  it('blocks advance_phase to deep during recon', async () => {
    const router = makeRouter();
    const result = await router.dispatch(
      { id: 'tc-1', name: 'advance_phase', input: { to_phase: 'deep', rationale: LONG_RATIONALE } },
      'node-1',
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("not allowed during recon");
    expect(result.content).toContain('emit_hypothesis_list');
  });

  it('blocks advance_phase to chain during recon', async () => {
    const router = makeRouter();
    const result = await router.dispatch(
      { id: 'tc-1', name: 'advance_phase', input: { to_phase: 'chain', rationale: LONG_RATIONALE } },
      'node-1',
    );
    expect(result.isError).toBe(true);
  });

  it('allows advance_phase to complete during recon (immediate audit end)', async () => {
    // to_phase: 'complete' is allowed even from recon (e.g. empty target)
    const router = makeRouter();
    const result = await router.dispatch(
      { id: 'tc-1', name: 'advance_phase', input: { to_phase: 'complete', rationale: LONG_RATIONALE } },
      'node-1',
    );
    expect(result.isError).toBe(false);
    expect(router.currentPhase).toBe('complete');
  });

  it('allows advance_phase to chain during deep phase', async () => {
    const router = makeRouter();
    router.advancePhaseInternal('deep');
    const result = await router.dispatch(
      { id: 'tc-1', name: 'advance_phase', input: { to_phase: 'chain', rationale: LONG_RATIONALE } },
      'node-1',
    );
    expect(result.isError).toBe(false);
    expect(router.currentPhase).toBe('chain');
  });
});

// ---------------------------------------------------------------------------
// Evidence pointer validation — HypothesisStore
// ---------------------------------------------------------------------------

describe('HypothesisStore evidence pointer validation', () => {
  let tmpDir: string;
  let store: HypothesisStore;
  const runId = 'run-ep-test';

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'loci-ep-test-'));
    store = new HypothesisStore(tmpDir);
  });

  it('marks all pointers valid: true when no validReconTurns provided (default)', () => {
    const list = store.save(runId, VALID_INPUT);
    const ep = list.hypotheses[0].evidencePointers[0];
    expect(ep.valid).toBe(true);
    expect(ep.validationNote).toBeUndefined();
  });

  it('marks pointer valid: true when reconTurn is in the valid set', () => {
    // VALID_INPUT.hypotheses[0].evidencePointers[0].reconTurn === 3
    const list = store.save(runId, VALID_INPUT, [1, 2, 3]);
    expect(list.hypotheses[0].evidencePointers[0].valid).toBe(true);
    expect(list.hypotheses[0].evidencePointers[0].validationNote).toBeUndefined();
  });

  it('marks pointer valid: false when reconTurn is outside the valid set', () => {
    const badInput = {
      ...VALID_INPUT,
      hypotheses: [
        {
          ...VALID_INPUT.hypotheses[0],
          evidencePointers: [{ reconTurn: 99, description: 'bad citation' }],
        },
      ],
    };
    const list = store.save(runId, badInput, [1, 2, 3]);
    const ep = list.hypotheses[0].evidencePointers[0];
    expect(ep.valid).toBe(false);
    expect(ep.validationNote).toBeDefined();
    expect(ep.validationNote).toContain('99');
    expect(ep.validationNote).toContain('3');
  });

  it('preserves the hypothesis and persists the artifact even when a pointer is invalid', () => {
    const badInput = {
      ...VALID_INPUT,
      hypotheses: [
        {
          ...VALID_INPUT.hypotheses[0],
          evidencePointers: [{ reconTurn: 99, description: 'bad citation' }],
        },
      ],
    };
    const list = store.save(runId, badInput, [1, 2, 3]);
    expect(list.hypotheses).toHaveLength(1);
    expect(list.hypotheses[0].id).toBe('h_001');
    expect(existsSync(join(tmpDir, runId, 'recon-output.json'))).toBe(true);
    const parsed = JSON.parse(readFileSync(join(tmpDir, runId, 'recon-output.json'), 'utf-8'));
    expect(parsed.hypotheses[0].evidencePointers[0].valid).toBe(false);
  });

  it('artifact includes validReconTurns field', () => {
    store.save(runId, VALID_INPUT, [1, 2, 3]);
    const parsed = JSON.parse(readFileSync(join(tmpDir, runId, 'recon-output.json'), 'utf-8'));
    expect(parsed.validReconTurns).toEqual([1, 2, 3]);
  });

  it('artifact validReconTurns is empty array when not provided', () => {
    store.save(runId, VALID_INPUT);
    const parsed = JSON.parse(readFileSync(join(tmpDir, runId, 'recon-output.json'), 'utf-8'));
    expect(parsed.validReconTurns).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Evidence pointer validation — via router dispatch with setReconTurnCount
// ---------------------------------------------------------------------------

describe('emit_hypothesis_list evidence pointer validation via router', () => {
  function makeRouter(tmpDir: string, runId: string): SupervisorToolRouter {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('start');
    const findings = new FindingTracker({ runId });
    const store = new HypothesisStore(tmpDir);
    return new SupervisorToolRouter({
      engine,
      conversationId: conv.id,
      findings,
      hypothesisStore: store,
      runId,
    });
  }

  it('evidence pointers are valid when reconTurn is within setReconTurnCount range', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'loci-ep-router-'));
    const router = makeRouter(tmpDir, 'run-router-ep');
    // VALID_INPUT has evidencePointers[0].reconTurn === 3
    router.setReconTurnCount(3);
    const result = await router.dispatch(
      { id: 'tc-1', name: 'emit_hypothesis_list', input: VALID_INPUT },
      'node-1',
    );
    expect(result.isError).toBe(false);
    const parsed = JSON.parse(readFileSync(join(tmpDir, 'run-router-ep', 'recon-output.json'), 'utf-8'));
    expect(parsed.hypotheses[0].evidencePointers[0].valid).toBe(true);
    expect(parsed.validReconTurns).toEqual([1, 2, 3]);
  });

  it('pointer with reconTurn beyond setReconTurnCount is marked invalid but emission succeeds', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'loci-ep-router-'));
    const router = makeRouter(tmpDir, 'run-router-ep-bad');
    const badInput: EmitHypothesisListInput = {
      ...VALID_INPUT,
      hypotheses: [
        {
          ...VALID_INPUT.hypotheses[0],
          evidencePointers: [{ reconTurn: 99, description: 'out of range' }],
        },
      ],
    };
    router.setReconTurnCount(3);
    const result = await router.dispatch(
      { id: 'tc-1', name: 'emit_hypothesis_list', input: badInput },
      'node-1',
    );
    expect(result.isError).toBe(false);  // emission still succeeds
    expect(router.currentPhase).toBe('deep');
    const parsed = JSON.parse(readFileSync(join(tmpDir, 'run-router-ep-bad', 'recon-output.json'), 'utf-8'));
    expect(parsed.hypotheses[0].evidencePointers[0].valid).toBe(false);
    expect(parsed.hypotheses[0].evidencePointers[0].validationNote).toBeDefined();
  });
});
