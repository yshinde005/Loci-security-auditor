import type { Provider, ProviderStreamEvent, ToolCall } from '@loci/engine';
import { withRetry } from '../stream-errors.js';
import type { RetryConfig } from '../stream-errors.js';
import type { JsonLLogger } from '../logging/json-l-logger.js';
import type { FindingTracker } from '../findings/tracker.js';
import type { RecordedFinding } from '../findings/tracker.js';
import type { ChainRejectionStore } from './chain-rejection-store.js';
import type { ChainCandidate } from './types.js';
import { RECORD_CHAIN_TOOL } from '../tools/record-chain.js';
import { REJECT_CHAIN_TOOL } from '../tools/reject-chain.js';
import { ChainVerifierToolRouter } from '../tool-router/chain-verifier.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ChainVerifierDeps {
  provider: Provider;
  /** Pre-composed system prompt (chain verification prompt). */
  systemPrompt: string;
  /** Model ID, e.g. 'claude-haiku-4-5-20251001'. */
  model: string;
  findingTracker: FindingTracker;
  chainRejectionStore: ChainRejectionStore;
  logger?: JsonLLogger;
  /** Optional retry tuning. Absent fields use withRetry defaults. */
  retryConfig?: RetryConfig;
}

export interface ChainVerifierInput {
  candidate: ChainCandidate;
  /** The full RecordedFinding objects for each component_finding_id. */
  componentFindings: RecordedFinding[];
}

export interface ChainVerifierResult {
  verdict: 'record_chain' | 'reject_chain' | 'no_call';
  /** Finding or rejection ID when verdict is 'record_chain' or 'reject_chain'. */
  recordedId?: string;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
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
// User message rendering
// ---------------------------------------------------------------------------

function renderComponentFinding(f: RecordedFinding): string {
  const lines: string[] = [
    `=== COMPONENT FINDING: ${f.id} ===`,
    `Attack class: ${f.attack_class}`,
    `Severity: ${f.severity}`,
  ];
  if (f.cwe) lines.push(`CWE: ${f.cwe}`);
  lines.push(
    `Description: ${f.description}`,
    `PoC:`,
    `  Source: ${f.poc.source}`,
    `  Sink: ${f.poc.sink}`,
    `  Payload: ${f.poc.payload}`,
    `  Impact: ${f.poc.impact}`,
  );
  if (f.citations.length > 0) {
    lines.push(`Citations:`);
    for (const c of f.citations) {
      lines.push(`  - ${c.file}:${c.line} [${c.role}]: ${c.excerpt}`);
    }
  }
  return lines.join('\n');
}

/**
 * Build the user message for one chain verifier call.
 * Exported for testing.
 */
export function buildVerifierUserMessage(input: ChainVerifierInput): string {
  const { candidate, componentFindings } = input;

  const parts: string[] = [
    `=== CHAIN CANDIDATE: ${candidate.candidate_id} ===`,
    `Components: ${candidate.component_finding_ids.join(', ')}`,
    `Estimated combined severity: ${candidate.estimated_combined_severity}`,
    `Supervisor rationale: ${candidate.rationale}`,
    ``,
    `=== COMPONENT FINDINGS ===`,
    ``,
    componentFindings.map(renderComponentFinding).join('\n\n'),
  ];

  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

const DEFAULT_MAX_TOKENS = 4096;

/**
 * Single-shot chain verifier session for one candidate.
 *
 * Makes exactly one provider call with tool_choice: 'any' (forces either
 * `record_chain` or `reject_chain`), dispatches the tool call through the
 * router, and returns the verdict.
 *
 * If the model returns no tool call, verdict is 'no_call'.
 * If withRetry exhausts, the error propagates — orchestrator handles fallback.
 */
export async function runChainVerifier(
  deps: ChainVerifierDeps,
  input: ChainVerifierInput,
): Promise<ChainVerifierResult> {
  const { candidate, componentFindings } = input;
  const startedAt = Date.now();

  deps.logger?.log({
    type: 'chain_verifier_start',
    candidateId: candidate.candidate_id,
    componentCount: candidate.component_finding_ids.length,
    model: deps.model,
  });

  const router = new ChainVerifierToolRouter({
    candidateId: candidate.candidate_id,
    componentFindings,
    findingTracker: deps.findingTracker,
    chainRejectionStore: deps.chainRejectionStore,
    logger: deps.logger,
  });

  const userMessage = buildVerifierUserMessage(input);

  const turn = await withRetry(
    () => {
      const stream = deps.provider.streamCompletion({
        model: deps.model,
        systemPrompt: deps.systemPrompt,
        messages: [{ role: 'user', content: userMessage }],
        tools: [RECORD_CHAIN_TOOL, REJECT_CHAIN_TOOL],
        toolChoice: { type: 'any' },
        maxTokens: DEFAULT_MAX_TOKENS,
      });
      return accumulateTurn(stream);
    },
    {
      ...deps.retryConfig,
      logger: deps.logger,
      logEventType: 'chain_verifier_stream_retry',
      logContext: { candidateId: candidate.candidate_id },
    },
  );

  let verdict: ChainVerifierResult['verdict'];
  let recordedId: string | undefined;

  if (turn.toolCalls.length === 0) {
    verdict = 'no_call';
  } else {
    if (turn.toolCalls.length > 1) {
      deps.logger?.log({
        type: 'chain_verifier_unexpected_multi_call',
        candidateId: candidate.candidate_id,
        callCount: turn.toolCalls.length,
      });
    }
    // Dispatch only the first tool call
    const toolCall = turn.toolCalls[0]!;
    const result = router.handleToolCall(toolCall.name, toolCall.input);
    verdict = result.verdict;
    if (result.verdict !== 'no_call') {
      recordedId = result.recordedId;
    }
  }

  const durationMs = Date.now() - startedAt;

  deps.logger?.log({
    type: 'chain_verifier_complete',
    candidateId: candidate.candidate_id,
    verdict,
    inputTokens: turn.inputTokens,
    outputTokens: turn.outputTokens,
    durationMs,
  });

  return {
    verdict,
    recordedId,
    inputTokens: turn.inputTokens,
    outputTokens: turn.outputTokens,
    durationMs,
  };
}
