import { describe, it, expect, vi, afterEach } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { runChainSupervisor, buildSupervisorUserMessage } from './chain-supervisor-runner.js';
import type { ChainSupervisorDeps, ChainSupervisorInput } from './chain-supervisor-runner.js';
import { ChainCandidateStore } from './chain-candidate-store.js';
import { FakeProvider } from '../test-utils/fake-provider.js';
import { StreamInactivityError } from '@loci/engine';
import type { ToolCall } from '@loci/engine';
import type { LogEventInput } from '../logging/json-l-logger.js';
import type { RecordedFinding } from '../findings/tracker.js';
import type { RecordedRejection } from '../findings/rejection-store.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const VALID_FINDING: RecordedFinding = {
  id: 'run-test-finding-1',
  runId: 'run-test',
  nodeId: 'node-1',
  phase: 'verify',
  attack_class: 'JWT Algorithm Confusion',
  severity: 'high',
  cwe: 'CWE-347',
  description: 'Parser accepts any algorithm when ValidMethods is nil — attacker-controlled alg field is not validated.',
  poc: {
    source: 'JWT header alg field',
    sink: 'parser.ParseWithClaims() alg dispatch',
    payload: 'JWT with alg=HS256',
    impact: 'Algorithm confusion leading to signature bypass',
  },
  citations: [{ file: 'parser.go', line: 30, excerpt: 'if p.ValidMethods == nil', role: 'source' }],
  verification: { status: 'verified' },
  createdAt: Date.now(),
};

const VALID_REJECTION: RecordedRejection = {
  id: 'rejection-001',
  runId: 'run-test',
  hypothesisId: 'h_003',
  nodeId: 'node-3',
  reason: 'Input is not attacker-controlled — the algorithm is hardcoded in the server configuration and cannot be influenced by the client.',
  safePatternDetected: 'input_not_attacker_controlled',
  rejectedAt: Date.now(),
};

const VALID_EMIT_CANDIDATES_CALL: ToolCall = {
  id: 'tc-ecc-1',
  name: 'emit_chain_candidates',
  input: {
    candidates: [
      {
        candidate_id: 'cc_001',
        component_finding_ids: ['run-test-finding-1', 'run-test-finding-4'],
        rationale: 'Finding-1 establishes nil ValidMethods as the precondition that enables finding-4\'s RS256→HS256 key-confusion exploit at the HMAC layer.',
        estimated_combined_severity: 'critical',
      },
    ],
    analysis_summary: 'One natural chain candidate identified from the algorithm confusion family. The nil ValidMethods precondition hub enables the RS256→HS256 exploit.',
  },
};

const EMPTY_EMIT_CANDIDATES_CALL: ToolCall = {
  id: 'tc-ecc-empty',
  name: 'emit_chain_candidates',
  input: {
    candidates: [],
    analysis_summary: 'No composing pairs identified in the two-finding set. Both findings address the same vulnerability from different angles but neither enables the other.',
  },
};

function makeFindingsDir(): string {
  return mkdtempSync(join(tmpdir(), 'chain-sup-test-'));
}

function makeStore(findingsDir: string = makeFindingsDir()): ChainCandidateStore {
  return new ChainCandidateStore({ runId: 'run-test', findingsDir });
}

function makeLogger(): { events: LogEventInput[]; logger: { log: (e: LogEventInput) => void; close: () => void } } {
  const events: LogEventInput[] = [];
  return { events, logger: { log: (e) => { events.push(e); }, close: () => {} } };
}

function makeDeps(
  provider: FakeProvider,
  overrides?: Partial<ChainSupervisorDeps>,
): ChainSupervisorDeps {
  return {
    provider,
    systemPrompt: 'You are a chain analysis supervisor.',
    model: 'claude-sonnet-4-6',
    candidateStore: makeStore(),
    ...overrides,
  };
}

const VALID_INPUT: ChainSupervisorInput = {
  findings: [VALID_FINDING],
  rejections: [VALID_REJECTION],
};

// ---------------------------------------------------------------------------
// Happy paths
// ---------------------------------------------------------------------------

describe('runChainSupervisor — happy paths', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('successful call with candidates → store has them, result reflects candidates', async () => {
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [VALID_EMIT_CANDIDATES_CALL],
      inputTokens: 2000,
      outputTokens: 400,
    }]);
    const store = makeStore();
    const result = await runChainSupervisor(
      makeDeps(provider, { candidateStore: store }),
      VALID_INPUT,
    );

    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.candidate_id).toBe('cc_001');
    expect(store.getAll()).toHaveLength(1);
    expect(result.inputTokens).toBe(2000);
    expect(result.outputTokens).toBe(400);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('empty candidates array → store has none, result reflects zero candidates (OQ5)', async () => {
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [EMPTY_EMIT_CANDIDATES_CALL],
      inputTokens: 1500,
      outputTokens: 100,
    }]);
    const store = makeStore();
    const result = await runChainSupervisor(
      makeDeps(provider, { candidateStore: store }),
      VALID_INPUT,
    );

    expect(result.candidates).toHaveLength(0);
    expect(store.getAll()).toHaveLength(0);
    expect(result.inputTokens).toBe(1500);
  });

  it('provider called exactly once (single-shot)', async () => {
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [VALID_EMIT_CANDIDATES_CALL],
      inputTokens: 2000,
      outputTokens: 400,
    }]);
    await runChainSupervisor(makeDeps(provider), VALID_INPUT);
    expect(provider.callLog).toHaveLength(1);
  });

  it('provider called with forced tool_choice: emit_chain_candidates', async () => {
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [VALID_EMIT_CANDIDATES_CALL],
      inputTokens: 2000,
      outputTokens: 400,
    }]);
    await runChainSupervisor(makeDeps(provider), VALID_INPUT);
    const req = provider.callLog[0]!;
    expect(req.toolChoice).toEqual({ type: 'tool', name: 'emit_chain_candidates' });
  });

  it('logger fires chain_supervisor_start and chain_supervisor_complete', async () => {
    const { events, logger } = makeLogger();
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [VALID_EMIT_CANDIDATES_CALL],
      inputTokens: 2000,
      outputTokens: 400,
    }]);
    await runChainSupervisor(makeDeps(provider, { logger }), VALID_INPUT);
    expect(events.some((e) => e.type === 'chain_supervisor_start')).toBe(true);
    const complete = events.find((e) => e.type === 'chain_supervisor_complete');
    expect(complete).toBeDefined();
    expect(complete?.candidateCount).toBe(1);
    expect(complete?.inputTokens).toBe(2000);
    expect(complete?.outputTokens).toBe(400);
  });

  it('store is NOT flushed to disk after runChainSupervisor (orchestrator responsibility)', async () => {
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [VALID_EMIT_CANDIDATES_CALL],
      inputTokens: 2000,
      outputTokens: 400,
    }]);
    const store = makeStore();
    await runChainSupervisor(makeDeps(provider, { candidateStore: store }), VALID_INPUT);
    // get() returns undefined until flushToDisk() is called
    expect(store.get()).toBeUndefined();
    // getAll() reflects in-memory state
    expect(store.getAll()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Error paths
// ---------------------------------------------------------------------------

describe('runChainSupervisor — error paths', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('throws when no tool call in response', async () => {
    const provider = new FakeProvider([{
      text: 'Reasoning without tool call',
      toolCalls: [],
      inputTokens: 1500,
      outputTokens: 50,
    }]);
    await expect(runChainSupervisor(makeDeps(provider), VALID_INPUT)).rejects.toThrow(
      /did not call emit_chain_candidates/,
    );
  });

  it('throws when tool input fails schema validation', async () => {
    const badCall: ToolCall = {
      id: 'tc-bad',
      name: 'emit_chain_candidates',
      input: {
        // missing analysis_summary; candidates has item with rationale too short
        candidates: [{ candidate_id: 'cc_001', component_finding_ids: ['f1', 'f2'], rationale: 'short', estimated_combined_severity: 'high' }],
      },
    };
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [badCall],
      inputTokens: 1500,
      outputTokens: 100,
    }]);
    await expect(runChainSupervisor(makeDeps(provider), VALID_INPUT)).rejects.toThrow(
      /invalid emit_chain_candidates call/i,
    );
  });

  it('transient stream error triggers withRetry; succeeds on second attempt', async () => {
    vi.useFakeTimers();
    const provider = new FakeProvider([
      { text: '', toolCalls: [], inputTokens: 0, outputTokens: 0, throwSpecificError: new StreamInactivityError('stream stalled') },
      { text: '', toolCalls: [VALID_EMIT_CANDIDATES_CALL], inputTokens: 2000, outputTokens: 400 },
    ]);
    const promise = runChainSupervisor(
      makeDeps(provider, { retryConfig: { maxAttempts: 3, baseDelayMs: 10 } }),
      VALID_INPUT,
    );
    await vi.runAllTimersAsync();
    const result = await promise;
    expect(result.candidates).toHaveLength(1);
    expect(provider.callLog).toHaveLength(2);
  });

  it('non-transient error propagates immediately without retry', async () => {
    const provider = new FakeProvider([
      { text: '', toolCalls: [], inputTokens: 0, outputTokens: 0, throwError: 'API key invalid' },
    ]);
    await expect(
      runChainSupervisor(makeDeps(provider), VALID_INPUT),
    ).rejects.toThrow('API key invalid');
    expect(provider.callLog).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// buildSupervisorUserMessage
// ---------------------------------------------------------------------------

describe('buildSupervisorUserMessage', () => {
  it('includes finding ID, attack class, severity, and description', () => {
    const msg = buildSupervisorUserMessage({ findings: [VALID_FINDING], rejections: [] });
    expect(msg).toContain('run-test-finding-1');
    expect(msg).toContain('JWT Algorithm Confusion');
    expect(msg).toContain('high');
    expect(msg).toContain('ValidMethods');
  });

  it('includes rejection section when rejections are present', () => {
    const msg = buildSupervisorUserMessage(VALID_INPUT);
    expect(msg).toContain('VERIFIER REJECTIONS');
    expect(msg).toContain('rejection-001');
    expect(msg).toContain('input_not_attacker_controlled');
  });

  it('omits rejection section when rejections array is empty', () => {
    const msg = buildSupervisorUserMessage({ findings: [VALID_FINDING], rejections: [] });
    expect(msg).not.toContain('VERIFIER REJECTIONS');
  });

  it('labels rejection section with the context-only caveat', () => {
    const msg = buildSupervisorUserMessage(VALID_INPUT);
    expect(msg).toContain('rejection IDs cannot be chain components');
  });
});
