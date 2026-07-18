/**
 * Tests for the Engine's tree-query methods: getAncestry, getCurrentPath,
 * getDescendants, getChildren.
 *
 * Tree setup notation used in comments: A → B means B is a child of A.
 *
 * Timestamp note: nodes inserted in rapid succession within one test may share
 * the same Date.now() millisecond. For tied timestamps, SQLite returns rows in
 * insertion (rowid) order, which matches the assertion order below.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { createEngine, Engine } from './engine.js';

// ---------------------------------------------------------------------------
// getAncestry
// ---------------------------------------------------------------------------

describe('Engine — getAncestry', () => {
  let engine: Engine;

  beforeEach(() => {
    engine = createEngine(':memory:');
  });

  it('on the root node returns just the root', () => {
    const conv = engine.createConversation('root message');

    const ancestry = engine.getAncestry(conv.rootId);

    expect(ancestry).toHaveLength(1);
    expect(ancestry[0]!.id).toBe(conv.rootId);
  });

  it('on a 3-deep linear chain returns [root, child, grandchild] in chronological order', () => {
    const conv = engine.createConversation('root');
    const child = engine.appendChild(conv.rootId, 'assistant', 'child');
    const grandchild = engine.appendChild(child.id, 'user', 'grandchild');

    const ancestry = engine.getAncestry(grandchild.id);

    expect(ancestry.map((n) => n.id)).toEqual([conv.rootId, child.id, grandchild.id]);
  });

  it('in a branched tree returns only the path to the requested node', () => {
    // Tree: root → A → B
    //             → C
    const conv = engine.createConversation('root');
    const A = engine.appendChild(conv.rootId, 'assistant', 'A');
    const B = engine.appendChild(A.id, 'user', 'B');
    const C = engine.appendChild(A.id, 'user', 'C');

    const ancestry = engine.getAncestry(B.id);

    expect(ancestry.map((n) => n.id)).toEqual([conv.rootId, A.id, B.id]);
    // C is a sibling of B and must not appear
    expect(ancestry.some((n) => n.id === C.id)).toBe(false);
  });

  it('with an anchor set stops at the anchor and includes it', () => {
    // Tree: root → A → B
    const conv = engine.createConversation('root');
    const A = engine.appendChild(conv.rootId, 'assistant', 'A');
    const B = engine.appendChild(A.id, 'user', 'B');

    engine.setAnchor(conv.id, A.id);
    const ancestry = engine.getAncestry(B.id);

    // Walk stops at A; root is excluded
    expect(ancestry.map((n) => n.id)).toEqual([A.id, B.id]);
  });

  it('when the requested node IS the anchor returns just that node', () => {
    const conv = engine.createConversation('root');
    const A = engine.appendChild(conv.rootId, 'assistant', 'A');

    engine.setAnchor(conv.id, A.id);
    const ancestry = engine.getAncestry(A.id);

    expect(ancestry.map((n) => n.id)).toEqual([A.id]);
  });

  it('when the requested node is ABOVE the anchor returns full path to root', () => {
    // Tree: root → A → B; anchor set at A
    const conv = engine.createConversation('root');
    const A = engine.appendChild(conv.rootId, 'assistant', 'A');
    engine.appendChild(A.id, 'user', 'B');

    engine.setAnchor(conv.id, A.id);
    // Querying root — root is above the anchor, so anchor has no effect
    const ancestry = engine.getAncestry(conv.rootId);

    expect(ancestry.map((n) => n.id)).toEqual([conv.rootId]);
  });

  it('throws when the nodeId does not exist', () => {
    const fakeId = crypto.randomUUID();
    expect(() => engine.getAncestry(fakeId)).toThrow(`Node not found: ${fakeId}`);
  });
});

// ---------------------------------------------------------------------------
// getCurrentPath
// ---------------------------------------------------------------------------

describe('Engine — getCurrentPath', () => {
  it('returns the same data as getAncestry for the same node', () => {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('root');
    const child = engine.appendChild(conv.rootId, 'assistant', 'child');

    const ancestry = engine.getAncestry(child.id);
    const path = engine.getCurrentPath(child.id);

    expect(path.map((n) => n.id)).toEqual(ancestry.map((n) => n.id));
  });
});

// ---------------------------------------------------------------------------
// getDescendants
// ---------------------------------------------------------------------------

describe('Engine — getDescendants', () => {
  let engine: Engine;

  beforeEach(() => {
    engine = createEngine(':memory:');
  });

  it('on a leaf node returns an empty array', () => {
    const conv = engine.createConversation('root');
    const child = engine.appendChild(conv.rootId, 'assistant', 'leaf');

    expect(engine.getDescendants(child.id)).toEqual([]);
  });

  it('on the root of a 3-deep linear chain returns [child, grandchild] — root not included', () => {
    const conv = engine.createConversation('root');
    const child = engine.appendChild(conv.rootId, 'assistant', 'child');
    const grandchild = engine.appendChild(child.id, 'user', 'grandchild');

    const descendants = engine.getDescendants(conv.rootId);

    expect(descendants).toHaveLength(2);
    expect(descendants.map((n) => n.id)).toEqual([child.id, grandchild.id]);
    // Root must not appear in its own descendants
    expect(descendants.some((n) => n.id === conv.rootId)).toBe(false);
  });

  it('on a branched node returns all descendants in depth-first, createdAt-ascending order', () => {
    // Tree: root → A → B
    //                 → C
    const conv = engine.createConversation('root');
    const A = engine.appendChild(conv.rootId, 'assistant', 'A');
    const B = engine.appendChild(A.id, 'user', 'B'); // inserted before C
    const C = engine.appendChild(A.id, 'user', 'C');

    const descendants = engine.getDescendants(A.id);

    // Depth-first from A: B (B's subtree is empty), then C
    expect(descendants.map((n) => n.id)).toEqual([B.id, C.id]);
  });

  it('depth-first: visits a subtree fully before moving to the next sibling', () => {
    // Tree: root → A → B → D
    //                 → C
    const conv = engine.createConversation('root');
    const A = engine.appendChild(conv.rootId, 'assistant', 'A');
    const B = engine.appendChild(A.id, 'user', 'B'); // first child of A
    const C = engine.appendChild(A.id, 'user', 'C'); // second child of A
    const D = engine.appendChild(B.id, 'assistant', 'D'); // only child of B

    const descendants = engine.getDescendants(A.id);

    // Depth-first: visit B, then fully explore B's subtree (D), then visit C
    expect(descendants.map((n) => n.id)).toEqual([B.id, D.id, C.id]);
  });

  it('throws when the nodeId does not exist', () => {
    const fakeId = crypto.randomUUID();
    expect(() => engine.getDescendants(fakeId)).toThrow(`Node not found: ${fakeId}`);
  });
});

// ---------------------------------------------------------------------------
// getChildren
// ---------------------------------------------------------------------------

describe('Engine — getChildren', () => {
  let engine: Engine;

  beforeEach(() => {
    engine = createEngine(':memory:');
  });

  it('on a leaf node returns an empty array', () => {
    const conv = engine.createConversation('root');
    const leaf = engine.appendChild(conv.rootId, 'assistant', 'leaf');

    expect(engine.getChildren(leaf.id)).toEqual([]);
  });

  it('on a node with multiple children returns all of them', () => {
    const conv = engine.createConversation('root');
    const A = engine.appendChild(conv.rootId, 'user', 'A');
    const B = engine.appendChild(conv.rootId, 'user', 'B');
    const C = engine.appendChild(conv.rootId, 'user', 'C');

    const children = engine.getChildren(conv.rootId);

    expect(children).toHaveLength(3);
    const ids = children.map((n) => n.id);
    expect(ids).toContain(A.id);
    expect(ids).toContain(B.id);
    expect(ids).toContain(C.id);
  });

  it('throws when the nodeId does not exist', () => {
    const fakeId = crypto.randomUUID();
    expect(() => engine.getChildren(fakeId)).toThrow(`Node not found: ${fakeId}`);
  });
});
