/**
 * Tests for Engine.streamCompletion — the method that wires storage, events,
 * context assembly, and providers into one coherent streaming operation.
 */

import { describe, it, expect, vi } from 'vitest';
import { Engine } from './engine.js';
import { openDatabase } from './db/database.js';
import { Repository } from './db/repository.js';
import { EventEmitter } from './events/emitter.js';
import type { EngineEvent, StreamEvent, ProviderId, ToolResult } from './types.js';
import type { Provider, ProviderRequest, ProviderStreamEvent } from './providers/types.js';

// ---------------------------------------------------------------------------
// Test infrastructure
// ---------------------------------------------------------------------------

class MockProvider implements Provider {
  constructor(private readonly events: ProviderStreamEvent[]) {}

  async *streamCompletion(_request: ProviderRequest): AsyncGenerator<ProviderStreamEvent> {
    for (const event of this.events) {
      yield event;
    }
  }
}

function makeEngine(
  events: ProviderStreamEvent[],
  dbPath = ':memory:',
  defaultProvider: ProviderId = 'anthropic',
): { engine: Engine; emitter: EventEmitter<EngineEvent> } {
  const db = openDatabase(dbPath);
  const repo = new Repository(db);
  const emitter = new EventEmitter<EngineEvent>();
  const mock = new MockProvider(events);
  const providers = new Map<ProviderId, Provider>([['anthropic', mock]]);
  const engine = new Engine(repo, db, emitter, providers, defaultProvider);
  return { engine, emitter };
}

async function collectStream(
  engine: Engine,
  options: Parameters<Engine['streamCompletion']>[0],
): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of engine.streamCompletion(options)) {
    events.push(event);
  }
  return events;
}

// ---------------------------------------------------------------------------
// 1. Happy path
// ---------------------------------------------------------------------------

describe('Engine — streamCompletion — happy path', () => {
  it('yields streamStarted, streamChunk×2, streamFinished; final content matches', async () => {
    const { engine } = makeEngine([
      { type: 'textDelta', delta: 'Hello' },
      { type: 'textDelta', delta: ' world' },
      { type: 'done' },
    ]);

    const conv = engine.createConversation('initial');
    const streamEvents = await collectStream(engine, {
      parentNodeId: conv.rootId,
      userContent: 'question',
    });

    expect(streamEvents[0]?.type).toBe('streamStarted');
    expect(streamEvents[1]).toMatchObject({ type: 'streamChunk', delta: 'Hello' });
    expect(streamEvents[2]).toMatchObject({ type: 'streamChunk', delta: ' world' });
    expect(streamEvents[3]?.type).toBe('streamFinished');

    const finished = streamEvents[3] as Extract<StreamEvent, { type: 'streamFinished' }>;
    expect(finished.finalContent).toBe('Hello world');

    const started = streamEvents[0] as Extract<StreamEvent, { type: 'streamStarted' }>;
    expect(engine.getNode(started.nodeId).content).toBe('Hello world');
  });
});

// ---------------------------------------------------------------------------
// 2. Pre-stream node creation
// ---------------------------------------------------------------------------

describe('Engine — streamCompletion — pre-stream node creation', () => {
  it('user and assistant nodes are persisted and emitted before streamStarted', async () => {
    const { engine, emitter } = makeEngine([{ type: 'done' }]);
    const conv = engine.createConversation('root');

    const engineEvents: EngineEvent[] = [];
    emitter.on((e) => engineEvents.push(e));

    const generator = engine.streamCompletion({
      parentNodeId: conv.rootId,
      userContent: 'question',
    });

    // Pull only the first event from the generator.
    const { value: firstEvent } = await generator.next();
    expect(firstEvent?.type).toBe('streamStarted');

    // Both nodeAdded events must have fired synchronously before the first yield.
    const added = engineEvents.filter(
      (e): e is Extract<EngineEvent, { type: 'nodeAdded' }> => e.type === 'nodeAdded',
    );
    expect(added).toHaveLength(2);
    expect(added[0]!.node.role).toBe('user');
    expect(added[0]!.node.content).toBe('question');
    expect(added[1]!.node.role).toBe('assistant');
    expect(added[1]!.node.content).toBe('');

    // Drain the generator so the finally block can clean up.
    for await (const _ of generator) {
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Token usage stored in metadata
// ---------------------------------------------------------------------------

describe('Engine — streamCompletion — token usage metadata', () => {
  it('inputTokens and outputTokens are stored in assistant node metadata after completion', async () => {
    const { engine } = makeEngine([
      { type: 'textDelta', delta: 'answer' },
      { type: 'usage', usage: { inputTokens: 50, outputTokens: 10 } },
      { type: 'done' },
    ]);

    const conv = engine.createConversation('root');
    const streamEvents = await collectStream(engine, {
      parentNodeId: conv.rootId,
      userContent: 'question',
    });

    const started = streamEvents[0] as Extract<StreamEvent, { type: 'streamStarted' }>;
    const node = engine.getNode(started.nodeId);
    expect(node.metadata.inputTokens).toBe(50);
    expect(node.metadata.outputTokens).toBe(10);
  });
});

// ---------------------------------------------------------------------------
// 4. Model name stored in metadata
// ---------------------------------------------------------------------------

describe('Engine — streamCompletion — model name metadata', () => {
  it('model name is stored in assistant node metadata after completion', async () => {
    const { engine } = makeEngine([{ type: 'textDelta', delta: 'hi' }, { type: 'done' }]);

    const conv = engine.createConversation('root');
    const streamEvents = await collectStream(engine, {
      parentNodeId: conv.rootId,
      userContent: 'question',
      model: 'claude-opus-4-7',
    });

    const started = streamEvents[0] as Extract<StreamEvent, { type: 'streamStarted' }>;
    expect(engine.getNode(started.nodeId).metadata.model).toBe('claude-opus-4-7');
  });

  it('default model is used when options.model is omitted', async () => {
    const { engine } = makeEngine([{ type: 'done' }]);
    const conv = engine.createConversation('root');
    const streamEvents = await collectStream(engine, {
      parentNodeId: conv.rootId,
      userContent: 'q',
    });

    const started = streamEvents[0] as Extract<StreamEvent, { type: 'streamStarted' }>;
    // Default for 'anthropic' provider is 'claude-sonnet-4-6'.
    expect(engine.getNode(started.nodeId).metadata.model).toBe('claude-sonnet-4-6');
  });
});

// ---------------------------------------------------------------------------
// 5. Provider yields immediate error
// ---------------------------------------------------------------------------

describe('Engine — streamCompletion — provider error (immediate)', () => {
  it('yields streamStarted then streamFailed; assistant node content is empty', async () => {
    const { engine } = makeEngine([
      { type: 'error', message: 'API failure', recoverable: false },
    ]);

    const conv = engine.createConversation('root');
    const streamEvents = await collectStream(engine, {
      parentNodeId: conv.rootId,
      userContent: 'q',
    });

    expect(streamEvents[0]?.type).toBe('streamStarted');
    expect(streamEvents[1]?.type).toBe('streamFailed');
    const failed = streamEvents[1] as Extract<StreamEvent, { type: 'streamFailed' }>;
    expect(failed.error).toBe('API failure');

    const started = streamEvents[0] as Extract<StreamEvent, { type: 'streamStarted' }>;
    expect(engine.getNode(started.nodeId).content).toBe('');
  });
});

// ---------------------------------------------------------------------------
// 6. Provider yields chunks then error
// ---------------------------------------------------------------------------

describe('Engine — streamCompletion — provider error after partial stream', () => {
  it('streamFailed content preserved; assistant node contains partial text', async () => {
    const { engine } = makeEngine([
      { type: 'textDelta', delta: 'partial' },
      { type: 'error', message: 'dropped', recoverable: true },
    ]);

    const conv = engine.createConversation('root');
    const streamEvents = await collectStream(engine, {
      parentNodeId: conv.rootId,
      userContent: 'q',
    });

    const failed = streamEvents.find(
      (e): e is Extract<StreamEvent, { type: 'streamFailed' }> => e.type === 'streamFailed',
    );
    expect(failed?.error).toBe('dropped');

    const started = streamEvents[0] as Extract<StreamEvent, { type: 'streamStarted' }>;
    expect(engine.getNode(started.nodeId).content).toBe('partial');
  });
});

// ---------------------------------------------------------------------------
// 7. Consumer cancels mid-stream
// ---------------------------------------------------------------------------

describe('Engine — streamCompletion — consumer cancels', () => {
  it('assistant node is persisted with accumulated content when consumer breaks early', async () => {
    const { engine } = makeEngine([
      { type: 'textDelta', delta: 'first' },
      { type: 'textDelta', delta: ' second' },
      { type: 'done' },
    ]);

    const conv = engine.createConversation('root');

    let assistantNodeId: string | undefined;
    for await (const event of engine.streamCompletion({
      parentNodeId: conv.rootId,
      userContent: 'q',
    })) {
      if (event.type === 'streamStarted') {
        assistantNodeId = event.nodeId;
      } else if (event.type === 'streamChunk') {
        break; // cancel after the first chunk
      }
    }
    // The generator's finally block runs synchronously as part of the break —
    // the assistant node is persisted with 'first' (only the first chunk).
    expect(engine.getNode(assistantNodeId!).content).toBe('first');
  });
});

// ---------------------------------------------------------------------------
// 8. Stream ends without done event
// ---------------------------------------------------------------------------

describe('Engine — streamCompletion — unexpected stream end', () => {
  it('yields streamFailed("Stream ended unexpectedly") and persists accumulated content', async () => {
    const { engine } = makeEngine([
      { type: 'textDelta', delta: 'partial text' },
      // no 'done' event — simulates provider misbehaviour
    ]);

    const conv = engine.createConversation('root');
    const streamEvents = await collectStream(engine, {
      parentNodeId: conv.rootId,
      userContent: 'q',
    });

    const failed = streamEvents.find(
      (e): e is Extract<StreamEvent, { type: 'streamFailed' }> => e.type === 'streamFailed',
    );
    expect(failed?.error).toBe('Stream ended unexpectedly');

    const started = streamEvents[0] as Extract<StreamEvent, { type: 'streamStarted' }>;
    expect(engine.getNode(started.nodeId).content).toBe('partial text');
  });
});

// ---------------------------------------------------------------------------
// 9. Sentence-level branching
// ---------------------------------------------------------------------------

describe('Engine — streamCompletion — sentence-level branching', () => {
  it('branchedFrom propagates to user node and framing appears in the provider context', async () => {
    // Use a capturing provider so we can inspect what the engine sends to the model.
    let capturedRequest: ProviderRequest | undefined;
    class CapturingProvider implements Provider {
      async *streamCompletion(request: ProviderRequest): AsyncGenerator<ProviderStreamEvent> {
        capturedRequest = request;
        yield { type: 'done' };
      }
    }

    const db = openDatabase(':memory:');
    const repo = new Repository(db);
    const emitter = new EventEmitter<EngineEvent>();
    const providers = new Map<ProviderId, Provider>([['anthropic', new CapturingProvider()]]);
    const engine = new Engine(repo, db, emitter, providers, 'anthropic');

    const conv = engine.createConversation('root');
    const asstNode = engine.appendChild(conv.rootId, 'assistant', 'hello world');

    const span = { start: 6, end: 11 }; // 'world'

    const engineEvents: EngineEvent[] = [];
    emitter.on((e) => engineEvents.push(e));

    await collectStream(engine, {
      parentNodeId: asstNode.id,
      userContent: 'tell me more',
      branchedFrom: span,
    });

    // User node metadata carries the span.
    const nodeAddedEvents = engineEvents.filter(
      (e): e is Extract<EngineEvent, { type: 'nodeAdded' }> => e.type === 'nodeAdded',
    );
    const userNodeEvent = nodeAddedEvents.find((e) => e.node.role === 'user');
    expect(userNodeEvent?.node.metadata.branchedFrom).toEqual(span);

    // The last message sent to the provider must contain the framing.
    const lastMsg = capturedRequest!.messages.at(-1);
    expect(lastMsg?.content).toContain('world');
    expect(lastMsg?.content).toContain('tell me more');
    expect(lastMsg?.content).not.toBe('tell me more');
  });
});

// ---------------------------------------------------------------------------
// 10. Provider selection
// ---------------------------------------------------------------------------

describe('Engine — streamCompletion — provider selection', () => {
  it('falls back to default provider when options.provider is omitted; explicit override routes correctly', async () => {
    const anthropicMock = new MockProvider([
      { type: 'textDelta', delta: 'from-anthropic' },
      { type: 'done' },
    ]);
    const openaiMock = new MockProvider([
      { type: 'textDelta', delta: 'from-openai' },
      { type: 'done' },
    ]);

    const db = openDatabase(':memory:');
    const repo = new Repository(db);
    const emitter = new EventEmitter<EngineEvent>();
    const providers = new Map<ProviderId, Provider>([
      ['anthropic', anthropicMock],
      ['openai', openaiMock],
    ]);
    const engine = new Engine(repo, db, emitter, providers, 'anthropic');

    const conv = engine.createConversation('root');

    // Default (anthropic)
    const events1 = await collectStream(engine, {
      parentNodeId: conv.rootId,
      userContent: 'q1',
    });
    const finished1 = events1.find(
      (e): e is Extract<StreamEvent, { type: 'streamFinished' }> => e.type === 'streamFinished',
    );
    expect(finished1?.finalContent).toBe('from-anthropic');

    // Explicit override to openai — parentNodeId is now the assistant node from the first call.
    const userNode1 = engine.getChildren(conv.rootId).find((n) => n.role === 'user')!;
    const assistantNode1 = engine.getChildren(userNode1.id).find((n) => n.role === 'assistant')!;

    const events2 = await collectStream(engine, {
      parentNodeId: assistantNode1.id,
      userContent: 'q2',
      provider: 'openai',
    });
    const finished2 = events2.find(
      (e): e is Extract<StreamEvent, { type: 'streamFinished' }> => e.type === 'streamFinished',
    );
    expect(finished2?.finalContent).toBe('from-openai');
  });
});

// ---------------------------------------------------------------------------
// 11. Non-existent provider
// ---------------------------------------------------------------------------

describe('Engine — streamCompletion — non-existent provider', () => {
  it('throws before creating any nodes when the requested provider is not configured', async () => {
    const { engine } = makeEngine([]); // only 'anthropic' in the map

    const conv = engine.createConversation('root');

    await expect(async () => {
      for await (const _ of engine.streamCompletion({
        parentNodeId: conv.rootId,
        userContent: 'q',
        provider: 'openai', // not in the providers map
      })) {
      }
    }).rejects.toThrow('Provider not configured: openai');

    // No nodes were created beyond the conversation root.
    expect(engine.getChildren(conv.rootId)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 12. clientRequestId
// ---------------------------------------------------------------------------

describe('Engine — streamCompletion — clientRequestId', () => {
  it('clientRequestId appears in user node metadata and NOT in assistant node metadata', async () => {
    const { engine, emitter } = makeEngine([{ type: 'done' }]);
    const conv = engine.createConversation('root');

    const engineEvents: EngineEvent[] = [];
    emitter.on((e) => engineEvents.push(e));

    await collectStream(engine, {
      parentNodeId: conv.rootId,
      userContent: 'q',
      clientRequestId: 'req-abc-123',
    });

    const added = engineEvents.filter(
      (e): e is Extract<EngineEvent, { type: 'nodeAdded' }> => e.type === 'nodeAdded',
    );
    const userNode = added.find((e) => e.node.role === 'user')?.node;
    const assistantNode = added.find((e) => e.node.role === 'assistant')?.node;

    expect(userNode?.metadata.clientRequestId).toBe('req-abc-123');
    expect(assistantNode?.metadata.clientRequestId).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 13. nodeUpdated fires after successful stream
// ---------------------------------------------------------------------------

describe('Engine — streamCompletion — nodeUpdated event (success)', () => {
  it('nodeUpdated fires on the main emitter after stream finishes with final content', async () => {
    const { engine, emitter } = makeEngine([
      { type: 'textDelta', delta: 'result' },
      { type: 'done' },
    ]);
    const conv = engine.createConversation('root');

    const engineEvents: EngineEvent[] = [];
    emitter.on((e) => engineEvents.push(e));

    await collectStream(engine, { parentNodeId: conv.rootId, userContent: 'q' });

    const updated = engineEvents.filter(
      (e): e is Extract<EngineEvent, { type: 'nodeUpdated' }> => e.type === 'nodeUpdated',
    );
    expect(updated).toHaveLength(1);
    expect(updated[0]!.node.content).toBe('result');
    expect(updated[0]!.node.role).toBe('assistant');
  });
});

// ---------------------------------------------------------------------------
// 14. nodeUpdated fires after stream failure
// ---------------------------------------------------------------------------

describe('Engine — streamCompletion — nodeUpdated event (failure)', () => {
  it('nodeUpdated fires on the main emitter after stream fails', async () => {
    const { engine, emitter } = makeEngine([
      { type: 'textDelta', delta: 'incomplete' },
      { type: 'error', message: 'oops', recoverable: false },
    ]);
    const conv = engine.createConversation('root');

    const engineEvents: EngineEvent[] = [];
    emitter.on((e) => engineEvents.push(e));

    await collectStream(engine, { parentNodeId: conv.rootId, userContent: 'q' });

    const updated = engineEvents.filter(
      (e): e is Extract<EngineEvent, { type: 'nodeUpdated' }> => e.type === 'nodeUpdated',
    );
    expect(updated).toHaveLength(1);
    // Partial content is persisted.
    expect(updated[0]!.node.content).toBe('incomplete');
  });
});

// ---------------------------------------------------------------------------
// 15. streamCompletion — tools threading: no tool calls emitted
// ---------------------------------------------------------------------------

describe('Engine — streamCompletion — tools, no tool calls emitted', () => {
  it('assistant node toolCalls is absent when model emits no tool calls', async () => {
    const { engine } = makeEngine([
      { type: 'textDelta', delta: 'plain text' },
      { type: 'done' },
    ]);

    const conv = engine.createConversation('root');
    const streamEvents = await collectStream(engine, {
      parentNodeId: conv.rootId,
      userContent: 'q',
      tools: [
        {
          name: 'branch',
          description: 'Branch',
          input_schema: { type: 'object' as const, properties: {} },
        },
      ],
    });

    const started = streamEvents[0] as Extract<StreamEvent, { type: 'streamStarted' }>;
    const node = engine.getNode(started.nodeId);
    expect(node.toolCalls).toBeUndefined();

    const finished = streamEvents.find(
      (e): e is Extract<StreamEvent, { type: 'streamFinished' }> => e.type === 'streamFinished',
    )!;
    expect(finished.toolCalls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 16. streamCompletion — tools threading: tool calls emitted
// ---------------------------------------------------------------------------

describe('Engine — streamCompletion — tools, tool calls emitted', () => {
  it('assistant node toolCalls populated; streamFinished carries toolCalls', async () => {
    const { engine } = makeEngine([
      {
        type: 'toolCall',
        toolCall: { id: 'toolu_01', name: 'branch', input: { from_node_id: 'n1', hypothesis: 'test' } },
      },
      { type: 'done' },
    ]);

    const conv = engine.createConversation('root');
    const streamEvents = await collectStream(engine, {
      parentNodeId: conv.rootId,
      userContent: 'q',
      tools: [
        {
          name: 'branch',
          description: 'Branch',
          input_schema: { type: 'object' as const, properties: {} },
        },
      ],
    });

    const started = streamEvents[0] as Extract<StreamEvent, { type: 'streamStarted' }>;
    const node = engine.getNode(started.nodeId);
    expect(node.toolCalls).toHaveLength(1);
    expect(node.toolCalls![0]!.id).toBe('toolu_01');
    expect(node.toolCalls![0]!.name).toBe('branch');

    const finished = streamEvents.find(
      (e): e is Extract<StreamEvent, { type: 'streamFinished' }> => e.type === 'streamFinished',
    )!;
    expect(finished.toolCalls).toHaveLength(1);
    expect(finished.toolCalls[0]!.id).toBe('toolu_01');
  });
});

// ---------------------------------------------------------------------------
// 17. appendToolResults — happy path
// ---------------------------------------------------------------------------

describe('Engine — appendToolResults — happy path', () => {
  it('creates a user-role child node with toolResults set and correct parent linkage', () => {
    const { engine } = makeEngine([]);
    const conv = engine.createConversation('root');

    const results: ToolResult[] = [
      { toolUseId: 'toolu_01', content: 'result data', isError: false },
    ];

    const node = engine.appendToolResults(conv.rootId, results);

    expect(node.role).toBe('user');
    expect(node.parentId).toBe(conv.rootId);
    expect(node.content).toBe('');
    expect(node.toolResults).toEqual(results);

    // Round-trips through DB correctly.
    const persisted = engine.getNode(node.id);
    expect(persisted.toolResults).toEqual(results);
    expect(persisted.parentId).toBe(conv.rootId);
  });
});

// ---------------------------------------------------------------------------
// 18. appendToolResults — empty results rejected
// ---------------------------------------------------------------------------

describe('Engine — appendToolResults — empty results rejected', () => {
  it('throws when results array is empty', () => {
    const { engine } = makeEngine([]);
    const conv = engine.createConversation('root');

    expect(() => engine.appendToolResults(conv.rootId, [])).toThrow(
      'appendToolResults: results must not be empty',
    );
  });
});

// ---------------------------------------------------------------------------
// 19. appendToolResults — nonexistent parent rejected
// ---------------------------------------------------------------------------

describe('Engine — appendToolResults — nonexistent parent', () => {
  it('throws when parentNodeId does not exist', () => {
    const { engine } = makeEngine([]);

    expect(() =>
      engine.appendToolResults('nonexistent-id', [
        { toolUseId: 'toolu_01', content: 'data', isError: false },
      ]),
    ).toThrow('Node not found: nonexistent-id');
  });
});

// ---------------------------------------------------------------------------
// 20. appendToolResults — empty toolUseId rejected
// ---------------------------------------------------------------------------

describe('Engine — appendToolResults — empty toolUseId rejected', () => {
  it('throws when any result has an empty toolUseId', () => {
    const { engine } = makeEngine([]);
    const conv = engine.createConversation('root');

    expect(() =>
      engine.appendToolResults(conv.rootId, [
        { toolUseId: '', content: 'data', isError: false },
      ]),
    ).toThrow('appendToolResults: each result must have a non-empty toolUseId');
  });
});
