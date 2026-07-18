import { describe, it, expect, vi, beforeEach } from 'vitest';
import { OpenAIProvider } from './openai.js';
import type { ProviderStreamEvent } from './types.js';

const { mockCreate } = vi.hoisted(() => {
  return { mockCreate: vi.fn() };
});

vi.mock('openai', () => {
  class MockAPIError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  }

  const MockOpenAI = vi.fn().mockImplementation(() => ({
    chat: { completions: { create: mockCreate } },
  }));
  (MockOpenAI as unknown as Record<string, unknown>).APIError = MockAPIError;

  return { default: MockOpenAI };
});

async function* makeStream<T>(chunks: T[]): AsyncGenerator<T> {
  for (const chunk of chunks) {
    yield chunk;
  }
}

async function collectEvents(
  provider: OpenAIProvider,
  params: Parameters<OpenAIProvider['streamCompletion']>[0],
): Promise<ProviderStreamEvent[]> {
  const events: ProviderStreamEvent[] = [];
  for await (const event of provider.streamCompletion(params)) {
    events.push(event);
  }
  return events;
}

describe('OpenAIProvider', () => {
  beforeEach(() => {
    mockCreate.mockReset();
  });

  it('constructor throws when apiKey is empty', () => {
    expect(() => new OpenAIProvider('')).toThrow(
      'OpenAIProvider: apiKey must be a non-empty string',
    );
  });

  it('yields textDelta events for content delta chunks', async () => {
    mockCreate.mockResolvedValue(
      makeStream([
        { choices: [{ delta: { content: 'Hello' }, finish_reason: null, index: 0 }], usage: null },
        { choices: [{ delta: { content: ' world' }, finish_reason: null, index: 0 }], usage: null },
        { choices: [], usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 } },
      ]),
    );

    const provider = new OpenAIProvider('sk-test');
    const events = await collectEvents(provider, {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'Hi' }],
    });

    const deltas = events.filter((e) => e.type === 'textDelta');
    expect(deltas).toEqual([
      { type: 'textDelta', delta: 'Hello' },
      { type: 'textDelta', delta: ' world' },
    ]);
  });

  it('yields usage event from the final chunk', async () => {
    mockCreate.mockResolvedValue(
      makeStream([
        { choices: [{ delta: { content: 'answer' }, finish_reason: null, index: 0 }], usage: null },
        {
          choices: [],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        },
      ]),
    );

    const provider = new OpenAIProvider('sk-test');
    const events = await collectEvents(provider, {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'question' }],
    });

    const usageEvent = events.find((e) => e.type === 'usage');
    expect(usageEvent).toEqual({
      type: 'usage',
      usage: { inputTokens: 20, outputTokens: 10 },
    });
  });

  it('prepends system message when systemPrompt is provided', async () => {
    mockCreate.mockResolvedValue(makeStream([]));

    const provider = new OpenAIProvider('sk-test');
    await collectEvents(provider, {
      model: 'gpt-4o',
      systemPrompt: 'be concise',
      messages: [{ role: 'user', content: 'hello' }],
    });

    const callArgs = mockCreate.mock.calls[0]![0] as { messages: Array<{ role: string; content: string }> };
    expect(callArgs.messages[0]).toEqual({ role: 'system', content: 'be concise' });
    expect(callArgs.messages[1]).toEqual({ role: 'user', content: 'hello' });
  });

  it('passes stream_options with include_usage: true', async () => {
    mockCreate.mockResolvedValue(makeStream([]));

    const provider = new OpenAIProvider('sk-test');
    await collectEvents(provider, {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
    });

    const callArgs = mockCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect(callArgs.stream_options).toEqual({ include_usage: true });
  });

  it('passes max_completion_tokens: 4096 by default and respects explicit maxTokens', async () => {
    mockCreate.mockResolvedValue(makeStream([]));

    const provider = new OpenAIProvider('sk-test');

    // Default
    await collectEvents(provider, { model: 'gpt-4o', messages: [{ role: 'user', content: 'a' }] });
    const defaultArgs = mockCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect(defaultArgs.max_completion_tokens).toBe(4096);
    expect(defaultArgs).not.toHaveProperty('max_tokens');

    mockCreate.mockReset();
    mockCreate.mockResolvedValue(makeStream([]));

    // Explicit override
    await collectEvents(provider, {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'a' }],
      maxTokens: 1024,
    });
    const overrideArgs = mockCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect(overrideArgs.max_completion_tokens).toBe(1024);
    expect(overrideArgs).not.toHaveProperty('max_tokens');
  });

  it('yields non-recoverable error event for 4xx errors', async () => {
    const { default: OpenAI } = await import('openai');
    mockCreate.mockRejectedValue(
      new (OpenAI as unknown as { APIError: new (s: number, m: string) => Error }).APIError(
        401,
        'Unauthorized',
      ),
    );

    const provider = new OpenAIProvider('sk-test');
    const events = await collectEvents(provider, {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(events).toEqual([{ type: 'error', message: 'Unauthorized', recoverable: false }]);
  });

  it('yields recoverable error event for 429 rate-limit errors', async () => {
    const { default: OpenAI } = await import('openai');
    mockCreate.mockRejectedValue(
      new (OpenAI as unknown as { APIError: new (s: number, m: string) => Error }).APIError(
        429,
        'Too many requests',
      ),
    );

    const provider = new OpenAIProvider('sk-test');
    const events = await collectEvents(provider, {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(events).toEqual([{ type: 'error', message: 'Too many requests', recoverable: true }]);
  });

  it('yields recoverable error event for 5xx server errors', async () => {
    const { default: OpenAI } = await import('openai');
    mockCreate.mockRejectedValue(
      new (OpenAI as unknown as { APIError: new (s: number, m: string) => Error }).APIError(
        500,
        'Internal server error',
      ),
    );

    const provider = new OpenAIProvider('sk-test');
    const events = await collectEvents(provider, {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(events).toEqual([
      { type: 'error', message: 'Internal server error', recoverable: true },
    ]);
  });

  it('truncates error messages longer than 500 characters', async () => {
    const longMessage = 'y'.repeat(600);
    mockCreate.mockRejectedValue(new Error(longMessage));

    const provider = new OpenAIProvider('sk-test');
    const events = await collectEvents(provider, {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe('error');
    const errorEvent = events[0] as Extract<ProviderStreamEvent, { type: 'error' }>;
    expect(errorEvent.message).toHaveLength(503);
    expect(errorEvent.message.endsWith('...')).toBe(true);
  });
});
