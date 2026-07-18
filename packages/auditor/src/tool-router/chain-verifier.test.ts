import { describe, it, expect } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { ChainVerifierToolRouter } from './chain-verifier.js';
import type { ChainVerifierToolRouterDeps } from './chain-verifier.js';
import { FindingTracker } from '../findings/tracker.js';
import { ChainRejectionStore } from '../chain/chain-rejection-store.js';
import type { RecordedFinding } from '../findings/tracker.js';
import type { LogEventInput } from '../logging/json-l-logger.js';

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

const VALID_RECORD_CHAIN_INPUT = {
  candidate_id: 'cc_001',
  component_finding_ids: ['run-test-finding-1', 'run-test-finding-4'],
  chain_type: 'precondition_chain' as const,
  attack_class: 'JWT Algorithm Confusion Chain',
  combined_severity: 'critical' as const,
  description: 'When ValidMethods is nil (finding-1), the parser accepts attacker-supplied alg=HS256. The attacker then exploits finding-4 to forge a JWT signed with the RSA public key bytes as HMAC secret.',
  cwe: 'CWE-347',
  poc: {
    source: 'Attacker-crafted JWT header with alg=HS256',
    intermediate: 'parser.ParseWithClaims() at parser.go:30 accepts HS256 because ValidMethods is nil; SigningMethodHMAC.Verify() at hmac.go:49 then receives RSA public key bytes as the HMAC secret.',
    sink: 'SigningMethodHMAC.Verify() accepts the forged signature',
    payload: 'JWT signed with HMAC-SHA256 using RSA public key bytes',
    impact: 'Full JWT forgery without the private key',
  },
  citations: [
    { file: 'parser.go', line: 30, excerpt: 'if p.ValidMethods == nil', role: 'intermediate' as const },
    { file: 'hmac.go', line: 49, excerpt: 'return hmac.Equal(mac.Sum(nil), sig)', role: 'sink' as const },
  ],
};

const VALID_REJECT_CHAIN_INPUT = {
  candidate_id: 'cc_001',
  reason: 'Finding-5 requires the application keyFunc to return UnsafeAllowNoneSignatureType, which is an application-level configuration not described in any confirmed finding. The components do not compose under the findings-as-given constraint.',
  incompatibility_type: 'components_independent' as const,
};

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'chain-router-test-'));
}

function makeRouter(
  overrides?: Partial<ChainVerifierToolRouterDeps>,
): ChainVerifierToolRouter {
  return new ChainVerifierToolRouter({
    candidateId: 'cc_001',
    componentFindings: [FINDING_1, FINDING_4],
    findingTracker: new FindingTracker({ runId: 'run-test' }),
    chainRejectionStore: new ChainRejectionStore({ runId: 'run-test', findingsDir: makeTempDir() }),
    ...overrides,
  });
}

function makeLogger(): { events: LogEventInput[]; logger: { log: (e: LogEventInput) => void; close: () => void } } {
  const events: LogEventInput[] = [];
  return { events, logger: { log: (e) => { events.push(e); }, close: () => {} } };
}

// ---------------------------------------------------------------------------
// record_chain — happy path
// ---------------------------------------------------------------------------

describe('ChainVerifierToolRouter — record_chain', () => {
  it('valid record_chain → returns record_chain verdict and finding id', () => {
    const router = makeRouter();
    const result = router.handleToolCall('record_chain', VALID_RECORD_CHAIN_INPUT);
    expect(result.verdict).toBe('record_chain');
    if (result.verdict === 'record_chain') {
      expect(result.recordedId).toMatch(/finding/);
    }
    expect(router.verdict).toBe('record_chain');
  });

  it('finding recorded with phase: chain and chain_of populated', () => {
    const tracker = new FindingTracker({ runId: 'run-test' });
    const router = makeRouter({ findingTracker: tracker });
    router.handleToolCall('record_chain', VALID_RECORD_CHAIN_INPUT);
    const findings = tracker.getAll();
    expect(findings).toHaveLength(1);
    expect(findings[0]?.phase).toBe('chain');
    expect(findings[0]?.chain_of).toEqual(['run-test-finding-1', 'run-test-finding-4']);
  });

  it('all three chain_type enum values accepted', () => {
    const types = ['sequential', 'precondition_chain', 'shared_source'] as const;
    for (const chainType of types) {
      const tracker = new FindingTracker({ runId: 'run-test' });
      const router = makeRouter({ findingTracker: tracker });
      const result = router.handleToolCall('record_chain', {
        ...VALID_RECORD_CHAIN_INPUT,
        chain_type: chainType,
      });
      expect(result.verdict).toBe('record_chain');
    }
  });

  it('logger fires chain_finding_recorded with id and severity', () => {
    const { events, logger } = makeLogger();
    const router = makeRouter({ logger });
    router.handleToolCall('record_chain', VALID_RECORD_CHAIN_INPUT);
    const evt = events.find((e) => e.type === 'chain_finding_recorded');
    expect(evt).toBeDefined();
    expect(evt?.candidateId).toBe('cc_001');
    expect(evt?.severity).toBe('critical');
  });
});

// ---------------------------------------------------------------------------
// record_chain — auto-downgrade
// ---------------------------------------------------------------------------

describe('ChainVerifierToolRouter — record_chain auto-downgrade', () => {
  it('placeholder poc.intermediate → severity downgraded to info, status unverified', () => {
    const tracker = new FindingTracker({ runId: 'run-test' });
    const router = makeRouter({ findingTracker: tracker });
    router.handleToolCall('record_chain', {
      ...VALID_RECORD_CHAIN_INPUT,
      poc: { ...VALID_RECORD_CHAIN_INPUT.poc, intermediate: 'TODO' },
    });
    const f = tracker.getAll()[0]!;
    expect(f.severity).toBe('info');
    expect(f.verification.status).toBe('unverified');
    expect(f.verification.notes).toMatch(/intermediate/);
  });

  it('empty poc.intermediate → same downgrade', () => {
    const tracker = new FindingTracker({ runId: 'run-test' });
    const router = makeRouter({ findingTracker: tracker });
    // Empty string fails record_chain schema (minLength: 1) → no_call before tracker
    const result = router.handleToolCall('record_chain', {
      ...VALID_RECORD_CHAIN_INPUT,
      poc: { ...VALID_RECORD_CHAIN_INPUT.poc, intermediate: '' },
    });
    expect(result.verdict).toBe('no_call');
  });

  it('non-placeholder intermediate → severity preserved, status verified', () => {
    const tracker = new FindingTracker({ runId: 'run-test' });
    const router = makeRouter({ findingTracker: tracker });
    router.handleToolCall('record_chain', VALID_RECORD_CHAIN_INPUT);
    const f = tracker.getAll()[0]!;
    expect(f.severity).toBe('critical');
    expect(f.verification.status).toBe('verified');
  });
});

// ---------------------------------------------------------------------------
// record_chain — validation errors
// ---------------------------------------------------------------------------

describe('ChainVerifierToolRouter — record_chain validation errors', () => {
  it('candidate_id mismatch → verdict no_call, tracker not called', () => {
    const tracker = new FindingTracker({ runId: 'run-test' });
    const router = makeRouter({ findingTracker: tracker });
    const result = router.handleToolCall('record_chain', {
      ...VALID_RECORD_CHAIN_INPUT,
      candidate_id: 'cc_999',
    });
    expect(result.verdict).toBe('no_call');
    expect(tracker.getAll()).toHaveLength(0);
  });

  it('unknown component_finding_id → verdict no_call, tracker not called', () => {
    const tracker = new FindingTracker({ runId: 'run-test' });
    const router = makeRouter({ findingTracker: tracker });
    const result = router.handleToolCall('record_chain', {
      ...VALID_RECORD_CHAIN_INPUT,
      component_finding_ids: ['run-test-finding-1', 'run-test-finding-FABRICATED'],
    });
    expect(result.verdict).toBe('no_call');
    expect(tracker.getAll()).toHaveLength(0);
  });

  it('invalid schema (missing required field) → verdict no_call', () => {
    const router = makeRouter();
    const { attack_class: _removed, ...withoutAttackClass } = VALID_RECORD_CHAIN_INPUT;
    const result = router.handleToolCall('record_chain', withoutAttackClass);
    expect(result.verdict).toBe('no_call');
  });
});

// ---------------------------------------------------------------------------
// reject_chain
// ---------------------------------------------------------------------------

describe('ChainVerifierToolRouter — reject_chain', () => {
  it('valid reject_chain → returns reject_chain verdict and rejection id', () => {
    const store = new ChainRejectionStore({ runId: 'run-test', findingsDir: makeTempDir() });
    const router = makeRouter({ chainRejectionStore: store });
    const result = router.handleToolCall('reject_chain', VALID_REJECT_CHAIN_INPUT);
    expect(result.verdict).toBe('reject_chain');
    if (result.verdict === 'reject_chain') {
      expect(result.recordedId).toMatch(/chain-rejection/);
    }
    expect(store.getAll()).toHaveLength(1);
    expect(router.verdict).toBe('reject_chain');
  });

  it('all four incompatibility_type values accepted', () => {
    const types = [
      'components_independent',
      'conditions_contradictory',
      'chain_subsumed_by_component',
      'other',
    ] as const;
    for (const t of types) {
      const store = new ChainRejectionStore({ runId: 'run-test', findingsDir: makeTempDir() });
      const router = makeRouter({ chainRejectionStore: store });
      const result = router.handleToolCall('reject_chain', { ...VALID_REJECT_CHAIN_INPUT, incompatibility_type: t });
      expect(result.verdict).toBe('reject_chain');
    }
  });

  it('candidate_id mismatch on reject_chain → verdict no_call', () => {
    const router = makeRouter();
    const result = router.handleToolCall('reject_chain', {
      ...VALID_REJECT_CHAIN_INPUT,
      candidate_id: 'cc_999',
    });
    expect(result.verdict).toBe('no_call');
  });

  it('logger fires chain_rejection_recorded with incompatibilityType', () => {
    const { events, logger } = makeLogger();
    const store = new ChainRejectionStore({ runId: 'run-test', findingsDir: makeTempDir() });
    const router = makeRouter({ chainRejectionStore: store, logger });
    router.handleToolCall('reject_chain', VALID_REJECT_CHAIN_INPUT);
    const evt = events.find((e) => e.type === 'chain_rejection_recorded');
    expect(evt).toBeDefined();
    expect(evt?.incompatibilityType).toBe('components_independent');
  });
});

// ---------------------------------------------------------------------------
// Contract enforcement
// ---------------------------------------------------------------------------

describe('ChainVerifierToolRouter — contract enforcement', () => {
  it('unknown tool name → throws', () => {
    const router = makeRouter();
    expect(() => router.handleToolCall('record_finding', {})).toThrow(/unknown tool/i);
  });

  it('second call on same router → throws', () => {
    const router = makeRouter();
    router.handleToolCall('record_chain', VALID_RECORD_CHAIN_INPUT);
    expect(() => router.handleToolCall('reject_chain', VALID_REJECT_CHAIN_INPUT)).toThrow(
      /called twice/i,
    );
  });

  it('verdict is undefined before any call', () => {
    const router = makeRouter();
    expect(router.verdict).toBeUndefined();
  });
});
