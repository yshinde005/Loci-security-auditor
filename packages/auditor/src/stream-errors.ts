import { StreamInactivityError } from '@loci/engine';

export { StreamInactivityError };

export function isTransientStreamError(e: unknown): boolean {
  if (e instanceof StreamInactivityError) return true;
  return e instanceof Error && /stream error|terminated|aborted|stalled/i.test(e.message);
}

// ---------------------------------------------------------------------------
// withRetry
// ---------------------------------------------------------------------------

/**
 * Retry tuning knobs. Subset of WithRetryOpts exposed for loop configuration.
 * Pass from AuditConfig.budget → loop constructors → withRetry calls.
 */
export interface RetryConfig {
  /** Total attempts including the initial one. Default 3. */
  maxAttempts?: number;
  /** Base delay in ms for exponential backoff. Default 5000. */
  baseDelayMs?: number;
}

export interface WithRetryOpts {
  /** Total attempts including the initial one. Default 3. */
  maxAttempts?: number;
  /** Base delay in ms for exponential backoff. Default 5000. */
  baseDelayMs?: number;
  /** Predicate to determine if an error is transient. Default isTransientStreamError. */
  isTransient?: (e: unknown) => boolean;
  /** Optional logger for retry events. Method syntax is intentional — bivariant checking lets JsonLLogger satisfy this interface. */
  logger?: { log(event: Record<string, unknown>): void };
  /** Log event type for retry events, e.g., 'executor_stream_retry'. */
  logEventType?: string;
  /** Optional context fields included in retry log events. Fixed fields (type, attempt, nextDelayMs, error) win on collision. */
  logContext?: Record<string, unknown>;
}

/**
 * Execute fn with exponential-backoff retry on transient errors.
 *
 * Behavior:
 * - On success: return the result.
 * - On non-transient error: throw immediately (no retries).
 * - On transient error: log a retry event, wait baseDelayMs * 2^(attempt-1),
 *   try again. Repeat up to maxAttempts total attempts.
 * - On final failure: throw the last error.
 *
 * Delay schedule (default 5000 ms base, 3 attempts):
 *   Attempt 1 fails → wait 5 000 ms → attempt 2
 *   Attempt 2 fails → wait 10 000 ms → attempt 3
 *   Attempt 3 fails → throw
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: WithRetryOpts = {},
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 5000;
  const isTransient = opts.isTransient ?? isTransientStreamError;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastError = e;
      if (!isTransient(e) || attempt === maxAttempts) {
        throw e;
      }
      const delayMs = baseDelayMs * Math.pow(2, attempt - 1);
      if (opts.logger && opts.logEventType) {
        opts.logger.log({
          ...opts.logContext,
          type: opts.logEventType,
          attempt,
          nextDelayMs: delayMs,
          error: e instanceof Error ? e.message : String(e),
        });
      }
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
  }
  // Unreachable: every loop iteration either returns or throws.
  throw lastError;
}
