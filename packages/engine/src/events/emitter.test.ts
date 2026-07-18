import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from './emitter.js';

// ---------------------------------------------------------------------------
// 1. Basic pub/sub
// ---------------------------------------------------------------------------

describe('EventEmitter — basic pub/sub', () => {
  it('calls a registered handler with the emitted event', () => {
    const emitter = new EventEmitter<{ value: number }>();
    const handler = vi.fn();
    emitter.on(handler);
    emitter.emit({ value: 42 });
    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith({ value: 42 });
  });

  it('calls all registered handlers when an event is emitted', () => {
    const emitter = new EventEmitter<string>();
    const h1 = vi.fn();
    const h2 = vi.fn();
    const h3 = vi.fn();
    emitter.on(h1);
    emitter.on(h2);
    emitter.on(h3);
    emitter.emit('hello');
    expect(h1).toHaveBeenCalledWith('hello');
    expect(h2).toHaveBeenCalledWith('hello');
    expect(h3).toHaveBeenCalledWith('hello');
  });

  it('on() returns an unsubscribe function that stops future calls', () => {
    const emitter = new EventEmitter<number>();
    const handler = vi.fn();
    const unsubscribe = emitter.on(handler);
    emitter.emit(1);
    expect(handler).toHaveBeenCalledTimes(1);
    unsubscribe();
    emitter.emit(2);
    expect(handler).toHaveBeenCalledTimes(1); // still 1 — not called again
  });

  it('emit() with no handlers is a no-op', () => {
    const emitter = new EventEmitter<string>();
    expect(() => emitter.emit('ignored')).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 2. Idempotent unsubscribe
// ---------------------------------------------------------------------------

describe('EventEmitter — idempotent unsubscribe', () => {
  it('calling unsubscribe twice does not throw', () => {
    const emitter = new EventEmitter<null>();
    const unsubscribe = emitter.on(() => {});
    unsubscribe();
    expect(() => unsubscribe()).not.toThrow();
  });

  it('calling unsubscribe twice has no additional effect', () => {
    const emitter = new EventEmitter<number>();
    const handler = vi.fn();
    const unsubscribe = emitter.on(handler);
    emitter.emit(1);
    unsubscribe();
    unsubscribe(); // second call — no-op
    emitter.emit(2);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('unsubscribing then re-subscribing the same handler works correctly', () => {
    const emitter = new EventEmitter<number>();
    const handler = vi.fn();
    const unsub1 = emitter.on(handler);
    emitter.emit(1);
    unsub1();
    emitter.emit(2); // handler not called
    const unsub2 = emitter.on(handler);
    emitter.emit(3); // handler called again
    unsub2();
    emitter.emit(4); // handler not called
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenNthCalledWith(1, 1);
    expect(handler).toHaveBeenNthCalledWith(2, 3);
  });
});

// ---------------------------------------------------------------------------
// 3. Error isolation
// ---------------------------------------------------------------------------

describe('EventEmitter — error isolation', () => {
  beforeEach(() => {
    // Suppress console.error output during these tests.
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('a throwing handler does not prevent other handlers from being called', () => {
    const emitter = new EventEmitter<string>();
    const before = vi.fn();
    const bad = vi.fn(() => { throw new Error('boom'); });
    const after = vi.fn();
    emitter.on(before);
    emitter.on(bad);
    emitter.on(after);
    emitter.emit('event');
    expect(before).toHaveBeenCalledOnce();
    expect(bad).toHaveBeenCalledOnce();
    expect(after).toHaveBeenCalledOnce();
  });

  it('a throwing handler does not propagate the error to emit()', () => {
    const emitter = new EventEmitter<null>();
    emitter.on(() => { throw new Error('handler error'); });
    expect(() => emitter.emit(null)).not.toThrow();
  });

  it('logs to console.error when a handler throws', () => {
    const emitter = new EventEmitter<null>();
    const err = new Error('expected');
    emitter.on(() => { throw err; });
    emitter.emit(null);
    expect(console.error).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// 4. Concurrent modification during emission
// ---------------------------------------------------------------------------

describe('EventEmitter — concurrent modification', () => {
  it('a handler that subscribes a new handler: new handler not called this emit, called next emit', () => {
    const emitter = new EventEmitter<number>();
    const lateHandler = vi.fn();
    emitter.on(() => {
      emitter.on(lateHandler); // subscribe during emission
    });
    emitter.emit(1);
    expect(lateHandler).not.toHaveBeenCalled(); // not in this emit's snapshot
    emitter.emit(2);
    expect(lateHandler).toHaveBeenCalledOnce();
    expect(lateHandler).toHaveBeenCalledWith(2);
  });

  it('a handler that unsubscribes another handler: targeted handler still called this emit', () => {
    const emitter = new EventEmitter<number>();
    const target = vi.fn();
    let unsubTarget: () => void;
    emitter.on(() => {
      unsubTarget(); // remove target during emission
    });
    unsubTarget = emitter.on(target);
    emitter.emit(1);
    // target was in the snapshot, so it fires despite being unsubscribed mid-emit
    expect(target).toHaveBeenCalledTimes(1);
    emitter.emit(2);
    // target is no longer subscribed
    expect(target).toHaveBeenCalledTimes(1);
  });

  it('a handler that unsubscribes itself: completes current emit, not called on next emit', () => {
    const emitter = new EventEmitter<number>();
    const selfRemoving = vi.fn();
    let unsubSelf: () => void;
    unsubSelf = emitter.on((event) => {
      selfRemoving(event);
      unsubSelf(); // remove self during emission
    });
    emitter.emit(1);
    expect(selfRemoving).toHaveBeenCalledTimes(1);
    emitter.emit(2);
    expect(selfRemoving).toHaveBeenCalledTimes(1); // not called again
  });
});

// ---------------------------------------------------------------------------
// 5. Type safety (compile-time only)
// ---------------------------------------------------------------------------

describe('EventEmitter — type safety', () => {
  it('accepts a discriminated union type and handlers can narrow via the type field', () => {
    type Event = { type: 'a'; value: number } | { type: 'b'; label: string };
    const emitter = new EventEmitter<Event>();

    const received: Event[] = [];
    emitter.on((event) => {
      if (event.type === 'a') {
        // TypeScript knows event.value is number here
        received.push({ type: 'a', value: event.value });
      } else {
        // TypeScript knows event.label is string here
        received.push({ type: 'b', label: event.label });
      }
    });

    emitter.emit({ type: 'a', value: 1 });
    emitter.emit({ type: 'b', label: 'hello' });

    expect(received).toEqual([
      { type: 'a', value: 1 },
      { type: 'b', label: 'hello' },
    ]);
  });
});
