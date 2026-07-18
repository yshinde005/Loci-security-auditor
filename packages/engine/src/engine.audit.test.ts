/**
 * Tests for audit-specific engine operations introduced in Step 2b:
 * abandonBranch (mutation), getBranchPoints (query), getAbandonedBranches (query).
 */

import { describe, it, expect } from 'vitest';
import { createEngine, Engine } from './engine.js';
import { openDatabase } from './db/database.js';
import { Repository } from './db/repository.js';
import { EventEmitter } from './events/emitter.js';
import type { EngineEvent } from './types.js';

// ---------------------------------------------------------------------------
// abandonBranch
// ---------------------------------------------------------------------------

describe('Engine — abandonBranch', () => {
  it('marks an active node as abandoned and persists the reason', () => {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('root');
    const child = engine.appendChild(conv.rootId, 'assistant', 'reply');

    engine.abandonBranch(child.id, 'hit a sanitizer');

    const node = engine.getNode(child.id);
    expect(node.status).toBe('abandoned');
    expect(node.abandonReason).toBe('hit a sanitizer');
  });

  it('throws when abandoning a node that is already abandoned', () => {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('root');
    const child = engine.appendChild(conv.rootId, 'assistant', 'reply');

    engine.abandonBranch(child.id, 'first reason');
    expect(() => engine.abandonBranch(child.id, 'second reason')).toThrow('already abandoned');
  });

  it('throws when nodeId does not exist', () => {
    const engine = createEngine(':memory:');
    const fakeId = crypto.randomUUID();
    expect(() => engine.abandonBranch(fakeId, 'reason')).toThrow(`Node not found: ${fakeId}`);
  });

  it('throws when reason is an empty string', () => {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('root');
    expect(() => engine.abandonBranch(conv.rootId, '')).toThrow();
  });

  it('throws when abandoning a node with status synthesized', () => {
    const db = openDatabase(':memory:');
    const repo = new Repository(db);
    const emitter = new EventEmitter<EngineEvent>();
    const engine = new Engine(repo, db, emitter, new Map(), 'anthropic');

    const conv = engine.createConversation('root');
    const child = engine.appendChild(conv.rootId, 'assistant', 'reply');
    // Simulate a future step that marks nodes as synthesized.
    db.prepare(`UPDATE nodes SET status = 'synthesized' WHERE id = ?`).run(child.id);

    expect(() => engine.abandonBranch(child.id, 'reason')).toThrow("status is 'synthesized'");
  });

  it('emits branchAbandoned event with the correct payload', () => {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('root');
    const child = engine.appendChild(conv.rootId, 'assistant', 'reply');

    const received: EngineEvent[] = [];
    engine.on((e) => received.push(e));

    engine.abandonBranch(child.id, 'dead end');

    expect(received).toHaveLength(1);
    const event = received[0] as Extract<EngineEvent, { type: 'branchAbandoned' }>;
    expect(event.type).toBe('branchAbandoned');
    expect(event.conversationId).toBe(conv.id);
    expect(event.nodeId).toBe(child.id);
    expect(event.node.status).toBe('abandoned');
    expect(event.node.abandonReason).toBe('dead end');
    expect(event.node.id).toBe(child.id);
  });

  it('children of an abandoned node remain active — status does not cascade', () => {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('root');
    const A = engine.appendChild(conv.rootId, 'assistant', 'A');
    const B = engine.appendChild(A.id, 'user', 'B');
    const C = engine.appendChild(B.id, 'assistant', 'C');

    engine.abandonBranch(A.id, 'dead end');

    expect(engine.getNode(A.id).status).toBe('abandoned');
    expect(engine.getNode(B.id).status).toBe('active');
    expect(engine.getNode(C.id).status).toBe('active');
  });
});

// ---------------------------------------------------------------------------
// getBranchPoints
// ---------------------------------------------------------------------------

describe('Engine — getBranchPoints', () => {
  it('returns empty array when no node has more than one child', () => {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('root');
    engine.appendChild(conv.rootId, 'assistant', 'only child');

    expect(engine.getBranchPoints(conv.id)).toEqual([]);
  });

  it('returns the parent node when it has two or more children', () => {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('root');
    engine.appendChild(conv.rootId, 'assistant', 'branch A');
    engine.appendChild(conv.rootId, 'assistant', 'branch B');

    const points = engine.getBranchPoints(conv.id);
    expect(points).toHaveLength(1);
    expect(points[0]!.id).toBe(conv.rootId);
  });

  it('returns multiple branch points in createdAt ascending order', () => {
    // root → A, second-child (root is branch point)
    //   A  → B1, B2        (A is branch point)
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('root');
    const A = engine.appendChild(conv.rootId, 'assistant', 'A');
    engine.appendChild(conv.rootId, 'user', 'second child of root');
    engine.appendChild(A.id, 'user', 'B1');
    engine.appendChild(A.id, 'user', 'B2');

    const points = engine.getBranchPoints(conv.id);
    expect(points).toHaveLength(2);
    // root was created before A
    expect(points[0]!.id).toBe(conv.rootId);
    expect(points[1]!.id).toBe(A.id);
  });

  it('returns an abandoned node that is still a structural branch point', () => {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('root');
    const A = engine.appendChild(conv.rootId, 'assistant', 'A');
    engine.appendChild(A.id, 'user', 'B1');
    engine.appendChild(A.id, 'user', 'B2');

    engine.abandonBranch(A.id, 'abandoning a branch point');

    const points = engine.getBranchPoints(conv.id);
    expect(points).toHaveLength(1);
    expect(points[0]!.id).toBe(A.id);
    expect(points[0]!.status).toBe('abandoned');
  });

  it('throws when conversationId does not exist', () => {
    const engine = createEngine(':memory:');
    const fakeId = crypto.randomUUID();
    expect(() => engine.getBranchPoints(fakeId)).toThrow(`Conversation not found: ${fakeId}`);
  });
});

// ---------------------------------------------------------------------------
// getAbandonedBranches
// ---------------------------------------------------------------------------

describe('Engine — getAbandonedBranches', () => {
  it('returns empty array on a fresh tree with no abandoned nodes', () => {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('root');
    engine.appendChild(conv.rootId, 'assistant', 'reply');

    expect(engine.getAbandonedBranches(conv.id)).toEqual([]);
  });

  it('returns abandoned nodes in createdAt ascending order', () => {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('root');
    // A is inserted before B, so A has an earlier createdAt
    const A = engine.appendChild(conv.rootId, 'user', 'A');
    const B = engine.appendChild(conv.rootId, 'user', 'B');

    // Abandon in reverse order to confirm ordering is by createdAt, not abandon time
    engine.abandonBranch(B.id, 'dead end B');
    engine.abandonBranch(A.id, 'dead end A');

    const abandoned = engine.getAbandonedBranches(conv.id);
    expect(abandoned).toHaveLength(2);
    expect(abandoned[0]!.id).toBe(A.id);
    expect(abandoned[1]!.id).toBe(B.id);
  });

  it('does not include nodes with status synthesized', () => {
    const db = openDatabase(':memory:');
    const repo = new Repository(db);
    const emitter = new EventEmitter<EngineEvent>();
    const engine = new Engine(repo, db, emitter, new Map(), 'anthropic');

    const conv = engine.createConversation('root');
    const A = engine.appendChild(conv.rootId, 'user', 'A');
    engine.abandonBranch(A.id, 'dead end');

    // Simulate a future synthesize step that sets status to 'synthesized'.
    db.prepare(`UPDATE nodes SET status = 'synthesized' WHERE id = ?`).run(conv.rootId);

    const abandoned = engine.getAbandonedBranches(conv.id);
    expect(abandoned).toHaveLength(1);
    expect(abandoned[0]!.id).toBe(A.id);
    expect(abandoned[0]!.status).toBe('abandoned');
  });

  it('throws when conversationId does not exist', () => {
    const engine = createEngine(':memory:');
    const fakeId = crypto.randomUUID();
    expect(() => engine.getAbandonedBranches(fakeId)).toThrow(
      `Conversation not found: ${fakeId}`,
    );
  });
});
