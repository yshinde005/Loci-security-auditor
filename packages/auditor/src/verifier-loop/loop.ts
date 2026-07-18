import type { Provider, ProviderStreamEvent, ToolCall } from '@loci/engine';
import { withRetry } from '../stream-errors.js';
import type { RetryConfig } from '../stream-errors.js';
import type { VerifierToolRouter } from '../tool-router/verifier.js';
import type { JsonLLogger } from '../logging/json-l-logger.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface VerifierLoopDeps {
  provider: Provider;
  model: string;
  systemPrompt: string;
  /** Hypothesis text plus pre-fetched code context (caller constructs this). */
  userMessage: string;
  router: VerifierToolRouter;
  maxTokens?: number;
  logger?: JsonLLogger;
  /** Optional retry tuning. Absent fields use withRetry defaults (3 attempts, 5s base). */
  retryConfig?: RetryConfig;
  /**
   * Whether gatherCallers was invoked for this hypothesis. Forwarded from the
   * prefetch CodeContext so the verifier_run_complete event carries caller telemetry
   * without the verifier loop needing to know about prefetch internals.
   */
  callersSearched?: boolean;
  /** Whether caller results were truncated (cap or budget). */
  callersTruncated?: boolean;
}

export type VerifierRunVerdict = 'finding' | 'rejection' | 'no_call';

export interface VerifierRunResult {
  verdict: VerifierRunVerdict;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  /** Pulled from the router for caller convenience. */
  hypothesisId: string;
}

// ---------------------------------------------------------------------------
// Stream accumulator
// ---------------------------------------------------------------------------

interface TurnResult {
  toolCalls: ToolCall[];
  inputTokens: number;
  outputTokens: number;
}

async function accumulateTurn(
  stream: AsyncIterable<ProviderStreamEvent>,
): Promise<TurnResult> {
  const toolCalls: ToolCall[] = [];
  let inputTokens = 0;
  let outputTokens = 0;

  for await (const event of stream) {
    if (event.type === 'toolCall') {
      toolCalls.push(event.toolCall);
    } else if (event.type === 'usage') {
      inputTokens = event.usage.inputTokens;
      outputTokens = event.usage.outputTokens;
    } else if (event.type === 'error') {
      throw new Error(`Provider stream error: ${event.message}`);
    }
    // 'textDelta', 'done', 'toolCallParseError' — no action needed
  }

  return { toolCalls, inputTokens, outputTokens };
}

// ---------------------------------------------------------------------------
// VerifierLoop
// ---------------------------------------------------------------------------

const DEFAULT_MAX_TOKENS = 4096;

/**
 * Single-shot verifier driver for one hypothesis.
 *
 * Makes exactly one provider call with tool_choice: 'any', dispatches the
 * resulting tool call (record_finding or reject_hypothesis) through the router,
 * and returns the verdict. No retries, no follow-up turns.
 *
 * If the model ignores the tool_choice instruction, or the router rejects the
 * call, the verdict is 'no_call'. The orchestrator (Step 7) decides what to
 * do with 'no_call' outcomes.
 */
export class VerifierLoop {
  private readonly _provider: Provider;
  private readonly _model: string;
  private readonly _systemPrompt: string;
  private readonly _userMessage: string;
  private readonly _router: VerifierToolRouter;
  private readonly _maxTokens: number;
  private readonly _logger: JsonLLogger | undefined;
  private readonly _retryConfig: RetryConfig | undefined;
  private readonly _callersSearched: boolean;
  private readonly _callersTruncated: boolean;

  constructor(deps: VerifierLoopDeps) {
    this._provider = deps.provider;
    this._model = deps.model;
    this._systemPrompt = deps.systemPrompt;
    this._userMessage = deps.userMessage;
    this._router = deps.router;
    this._maxTokens = deps.maxTokens ?? DEFAULT_MAX_TOKENS;
    this._logger = deps.logger;
    this._retryConfig = deps.retryConfig;
    this._callersSearched = deps.callersSearched ?? false;
    this._callersTruncated = deps.callersTruncated ?? false;
  }

  async run(parentNodeId: string): Promise<VerifierRunResult> {
    const startedAt = Date.now();

    this._logger?.log({
      type: 'verifier_run_start',
      hypothesisId: this._router.hypothesisId,
      model: this._model,
    });

    const turn = await withRetry(
      () => this.consumeVerifierStream(),
      {
        ...this._retryConfig,
        logger: this._logger,
        logEventType: 'verifier_stream_retry',
        logContext: { hypothesisId: this._router.hypothesisId },
      },
    );

    let verdict: VerifierRunVerdict;

    if (turn.toolCalls.length === 0) {
      // Case A: model returned no tool calls despite tool_choice: 'any'
      verdict = 'no_call';
    } else {
      if (turn.toolCalls.length > 1) {
        // Case C: unexpected multiple tool calls — dispatch only the first
        this._logger?.log({
          type: 'verifier_unexpected_multi_call',
          hypothesisId: this._router.hypothesisId,
          callCount: turn.toolCalls.length,
        });
      }
      // Case B + C: dispatch the first tool call
      await this._router.dispatch(turn.toolCalls[0], parentNodeId);
      // If the router rejected the call (V1-V4 failure), verdict stays null → 'no_call'
      verdict = this._router.verdict ?? 'no_call';
    }

    const durationMs = Date.now() - startedAt;

    this._logger?.log({
      type: 'verifier_run_complete',
      hypothesisId: this._router.hypothesisId,
      verdict,
      inputTokens: turn.inputTokens,
      outputTokens: turn.outputTokens,
      durationMs,
      callersSearched: this._callersSearched,
      callersTruncated: this._callersTruncated,
    });

    return {
      verdict,
      inputTokens: turn.inputTokens,
      outputTokens: turn.outputTokens,
      durationMs,
      hypothesisId: this._router.hypothesisId,
    };
  }

  private consumeVerifierStream(): Promise<TurnResult> {
    const stream = this._provider.streamCompletion({
      model: this._model,
      systemPrompt: this._systemPrompt,
      messages: [{ role: 'user', content: this._userMessage }],
      tools: this._router.getActiveTools(),
      toolChoice: { type: 'any' },
      maxTokens: this._maxTokens,
    });
    return accumulateTurn(stream);
  }
}
