import { describe, it, expect, vi, afterEach } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { runChainVerifier, buildVerifierUserMessage } from './chain-verifier-runner.js';
import type { ChainVerifierDeps, ChainVerifierInput } from './chain-verifier-runner.js';
import { FindingTracker } from '../findings/tracker.js';
import { ChainRejectionStore } from './chain-rejection-store.js';
import { FakeProvider } from '../test-utils/fake-provider.js';
import { StreamInactivityError } from '@loci/engine';
import type { ToolCall } from '@loci/engine';
import type { LogEventInput } from '../logging/json-l-logger.js';
import type { RecordedFinding } from '../findings/tracker.js';
import type { ChainCandidate } from './types.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const FINDING_1: RecordedFinding = {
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
    sink: 'parser.ParseWithClaims()',
    payload: 'JWT with alg=HS256',
    impact: 'Algorithm confusion',
  },
  citations: [{ file: 'parser.go', line: 30, excerpt: 'if p.ValidMethods == nil', role: 'source' }],
  verification: { status: 'verified' },
  createdAt: Date.now(),
};

const FINDING_4: RecordedFinding = {
  id: 'run-test-finding-4',
  runId: 'run-test',
  nodeId: 'node-4',
  phase: 'verify',
  attack_class: 'JWT Key Confusion',
  severity: 'high',
  cwe: 'CWE-347',
  description: 'RS256→HS256 key confusion: attacker signs with RSA public key as HMAC secret.',
  poc: {
    source: 'JWT signed with HMAC-SHA256 using RSA public key',
    sink: 'SigningMethodHMAC.Verify()',
    payload: 'Forged JWT with alg=HS256 signed by server public key',
    impact: 'Full JWT forgery',
  },
  citations: [{ file: 'hmac.go', line: 49, excerpt: 'return hmac.Equal(mac.Sum(nil), sig)', role: 'sink' }],
  verification: { status: 'verified' },
  createdAt: Date.now(),
};

const CANDIDATE: ChainCandidate = {
  candidate_id: 'cc_001',
  component_finding_ids: ['run-test-finding-1', 'run-test-finding-4'],
  rationale: 'Finding-1 establishes nil ValidMethods as the precondition that enables finding-4\'s RS256→HS256 key-confusion exploit at the HMAC layer.',
  estimated_combined_severity: 'critical',
};

const VALID_RECORD_CHAIN_CALL: ToolCall = {
  id: 'tc-rc-1',
  name: 'record_chain',
  input: {
    candidate_id: 'cc_001',
    component_finding_ids: ['run-test-finding-1', 'run-test-finding-4'],
    chain_type: 'precondition_chain',
    attack_class: 'JWT Algorithm Confusion Chain',
    combined_severity: 'critical',
    description: 'When ValidMethods is nil (finding-1), the parser accepts attacker-supplied alg=HS256. The attacker then exploits finding-4 to forge a JWT signed with the RSA public key as HMAC secret.',
    poc: {
      source: 'Attacker-crafted JWT with alg=HS256',
      intermediate: 'parser.ParseWithClaims() at parser.go:30 accepts HS256 because ValidMethods is nil; routes to SigningMethodHMAC.Verify() at hmac.go:49 with RSA public key as HMAC secret.',
      sink: 'SigningMethodHMAC.Verify() accepts the forged signature',
      payload: 'JWT signed with HMAC-SHA256 using RSA public key bytes',
      impact: 'Full JWT forgery without the private key',
    },
    citations: [
      { file: 'parser.go', line: 30, excerpt: 'if p.ValidMethods == nil', role: 'intermediate' },
    ],
  },
};

const VALID_REJECT_CHAIN_CALL: ToolCall = {
  id: 'tc-rjc-1',
  name: 'reject_chain',
  input: {
    candidate_id: 'cc_001',
    reason: 'Finding-5 requires the application keyFunc to return UnsafeAllowNoneSignatureType, an application-level configuration not described in any confirmed finding. Components are independent.',
    incompatibility_type: 'components_independent',
  },
};

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'chain-verifier-runner-test-'));
}

function makeLogger(): { events: LogEventInput[]; logger: { log: (e: LogEventInput) => void; close: () => void } } {
  const events: LogEventInput[] = [];
  return { events, logger: { log: (e) => { events.push(e); }, close: () => {} } };
}

function makeDeps(
  provider: FakeProvider,
  overrides?: Partial<ChainVerifierDeps>,
): ChainVerifierDeps {
  return {
    provider,
    systemPrompt: 'You are a chain verifier.',
    model: 'claude-haiku-4-5-20251001',
    findingTracker: new FindingTracker({ runId: 'run-test' }),
    chainRejectionStore: new ChainRejectionStore({ runId: 'run-test', findingsDir: makeTempDir() }),
    ...overrides,
  };
}

const VALID_INPUT: ChainVerifierInput = {
  candidate: CANDIDATE,
  componentFindings: [FINDING_1, FINDING_4],
};

// ---------------------------------------------------------------------------
// Happy paths
// ---------------------------------------------------------------------------

describe('runChainVerifier — happy paths', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('record_chain path: tool call → router dispatches → finding recorded, verdict record_chain', async () => {
    const tracker = new FindingTracker({ runId: 'run-test' });
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [VALID_RECORD_CHAIN_CALL],
      inputTokens: 2500,
      outputTokens: 800,
    }]);
    const result = await runChainVerifier(
      makeDeps(provider, { findingTracker: tracker }),
      VALID_INPUT,
    );

    expect(result.verdict).toBe('record_chain');
    expect(result.recordedId).toBeDefined();
    expect(tracker.getAll()).toHaveLength(1);
    expect(tracker.getAll()[0]?.phase).toBe('chain');
    expect(result.inputTokens).toBe(2500);
    expect(result.outputTokens).toBe(800);
  });

  it('reject_chain path: tool call → router dispatches → rejection recorded, verdict reject_chain', async () => {
    const store = new ChainRejectionStore({ runId: 'run-test', findingsDir: makeTempDir() });
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [VALID_REJECT_CHAIN_CALL],
      inputTokens: 2000,
      outputTokens: 300,
    }]);
    const result = await runChainVerifier(
      makeDeps(provider, { chainRejectionStore: store }),
      VALID_INPUT,
    );

    expect(result.verdict).toBe('reject_chain');
    expect(result.recordedId).toBeDefined();
    expect(store.getAll()).toHaveLength(1);
  });

  it('no_call path: stream ends with no tool call → verdict no_call, recordedId absent', async () => {
    const provider = new FakeProvider([{
      text: 'Some analysis text.',
      toolCalls: [],
      inputTokens: 1500,
      outputTokens: 100,
    }]);
    const result = await runChainVerifier(makeDeps(provider), VALID_INPUT);

    expect(result.verdict).toBe('no_call');
    expect(result.recordedId).toBeUndefined();
  });

  it('provider called exactly once (single-shot per candidate)', async () => {
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [VALID_RECORD_CHAIN_CALL],
      inputTokens: 2500,
      outputTokens: 800,
    }]);
    await runChainVerifier(makeDeps(provider), VALID_INPUT);
    expect(provider.callLog).toHaveLength(1);
  });

  it('provider called with tool_choice: any', async () => {
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [VALID_RECORD_CHAIN_CALL],
      inputTokens: 2500,
      outputTokens: 800,
    }]);
    await runChainVerifier(makeDeps(provider), VALID_INPUT);
    expect(provider.callLog[0]?.toolChoice).toEqual({ type: 'any' });
  });

  it('component findings are included in the user message passed to the provider', async () => {
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [VALID_RECORD_CHAIN_CALL],
      inputTokens: 2500,
      outputTokens: 800,
    }]);
    await runChainVerifier(makeDeps(provider), VALID_INPUT);
    const req = provider.callLog[0]!;
    const userMsg = req.messages[0]?.content as string;
    expect(userMsg).toContain('run-test-finding-1');
    expect(userMsg).toContain('run-test-finding-4');
    expect(userMsg).toContain('JWT Algorithm Confusion');
  });

  it('logger fires chain_verifier_start and chain_verifier_complete', async () => {
    const { events, logger } = makeLogger();
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [VALID_RECORD_CHAIN_CALL],
      inputTokens: 2500,
      outputTokens: 800,
    }]);
    await runChainVerifier(makeDeps(provider, { logger }), VALID_INPUT);

    expect(events.some((e) => e.type === 'chain_verifier_start')).toBe(true);
    const complete = events.find((e) => e.type === 'chain_verifier_complete');
    expect(complete).toBeDefined();
    expect(complete?.candidateId).toBe('cc_001');
    expect(complete?.verdict).toBe('record_chain');
  });
});

// ---------------------------------------------------------------------------
// Error paths
// ---------------------------------------------------------------------------

describe('runChainVerifier — error paths', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('transient stream error triggers withRetry; succeeds on second attempt', async () => {
    vi.useFakeTimers();
    const provider = new FakeProvider([
      { text: '', toolCalls: [], inputTokens: 0, outputTokens: 0, throwSpecificError: new StreamInactivityError('stream stalled') },
      { text: '', toolCalls: [VALID_RECORD_CHAIN_CALL], inputTokens: 2500, outputTokens: 800 },
    ]);
    const promise = runChainVerifier(
      makeDeps(provider, { retryConfig: { maxAttempts: 3, baseDelayMs: 10 } }),
      VALID_INPUT,
    );
    await vi.runAllTimersAsync();
    const result = await promise;
    expect(result.verdict).toBe('record_chain');
    expect(provider.callLog).toHaveLength(2);
  });

  it('non-transient error propagates immediately', async () => {
    const provider = new FakeProvider([
      { text: '', toolCalls: [], inputTokens: 0, outputTokens: 0, throwError: 'Quota exceeded' },
    ]);
    await expect(runChainVerifier(makeDeps(provider), VALID_INPUT)).rejects.toThrow('Quota exceeded');
    expect(provider.callLog).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// buildVerifierUserMessage
// ---------------------------------------------------------------------------

describe('buildVerifierUserMessage', () => {
  it('includes candidate id, components, rationale, and severity', () => {
    const msg = buildVerifierUserMessage(VALID_INPUT);
    expect(msg).toContain('cc_001');
    expect(msg).toContain('run-test-finding-1');
    expect(msg).toContain('run-test-finding-4');
    expect(msg).toContain('critical');
    expect(msg).toContain('nil ValidMethods');
  });

  it('includes full finding text for each component', () => {
    const msg = buildVerifierUserMessage(VALID_INPUT);
    expect(msg).toContain('JWT Algorithm Confusion');
    expect(msg).toContain('JWT Key Confusion');
    expect(msg).toContain('parser.go');
    expect(msg).toContain('hmac.go');
  });
});
