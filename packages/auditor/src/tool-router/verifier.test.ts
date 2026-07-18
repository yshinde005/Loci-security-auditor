import { describe, it, expect } from 'vitest';
import { tmpdir } from 'node:os';
import { VerifierToolRouter } from './verifier.js';
import type { VerifierToolRouterDeps } from './verifier.js';
import { FindingTracker } from '../findings/tracker.js';
import { RejectionStore } from '../findings/rejection-store.js';
import type { LogEventInput } from '../logging/json-l-logger.js';
import type { ToolCall } from '@loci/engine';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRouter(overrides?: Partial<VerifierToolRouterDeps>): VerifierToolRouter {
  return new VerifierToolRouter({
    hypothesisId: 'h_001',
    findingTracker: new FindingTracker({ runId: 'run-test' }),
    rejectionStore: new RejectionStore({ runId: 'run-test', findingsDir: tmpdir() }),
    runId: 'run-test',
    ...overrides,
  });
}

function makeRecordFindingCall(overrides?: Record<string, unknown>): ToolCall {
  return {
    id: 'tc-rf-1',
    name: 'record_finding',
    input: {
      hypothesis_id: 'h_001',
      attack_class: 'sqli',
      severity: 'high',
      description: 'SQL injection in user search query — id parameter concatenated directly into raw query without parameterisation.',
      poc: {
        source: 'req.query.id',
        sink: 'db.query(sql)',
        payload: "' OR 1=1 --",
        impact: 'Authentication bypass, full table read',
      },
      citations: [
        { file: 'src/auth.ts', line: 42, excerpt: 'db.query(`SELECT * FROM users WHERE id=${id}`)', role: 'sink' },
      ],
      ...overrides,
    },
  };
}

function makeRejectHypothesisCall(overrides?: Record<string, unknown>): ToolCall {
  return {
    id: 'tc-rh-1',
    name: 'reject_hypothesis',
    input: {
      hypothesis_id: 'h_001',
      reason: 'The input passes through html.EscapeString before reaching the template renderer, preventing any injected markup from being interpreted by the browser.',
      ...overrides,
    },
  };
}

// ---------------------------------------------------------------------------
// Tool exposure
// ---------------------------------------------------------------------------

describe('VerifierToolRouter — tool exposure', () => {
  it('getActiveTools() returns exactly two tools: record_finding and reject_hypothesis', () => {
    const router = makeRouter();
    const tools = router.getActiveTools();
    expect(tools).toHaveLength(2);
    expect(tools[0].name).toBe('record_finding');
    expect(tools[1].name).toBe('reject_hypothesis');
  });
});

// ---------------------------------------------------------------------------
// Verdict state machine
// ---------------------------------------------------------------------------

describe('VerifierToolRouter — verdict state machine', () => {
  it('initial state: verdict is null, verdictReached is false', () => {
    const router = makeRouter();
    expect(router.verdict).toBeNull();
    expect(router.verdictReached).toBe(false);
  });

  it('successful record_finding sets verdict to finding and verdictReached to true', async () => {
    const router = makeRouter();
    const result = await router.dispatch(makeRecordFindingCall(), 'node-1');
    expect(result.isError).toBe(false);
    expect(router.verdict).toBe('finding');
    expect(router.verdictReached).toBe(true);
  });

  it('successful reject_hypothesis sets verdict to rejection and verdictReached to true', async () => {
    const router = makeRouter();
    const result = await router.dispatch(makeRejectHypothesisCall(), 'node-1');
    expect(result.isError).toBe(false);
    expect(router.verdict).toBe('rejection');
    expect(router.verdictReached).toBe(true);
  });

  it('second dispatch after verdict returns error; verdict unchanged', async () => {
    const router = makeRouter();
    await router.dispatch(makeRecordFindingCall(), 'node-1');
    const second = await router.dispatch(makeRecordFindingCall(), 'node-2');
    expect(second.isError).toBe(true);
    expect(second.content).toContain('verdict has already been reached');
    expect(second.content).toContain('finding');
    expect(router.verdict).toBe('finding');
  });

  it('failed dispatch (schema rejection) leaves verdict null; subsequent successful dispatch works', async () => {
    const router = makeRouter();
    const failed = await router.dispatch(
      { id: 'tc-fail', name: 'record_finding', input: { hypothesis_id: 'h_001' } },
      'node-1',
    );
    expect(failed.isError).toBe(true);
    expect(router.verdict).toBeNull();

    const success = await router.dispatch(makeRecordFindingCall(), 'node-1');
    expect(success.isError).toBe(false);
    expect(router.verdict).toBe('finding');
  });
});

// ---------------------------------------------------------------------------
// record_finding validation
// ---------------------------------------------------------------------------

describe('VerifierToolRouter — record_finding', () => {
  it('valid input: tracker.record called with phase: verify, success message returned, verdict set', async () => {
    const findingTracker = new FindingTracker({ runId: 'run-test' });
    const router = makeRouter({ findingTracker });
    const result = await router.dispatch(makeRecordFindingCall(), 'node-1');
    expect(result.isError).toBe(false);
    const recorded = findingTracker.getAll();
    expect(recorded).toHaveLength(1);
    expect(recorded[0].phase).toBe('verify');
    expect(result.content).toContain('Finding recorded for hypothesis h_001');
    expect(router.verdict).toBe('finding');
  });

  it('missing hypothesis_id: V1 error, verdict stays null', async () => {
    const router = makeRouter();
    const call = makeRecordFindingCall();
    const { hypothesis_id: _h, ...inputWithout } = call.input as Record<string, unknown>;
    const result = await router.dispatch({ ...call, input: inputWithout }, 'node-1');
    expect(result.isError).toBe(true);
    expect(result.content).toContain('verifier must include hypothesis_id');
    expect(router.verdict).toBeNull();
  });

  it('hypothesis_id mismatch: V2 error, verdict stays null', async () => {
    const router = makeRouter();
    const result = await router.dispatch(
      makeRecordFindingCall({ hypothesis_id: 'h_002' }),
      'node-1',
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('hypothesis_id mismatch');
    expect(result.content).toContain('h_001');
    expect(result.content).toContain('h_002');
    expect(router.verdict).toBeNull();
  });

  it('schema failure (missing required fields): error returned, verdict stays null', async () => {
    const router = makeRouter();
    const result = await router.dispatch(
      { id: 'tc-bad', name: 'record_finding', input: { hypothesis_id: 'h_001' } },
      'node-1',
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Invalid input');
    expect(router.verdict).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// reject_hypothesis validation
// ---------------------------------------------------------------------------

describe('VerifierToolRouter — reject_hypothesis', () => {
  it('valid full input: stores rejection, success message returned, verdict set to rejection', async () => {
    const rejectionStore = new RejectionStore({ runId: 'run-test', findingsDir: tmpdir() });
    const router = makeRouter({ rejectionStore });
    const result = await router.dispatch(
      makeRejectHypothesisCall({
        safe_pattern_detected: 'sanitizer',
        safe_pattern_citation: { file: 'src/render.ts', line: 10, excerpt: 'escape(input)' },
      }),
      'node-1',
    );
    expect(result.isError).toBe(false);
    expect(rejectionStore.getAll()).toHaveLength(1);
    expect(result.content).toContain('rejected');
    expect(result.content).toContain('h_001');
    expect(router.verdict).toBe('rejection');
  });

  it('valid minimal input (no safe pattern fields): works, verdict set', async () => {
    const router = makeRouter();
    const result = await router.dispatch(makeRejectHypothesisCall(), 'node-1');
    expect(result.isError).toBe(false);
    expect(result.content).toContain('Safe pattern: none');
    expect(router.verdict).toBe('rejection');
  });

  it('hypothesis_id mismatch: V3 error, verdict stays null', async () => {
    const router = makeRouter();
    const result = await router.dispatch(
      makeRejectHypothesisCall({ hypothesis_id: 'h_099' }),
      'node-1',
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('hypothesis_id mismatch');
    expect(result.content).toContain('h_099');
    expect(router.verdict).toBeNull();
  });

  it('safe_pattern_detected without safe_pattern_citation: V4a error', async () => {
    const router = makeRouter();
    const result = await router.dispatch(
      makeRejectHypothesisCall({ safe_pattern_detected: 'sanitizer' }),
      'node-1',
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('safe_pattern_citation is required');
    expect(router.verdict).toBeNull();
  });

  it('safe_pattern_citation without safe_pattern_detected: V4b error', async () => {
    const router = makeRouter();
    const result = await router.dispatch(
      makeRejectHypothesisCall({
        safe_pattern_citation: { file: 'src/a.ts', line: 1, excerpt: 'x' },
      }),
      'node-1',
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('safe_pattern_detected is required');
    expect(router.verdict).toBeNull();
  });

  it('schema failure (reason too short at 49 chars): error, verdict stays null', async () => {
    const router = makeRouter();
    const result = await router.dispatch(
      makeRejectHypothesisCall({ reason: 'A'.repeat(49) }),
      'node-1',
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Invalid input');
    expect(router.verdict).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Unknown tool
// ---------------------------------------------------------------------------

describe('VerifierToolRouter — unknown tool', () => {
  it('ask_executor returns the "verifier may only call" error', async () => {
    const router = makeRouter();
    const result = await router.dispatch(
      { id: 'tc-1', name: 'ask_executor', input: {} },
      'node-1',
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("verifier may only call");
    expect(result.content).toContain("'record_finding'");
    expect(result.content).toContain("'reject_hypothesis'");
  });

  it('branch returns the same "verifier may only call" error pattern', async () => {
    const router = makeRouter();
    const result = await router.dispatch(
      { id: 'tc-1', name: 'branch', input: {} },
      'node-1',
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("verifier may only call");
  });
});

// ---------------------------------------------------------------------------
// Logger events
// ---------------------------------------------------------------------------

describe('VerifierToolRouter — logger events', () => {
  function makeLogger(): { events: LogEventInput[]; logger: { log: (e: LogEventInput) => void; close: () => void } } {
    const events: LogEventInput[] = [];
    return { events, logger: { log: (e) => { events.push(e); }, close: () => {} } };
  }

  it('successful record_finding produces both verifier_tool_dispatch and verifier_tool_result events', async () => {
    const { events, logger } = makeLogger();
    const router = makeRouter({ logger });
    await router.dispatch(makeRecordFindingCall(), 'node-1');
    expect(events).toHaveLength(2);
    expect(events[0].type).toBe('verifier_tool_dispatch');
    expect(events[1].type).toBe('verifier_tool_result');
    expect(events[0].toolName).toBe('record_finding');
    expect(events[0].hypothesisId).toBe('h_001');
  });

  it('verifier_tool_result for a successful dispatch includes the current verdict', async () => {
    const { events, logger } = makeLogger();
    const router = makeRouter({ logger });
    await router.dispatch(makeRecordFindingCall(), 'node-1');
    const resultEvent = events[1];
    expect(resultEvent.type).toBe('verifier_tool_result');
    expect(resultEvent.isError).toBe(false);
    expect(resultEvent.verdict).toBe('finding');
  });

  it('failed dispatch produces both events; verifier_tool_result shows isError: true and verdict: null', async () => {
    const { events, logger } = makeLogger();
    const router = makeRouter({ logger });
    await router.dispatch(
      { id: 'tc-fail', name: 'record_finding', input: { hypothesis_id: 'h_001' } },
      'node-1',
    );
    expect(events).toHaveLength(2);
    expect(events[1].type).toBe('verifier_tool_result');
    expect(events[1].isError).toBe(true);
    expect(events[1].verdict).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Auto-downgrade pass-through
// ---------------------------------------------------------------------------

describe('VerifierToolRouter — auto-downgrade pass-through', () => {
  it('success message reports downgraded severity when FindingTracker auto-downgrades', async () => {
    const router = makeRouter();
    const result = await router.dispatch(
      makeRecordFindingCall({
        severity: 'high',
        poc: {
          source: 'TODO',       // placeholder: passes minLength:1 schema but triggers PLACEHOLDER_RE
          sink: 'db.query(id)',
          payload: "' OR 1=1 --",
          impact: 'Authentication bypass',
        },
      }),
      'node-1',
    );
    expect(result.isError).toBe(false);
    expect(result.content).toContain('Severity: info');
    expect(result.content).not.toContain('Severity: high');
  });
});

describe('VerifierToolRouter — verification.status', () => {
  it('verifier-recorded findings are tagged verified (the verifier is the verification step)', async () => {
    const findingTracker = new FindingTracker({ runId: 'run-test' });
    const router = makeRouter({ findingTracker });

    const result = await router.dispatch(makeRecordFindingCall(), 'node-1');
    expect(result.isError).toBe(false);

    const findings = findingTracker.getAll();
    expect(findings).toHaveLength(1);
    expect(findings[0]!.verification.status).toBe('verified');
  });

  it('auto-downgrade overrides verified: incomplete PoC stays unverified even from verifier', async () => {
    const findingTracker = new FindingTracker({ runId: 'run-test' });
    const router = makeRouter({ findingTracker });

    await router.dispatch(
      makeRecordFindingCall({ poc: { source: 'TODO', sink: 'db.query()', payload: "' OR 1=1", impact: 'bypass' } }),
      'node-1',
    );

    const findings = findingTracker.getAll();
    expect(findings[0]!.verification.status).toBe('unverified');
    expect(findings[0]!.verification.notes).toMatch(/auto-downgraded/);
  });
});
