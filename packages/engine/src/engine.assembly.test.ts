/**
 * Tests for Engine.assembleContext — the function that translates the
 * conversation ancestry into a Message[] for a model API call.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { createEngine, Engine } from './engine.js';

// ---------------------------------------------------------------------------
// 1–4. Basic linear assembly
// ---------------------------------------------------------------------------

describe('Engine — assembleContext — basic linear assembly', () => {
  let engine: Engine;

  beforeEach(() => {
    engine = createEngine(':memory:');
  });

  it('root node returns a single user message with its content', () => {
    const conv = engine.createConversation('opening question');

    const messages = engine.assembleContext(conv.rootId);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toEqual({ role: 'user', content: 'opening question' });
  });

  it('3-deep linear chain returns [user, assistant, user] in chronological order', () => {
    const conv = engine.createConversation('first question');
    const assistant = engine.appendChild(conv.rootId, 'assistant', 'first answer');
    const followUp = engine.appendChild(assistant.id, 'user', 'follow-up question');

    const messages = engine.assembleContext(followUp.id);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toEqual({ role: 'user', content: 'first question' });
    expect(messages[1]).toEqual({ role: 'assistant', content: 'first answer' });
    expect(messages[2]).toEqual({ role: 'user', content: 'follow-up question' });
  });

  it('leaf in a branched tree returns only the path to that leaf', () => {
    // Tree: root → A → B
    //                 → C
    const conv = engine.createConversation('root');
    const A = engine.appendChild(conv.rootId, 'assistant', 'A');
    const B = engine.appendChild(A.id, 'user', 'B');
    const C = engine.appendChild(A.id, 'user', 'C');

    const messages = engine.assembleContext(B.id);

    expect(messages).toHaveLength(3);
    expect(messages.map((m) => m.content)).toEqual(['root', 'A', 'B']);
    expect(messages.some((m) => m.content === C.content)).toBe(false);
  });

  it('throws when nodeId does not exist', () => {
    const fakeId = crypto.randomUUID();
    expect(() => engine.assembleContext(fakeId)).toThrow(`Node not found: ${fakeId}`);
  });
});

// ---------------------------------------------------------------------------
// 5–8. Role translation
// ---------------------------------------------------------------------------

describe('Engine — assembleContext — role translation', () => {
  let engine: Engine;

  beforeEach(() => {
    engine = createEngine(':memory:');
  });

  it('a synthesis node in the ancestry is translated to an assistant message', () => {
    // Tree: root → synthesis → user (query)
    const conv = engine.createConversation('start');
    const synthesis = engine.createSynthesisNode(conv.rootId, 'synth output', []);
    const follow = engine.appendChild(synthesis.id, 'user', 'follow-up');

    const messages = engine.assembleContext(follow.id);

    expect(messages).toHaveLength(3);
    expect(messages[1]).toEqual({ role: 'assistant', content: 'synth output' });
  });

  it('a synthesis node as the requested node appears as the final assistant message', () => {
    const conv = engine.createConversation('start');
    const synthesis = engine.createSynthesisNode(conv.rootId, 'combined insight', []);

    const messages = engine.assembleContext(synthesis.id);

    expect(messages).toHaveLength(2);
    expect(messages[1]).toEqual({ role: 'assistant', content: 'combined insight' });
  });

  it('a system role node produces a system message at the front of the array', () => {
    // Tree: root (user) → system → user (query)
    const conv = engine.createConversation('preamble');
    const sysNode = engine.appendChild(conv.rootId, 'system', 'be concise');
    const query = engine.appendChild(sysNode.id, 'user', 'what is 2+2');

    const messages = engine.assembleContext(query.id);

    // system message is always first, regardless of ancestry position
    expect(messages[0]).toEqual({ role: 'system', content: 'be concise' });
    expect(messages).toHaveLength(3); // [system, user(preamble), user(query)]
  });

  it('multiple system role nodes have their contents concatenated with newlines', () => {
    // Tree: root (user) → sys1 → sys2 → user (query)
    const conv = engine.createConversation('root');
    const sys1 = engine.appendChild(conv.rootId, 'system', 'part one');
    const sys2 = engine.appendChild(sys1.id, 'system', 'part two');
    const query = engine.appendChild(sys2.id, 'user', 'question');

    const messages = engine.assembleContext(query.id);

    expect(messages[0]).toEqual({ role: 'system', content: 'part one\npart two' });
    expect(messages).toHaveLength(3); // [system, user(root), user(question)]
  });
});

// ---------------------------------------------------------------------------
// 9–10. Anchor interaction
// ---------------------------------------------------------------------------

describe('Engine — assembleContext — anchor interaction', () => {
  let engine: Engine;

  beforeEach(() => {
    engine = createEngine(':memory:');
  });

  it('respects the anchor: messages start from the anchor node, not the tree root', () => {
    const conv = engine.createConversation('root');
    const A = engine.appendChild(conv.rootId, 'assistant', 'A response');
    const B = engine.appendChild(A.id, 'user', 'B question');

    engine.setAnchor(conv.id, A.id);
    const messages = engine.assembleContext(B.id);

    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual({ role: 'assistant', content: 'A response' });
    expect(messages[1]).toEqual({ role: 'user', content: 'B question' });
  });

  it('anchor set at the requested node returns a single message', () => {
    const conv = engine.createConversation('root');
    const A = engine.appendChild(conv.rootId, 'user', 'anchored question');

    engine.setAnchor(conv.id, A.id);
    const messages = engine.assembleContext(A.id);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toEqual({ role: 'user', content: 'anchored question' });
  });
});

// ---------------------------------------------------------------------------
// 11–15. Sentence-level branch framing
// ---------------------------------------------------------------------------

describe('Engine — assembleContext — sentence-level branch framing', () => {
  let engine: Engine;

  beforeEach(() => {
    engine = createEngine(':memory:');
  });

  it('a user node with branchedFrom produces a framed message', () => {
    const conv = engine.createConversation('root');
    const asst = engine.appendChild(conv.rootId, 'assistant', 'hello world');
    // branch from 'hello world', span covers 'world' (offsets 6–11)
    const branch = engine.branchFrom(asst.id, 'tell me more', { start: 6, end: 11 });

    const messages = engine.assembleContext(branch.id);

    const branchMsg = messages[messages.length - 1]!;
    expect(branchMsg.role).toBe('user');
    expect(branchMsg.content).toContain('world');
    expect(branchMsg.content).toContain('tell me more');
    // Must not be the raw content alone
    expect(branchMsg.content).not.toBe('tell me more');
  });

  it('framing uses <span> tags around the span text, followed by a blank line', () => {
    const conv = engine.createConversation('root');
    const asst = engine.appendChild(conv.rootId, 'assistant', 'hello world');
    const branch = engine.branchFrom(asst.id, 'my response', { start: 6, end: 11 });

    const messages = engine.assembleContext(branch.id);
    const content = messages[messages.length - 1]!.content;

    expect(content).toBe(
      '[Following up specifically on this part of the previous response: <span>world</span>]\n\nmy response',
    );
  });

  it('out-of-range end offset throws a clear error', () => {
    const conv = engine.createConversation('root');
    const asst = engine.appendChild(conv.rootId, 'assistant', 'Hi'); // length 2
    // end=10 is beyond content length=2; branchFrom stores without validating
    const branch = engine.branchFrom(asst.id, 'response', { start: 0, end: 10 });

    expect(() => engine.assembleContext(branch.id)).toThrow('out of range');
  });

  it('zero-width span (start === end) produces framing with an empty span, not an error', () => {
    const conv = engine.createConversation('root');
    const asst = engine.appendChild(conv.rootId, 'assistant', 'hello');
    const branch = engine.branchFrom(asst.id, 'response', { start: 2, end: 2 });

    const messages = engine.assembleContext(branch.id);
    const content = messages[messages.length - 1]!.content;

    expect(content).toContain('<span></span>');
    expect(content).toContain('response');
  });

  it('a user node without branchedFrom is passed through unframed', () => {
    const conv = engine.createConversation('root');
    const plain = engine.appendChild(conv.rootId, 'user', 'plain message');

    const messages = engine.assembleContext(plain.id);
    const lastMsg = messages[messages.length - 1]!;

    expect(lastMsg).toEqual({ role: 'user', content: 'plain message' });
  });
});

// ---------------------------------------------------------------------------
// 16–18. Forward-looking parameters
// ---------------------------------------------------------------------------

describe('Engine — assembleContext — forward-looking parameters', () => {
  let engine: Engine;

  beforeEach(() => {
    engine = createEngine(':memory:');
  });

  it('non-empty additionalReferences throws "not yet implemented"', () => {
    const conv = engine.createConversation('root');
    const fakeRef = crypto.randomUUID();

    expect(() =>
      engine.assembleContext(conv.rootId, { additionalReferences: [fakeRef] }),
    ).toThrow('not yet implemented');
  });

  it('empty additionalReferences array does not throw', () => {
    const conv = engine.createConversation('root');

    expect(() =>
      engine.assembleContext(conv.rootId, { additionalReferences: [] }),
    ).not.toThrow();
  });

  it('maxTokens is accepted and causes no error', () => {
    const conv = engine.createConversation('root');

    expect(() =>
      engine.assembleContext(conv.rootId, { maxTokens: 4096 }),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 19–20. Edge cases
// ---------------------------------------------------------------------------

describe('Engine — assembleContext — edge cases', () => {
  it('a node with empty string content produces an empty-content message', () => {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('root');
    const empty = engine.appendChild(conv.rootId, 'assistant', '');

    const messages = engine.assembleContext(empty.id);

    expect(messages[messages.length - 1]).toEqual({ role: 'assistant', content: '' });
  });

  it('two calls on the same node return equal results (no hidden state)', () => {
    const engine = createEngine(':memory:');
    const conv = engine.createConversation('root');
    const asst = engine.appendChild(conv.rootId, 'assistant', 'reply');
    const user = engine.appendChild(asst.id, 'user', 'follow-up');

    const first = engine.assembleContext(user.id);
    const second = engine.assembleContext(user.id);

    expect(second).toEqual(first);
  });
});
