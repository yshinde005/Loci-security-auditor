import type {
  Provider,
  ProviderMessage,
  ToolCall,
  ToolResult,
} from '@loci/engine';
import { isTransientStreamError, withRetry } from '../stream-errors.js';
import type { RetryConfig } from '../stream-errors.js';
import type { ResolvedBudget } from './budget.js';
import { SpendTracker } from './spend-tracker.js';
import type { SupervisorToolRouter } from '../tool-router/supervisor.js';
import type { JsonLLogger } from '../logging/json-l-logger.js';
import type { HypothesisStore } from '../hypothesis-store.js';

// ---------------------------------------------------------------------------
// Engine subset — only what the loop needs
// ---------------------------------------------------------------------------

export interface LoopEngine {
  appendChild(
    parentId: string,
    role: 'assistant' | 'user',
    content: string,
    metadata?: Record<string, unknown>,
    toolCalls?: ToolCall[],
  ): { id: string };
  appendToolResults(parentNodeId: string, results: ToolResult[]): { id: string };
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface SupervisorLoopDeps {
  engine: LoopEngine;
  provider: Provider;
  initialNodeId: string;
  router: SupervisorToolRouter;
  /** Called once per phase transition to compose the phase-appropriate system prompt. */
  composePrompt: (phase: 'recon' | 'deep' | 'chain') => string;
  budget: ResolvedBudget;
  models: { supervisor: string };
  logger?: JsonLLogger;
  /** Optional shared spend tracker. If absent, a local one is created (tests). */
  spend?: SpendTracker;
  /** Returns the number of findings recorded so far. Used to classify stream
   *  errors that occur after progress has been made. */
  getFindingCount?: () => number;
  /** Required to support budget-forced recon termination. */
  hypothesisStore?: HypothesisStore;
  /** Run ID, passed through to HypothesisStore on forced termination. */
  runId?: string;
  /**
   * When true, the loop exits after recon's emit_hypothesis_list succeeds,
   * returning endReason: 'recon_complete_canonical'. The orchestrator's
   * per-hypothesis verifier loop then runs. Default: false.
   */
  useCanonicalVerifier?: boolean;
  /** Optional retry tuning. Absent fields use withRetry defaults (3 attempts, 5s base). */
  retryConfig?: RetryConfig;
}

export interface LoopRunResult {
  endReason: 'phase_complete' | 'budget_exhausted' | 'error' | 'no_progress' | 'stream_error_after_progress' | 'recon_complete_canonical' | 'recon_budget_exhausted_no_hypotheses';
  finalPhase: 'recon' | 'deep' | 'chain' | 'complete';
  /** Supervisor input tokens + executor input tokens billed this run. */
  tokenSpend: number;
  perPhaseSpend: { recon: number; deep: number; chain: number };
  turnCount: number;
  toolCallCount: number;
  supervisorTokens: number;
  executorInputTokens: number;
  executorOutputTokens: number;
  endMessage?: string;
}

// ---------------------------------------------------------------------------
// Message content helpers
// ---------------------------------------------------------------------------

/** Build the content for an assistant turn. Returns a block array when tool
 *  calls are present (Anthropic requires it), or a plain string otherwise. */
function assistantContent(
  text: string,
  calls: ToolCall[],
): ProviderMessage['content'] {
  if (calls.length === 0) {
    return text;
  }
  return [
    ...(text.length > 0 ? [{ type: 'text' as const, text }] : []),
    ...calls.map((c) => ({
      type: 'tool_use' as const,
      id: c.id,
      name: c.name,
      input: c.input,
    })),
  ];
}

/** Build the content for a tool-results user turn. */
function toolResultsContent(results: ToolResult[]): ProviderMessage['content'] {
  return results.map((r) => ({
    type: 'tool_result' as const,
    tool_use_id: r.toolUseId,
    content: r.content,
    is_error: r.isError,
  }));
}

// ---------------------------------------------------------------------------
// Stream accumulator
// ---------------------------------------------------------------------------

interface TurnResult {
  text: string;
  toolCalls: ToolCall[];
  inputTokens: number;
}

/** Consume a provider stream and return aggregated text, tool calls, and
 *  token usage. Falls back to a char-based estimate if the stream ends without
 *  emitting a usage event (guards against providers that omit it). */
async function accumulateTurn(
  stream: AsyncIterable<import('@loci/engine').ProviderStreamEvent>,
): Promise<TurnResult> {
  const textParts: string[] = [];
  const toolCalls: ToolCall[] = [];
  let inputTokens: number | undefined;

  for await (const event of stream) {
    if (event.type === 'textDelta') {
      textParts.push(event.delta);
    } else if (event.type === 'toolCall') {
      toolCalls.push(event.toolCall);
    } else if (event.type === 'usage') {
      inputTokens = event.usage.inputTokens;
    } else if (event.type === 'error') {
      throw new Error(`Provider stream error: ${event.message}`);
    }
    // 'done', 'toolCallParseError' — no action needed
  }

  const text = textParts.join('');

  // Fallback: estimate input tokens at 4 chars/token if no usage event arrived.
  if (inputTokens === undefined) {
    inputTokens = Math.ceil(text.length / 4);
  }

  return { text, toolCalls, inputTokens };
}

// ---------------------------------------------------------------------------
// Phase entry tracking — cumulative tokenSpend at the start of each phase
// ---------------------------------------------------------------------------

interface PhaseEntry {
  recon: number;
  deep: number | undefined;
  chain: number | undefined;
}

function computePerPhaseSpend(
  entry: PhaseEntry,
  tokenSpend: number,
): { recon: number; deep: number; chain: number } {
  return {
    recon: entry.deep !== undefined
      ? entry.deep - entry.recon
      : Math.max(0, tokenSpend - entry.recon),
    deep: entry.deep !== undefined
      ? (entry.chain !== undefined
        ? entry.chain - entry.deep
        : Math.max(0, tokenSpend - entry.deep))
      : 0,
    chain: entry.chain !== undefined
      ? Math.max(0, tokenSpend - entry.chain)
      : 0,
  };
}

// ---------------------------------------------------------------------------
// SupervisorLoop
// ---------------------------------------------------------------------------

/** Conservative estimate of first-turn input tokens — used only for predictive
 *  total-budget check before the very first turn (when lastInputTokens is 0). */
const INITIAL_TURN_ESTIMATE = 5_000;

/**
 * Runs the outer supervisor turn loop for an audit.
 *
 * The loop is the only place that mutates phase via budget-force; the router
 * still owns the currentPhase state. Normal phase advances come from the
 * model calling advance_phase; budget-forced advances call advancePhaseInternal.
 */
export class SupervisorLoop {
  private readonly engine: LoopEngine;
  private readonly provider: Provider;
  private readonly initialNodeId: string;
  private readonly router: SupervisorToolRouter;
  private readonly composePrompt: (phase: 'recon' | 'deep' | 'chain') => string;
  private readonly budget: ResolvedBudget;
  private readonly models: { supervisor: string };
  private readonly logger: JsonLLogger | undefined;
  private readonly spend: SpendTracker;
  private readonly getFindingCount: (() => number) | undefined;
  private readonly hypothesisStore: HypothesisStore | undefined;
  private readonly runId: string | undefined;
  private readonly useCanonicalVerifier: boolean;
  private readonly retryConfig: RetryConfig | undefined;
  private cachedPromptPhase: 'recon' | 'deep' | 'chain' | undefined;
  private cachedPrompt: string = '';

  constructor(deps: SupervisorLoopDeps) {
    this.engine = deps.engine;
    this.provider = deps.provider;
    this.initialNodeId = deps.initialNodeId;
    this.router = deps.router;
    this.composePrompt = deps.composePrompt;
    this.budget = deps.budget;
    this.models = deps.models;
    this.logger = deps.logger;
    this.spend = deps.spend ?? new SpendTracker();
    this.getFindingCount = deps.getFindingCount;
    this.hypothesisStore = deps.hypothesisStore;
    this.runId = deps.runId;
    this.useCanonicalVerifier = deps.useCanonicalVerifier ?? false;
    this.retryConfig = deps.retryConfig;
  }

  private getCurrentSystemPrompt(): string {
    const phase = this.router.currentPhase;
    if (phase === 'complete') {
      return this.cachedPrompt;
    }
    if (this.cachedPromptPhase !== phase) {
      this.cachedPrompt = this.composePrompt(phase);
      this.cachedPromptPhase = phase;
      this.logger?.log({
        type: 'prompt_recomposed',
        phase,
        promptLength: this.cachedPrompt.length,
      });
    }
    return this.cachedPrompt;
  }

  /** Run the loop from the initial node. The initial user message must already
   *  be the content of the initial node in the engine. */
  async run(initialUserMessage: string): Promise<LoopRunResult> {
    const messages: ProviderMessage[] = [
      { role: 'user', content: initialUserMessage },
    ];

    let currentNodeId = this.initialNodeId;

    // lastInputTokens: supervisor input tokens from the most recent turn.
    // Grows monotonically (full history is re-sent each turn). Used only as
    // the per-turn cost estimate for the predictive total-budget check.
    let lastInputTokens = 0;
    let lastTurnAskExecutorCount = 0;

    // phaseEntry[phase] = spend.totalInputTokens at the moment that phase began.
    // recon starts at 0; deep/chain are set on transition.
    const phaseEntry: PhaseEntry = { recon: 0, deep: undefined, chain: undefined };

    let turnCount = 0;
    let toolCallCount = 0;

    // Snapshot of all spend fields for return objects.
    const spendSnap = () => ({
      tokenSpend: this.spend.totalInputTokens,
      supervisorTokens: this.spend.supervisor,
      executorInputTokens: this.spend.executorInputTotal,
      executorOutputTokens: this.spend.executorOutputTotal,
    });

    for (;;) {
      // -----------------------------------------------------------------------
      // Predictive total budget check: bail if next turn would exceed the cap.
      // supervisorEstimate: last supervisor input tokens (grows monotonically);
      //   falls back to INITIAL_TURN_ESTIMATE before any turn has run.
      // estimatedExecutorCost: 5K per ask_executor call dispatched last turn.
      //   Per-call executor cost estimate. Based on run-001/002 data, average
      //   executor session input is ~6K tokens; 5K is conservative enough to
      //   catch overshoots without bailing on normal turns. Revisit if real-repo
      //   runs show larger executor sessions.
      // -----------------------------------------------------------------------
      const supervisorEstimate = lastInputTokens || INITIAL_TURN_ESTIMATE;
      const estimatedExecutorCost = lastTurnAskExecutorCount * 5_000;
      const estimate = supervisorEstimate + estimatedExecutorCost;
      const projectedSpend = this.spend.totalInputTokens + estimate;
      if (projectedSpend > this.budget.totalInputTokens) {
        this.logger?.log({
          type: 'budget_limit',
          scope: 'total',
          phase: this.router.currentPhase,
          tokensUsed: this.spend.totalInputTokens,
          supervisorEstimate,
          estimatedExecutorCost,
          projected: projectedSpend,
          limit: this.budget.totalInputTokens,
        });
        return {
          ...spendSnap(),
          endReason: 'budget_exhausted',
          finalPhase: this.router.currentPhase,
          perPhaseSpend: computePerPhaseSpend(phaseEntry, this.spend.totalInputTokens),
          turnCount,
          toolCallCount,
          endMessage: `Total budget would be exceeded by next turn (current ${this.spend.totalInputTokens} + supervisor est. ${supervisorEstimate} + executor est. ${estimatedExecutorCost} > cap ${this.budget.totalInputTokens})`,
        };
      }

      // -----------------------------------------------------------------------
      // Per-phase budget check — force action when phase spend approaches cap.
      // Only fires when turnCount > 0 (at least one turn has run), so the
      // INITIAL_TURN_ESTIMATE doesn't cause a pre-first-turn phase force.
      // -----------------------------------------------------------------------
      const currentPhase = this.router.currentPhase;
      if (currentPhase !== 'complete' && turnCount > 0) {
        const phaseCap = this.budget[`phase${capitalize(currentPhase)}` as keyof ResolvedBudget] as number;
        const phaseEntryTokens = currentPhase === 'recon'
          ? phaseEntry.recon
          : currentPhase === 'deep'
            ? (phaseEntry.deep ?? 0)
            : (phaseEntry.chain ?? 0);
        const phaseSpendSoFar = this.spend.totalInputTokens - phaseEntryTokens;
        const remainingPhaseBudget = phaseCap - phaseSpendSoFar;

        if (currentPhase === 'recon' && remainingPhaseBudget < this.budget.terminationReserveTokens) {
          // -----------------------------------------------------------------------
          // Recon termination reserve exhausted — inject a forced emit turn.
          // -----------------------------------------------------------------------
          this.logger?.log({
            type: 'recon_forced_termination',
            reason: 'budget_reserve',
            remainingPhaseBudget,
            terminationReserveTokens: this.budget.terminationReserveTokens,
            turnCount,
          });

          const syntheticContent =
            'Budget for recon is exhausted. You must call emit_hypothesis_list ' +
            'now with whatever hypotheses you have. Do not attempt further investigation.';

          // Persist synthetic user node to the tree so the verifier can see
          // that these hypotheses were emitted under budget pressure.
          const syntheticNode = this.engine.appendChild(
            currentNodeId,
            'user',
            syntheticContent,
            { synthetic: true, syntheticReason: 'budget-forced-termination' },
          );
          currentNodeId = syntheticNode.id;
          messages.push({ role: 'user', content: syntheticContent });

          const forcedActiveTools = this.router.getActiveTools('recon');
          const forcedStream = this.provider.streamCompletion({
            model: this.models.supervisor,
            systemPrompt: this.getCurrentSystemPrompt(),
            tools: forcedActiveTools,
            messages,
            toolChoice: { type: 'tool', name: 'emit_hypothesis_list' },
          });

          let forcedResult: TurnResult;
          try {
            forcedResult = await accumulateTurn(forcedStream);
          } catch (e: unknown) {
            forcedResult = { text: '', toolCalls: [], inputTokens: 0 };
          }

          turnCount += 1;
          this.spend.addSupervisorInput(forcedResult.inputTokens);

          this.logger?.log({
            type: 'supervisor_turn',
            turn: turnCount,
            phase: 'recon',
            inputTokens: forcedResult.inputTokens,
            totalTokenSpend: this.spend.totalInputTokens,
            toolCallNames: forcedResult.toolCalls.map((c) => c.name),
            toolCallCount: forcedResult.toolCalls.length,
            forced: true,
          });

          const forcedAssistantNode = this.engine.appendChild(
            currentNodeId,
            'assistant',
            forcedResult.text,
            {},
            forcedResult.toolCalls.length > 0 ? forcedResult.toolCalls : undefined,
          );
          currentNodeId = forcedAssistantNode.id;
          messages.push({
            role: 'assistant',
            content: assistantContent(forcedResult.text, forcedResult.toolCalls),
          });

          // Tell the router the current recon turn count so the emit handler
          // can validate evidence pointers against real turn numbers.
          this.router.setReconTurnCount(turnCount);

          // Find and dispatch the emit_hypothesis_list call (forced by tool_choice).
          const emitCall = forcedResult.toolCalls.find((c) => c.name === 'emit_hypothesis_list');
          const forcedToolResults: ToolResult[] = [];

          if (emitCall !== undefined) {
            const emitResult = await this.router.dispatch(emitCall, currentNodeId);
            forcedToolResults.push(emitResult);
            toolCallCount += 1;

            if (!emitResult.isError) {
              // Successful: router already set currentPhase = 'deep'.
              this.logger?.log({
                type: 'phase_advance',
                from: 'recon',
                to: 'deep',
                reason: 'budget_forced',
              });
            } else {
              // Router rejected the call (shouldn't happen with tool_choice, but defend).
              await this.handleEmergencyTermination(forcedResult.toolCalls);
              forcedToolResults[0] = emitResult;
            }
          } else {
            // Model did not produce an emit call despite tool_choice forcing.
            await this.handleEmergencyTermination(forcedResult.toolCalls);
            // Produce a stub result for any other tool calls in the response.
            for (const call of forcedResult.toolCalls) {
              forcedToolResults.push({
                toolUseId: call.id,
                content: 'Forced termination: recon budget exhausted.',
                isError: false,
              });
              toolCallCount += 1;
            }
          }

          if (forcedToolResults.length > 0) {
            const forcedResultsNode = this.engine.appendToolResults(currentNodeId, forcedToolResults);
            currentNodeId = forcedResultsNode.id;
            messages.push({ role: 'user', content: toolResultsContent(forcedToolResults) });
          }

          // Canonical verifier early exit: if use_canonical_verifier is active,
          // exit after budget-forced recon termination rather than advancing into
          // deep phase. Hypotheses emitted before or during the forced turn are
          // available for verifier sessions. If none were produced (forced emit
          // failed or returned an empty list), return a distinct endReason so the
          // orchestrator can surface an actionable message.
          if (this.useCanonicalVerifier) {
            const forcedHypothesisList = this.hypothesisStore?.get();
            if (forcedHypothesisList !== undefined && forcedHypothesisList.hypotheses.length > 0) {
              this.logger?.log({
                type: 'recon_complete_canonical',
                via: 'budget_forced',
                hypothesisCount: forcedHypothesisList.hypotheses.length,
                turnCount,
                toolCallCount,
                tokenSpend: this.spend.totalInputTokens,
              });
              return {
                ...spendSnap(),
                endReason: 'recon_complete_canonical',
                finalPhase: 'recon',
                perPhaseSpend: computePerPhaseSpend(phaseEntry, this.spend.totalInputTokens),
                turnCount,
                toolCallCount,
              };
            }
            this.logger?.log({
              type: 'recon_budget_exhausted_no_hypotheses',
              turnCount,
              toolCallCount,
              tokenSpend: this.spend.totalInputTokens,
            });
            return {
              ...spendSnap(),
              endReason: 'recon_budget_exhausted_no_hypotheses',
              finalPhase: 'recon',
              perPhaseSpend: computePerPhaseSpend(phaseEntry, this.spend.totalInputTokens),
              turnCount,
              toolCallCount,
              endMessage:
                'Recon exhausted budget before emitting a usable hypothesis list. ' +
                'Increase total_input_tokens or scope to a smaller subdirectory.',
            };
          }

          phaseEntry.deep = this.spend.totalInputTokens;
          continue;

        } else if (currentPhase !== 'recon' && phaseSpendSoFar >= phaseCap) {
          if (currentPhase === 'deep') {
            this.router.advancePhaseInternal('chain');
            phaseEntry.chain = this.spend.totalInputTokens;
            this.logger?.log({ type: 'phase_advance', from: 'deep', to: 'chain', reason: 'budget' });
          } else {
            // chain phase cap exhausted
            this.logger?.log({
              type: 'budget_limit',
              scope: 'phase',
              phase: 'chain',
              tokensUsed: phaseSpendSoFar,
              limit: phaseCap,
            });
            return {
              ...spendSnap(),
              endReason: 'budget_exhausted',
              finalPhase: 'complete',
              perPhaseSpend: computePerPhaseSpend(phaseEntry, this.spend.totalInputTokens),
              turnCount,
              toolCallCount,
              endMessage: 'Chain phase budget exhausted.',
            };
          }
          continue;
        }
      }

      // -----------------------------------------------------------------------
      // One supervisor turn
      // -----------------------------------------------------------------------
      const phaseAtTurnStart = this.router.currentPhase;
      const activeTools = this.router.getActiveTools(phaseAtTurnStart);
      let result: TurnResult;
      try {
        result = await withRetry(
          async () => {
            const stream = this.provider.streamCompletion({
              model: this.models.supervisor,
              systemPrompt: this.getCurrentSystemPrompt(),
              tools: activeTools,
              messages,
            });
            return accumulateTurn(stream);
          },
          {
            ...this.retryConfig,
            logger: this.logger,
            logEventType: 'stream_retry',
            logContext: { turn: turnCount + 1 },
          },
        );
      } catch (e: unknown) {
        const isTrans = isTransientStreamError(e);
        if (!isTrans) {
          // Non-transient error — log immediately.
          console.error('[loop] accumulateTurn threw:', e);
          if (e instanceof Error && e.stack) console.error(e.stack);
        }
        const hasProgress =
          this.router.currentPhase === 'complete' ||
          (this.getFindingCount?.() ?? 0) > 0;
        return {
          ...spendSnap(),
          endReason: isTrans
            ? (hasProgress ? 'stream_error_after_progress' : 'error')
            : 'error',
          finalPhase: this.router.currentPhase,
          perPhaseSpend: computePerPhaseSpend(phaseEntry, this.spend.totalInputTokens),
          turnCount,
          toolCallCount,
          endMessage: e instanceof Error ? e.message : String(e),
        };
      }

      turnCount += 1;
      this.spend.addSupervisorInput(result.inputTokens);
      lastInputTokens = result.inputTokens;
      lastTurnAskExecutorCount = result.toolCalls.filter((c) => c.name === 'ask_executor').length;

      this.logger?.log({
        type: 'supervisor_turn',
        turn: turnCount,
        phase: phaseAtTurnStart,
        inputTokens: result.inputTokens,
        totalTokenSpend: this.spend.totalInputTokens,
        toolCallNames: result.toolCalls.map((c) => c.name),
        toolCallCount: result.toolCalls.length,
      });

      // -----------------------------------------------------------------------
      // Persist assistant node (text + tool calls)
      // -----------------------------------------------------------------------
      const assistantNode = this.engine.appendChild(
        currentNodeId,
        'assistant',
        result.text,
        {},
        result.toolCalls.length > 0 ? result.toolCalls : undefined,
      );
      currentNodeId = assistantNode.id;

      messages.push({
        role: 'assistant',
        content: assistantContent(result.text, result.toolCalls),
      });

      // -----------------------------------------------------------------------
      // No tool calls — decide whether we're done
      // -----------------------------------------------------------------------
      if (result.toolCalls.length === 0) {
        if (this.router.currentPhase === 'complete') {
          return {
            ...spendSnap(),
            endReason: 'phase_complete',
            finalPhase: 'complete',
            perPhaseSpend: computePerPhaseSpend(phaseEntry, this.spend.totalInputTokens),
            turnCount,
            toolCallCount,
          };
        }
        return {
          ...spendSnap(),
          endReason: 'no_progress',
          finalPhase: this.router.currentPhase,
          perPhaseSpend: computePerPhaseSpend(phaseEntry, this.spend.totalInputTokens),
          turnCount,
          toolCallCount,
        };
      }

      // -----------------------------------------------------------------------
      // Dispatch tool calls
      // -----------------------------------------------------------------------
      // Keep the router's recon turn count in sync so emit_hypothesis_list can
      // validate evidence pointer citations against real turn numbers.
      this.router.setReconTurnCount(turnCount);
      const phaseBeforeDispatch = this.router.currentPhase;
      const toolResults: ToolResult[] = [];
      for (const call of result.toolCalls) {
        this.logger?.log({
          type: 'tool_dispatch',
          turn: turnCount,
          toolName: call.name,
          toolId: call.id,
          inputExcerpt: JSON.stringify(call.input).slice(0, 500),
        });

        const toolResult = await this.router.dispatch(call, currentNodeId);
        this.logger?.log({
          type: 'tool_result',
          turn: turnCount,
          toolName: call.name,
          toolId: call.id,
          isError: toolResult.isError,
          contentExcerpt: toolResult.content.slice(0, 500),
        });
        toolResults.push(toolResult);
        toolCallCount += 1;
      }
      const phaseAfterDispatch = this.router.currentPhase;
      if (phaseAfterDispatch !== phaseBeforeDispatch) {
        if (phaseAfterDispatch === 'deep') phaseEntry.deep = this.spend.totalInputTokens;
        else if (phaseAfterDispatch === 'chain') phaseEntry.chain = this.spend.totalInputTokens;
        this.logger?.log({
          type: 'phase_advance',
          from: phaseBeforeDispatch,
          to: phaseAfterDispatch,
          reason: 'model',
        });
      }

      // -----------------------------------------------------------------------
      // Persist tool results node and advance message history
      // -----------------------------------------------------------------------
      const toolResultsNode = this.engine.appendToolResults(currentNodeId, toolResults);
      currentNodeId = toolResultsNode.id;

      messages.push({
        role: 'user',
        content: toolResultsContent(toolResults),
      });

      // -----------------------------------------------------------------------
      // Canonical verifier early exit: if recon just completed via
      // emit_hypothesis_list and the flag is set, exit now so the
      // orchestrator's per-hypothesis verifier loop runs next.
      // -----------------------------------------------------------------------
      if (
        phaseBeforeDispatch === 'recon' &&
        phaseAfterDispatch === 'deep' &&
        this.useCanonicalVerifier
      ) {
        this.logger?.log({
          type: 'recon_complete_canonical',
          turnCount,
          toolCallCount,
          tokenSpend: this.spend.totalInputTokens,
        });
        return {
          ...spendSnap(),
          endReason: 'recon_complete_canonical',
          finalPhase: 'recon',
          perPhaseSpend: computePerPhaseSpend(phaseEntry, this.spend.totalInputTokens),
          turnCount,
          toolCallCount,
        };
      }
    }
  }

  /**
   * Called when the forced-termination turn fails to produce a valid
   * emit_hypothesis_list call. Persists an empty HypothesisList and advances
   * the phase, so the run can continue into deep analysis with an empty baseline.
   */
  private async handleEmergencyTermination(toolCalls: ToolCall[]): Promise<void> {
    this.logger?.log({
      type: 'EMERGENCY_TERMINATION',
      reason: 'forced_emit_failed',
      toolCallNames: toolCalls.map((c) => c.name),
    });

    if (this.hypothesisStore !== undefined && this.runId !== undefined) {
      this.hypothesisStore.save(this.runId, {
        hypotheses: [],
        reconSummary: 'Emergency termination: forced emit_hypothesis_list call failed.',
        unexplored: [],
      });
    }

    this.router.advancePhaseInternal('deep');
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

