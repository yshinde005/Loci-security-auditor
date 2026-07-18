import { describe, it, expect, vi, afterEach } from 'vitest';
import { withRetry, isTransientStreamError, StreamInactivityError } from './stream-errors.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type LogEvent = Record<string, unknown>;

function makeLogger() {
  const events: LogEvent[] = [];
  return { events, logger: { log: (e: LogEvent) => events.push(e) } };
}

// ---------------------------------------------------------------------------
// withRetry
// ---------------------------------------------------------------------------

describe('withRetry', () => {
  // Restore real timers after every test so fake-timer state never leaks.
  afterEach(() => vi.useRealTimers());

  // Test 1 — Multi-attempt succeeds eventually
  it('returns the result when a later attempt succeeds', async () => {
    let calls = 0;
    const fn = async () => {
      calls++;
      if (calls < 3) throw new StreamInactivityError('stalled');
      return 'success';
    };
    const { events, logger } = makeLogger();

    vi.useFakeTimers();
    const promise = withRetry(fn, {
      maxAttempts: 3,
      baseDelayMs: 5000,
      logger,
      logEventType: 'test_retry',
    });
    await vi.advanceTimersByTimeAsync(5000);   // fires after attempt 1
    await vi.advanceTimersByTimeAsync(10000);  // fires after attempt 2
    const result = await promise;

    expect(result).toBe('success');
    expect(calls).toBe(3);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ type: 'test_retry', attempt: 1, nextDelayMs: 5000 });
    expect(events[1]).toMatchObject({ type: 'test_retry', attempt: 2, nextDelayMs: 10000 });
  });

  // Test 2 — Multi-attempt exhausts and throws
  it('throws the last error after all attempts fail', async () => {
    const fn = async () => { throw new StreamInactivityError('stalled'); };
    const { events, logger } = makeLogger();

    vi.useFakeTimers();
    // Attach .rejects immediately so the promise is never "unhandled".
    const expectation = expect(
      withRetry(fn, {
        maxAttempts: 3,
        baseDelayMs: 5000,
        logger,
        logEventType: 'test_retry',
      }),
    ).rejects.toThrow(StreamInactivityError);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(10000);
    await expectation;

    // Two retry events: between attempt 1→2 and 2→3.
    expect(events).toHaveLength(2);
  });

  // Test 3 — Non-transient bails immediately
  it('throws immediately on non-transient errors with no retries', async () => {
    let calls = 0;
    const fn = async () => {
      calls++;
      throw new Error('Some non-transient failure');
    };
    const { events, logger } = makeLogger();

    await expect(
      withRetry(fn, { maxAttempts: 3, baseDelayMs: 5000, logger, logEventType: 'test_retry' }),
    ).rejects.toThrow('Some non-transient failure');

    expect(calls).toBe(1);
    expect(events).toHaveLength(0);
  });

  // Test 4 — Backoff delays observed via fake timers
  it('uses exponential backoff between attempts', async () => {
    let calls = 0;
    const callTimes: number[] = [];
    const fn = async () => {
      callTimes.push(Date.now());
      calls++;
      if (calls < 3) throw new StreamInactivityError('stalled');
      return 'ok';
    };

    vi.useFakeTimers();
    const promise = withRetry(fn, { maxAttempts: 3, baseDelayMs: 100 });
    await vi.advanceTimersByTimeAsync(100);  // first backoff (100 * 2^0)
    await vi.advanceTimersByTimeAsync(200);  // second backoff (100 * 2^1)
    await promise;

    expect(callTimes).toHaveLength(3);
    expect(callTimes[1]! - callTimes[0]!).toBeGreaterThanOrEqual(100);
    expect(callTimes[2]! - callTimes[1]!).toBeGreaterThanOrEqual(200);
  });

  // Edge cases

  it('uses the default isTransientStreamError when isTransient is not provided', async () => {
    let calls = 0;
    const fn = async () => {
      calls++;
      if (calls < 2) throw new StreamInactivityError('stalled');
      return 'ok';
    };

    vi.useFakeTimers();
    const promise = withRetry(fn, { baseDelayMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    const result = await promise;

    expect(result).toBe('ok');
    expect(calls).toBe(2);
  });

  it('logContext fields are included in retry log events and fixed fields win on collision', async () => {
    const fn = async () => { throw new StreamInactivityError('stalled'); };
    const { events, logger } = makeLogger();

    vi.useFakeTimers();
    // Attach .rejects immediately so the promise is never "unhandled".
    const expectation = expect(
      withRetry(fn, {
        maxAttempts: 2,
        baseDelayMs: 100,
        logger,
        logEventType: 'test_retry',
        logContext: { hypothesisId: 'h_001', attempt: 999 },  // 'attempt: 999' must be overridden
      }),
    ).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(100);
    await expectation;

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'test_retry',
      attempt: 1,          // fixed field wins over logContext's attempt: 999
      hypothesisId: 'h_001',
    });
    expect(events[0]!['attempt']).toBe(1);
  });

  it('maxAttempts of 1 means no retries at all', async () => {
    let calls = 0;
    const fn = async () => {
      calls++;
      throw new StreamInactivityError('stalled');
    };

    await expect(
      withRetry(fn, { maxAttempts: 1, baseDelayMs: 100 }),
    ).rejects.toThrow(StreamInactivityError);

    expect(calls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// isTransientStreamError (existing behaviour, regression guard)
// ---------------------------------------------------------------------------

describe('isTransientStreamError', () => {
  it('returns true for StreamInactivityError', () => {
    expect(isTransientStreamError(new StreamInactivityError('timeout'))).toBe(true);
  });

  it('returns true for Error with matching message patterns', () => {
    expect(isTransientStreamError(new Error('Provider stream error: ...'))).toBe(true);
    expect(isTransientStreamError(new Error('stream terminated by server'))).toBe(true);
    expect(isTransientStreamError(new Error('connection aborted'))).toBe(true);
    expect(isTransientStreamError(new Error('stream stalled'))).toBe(true);
  });

  it('returns false for non-transient errors', () => {
    expect(isTransientStreamError(new Error('internal server error'))).toBe(false);
    expect(isTransientStreamError(new Error('not found'))).toBe(false);
    expect(isTransientStreamError(null)).toBe(false);
    expect(isTransientStreamError('string error')).toBe(false);
  });
});
