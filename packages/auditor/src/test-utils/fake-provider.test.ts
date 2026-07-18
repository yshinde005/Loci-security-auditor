import { describe, it, expect } from 'vitest';
import { FakeProvider } from './fake-provider.js';

describe('FakeProvider', () => {
  it('returns enqueued text response as stream events', async () => {
    const provider = new FakeProvider([
      { text: 'Hello world', toolCalls: [], inputTokens: 50 },
    ]);

    const events = [];
    for await (const event of provider.streamCompletion({
      model: 'test',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      events.push(event);
    }

    expect(events).toEqual([
      { type: 'textDelta', delta: 'Hello world' },
      { type: 'usage', usage: { inputTokens: 50, outputTokens: 0 } },
      { type: 'done' },
    ]);
  });

  it('emits toolCall events for each tool call', async () => {
    const call = { id: 'tc-1', name: 'branch', input: { from_node_id: 'n1', hypothesis: 'test' } };
    const provider = new FakeProvider([
      { text: '', toolCalls: [call], inputTokens: 100 },
    ]);

    const events = [];
    for await (const event of provider.streamCompletion({
      model: 'test',
      messages: [{ role: 'user', content: 'go' }],
    })) {
      events.push(event);
    }

    expect(events[0]).toEqual({ type: 'toolCall', toolCall: call });
    expect(events[1]).toEqual({ type: 'usage', usage: { inputTokens: 100, outputTokens: 0 } });
    expect(events[2]).toEqual({ type: 'done' });
    // No textDelta when text is empty
    expect(events.some((e) => e.type === 'textDelta')).toBe(false);
  });

  it('omits textDelta when text is empty', async () => {
    const provider = new FakeProvider([
      { text: '', toolCalls: [], inputTokens: 10 },
    ]);
    const events = [];
    for await (const event of provider.streamCompletion({ model: 'x', messages: [] })) {
      events.push(event);
    }
    expect(events.every((e) => e.type !== 'textDelta')).toBe(true);
  });

  it('throws when queue is exhausted', async () => {
    const provider = new FakeProvider([]);
    await expect(async () => {
      for await (const _ of provider.streamCompletion({ model: 'x', messages: [] })) {
        // consume
      }
    }).rejects.toThrow('FakeProvider queue exhausted');
  });

  it('records calls in callLog', async () => {
    const provider = new FakeProvider([
      { text: 'ok', toolCalls: [], inputTokens: 5 },
      { text: 'ok2', toolCalls: [], inputTokens: 5 },
    ]);

    const msgs1 = [{ role: 'user' as const, content: 'first' }];
    const msgs2 = [{ role: 'user' as const, content: 'second' }];

    for await (const _ of provider.streamCompletion({ model: 'a', messages: msgs1, systemPrompt: 'sys' })) {}
    for await (const _ of provider.streamCompletion({ model: 'b', messages: msgs2 })) {}

    expect(provider.callLog).toHaveLength(2);
    expect(provider.callLog[0]!.messages).toEqual(msgs1);
    expect(provider.callLog[0]!.systemPrompt).toBe('sys');
    expect(provider.callLog[1]!.messages).toEqual(msgs2);
    expect(provider.callLog[1]!.systemPrompt).toBeUndefined();
  });

  it('enqueue adds to the queue after construction', async () => {
    const provider = new FakeProvider();
    provider.enqueue({ text: 'queued', toolCalls: [], inputTokens: 1 });

    const events = [];
    for await (const event of provider.streamCompletion({ model: 'x', messages: [] })) {
      events.push(event);
    }
    expect(events[0]).toEqual({ type: 'textDelta', delta: 'queued' });
  });
});
