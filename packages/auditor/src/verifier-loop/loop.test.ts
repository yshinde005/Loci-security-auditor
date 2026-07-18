import { describe, it, expect, vi, afterEach } from 'vitest';
import { tmpdir } from 'node:os';
import { VerifierLoop } from './loop.js';
import type { VerifierLoopDeps } from './loop.js';
import { VerifierToolRouter } from '../tool-router/verifier.js';
import { FindingTracker } from '../findings/tracker.js';
import { RejectionStore } from '../findings/rejection-store.js';
import { FakeProvider } from '../test-utils/fake-provider.js';
import { StreamInactivityError } from '@loci/engine';
import type { ToolCall } from '@loci/engine';
import type { LogEventInput } from '../logging/json-l-logger.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const VALID_RECORD_FINDING_INPUT = {
  hypothesis_id: 'h_001',
  attack_class: 'sqli',
  severity: 'high',
  description: 'SQL injection in user search query — id parameter concatenated directly into raw query without parameterisation.',
  poc: {
    source: 'req.query.id',
    sink: 'db.query(sql)',
    payload: "' OR 1=1 --",
    impact: 'Authentication bypass and full table read',
  },
  citations: [
    { file: 'src/auth.ts', line: 42, excerpt: 'db.query(`SELECT * FROM users WHERE id=${id}`)', role: 'sink' },
  ],
};

const VALID_REJECT_HYPOTHESIS_INPUT = {
  hypothesis_id: 'h_001',
  reason: 'The input passes through html.EscapeString before reaching the template renderer, preventing any injected markup from being interpreted by the browser.',
};

function makeRecordFindingCall(overrides?: Record<string, unknown>): ToolCall {
  return { id: 'tc-rf-1', name: 'record_finding', input: { ...VALID_RECORD_FINDING_INPUT, ...overrides } };
}

function makeRejectHypothesisCall(overrides?: Record<string, unknown>): ToolCall {
  return { id: 'tc-rh-1', name: 'reject_hypothesis', input: { ...VALID_REJECT_HYPOTHESIS_INPUT, ...overrides } };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRouter(hypothesisId = 'h_001'): VerifierToolRouter {
  return new VerifierToolRouter({
    hypothesisId,
    findingTracker: new FindingTracker({ runId: 'run-test' }),
    rejectionStore: new RejectionStore({ runId: 'run-test', findingsDir: tmpdir() }),
    runId: 'run-test',
  });
}

function makeLoop(provider: FakeProvider, overrides?: Partial<VerifierLoopDeps>): VerifierLoop {
  return new VerifierLoop({
    provider,
    model: 'test-model',
    systemPrompt: 'You are a security verifier.',
    userMessage: 'Verify hypothesis h_001: SQL injection in auth.ts',
    router: makeRouter(),
    maxTokens: 4096,
    ...overrides,
  });
}

function makeLogger(): { events: LogEventInput[]; logger: { log: (e: LogEventInput) => void; close: () => void } } {
  const events: LogEventInput[] = [];
  return { events, logger: { log: (e) => { events.push(e); }, close: () => {} } };
}

// ---------------------------------------------------------------------------
// Happy paths
// ---------------------------------------------------------------------------

describe('VerifierLoop — happy paths', () => {
  it('model returns record_finding: verdict is finding, tokens and hypothesisId captured', async () => {
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [makeRecordFindingCall()],
      inputTokens: 150,
    }]);
    const result = await makeLoop(provider).run('node-1');
    expect(result.verdict).toBe('finding');
    expect(result.inputTokens).toBe(150);
    expect(result.outputTokens).toBeGreaterThanOrEqual(0);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.hypothesisId).toBe('h_001');
  });

  it('model returns reject_hypothesis: verdict is rejection, tokens and hypothesisId captured', async () => {
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [makeRejectHypothesisCall()],
      inputTokens: 200,
    }]);
    const result = await makeLoop(provider).run('node-1');
    expect(result.verdict).toBe('rejection');
    expect(result.inputTokens).toBe(200);
    expect(result.hypothesisId).toBe('h_001');
  });

  it('passes toolChoice: { type: any } to the provider', async () => {
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [makeRecordFindingCall()],
      inputTokens: 100,
    }]);
    await makeLoop(provider).run('node-1');
    expect(provider.callLog[0].toolChoice).toEqual({ type: 'any' });
  });
});

// ---------------------------------------------------------------------------
// No-call path
// ---------------------------------------------------------------------------

describe('VerifierLoop — no-call path', () => {
  it('model returns zero tool calls: verdict is no_call, router not invoked', async () => {
    const findingTracker = new FindingTracker({ runId: 'run-test' });
    const rejectionStore = new RejectionStore({ runId: 'run-test', findingsDir: tmpdir() });
    const router = new VerifierToolRouter({
      hypothesisId: 'h_001',
      findingTracker,
      rejectionStore,
      runId: 'run-test',
    });
    const provider = new FakeProvider([{ text: 'No issue found.', toolCalls: [], inputTokens: 80 }]);
    const result = await makeLoop(provider, { router }).run('node-1');
    expect(result.verdict).toBe('no_call');
    expect(router.verdict).toBeNull();
    expect(findingTracker.getAll()).toHaveLength(0);
    expect(rejectionStore.getAll()).toHaveLength(0);
  });

  it('model returns a tool call that the router rejects (hypothesis_id mismatch): verdict is no_call', async () => {
    const findingTracker = new FindingTracker({ runId: 'run-test' });
    const rejectionStore = new RejectionStore({ runId: 'run-test', findingsDir: tmpdir() });
    const router = new VerifierToolRouter({
      hypothesisId: 'h_001',
      findingTracker,
      rejectionStore,
      runId: 'run-test',
    });
    // Valid schema, but hypothesis_id 'h_099' mismatches the router's 'h_001'
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [makeRecordFindingCall({ hypothesis_id: 'h_099' })],
      inputTokens: 100,
    }]);
    const result = await makeLoop(provider, { router }).run('node-1');
    expect(result.verdict).toBe('no_call');
    expect(router.verdict).toBeNull();
    expect(findingTracker.getAll()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Multi-call defensive path
// ---------------------------------------------------------------------------

describe('VerifierLoop — multi-call defensive path', () => {
  it('model returns two record_finding calls: only first dispatched, verdict reflects first, warning logged', async () => {
    const { events, logger } = makeLogger();
    const router = makeRouter();
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [
        { id: 'tc-1', name: 'record_finding', input: { ...VALID_RECORD_FINDING_INPUT } },
        { id: 'tc-2', name: 'record_finding', input: { ...VALID_RECORD_FINDING_INPUT } },
      ],
      inputTokens: 120,
    }]);
    const result = await makeLoop(provider, { router, logger }).run('node-1');
    expect(result.verdict).toBe('finding');
    expect(router.verdict).toBe('finding');
    const warning = events.find((e) => e.type === 'verifier_unexpected_multi_call');
    expect(warning).toBeDefined();
    expect(warning?.callCount).toBe(2);
  });

  it('model returns record_finding + reject_hypothesis together: only first dispatched, warning logged', async () => {
    const { events, logger } = makeLogger();
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [makeRecordFindingCall(), makeRejectHypothesisCall()],
      inputTokens: 130,
    }]);
    await makeLoop(provider, { logger }).run('node-1');
    const warning = events.find((e) => e.type === 'verifier_unexpected_multi_call');
    expect(warning).toBeDefined();
    expect(warning?.hypothesisId).toBe('h_001');
  });
});

// ---------------------------------------------------------------------------
// Telemetry
// ---------------------------------------------------------------------------

describe('VerifierLoop — telemetry', () => {
  it('verifier_run_start event includes hypothesisId and model', async () => {
    const { events, logger } = makeLogger();
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [makeRecordFindingCall()],
      inputTokens: 100,
    }]);
    await makeLoop(provider, { logger, model: 'claude-haiku-4-5-20251001' }).run('node-1');
    const startEvent = events.find((e) => e.type === 'verifier_run_start');
    expect(startEvent).toBeDefined();
    expect(startEvent?.hypothesisId).toBe('h_001');
    expect(startEvent?.model).toBe('claude-haiku-4-5-20251001');
  });

  it('verifier_run_complete event includes verdict, token counts, and caller defaults on success', async () => {
    const { events, logger } = makeLogger();
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [makeRecordFindingCall()],
      inputTokens: 175,
    }]);
    await makeLoop(provider, { logger }).run('node-1');
    const completeEvent = events.find((e) => e.type === 'verifier_run_complete');
    expect(completeEvent).toBeDefined();
    expect(completeEvent?.verdict).toBe('finding');
    expect(completeEvent?.inputTokens).toBe(175);
    expect(completeEvent?.callersSearched).toBe(false);
    expect(completeEvent?.callersTruncated).toBe(false);
  });

  it('verifier_run_complete event carries callersSearched: true when caller context provided', async () => {
    const { events, logger } = makeLogger();
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [makeRecordFindingCall()],
      inputTokens: 100,
    }]);
    await makeLoop(provider, { logger, callersSearched: true, callersTruncated: false }).run('node-1');
    const completeEvent = events.find((e) => e.type === 'verifier_run_complete');
    expect(completeEvent?.callersSearched).toBe(true);
    expect(completeEvent?.callersTruncated).toBe(false);
  });

  it('verifier_run_complete event carries callersTruncated: true when truncation reported', async () => {
    const { events, logger } = makeLogger();
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [makeRecordFindingCall()],
      inputTokens: 100,
    }]);
    await makeLoop(provider, { logger, callersSearched: true, callersTruncated: true }).run('node-1');
    const completeEvent = events.find((e) => e.type === 'verifier_run_complete');
    expect(completeEvent?.callersSearched).toBe(true);
    expect(completeEvent?.callersTruncated).toBe(true);
  });

  it('provider errors propagate; no verifier_run_complete event emitted', async () => {
    const { events, logger } = makeLogger();
    const provider = new FakeProvider([{
      text: '',
      toolCalls: [],
      inputTokens: 0,
      throwError: 'connection refused',
    }]);
    await expect(makeLoop(provider, { logger }).run('node-1')).rejects.toThrow('connection refused');
    expect(events.find((e) => e.type === 'verifier_run_complete')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Stream retry tests
// ---------------------------------------------------------------------------

describe('VerifierLoop — stream retry', () => {
  afterEach(() => vi.useRealTimers());

  it('retries — first retry succeeds, verdict returned normally', async () => {
    const { events, logger } = makeLogger();
    const provider = new FakeProvider([
      // First call: throw StreamInactivityError (transient)
      {
        text: '',
        toolCalls: [],
        inputTokens: 0,
        throwSpecificError: new StreamInactivityError('stream stalled: no event in 90000ms'),
      },
      // Second call (retry): success with a valid finding
      {
        text: '',
        toolCalls: [makeRecordFindingCall()],
        inputTokens: 180,
      },
    ]);
    vi.useFakeTimers();
    const promise = makeLoop(provider, { logger }).run('node-1');
    await vi.advanceTimersByTimeAsync(5000);
    const result = await promise;
    expect(result.verdict).toBe('finding');
    expect(result.inputTokens).toBe(180);
    const retryEvent = events.find((e) => e.type === 'verifier_stream_retry');
    expect(retryEvent).toBeDefined();
    expect(retryEvent?.hypothesisId).toBe('h_001');
    // One retry event (between attempt 1 and attempt 2).
    expect(events.filter((e) => e.type === 'verifier_stream_retry')).toHaveLength(1);
  });

  it('third attempt succeeds after two transient failures', async () => {
    const { events, logger } = makeLogger();
    const provider = new FakeProvider([
      { text: '', toolCalls: [], inputTokens: 0, throwSpecificError: new StreamInactivityError('first stall') },
      { text: '', toolCalls: [], inputTokens: 0, throwSpecificError: new StreamInactivityError('second stall') },
      { text: '', toolCalls: [makeRecordFindingCall()], inputTokens: 200 },
    ]);
    vi.useFakeTimers();
    const promise = makeLoop(provider, { logger }).run('node-1');
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(10000);
    const result = await promise;
    expect(result.verdict).toBe('finding');
    expect(result.inputTokens).toBe(200);
    // Two retry events: attempt 1 and attempt 2.
    const retryEvents = events.filter((e) => e.type === 'verifier_stream_retry');
    expect(retryEvents).toHaveLength(2);
    expect(retryEvents[0]!.attempt).toBe(1);
    expect(retryEvents[1]!.attempt).toBe(2);
  });

  it('surfaces the last error after all three attempts fail', async () => {
    const { events, logger } = makeLogger();
    const provider = new FakeProvider([
      { text: '', toolCalls: [], inputTokens: 0, throwSpecificError: new StreamInactivityError('first stall') },
      { text: '', toolCalls: [], inputTokens: 0, throwSpecificError: new StreamInactivityError('second stall') },
      { text: '', toolCalls: [], inputTokens: 0, throwSpecificError: new StreamInactivityError('third stall') },
    ]);
    vi.useFakeTimers();
    // Attach .rejects immediately to avoid unhandled-rejection warnings.
    const expectation = expect(
      makeLoop(provider, { logger }).run('node-1'),
    ).rejects.toThrow(StreamInactivityError);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(10000);
    await expectation;
    // Two retry events (one after attempt 1, one after attempt 2; attempt 3 throws directly).
    expect(events.filter((e) => e.type === 'verifier_stream_retry')).toHaveLength(2);
  });

  it('retryConfig: { maxAttempts: 1 } disables retries — transient error throws on first attempt', async () => {
    const { events, logger } = makeLogger();
    const provider = new FakeProvider([
      { text: '', toolCalls: [], inputTokens: 0, throwSpecificError: new StreamInactivityError('stream stalled') },
      // Second entry would succeed but should never be reached.
      { text: '', toolCalls: [makeRecordFindingCall()], inputTokens: 100 },
    ]);
    await expect(
      makeLoop(provider, { logger, retryConfig: { maxAttempts: 1 } }).run('node-1'),
    ).rejects.toThrow(StreamInactivityError);
    // No retry events — only one attempt was made.
    expect(events.filter((e) => e.type === 'verifier_stream_retry')).toHaveLength(0);
    expect(provider.callLog).toHaveLength(1);
  });
});
