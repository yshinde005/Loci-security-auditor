/**
 * A generic synchronous event emitter.
 *
 * Holds a set of handler functions subscribed via {@link on}. When
 * {@link emit} is called, every current handler receives the event
 * synchronously before emit returns.
 *
 * Designed to be the internal pub/sub bus for the engine. The engine holds
 * one instance typed to {@link EngineEvent} and exposes its {@link on} method
 * as the public subscription API.
 */
export class EventEmitter<T> {
  private readonly handlers: Set<(event: T) => void> = new Set();

  /**
   * Delivers {@link event} to all currently subscribed handlers.
   *
   * Execution is synchronous — all handlers are called before emit returns.
   *
   * A snapshot of the handler set is taken at the start of each emit call.
   * Handlers added during emission are not called until the next emit.
   * Handlers removed during emission are still called if they were in the
   * snapshot (the unsubscription takes effect on subsequent emits only).
   *
   * If a handler throws, the error is caught and logged to console.error, and
   * the remaining handlers in the snapshot continue to be called. The error
   * does not propagate to the emit caller.
   */
  emit(event: T): void {
    // Snapshot before iterating so concurrent add/remove during emission
    // cannot affect this call.
    const snapshot = [...this.handlers];
    for (const handler of snapshot) {
      try {
        handler(event);
      } catch (error) {
        console.error('[EventEmitter] a handler threw during emit:', error);
      }
    }
  }

  /**
   * Subscribes {@link handler} to all future emits.
   *
   * Returns an unsubscribe function. Calling it removes the handler. Calling
   * it more than once is safe — subsequent calls are no-ops.
   *
   * The handler takes effect on the next emit, not any emit currently in
   * progress. If a handler subscribes a new handler during an in-flight emit,
   * the new handler will not receive the current event but will receive
   * subsequent ones.
   *
   * If a handler unsubscribes another handler (or itself) during an in-flight
   * emit, the unsubscribed handler will still receive the current event (it
   * was in the snapshot) but will not receive subsequent ones.
   */
  on(handler: (event: T) => void): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }
}
