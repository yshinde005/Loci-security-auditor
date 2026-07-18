import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AnthropicProvider, StreamInactivityError } from './anthropic.js';
import type { ProviderStreamEvent } from './types.js';

// vi.hoisted() ensures these variables are available inside vi.mock() factories,
// which are hoisted above imports by vitest's module transform.
const { mockCreate } = vi.hoisted(() => {
  return { mockCreate: vi.fn() };
});

vi.mock('@anthropic-ai/sdk', () => {
  class MockAPIError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  }

  const MockAnthropic = vi.fn().mockImplementation(() => ({
    messages: { create: mockCreate },
  }));
  // APIError lives as a static property on the Anthropic class (namespace augmentation).
  (MockAnthropic as unknown as Record<string, unknown>).APIError = MockAPIError;

  return { default: MockAnthropic };
});

async function* makeStream<T>(events: T[]): AsyncGenerator<T> {
  for (const event of events) {
    yield event;
  }
}

async function collectEvents(
  provider: AnthropicProvider,
  params: Parameters<AnthropicProvider['streamCompletion']>[0],
): Promise<ProviderStreamEvent[]> {
  const events: ProviderStreamEvent[] = [];
  for await (const event of provider.streamCompletion(params)) {
    events.push(event);
  }
  return events;
}

describe('AnthropicProvider', () => {
  beforeEach(() => {
    mockCreate.mockReset();
  });

  it('constructor throws when apiKey is empty', () => {
    expect(() => new AnthropicProvider('')).toThrow(
      'AnthropicProvider: apiKey must be a non-empty string',
    );
  });

  it('yields textDelta events for content_block_delta text_delta events', async () => {
    mockCreate.mockResolvedValue(
      makeStream([
        { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' world' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
      ]),
    );

    const provider = new AnthropicProvider('sk-test');
    const events = await collectEvents(provider, {
      model: 'claude-opus-4-5',
      messages: [{ role: 'user', content: 'Hi' }],
    });

    const deltas = events.filter((e) => e.type === 'textDelta');
    expect(deltas).toEqual([
      { type: 'textDelta', delta: 'Hello' },
      { type: 'textDelta', delta: ' world' },
    ]);
  });

  it('yields a single usage event combining inputTokens from message_start and outputTokens from message_delta', async () => {
    mockCreate.mockResolvedValue(
      makeStream([
        { type: 'message_start', message: { usage: { input_tokens: 42, output_tokens: 0 } } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'answer' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 17 } },
      ]),
    );

    const provider = new AnthropicProvider('sk-test');
    const events = await collectEvents(provider, {
      model: 'claude-opus-4-5',
      messages: [{ role: 'user', content: 'question' }],
    });

    const usageEvent = events.find((e) => e.type === 'usage');
    expect(usageEvent).toEqual({
      type: 'usage',
      usage: { inputTokens: 42, outputTokens: 17 },
    });
  });

  it('passes systemPrompt as the top-level system field, not in the messages array', async () => {
    mockCreate.mockResolvedValue(makeStream([]));

    const provider = new AnthropicProvider('sk-test');
    await collectEvents(provider, {
      model: 'claude-opus-4-5',
      systemPrompt: 'be concise',
      messages: [{ role: 'user', content: 'hello' }],
    });

    const callArgs = mockCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect(callArgs.system).toBe('be concise');
    expect((callArgs.messages as unknown[]).every((m) => (m as { role: string }).role !== 'system')).toBe(true);
  });

  it('uses maxTokens 4096 by default when not specified', async () => {
    mockCreate.mockResolvedValue(makeStream([]));

    const provider = new AnthropicProvider('sk-test');
    await collectEvents(provider, {
      model: 'claude-opus-4-5',
      messages: [{ role: 'user', content: 'hi' }],
    });

    const callArgs = mockCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect(callArgs.max_tokens).toBe(4096);
  });

  it('yields non-recoverable error event for 4xx errors', async () => {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    mockCreate.mockRejectedValue(
      new (Anthropic as unknown as { APIError: new (s: number, m: string) => Error }).APIError(
        400,
        'Bad request',
      ),
    );

    const provider = new AnthropicProvider('sk-test');
    const events = await collectEvents(provider, {
      model: 'claude-opus-4-5',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(events).toEqual([{ type: 'error', message: 'Bad request', recoverable: false }]);
  });

  it('yields recoverable error event for 429 rate-limit errors', async () => {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    mockCreate.mockRejectedValue(
      new (Anthropic as unknown as { APIError: new (s: number, m: string) => Error }).APIError(
        429,
        'Rate limited',
      ),
    );

    const provider = new AnthropicProvider('sk-test');
    const events = await collectEvents(provider, {
      model: 'claude-opus-4-5',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(events).toEqual([{ type: 'error', message: 'Rate limited', recoverable: true }]);
  });

  it('yields recoverable error event for 5xx server errors', async () => {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    mockCreate.mockRejectedValue(
      new (Anthropic as unknown as { APIError: new (s: number, m: string) => Error }).APIError(
        503,
        'Service unavailable',
      ),
    );

    const provider = new AnthropicProvider('sk-test');
    const events = await collectEvents(provider, {
      model: 'claude-opus-4-5',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(events).toEqual([
      { type: 'error', message: 'Service unavailable', recoverable: true },
    ]);
  });

  it('truncates error messages longer than 500 characters', async () => {
    const longMessage = 'x'.repeat(600);
    mockCreate.mockRejectedValue(new Error(longMessage));

    const provider = new AnthropicProvider('sk-test');
    const events = await collectEvents(provider, {
      model: 'claude-opus-4-5',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe('error');
    const errorEvent = events[0] as Extract<ProviderStreamEvent, { type: 'error' }>;
    expect(errorEvent.message).toHaveLength(503); // 500 chars + '...'
    expect(errorEvent.message.endsWith('...')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Inactivity timeout tests
// ---------------------------------------------------------------------------

describe('AnthropicProvider — stream inactivity timeout', () => {
  beforeEach(() => {
    mockCreate.mockReset();
  });

  it('throws StreamInactivityError when stream stalls between events', async () => {
    // Stream emits one event then hangs forever.
    async function* hangingStream() {
      yield { type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 0 } } };
      await new Promise<void>(() => {}); // never resolves
    }
    mockCreate.mockResolvedValue(hangingStream());

    const provider = new AnthropicProvider('sk-test', { streamInactivityTimeoutMs: 50 });
    const iter = provider.streamCompletion({
      model: 'claude-opus-4-5',
      messages: [{ role: 'user', content: 'hi' }],
    });

    await expect(async () => {
      for await (const _ of iter) {
        // drain
      }
    }).rejects.toThrow(StreamInactivityError);
  }, 500);

  it('completes normally when stream is slow but progressive (each gap < timeout)', async () => {
    // Emits an event every 20ms for 4 events; timeout is 80ms per event.
    async function* slowStream() {
      const events = [
        { type: 'message_start', message: { usage: { input_tokens: 3, output_tokens: 0 } } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'a' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'b' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      ];
      for (const event of events) {
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        yield event;
      }
    }
    mockCreate.mockResolvedValue(slowStream());

    const provider = new AnthropicProvider('sk-test', { streamInactivityTimeoutMs: 80 });
    const events = await collectEvents(provider, {
      model: 'claude-opus-4-5',
      messages: [{ role: 'user', content: 'hi' }],
    });

    // Should complete without throwing — done event is last.
    expect(events.at(-1)?.type).toBe('done');
    const textDeltas = events.filter((e) => e.type === 'textDelta');
    expect(textDeltas).toHaveLength(2);
  }, 2000);

  it('passes AbortSignal to messages.create so the SDK can cancel the HTTP request', async () => {
    mockCreate.mockResolvedValue(makeStream([]));

    const provider = new AnthropicProvider('sk-test');
    await collectEvents(provider, {
      model: 'claude-opus-4-5',
      messages: [{ role: 'user', content: 'hi' }],
    });

    // The second argument to messages.create should contain a signal.
    const callOptions = mockCreate.mock.calls[0]?.[1] as Record<string, unknown> | undefined;
    expect(callOptions).toBeDefined();
    expect(callOptions?.signal).toBeInstanceOf(AbortSignal);
  });

  it('aborts the controller when the inactivity timeout fires', async () => {
    let capturedSignal: AbortSignal | undefined;

    async function* hangingStream() {
      yield { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 0 } } };
      await new Promise<void>(() => {});
    }
    mockCreate.mockImplementation((_body: unknown, opts: { signal?: AbortSignal }) => {
      capturedSignal = opts?.signal;
      return Promise.resolve(hangingStream());
    });

    const provider = new AnthropicProvider('sk-test', { streamInactivityTimeoutMs: 50 });
    const iter = provider.streamCompletion({
      model: 'claude-opus-4-5',
      messages: [{ role: 'user', content: 'hi' }],
    });

    await expect(async () => {
      for await (const _ of iter) {
        // drain
      }
    }).rejects.toThrow(StreamInactivityError);

    expect(capturedSignal?.aborted).toBe(true);
  }, 500);
});

// ---------------------------------------------------------------------------
// Tool-use tests
// ---------------------------------------------------------------------------

describe('AnthropicProvider — tool-use', () => {
  beforeEach(() => {
    mockCreate.mockReset();
  });

  it('passes the tools array to the SDK call when tools are provided', async () => {
    mockCreate.mockResolvedValue(makeStream([{ type: 'message_stop' }]));

    const provider = new AnthropicProvider('sk-test');
    const tools = [
      {
        name: 'branch',
        description: 'Branch',
        input_schema: { type: 'object' as const, properties: {}, required: [] },
      },
    ];
    await collectEvents(provider, {
      model: 'claude-opus-4-5',
      messages: [{ role: 'user', content: 'hi' }],
      tools,
    });

    const callArgs = mockCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect(callArgs.tools).toEqual(tools);
  });

  it('does not include tools key in SDK call when no tools provided', async () => {
    mockCreate.mockResolvedValue(makeStream([]));

    const provider = new AnthropicProvider('sk-test');
    await collectEvents(provider, {
      model: 'claude-opus-4-5',
      messages: [{ role: 'user', content: 'hi' }],
    });

    const callArgs = mockCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect(callArgs).not.toHaveProperty('tools');
  });

  it('yields no toolCall events when model emits text only (tools provided)', async () => {
    mockCreate.mockResolvedValue(
      makeStream([
        { type: 'message_start', message: { usage: { input_tokens: 5, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
      ]),
    );

    const provider = new AnthropicProvider('sk-test');
    const events = await collectEvents(provider, {
      model: 'claude-opus-4-5',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        {
          name: 'branch',
          description: 'Branch',
          input_schema: { type: 'object' as const, properties: {} },
        },
      ],
    });

    const toolCallEvents = events.filter((e) => e.type === 'toolCall');
    expect(toolCallEvents).toHaveLength(0);
    const textEvents = events.filter((e) => e.type === 'textDelta');
    expect(textEvents).toHaveLength(1);
  });

  it('yields a single toolCall event with correct id, name, and input', async () => {
    mockCreate.mockResolvedValue(
      makeStream([
        { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_01', name: 'branch', input: {} },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"from_node_id":"n1","hypothesis":' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '"check auth flow"}' },
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 8 } },
      ]),
    );

    const provider = new AnthropicProvider('sk-test');
    const events = await collectEvents(provider, {
      model: 'claude-opus-4-5',
      messages: [{ role: 'user', content: 'go' }],
      tools: [
        {
          name: 'branch',
          description: 'Branch',
          input_schema: { type: 'object' as const, properties: {} },
        },
      ],
    });

    const toolCallEvents = events.filter(
      (e): e is Extract<ProviderStreamEvent, { type: 'toolCall' }> => e.type === 'toolCall',
    );
    expect(toolCallEvents).toHaveLength(1);
    expect(toolCallEvents[0]!.toolCall).toEqual({
      id: 'toolu_01',
      name: 'branch',
      input: { from_node_id: 'n1', hypothesis: 'check auth flow' },
    });
  });

  it('yields multiple toolCall events when model emits multiple tool calls', async () => {
    mockCreate.mockResolvedValue(
      makeStream([
        { type: 'message_start', message: { usage: { input_tokens: 15, output_tokens: 0 } } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_01', name: 'branch', input: {} },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"from_node_id":"n1","hypothesis":"first"}' },
        },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'toolu_02', name: 'anchor', input: {} },
        },
        {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"node_id":"n2"}' },
        },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } },
      ]),
    );

    const provider = new AnthropicProvider('sk-test');
    const events = await collectEvents(provider, {
      model: 'claude-opus-4-5',
      messages: [{ role: 'user', content: 'go' }],
      tools: [
        {
          name: 'branch',
          description: 'Branch',
          input_schema: { type: 'object' as const, properties: {} },
        },
        {
          name: 'anchor',
          description: 'Anchor',
          input_schema: { type: 'object' as const, properties: {} },
        },
      ],
    });

    const toolCallEvents = events.filter(
      (e): e is Extract<ProviderStreamEvent, { type: 'toolCall' }> => e.type === 'toolCall',
    );
    expect(toolCallEvents).toHaveLength(2);
    expect(toolCallEvents[0]!.toolCall.id).toBe('toolu_01');
    expect(toolCallEvents[0]!.toolCall.name).toBe('branch');
    expect(toolCallEvents[1]!.toolCall.id).toBe('toolu_02');
    expect(toolCallEvents[1]!.toolCall.name).toBe('anchor');
  });

  it('yields both textDelta and toolCall events when model emits text + tool call', async () => {
    mockCreate.mockResolvedValue(
      makeStream([
        { type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Let me branch.' },
        },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'toolu_03', name: 'branch', input: {} },
        },
        {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"from_node_id":"n3","hypothesis":"test"}' },
        },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 10 } },
      ]),
    );

    const provider = new AnthropicProvider('sk-test');
    const events = await collectEvents(provider, {
      model: 'claude-opus-4-5',
      messages: [{ role: 'user', content: 'go' }],
      tools: [
        {
          name: 'branch',
          description: 'Branch',
          input_schema: { type: 'object' as const, properties: {} },
        },
      ],
    });

    const textEvents = events.filter((e) => e.type === 'textDelta');
    const toolCallEvents = events.filter((e) => e.type === 'toolCall');
    expect(textEvents).toHaveLength(1);
    expect(toolCallEvents).toHaveLength(1);
  });

  it('emits toolCallParseError (not throw) when model emits malformed JSON input', async () => {
    mockCreate.mockResolvedValue(
      makeStream([
        { type: 'message_start', message: { usage: { input_tokens: 8, output_tokens: 0 } } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_bad', name: 'branch', input: {} },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{not valid json' },
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
      ]),
    );

    const provider = new AnthropicProvider('sk-test');
    const events = await collectEvents(provider, {
      model: 'claude-opus-4-5',
      messages: [{ role: 'user', content: 'go' }],
      tools: [
        {
          name: 'branch',
          description: 'Branch',
          input_schema: { type: 'object' as const, properties: {} },
        },
      ],
    });

    // Stream should complete with a done event — no thrown exception.
    expect(events.at(-1)?.type).toBe('done');

    // A toolCallParseError event is present, not a toolCall event.
    const parseErrors = events.filter(
      (e): e is Extract<ProviderStreamEvent, { type: 'toolCallParseError' }> =>
        e.type === 'toolCallParseError',
    );
    expect(parseErrors).toHaveLength(1);
    expect(parseErrors[0]!.id).toBe('toolu_bad');
    expect(parseErrors[0]!.name).toBe('branch');
    expect(parseErrors[0]!.rawJson).toBe('{not valid json');
    expect(parseErrors[0]!.message).toBeTruthy();

    // No valid toolCall event.
    expect(events.filter((e) => e.type === 'toolCall')).toHaveLength(0);
  });
});
