import { describe, it, expect, vi, afterEach } from 'vitest';
import { ExecutorBridge } from './bridge.js';
import { PLACEHOLDER_EXECUTOR_PROMPT } from './prompts.js';
import type { Provider, ProviderStreamEvent } from '@loci/engine';
import type { ResolvedExecutorConfig } from '../config.js';
import type { ExecutorToolRouter } from '../tool-router/executor.js';
import type { LogEventInput } from '../logging/json-l-logger.js';

// ---------------------------------------------------------------------------
// FakeProvider — queues arrays of ProviderStreamEvent[] to be replayed in order
// ---------------------------------------------------------------------------

function makeProvider(turns: Array<ProviderStreamEvent[] | Error>): Provider {
  let callIndex = 0;
  return {
    streamCompletion: vi.fn(() => {
      const item = turns[callIndex] ?? [];
      callIndex++;
      if (item instanceof Error) {
        const err = item;
        return (async function* () { throw err; })();
      }
      return (async function* () {
        for (const event of item as ProviderStreamEvent[]) yield event;
      })();
    }),
  };
}

function makeLogger() {
  const events: LogEventInput[] = [];
  return {
    events,
    logger: { log: (e: LogEventInput) => { events.push(e); }, close: () => {} },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function textTurn(text: string, usage = { inputTokens: 100, outputTokens: 50 }): ProviderStreamEvent[] {
  return [
    { type: 'textDelta', delta: text },
    { type: 'usage', usage },
    { type: 'done' },
  ];
}

function toolTurn(
  calls: Array<{ id: string; name: string; input: unknown }>,
  preamble = '',
  usage = { inputTokens: 200, outputTokens: 100 },
): ProviderStreamEvent[] {
  const events: ProviderStreamEvent[] = [];
  if (preamble) events.push({ type: 'textDelta', delta: preamble });
  for (const c of calls) {
    events.push({ type: 'toolCall', toolCall: { id: c.id, name: c.name, input: c.input } });
  }
  events.push({ type: 'usage', usage });
  events.push({ type: 'done' });
  return events;
}

function makeRouter(dispatch?: (call: { id: string; name: string; input: unknown }) => Promise<{ toolUseId: string; content: string; isError: boolean }>): ExecutorToolRouter {
  return {
    toolNames: ['read_file'],
    dispatch: dispatch ?? vi.fn(async (call) => ({ toolUseId: call.id, content: 'ok', isError: false })),
  } as unknown as ExecutorToolRouter;
}

function makeConfig(overrides: Partial<ResolvedExecutorConfig> = {}): ResolvedExecutorConfig {
  return {
    model: 'claude-test',
    maxTokens: 50_000,
    maxToolCalls: 15,
    systemPrompt: undefined,
    ...overrides,
  };
}

function makeBridge(
  turns: Array<ProviderStreamEvent[] | Error>,
  configOverrides: Partial<ResolvedExecutorConfig> = {},
  router?: ExecutorToolRouter,
  logger?: ReturnType<typeof makeLogger>['logger'],
) {
  const provider = makeProvider(turns);
  const r = router ?? makeRouter();
  const bridge = new ExecutorBridge({ provider, router: r, config: makeConfig(configOverrides), logger });
  return { bridge, provider };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ExecutorBridge', () => {
  it('returns summary and token counts when model responds without tool calls', async () => {
    const { bridge } = makeBridge([textTurn('All good.')]);
    const result = await bridge.run({ task: 'Check auth', parentNodeId: 'node-1' });
    expect(result.summary).toBe('All good.');
    expect(result.inputTokens).toBe(100);
    expect(result.outputTokens).toBe(50);
    expect(result.toolCallCount).toBe(0);
    expect(result.budgetExceeded).toBe(false);
  });

  it('dispatches tool calls and continues loop until text-only response', async () => {
    const dispatchMock = vi.fn(async (call: { id: string }) => ({
      toolUseId: call.id,
      content: 'file contents',
      isError: false,
    }));
    const router = makeRouter(dispatchMock);
    const { bridge } = makeBridge(
      [
        toolTurn([{ id: 'tc-1', name: 'read_file', input: { path: 'auth.ts' } }]),
        textTurn('Found SQL injection in auth.ts.'),
      ],
      {},
      router,
    );
    const result = await bridge.run({ task: 'Audit auth', parentNodeId: 'node-2' });
    expect(dispatchMock).toHaveBeenCalledOnce();
    expect(result.toolCallCount).toBe(1);
    expect(result.summary).toBe('Found SQL injection in auth.ts.');
    expect(result.budgetExceeded).toBe(false);
  });

  it('accumulates token counts across multiple turns', async () => {
    const { bridge } = makeBridge([
      toolTurn([{ id: 'tc-1', name: 'read_file', input: {} }], '', { inputTokens: 300, outputTokens: 100 }),
      textTurn('Done.', { inputTokens: 400, outputTokens: 50 }),
    ]);
    const result = await bridge.run({ task: 'task', parentNodeId: 'n' });
    expect(result.inputTokens).toBe(700);
    expect(result.outputTokens).toBe(150);
  });

  it('stops with budgetExceeded when token cap is exceeded', async () => {
    const { bridge } = makeBridge(
      [textTurn('summary', { inputTokens: 30_000, outputTokens: 25_000 })],
      { maxTokens: 50_000 },
    );
    const result = await bridge.run({ task: 'task', parentNodeId: 'n' });
    expect(result.budgetExceeded).toBe(true);
    expect(result.summary).toBe('summary');
  });

  it('stops with budgetExceeded when tool call cap is reached', async () => {
    const dispatchMock = vi.fn(async (call: { id: string }) => ({
      toolUseId: call.id,
      content: 'ok',
      isError: false,
    }));
    const router = makeRouter(dispatchMock);
    const { bridge } = makeBridge(
      [
        // Turn 1: 2 calls (total = 2, cap = 2, so next batch exceeds)
        toolTurn([
          { id: 'tc-1', name: 'read_file', input: {} },
          { id: 'tc-2', name: 'read_file', input: {} },
        ]),
        // Turn 2: 1 call that would push over cap
        toolTurn([{ id: 'tc-3', name: 'read_file', input: {} }]),
      ],
      { maxToolCalls: 2 },
      router,
    );
    const result = await bridge.run({ task: 'task', parentNodeId: 'n' });
    expect(result.budgetExceeded).toBe(true);
    expect(result.toolCallCount).toBe(2);
    expect(dispatchMock).toHaveBeenCalledTimes(2);
  });

  it('uses PLACEHOLDER_EXECUTOR_PROMPT when no systemPrompt override is given', async () => {
    const { bridge, provider } = makeBridge([textTurn('done')]);
    await bridge.run({ task: 'task', parentNodeId: 'n' });
    const req = (provider.streamCompletion as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(req.systemPrompt).toBe(PLACEHOLDER_EXECUTOR_PROMPT);
  });

  it('uses custom systemPrompt when provided in config', async () => {
    const { bridge, provider } = makeBridge([textTurn('done')], { systemPrompt: 'custom prompt' });
    await bridge.run({ task: 'task', parentNodeId: 'n' });
    const req = (provider.streamCompletion as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(req.systemPrompt).toBe('custom prompt');
  });

  it('passes EXECUTOR_TOOLS (full schemas) to each streamCompletion call', async () => {
    const { bridge, provider } = makeBridge(
      [toolTurn([{ id: 'tc-1', name: 'read_file', input: {} }]), textTurn('done')],
    );
    await bridge.run({ task: 'task', parentNodeId: 'n' });
    const firstReq = (provider.streamCompletion as ReturnType<typeof vi.fn>).mock.calls[0][0];
    // All tools must have real names and non-empty descriptions (not empty-schema stubs)
    expect(firstReq.tools.length).toBeGreaterThan(0);
    for (const t of firstReq.tools as Array<{ name: string; description: string }>) {
      expect(t.name.length).toBeGreaterThan(0);
      expect(t.description.length).toBeGreaterThan(0);
    }
  });

  it('returns empty summary and zero counts for an immediate done event', async () => {
    const { bridge } = makeBridge([[{ type: 'done' }]]);
    const result = await bridge.run({ task: 'task', parentNodeId: 'n' });
    expect(result.summary).toBe('');
    expect(result.toolCallCount).toBe(0);
    expect(result.budgetExceeded).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Stream retry tests
// ---------------------------------------------------------------------------

describe('ExecutorBridge — stream retry', () => {
  afterEach(() => vi.useRealTimers());

  it('retries — first retry succeeds, session completes normally', async () => {
    const { events, logger } = makeLogger();
    const { bridge } = makeBridge(
      [new Error('stream stalled'), textTurn('done after retry')],
      {},
      undefined,
      logger,
    );
    vi.useFakeTimers();
    const promise = bridge.run({ task: 'task', parentNodeId: 'n' });
    await vi.advanceTimersByTimeAsync(5000);
    const result = await promise;
    expect(result.summary).toBe('done after retry');
    expect(result.budgetExceeded).toBe(false);
    const retryEvent = events.find((e) => e.type === 'executor_stream_retry');
    expect(retryEvent).toBeDefined();
    expect(retryEvent?.error).toMatch(/stalled/i);
    // Exactly one retry event (attempt 1 → attempt 2 succeeded).
    expect(events.filter((e) => e.type === 'executor_stream_retry')).toHaveLength(1);
  });

  it('surfaces the last error after all three attempts fail', async () => {
    const { events, logger } = makeLogger();
    const { bridge } = makeBridge(
      [
        new Error('stream stalled'),
        new Error('stream stalled again'),
        new Error('stream stalled again'),
      ],
      {},
      undefined,
      logger,
    );
    vi.useFakeTimers();
    // Attach .rejects before advancing timers to avoid unhandled-rejection warnings.
    const expectation = expect(
      bridge.run({ task: 'task', parentNodeId: 'n' }),
    ).rejects.toThrow('stream stalled again');
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(10000);
    await expectation;
    // Two retry events: one after attempt 1, one after attempt 2.
    expect(events.filter((e) => e.type === 'executor_stream_retry')).toHaveLength(2);
  });

  it('third attempt succeeds after two transient failures', async () => {
    const { events, logger } = makeLogger();
    const { bridge } = makeBridge(
      [new Error('stream stalled'), new Error('stream stalled'), textTurn('done on third attempt')],
      {},
      undefined,
      logger,
    );
    vi.useFakeTimers();
    const promise = bridge.run({ task: 'task', parentNodeId: 'n' });
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(10000);
    const result = await promise;
    expect(result.summary).toBe('done on third attempt');
    expect(result.budgetExceeded).toBe(false);
    const retryEvents = events.filter((e) => e.type === 'executor_stream_retry');
    expect(retryEvents).toHaveLength(2);
    expect(retryEvents[0]!.attempt).toBe(1);
    expect(retryEvents[1]!.attempt).toBe(2);
  });

  it('does not retry on non-transient errors', async () => {
    const { events, logger } = makeLogger();
    const { bridge } = makeBridge(
      [new Error('internal server error — definitely not transient')],
      {},
      undefined,
      logger,
    );
    await expect(bridge.run({ task: 'task', parentNodeId: 'n' })).rejects.toThrow(
      'internal server error — definitely not transient',
    );
    expect(events.filter((e) => e.type === 'executor_stream_retry')).toHaveLength(0);
  });

  it('retryConfig: { maxAttempts: 1 } disables retries — transient error throws on first attempt', async () => {
    const { events, logger } = makeLogger();
    const provider = makeProvider([new Error('stream stalled'), textTurn('should never reach')]);
    const bridge = new ExecutorBridge({
      provider,
      router: makeRouter(),
      config: makeConfig(),
      logger,
      retryConfig: { maxAttempts: 1 },
    });
    await expect(bridge.run({ task: 'task', parentNodeId: 'n' })).rejects.toThrow('stream stalled');
    // No retry events — only one attempt was made.
    expect(events.filter((e) => e.type === 'executor_stream_retry')).toHaveLength(0);
    expect((provider.streamCompletion as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Error-event tests (stream yields { type: 'error' } instead of throwing)
// ---------------------------------------------------------------------------

/** Helper: a stream that yields an error event (simulates a 499 / API error). */
function errorEventTurn(message: string, recoverable = false): ProviderStreamEvent[] {
  return [{ type: 'error', message, recoverable }];
}

describe('ExecutorBridge — error events in stream', () => {
  afterEach(() => vi.useRealTimers());

  it('converts an error event to a thrown error that triggers the retry path', async () => {
    const { events, logger } = makeLogger();
    const { bridge } = makeBridge(
      [errorEventTurn('Client disconnected', false), textTurn('done after retry')],
      {},
      undefined,
      logger,
    );
    vi.useFakeTimers();
    const promise = bridge.run({ task: 'task', parentNodeId: 'n' });
    await vi.advanceTimersByTimeAsync(5000);
    const result = await promise;
    // Retry succeeded — session completes normally.
    expect(result.summary).toBe('done after retry');
    expect(result.budgetExceeded).toBe(false);
    // Exactly one retry was logged (attempt 1 → attempt 2 succeeded).
    const retryEvents = events.filter((e) => e.type === 'executor_stream_retry');
    expect(retryEvents).toHaveLength(1);
    // The retry error message includes "stream error" so isTransientStreamError matched.
    expect(retryEvents[0]?.error).toMatch(/stream error/i);
  });

  it('throws before collecting valid events when an error event arrives mid-stream', async () => {
    const { events, logger } = makeLogger();
    // First call: valid events, then error. Second call (retry): success.
    const firstCall: ProviderStreamEvent[] = [
      { type: 'textDelta', delta: 'partial text' },
      { type: 'error', message: 'stream terminated', recoverable: false },
      { type: 'textDelta', delta: 'never reached' },
    ];
    const { bridge } = makeBridge(
      [firstCall, textTurn('clean result')],
      {},
      undefined,
      logger,
    );
    vi.useFakeTimers();
    const promise = bridge.run({ task: 'task', parentNodeId: 'n' });
    await vi.advanceTimersByTimeAsync(5000);
    const result = await promise;
    // The error threw before the partial events could be committed — the final
    // result comes entirely from the retry call.
    expect(result.summary).toBe('clean result');
    // Retry was fired once.
    expect(events.filter((e) => e.type === 'executor_stream_retry')).toHaveLength(1);
  });

  it('completes normally when retry succeeds after an error event', async () => {
    const { events, logger } = makeLogger();
    const dispatchMock = vi.fn(async (call: { id: string }) => ({
      toolUseId: call.id,
      content: 'read result',
      isError: false,
    }));
    const router = makeRouter(dispatchMock);
    const { bridge } = makeBridge(
      [
        errorEventTurn('Provider stream error: 499', false),
        toolTurn([{ id: 'tc-1', name: 'read_file', input: { path: 'x.ts' } }]),
        textTurn('summary after full session'),
      ],
      {},
      router,
      logger,
    );
    vi.useFakeTimers();
    const promise = bridge.run({ task: 'task', parentNodeId: 'n' });
    await vi.advanceTimersByTimeAsync(5000);
    const result = await promise;
    expect(result.summary).toBe('summary after full session');
    expect(result.toolCallCount).toBe(1);
    expect(dispatchMock).toHaveBeenCalledOnce();
    // Exactly one executor_stream_retry logged.
    expect(events.filter((e) => e.type === 'executor_stream_retry')).toHaveLength(1);
  });
});
