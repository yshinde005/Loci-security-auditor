import { describe, it, expect, vi, beforeEach } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, unlinkSync } from 'node:fs';
import { Engine, createEngine } from './engine.js';
import { openDatabase } from './db/database.js';
import { Repository } from './db/repository.js';
import { EventEmitter } from './events/emitter.js';
import type { EngineEvent } from './types.js';

// ---------------------------------------------------------------------------
// 1–3. createConversation
// ---------------------------------------------------------------------------

describe('Engine — createConversation', () => {
  let engine: Engine;

  beforeEach(() => {
    engine = createEngine(':memory:');
  });

  it('foundation: creates a conversation with exactly one root node, all fields correct', () => {
    const before = Date.now();
    const conv = engine.createConversation('hello world');
    const after = Date.now();

    // Conversation shape
    expect(conv.id).toBeTypeOf('string');
    expect(conv.rootId).toBeTypeOf('string');
    expect(conv.anchorNodeId).toBeNull();
    expect(conv.createdAt).toBeGreaterThanOrEqual(before);
    expect(conv.createdAt).toBeLessThanOrEqual(after);
    expect(conv.updatedAt).toBe(conv.createdAt);
    expect(conv.title).toBeUndefined();

    // Retrievable via getConversation
    expect(engine.getConversation(conv.id)).toEqual(conv);

    // Root node shape
    const rootNode = engine.getNode(conv.rootId);
    expect(rootNode.parentId).toBeNull();
    expect(rootNode.role).toBe('user');
    expect(rootNode.content).toBe('hello world');
    expect(rootNode.metadata).toEqual({});
    expect(rootNode.references).toBeUndefined();
    expect(rootNode.createdAt).toBeGreaterThanOrEqual(before);
  });

  it('atomicity: rolls back on transaction failure — no partial state left', () => {
    const db = openDatabase(':memory:');
    const repo = new Repository(db);
    const emitter = new EventEmitter<EngineEvent>();
    const atomicEngine = new Engine(repo, db, emitter, new Map(), 'anthropic');

    vi.spyOn(repo, 'insertNode').mockImplementationOnce(() => {
      throw new Error('forced failure');
    });

    expect(() => atomicEngine.createConversation('test')).toThrow('forced failure');

    // ROLLBACK must have undone the insertConversation that preceded the throw
    expect(repo.getAllConversations()).toHaveLength(0);
  });

  it('events: fires conversationCreated then nodeAdded in order with correct payloads', () => {
    const received: EngineEvent[] = [];
    engine.on((e) => received.push(e));

    const conv = engine.createConversation('first message');

    expect(received).toHaveLength(2);
    expect(received[0]!.type).toBe('conversationCreated');
    expect(received[1]!.type).toBe('nodeAdded');

    const created = received[0] as Extract<EngineEvent, { type: 'conversationCreated' }>;
    expect(created.conversation.id).toBe(conv.id);

    const added = received[1] as Extract<EngineEvent, { type: 'nodeAdded' }>;
    expect(added.conversationId).toBe(conv.id);
    expect(added.node.content).toBe('first message');
    expect(added.node.parentId).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 4–7. appendChild
// ---------------------------------------------------------------------------

describe('Engine — appendChild', () => {
  let engine: Engine;

  beforeEach(() => {
    engine = createEngine(':memory:');
  });

  it('basics: new node has correct parentId, role, content, and lives in the same conversation', () => {
    const conv = engine.createConversation('root');
    const child = engine.appendChild(conv.rootId, 'assistant', 'response text');

    expect(child.parentId).toBe(conv.rootId);
    expect(child.role).toBe('assistant');
    expect(child.content).toBe('response text');
    expect(child.metadata).toEqual({});

    // Retrievable and unchanged
    expect(engine.getNode(child.id)).toEqual(child);
  });

  it('siblings: two children of the same parent both exist as independent nodes', () => {
    const conv = engine.createConversation('root');
    const sibling1 = engine.appendChild(conv.rootId, 'user', 'branch A');
    const sibling2 = engine.appendChild(conv.rootId, 'user', 'branch B');

    expect(sibling1.parentId).toBe(conv.rootId);
    expect(sibling2.parentId).toBe(conv.rootId);
    expect(sibling1.id).not.toBe(sibling2.id);

    // Both nodes are independently retrievable
    expect(engine.getNode(sibling1.id).content).toBe('branch A');
    expect(engine.getNode(sibling2.id).content).toBe('branch B');
  });

  it('throws a clear error when the parentId does not exist', () => {
    const fakeId = crypto.randomUUID();
    expect(() => engine.appendChild(fakeId, 'assistant', 'orphan')).toThrow(
      `Node not found: ${fakeId}`,
    );
  });

  it('events: nodeAdded fires with the correct payload', () => {
    const conv = engine.createConversation('root');

    const received: EngineEvent[] = [];
    engine.on((e) => received.push(e));

    const child = engine.appendChild(conv.rootId, 'assistant', 'the response');

    expect(received).toHaveLength(1);
    const event = received[0] as Extract<EngineEvent, { type: 'nodeAdded' }>;
    expect(event.type).toBe('nodeAdded');
    expect(event.conversationId).toBe(conv.id);
    expect(event.node).toEqual(child);
  });

  it('toolCalls round-trip: assistant node persists and retrieves tool calls unchanged', () => {
    const conv = engine.createConversation('root');
    const calls = [
      { id: 'tc-1', name: 'branch', input: { from_node_id: conv.rootId, hypothesis: 'test' } },
      { id: 'tc-2', name: 'ask_executor', input: { task: 'check auth' } },
    ];
    const child = engine.appendChild(conv.rootId, 'assistant', 'thinking...', {}, calls);

    expect(child.toolCalls).toEqual(calls);
    expect(engine.getNode(child.id).toolCalls).toEqual(calls);
  });

  it('toolCalls absent when empty array passed', () => {
    const conv = engine.createConversation('root');
    const child = engine.appendChild(conv.rootId, 'assistant', 'no tools', {}, []);

    expect(child.toolCalls).toBeUndefined();
    expect(engine.getNode(child.id).toolCalls).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 8. branchFrom
// ---------------------------------------------------------------------------

describe('Engine — branchFrom', () => {
  it('creates a user node with branchedFrom span in metadata', () => {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('root message');
    const span = { start: 5, end: 10 };

    const branch = engine.branchFrom(conv.rootId, 'branched content', span);

    expect(branch.role).toBe('user');
    expect(branch.parentId).toBe(conv.rootId);
    expect(branch.content).toBe('branched content');
    expect(branch.metadata.branchedFrom).toEqual(span);
  });

  it('omitting branchedFrom creates a plain user node with no branchedFrom in metadata', () => {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('root');

    const branch = engine.branchFrom(conv.rootId, 'content');

    expect(branch.role).toBe('user');
    expect(branch.metadata.branchedFrom).toBeUndefined();
  });

  it('branchHypothesis round-trip: persisted and retrieved unchanged', () => {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('root');
    const hypothesis = 'Session IDs generated with math/rand may be predictable — check session.go';

    const branch = engine.branchFrom(conv.rootId, '', undefined, {}, hypothesis);

    expect(branch.branchHypothesis).toBe(hypothesis);
    expect(engine.getNode(branch.id).branchHypothesis).toBe(hypothesis);
  });

  it('branchHypothesis absent when not provided', () => {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('root');

    const branch = engine.branchFrom(conv.rootId, 'content');
    expect(branch.branchHypothesis).toBeUndefined();
    expect(engine.getNode(branch.id).branchHypothesis).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 9–11. createSynthesisNode
// ---------------------------------------------------------------------------

describe('Engine — createSynthesisNode', () => {
  let engine: Engine;

  beforeEach(() => {
    engine = createEngine(':memory:');
  });

  it('basics: creates a synthesis node with correct role, parentId, and references', () => {
    const conv = engine.createConversation('root');
    const branch1 = engine.appendChild(conv.rootId, 'user', 'thread 1');
    const branch2 = engine.appendChild(conv.rootId, 'user', 'thread 2');

    const synthesis = engine.createSynthesisNode(
      conv.rootId,
      'combined insight',
      [branch1.id, branch2.id],
    );

    expect(synthesis.role).toBe('synthesis');
    expect(synthesis.parentId).toBe(conv.rootId);
    expect(synthesis.content).toBe('combined insight');
    expect(synthesis.references).toEqual([branch1.id, branch2.id]);
  });

  it('throws when a referenced node does not exist', () => {
    const conv = engine.createConversation('root');
    const fakeRef = crypto.randomUUID();

    expect(() =>
      engine.createSynthesisNode(conv.rootId, 'synthesis', [fakeRef]),
    ).toThrow(`Reference node not found: ${fakeRef}`);
  });

  it('allows empty references array without throwing', () => {
    const conv = engine.createConversation('root');

    const synthesis = engine.createSynthesisNode(conv.rootId, 'solo synthesis', []);

    expect(synthesis.role).toBe('synthesis');
    expect(synthesis.references).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 12–14. setAnchor
// ---------------------------------------------------------------------------

describe('Engine — setAnchor', () => {
  let engine: Engine;

  beforeEach(() => {
    engine = createEngine(':memory:');
  });

  it('basics: sets and clears the anchor node on a conversation', () => {
    const conv = engine.createConversation('root');
    const child = engine.appendChild(conv.rootId, 'assistant', 'reply');

    engine.setAnchor(conv.id, child.id);
    expect(engine.getConversation(conv.id).anchorNodeId).toBe(child.id);

    engine.setAnchor(conv.id, null);
    expect(engine.getConversation(conv.id).anchorNodeId).toBeNull();
  });

  it('throws when the anchor node belongs to a different conversation', () => {
    const conv1 = engine.createConversation('conversation 1');
    const conv2 = engine.createConversation('conversation 2');

    expect(() => engine.setAnchor(conv1.id, conv2.rootId)).toThrow(
      `Node ${conv2.rootId} does not belong to conversation ${conv1.id}`,
    );
  });

  it('events: anchorChanged fires with the correct payload', () => {
    const conv = engine.createConversation('root');
    const child = engine.appendChild(conv.rootId, 'assistant', 'reply');

    const received: EngineEvent[] = [];
    engine.on((e) => received.push(e));

    engine.setAnchor(conv.id, child.id);

    expect(received).toHaveLength(1);
    const event = received[0] as Extract<EngineEvent, { type: 'anchorChanged' }>;
    expect(event.type).toBe('anchorChanged');
    expect(event.conversationId).toBe(conv.id);
    expect(event.anchorNodeId).toBe(child.id);
  });
});

// ---------------------------------------------------------------------------
// 15. updated_at invariant
// ---------------------------------------------------------------------------

describe('Engine — updated_at', () => {
  it('mutations bump updated_at on the conversation (createdAt is unchanged)', () => {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('root');

    // append a child and verify the conversation's updated_at was touched
    engine.appendChild(conv.rootId, 'assistant', 'response');
    const afterAppend = engine.getConversation(conv.id);

    // createdAt must never change; updated_at must be >= createdAt
    expect(afterAppend.createdAt).toBe(conv.createdAt);
    expect(afterAppend.updatedAt).toBeGreaterThanOrEqual(conv.updatedAt);

    // setAnchor also bumps updated_at
    engine.setAnchor(conv.id, null);
    const afterAnchor = engine.getConversation(conv.id);
    expect(afterAnchor.createdAt).toBe(conv.createdAt);
    expect(afterAnchor.updatedAt).toBeGreaterThanOrEqual(afterAppend.updatedAt);
  });
});

// ---------------------------------------------------------------------------
// 16. Persistence across engine instances
// ---------------------------------------------------------------------------

describe('Engine — persistence', () => {
  it('data written by one engine instance is readable by a second instance on the same file', () => {
    const dbPath = join(tmpdir(), `loci-engine-test-${Date.now()}.db`);

    try {
      // First engine: write some data
      const engine1 = createEngine(dbPath);
      const conv = engine1.createConversation('persisted message');
      engine1.appendChild(conv.rootId, 'assistant', 'persisted reply');

      // Second engine from the same file: data must be present
      const engine2 = createEngine(dbPath);
      const retrieved = engine2.getConversation(conv.id);
      expect(retrieved.id).toBe(conv.id);
      expect(retrieved.rootId).toBe(conv.rootId);

      const rootNode = engine2.getNode(conv.rootId);
      expect(rootNode.content).toBe('persisted message');
    } finally {
      if (existsSync(dbPath)) unlinkSync(dbPath);
    }
  });
});
