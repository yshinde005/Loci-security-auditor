import type { Provider, ProviderStreamEvent, ToolCall } from '@loci/engine';
import { withRetry } from '../stream-errors.js';
import type { RetryConfig } from '../stream-errors.js';
import type { JsonLLogger } from '../logging/json-l-logger.js';
import type { ChainCandidateStore } from './chain-candidate-store.js';
import type { ChainCandidate } from './types.js';
import { EMIT_CHAIN_CANDIDATES_TOOL } from '../tools/emit-chain-candidates.js';
import type { EmitChainCandidatesInput } from '../tools/emit-chain-candidates.js';
import { validateToolInput } from '../tool-router/validate.js';
import type { InputSchema } from '../tool-router/validate.js';
import type { RecordedFinding } from '../findings/tracker.js';
import type { RecordedRejection } from '../findings/rejection-store.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ChainSupervisorDeps {
  provider: Provider;
  /** Pre-composed system prompt (chain phase supervisor prompt). */
  systemPrompt: string;
  /** Model ID, e.g. 'claude-sonnet-4-6'. */
  model: string;
  candidateStore: ChainCandidateStore;
  logger?: JsonLLogger;
  /** Optional retry tuning. Absent fields use withRetry defaults (3 attempts, 5 s base). */
  retryConfig?: RetryConfig;
}

export interface ChainSupervisorInput {
  /** All confirmed findings from the verifier phase (phase: 'verify'). */
  findings: RecordedFinding[];
  /** All real verifier-produced rejections — synthetic ones excluded by caller. */
  rejections: RecordedRejection[];
}

export interface ChainSupervisorResult {
  candidates: ChainCandidate[];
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

function renderFinding(f: RecordedFinding): string {
  const lines: string[] = [
    `=== FINDING: ${f.id} ===`,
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
  if (f.poc.intermediate) {
    lines.push(`  Intermediate: ${f.poc.intermediate}`);
  }
  if (f.citations.length > 0) {
    lines.push(`Citations:`);
    for (const c of f.citations) {
      lines.push(`  - ${c.file}:${c.line} [${c.role}]: ${c.excerpt}`);
    }
  }
  return lines.join('\n');
}

function renderRejection(r: RecordedRejection): string {
  const lines: string[] = [
    `=== REJECTION: ${r.id} (hypothesis: ${r.hypothesisId}) ===`,
    `Reason: ${r.reason}`,
  ];
  if (r.safePatternDetected) {
    lines.push(`Safe pattern: ${r.safePatternDetected}`);
  }
  return lines.join('\n');
}

/**
 * Build the user message for the chain supervisor call.
 * Exported for testing.
 */
export function buildSupervisorUserMessage(input: ChainSupervisorInput): string {
  const parts: string[] = ['=== CONFIRMED FINDINGS ===\n'];

  if (input.findings.length === 0) {
    parts.push('(none)');
  } else {
    parts.push(input.findings.map(renderFinding).join('\n\n'));
  }

  if (input.rejections.length > 0) {
    parts.push(
      '\n\n=== VERIFIER REJECTIONS ===',
      '(These provide reasoning context only — rejection IDs cannot be chain components.)\n',
      input.rejections.map(renderRejection).join('\n\n'),
    );
  }

  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

const SCHEMA = EMIT_CHAIN_CANDIDATES_TOOL.input_schema as InputSchema;

const DEFAULT_MAX_TOKENS = 4096;

/**
 * Single-shot chain supervisor session.
 *
 * Makes exactly one provider call with tool_choice forced to
 * `emit_chain_candidates`, validates the emitted input, records candidates
 * in the store, and returns. Does NOT flush the store to disk — the
 * orchestrator does that at phase completion.
 */
export async function runChainSupervisor(
  deps: ChainSupervisorDeps,
  input: ChainSupervisorInput,
): Promise<ChainSupervisorResult> {
  const startedAt = Date.now();

  deps.logger?.log({
    type: 'chain_supervisor_start',
    model: deps.model,
    findingCount: input.findings.length,
    rejectionCount: input.rejections.length,
  });

  const userMessage = buildSupervisorUserMessage(input);

  const turn = await withRetry(
    () => {
      const stream = deps.provider.streamCompletion({
        model: deps.model,
        systemPrompt: deps.systemPrompt,
        messages: [{ role: 'user', content: userMessage }],
        tools: [EMIT_CHAIN_CANDIDATES_TOOL],
        toolChoice: { type: 'tool', name: 'emit_chain_candidates' },
        maxTokens: DEFAULT_MAX_TOKENS,
      });
      return accumulateTurn(stream);
    },
    {
      ...deps.retryConfig,
      logger: deps.logger,
      logEventType: 'chain_supervisor_stream_retry',
    },
  );

  if (turn.toolCalls.length === 0) {
    throw new Error(
      'Chain supervisor did not call emit_chain_candidates. No tool call in response.',
    );
  }

  const toolCall = turn.toolCalls[0]!;
  const validation = validateToolInput<EmitChainCandidatesInput>(
    'emit_chain_candidates',
    SCHEMA,
    toolCall.input,
  );
  if (!validation.ok) {
    throw new Error(
      `Chain supervisor emitted an invalid emit_chain_candidates call: ${validation.errors.join('; ')}`,
    );
  }

  // Record in store (in-memory only — orchestrator flushes at phase completion)
  deps.candidateStore.record(validation.value);

  const candidates = deps.candidateStore.getAll();
  const durationMs = Date.now() - startedAt;

  deps.logger?.log({
    type: 'chain_supervisor_complete',
    model: deps.model,
    candidateCount: candidates.length,
    inputTokens: turn.inputTokens,
    outputTokens: turn.outputTokens,
    durationMs,
  });

  return {
    candidates,
    inputTokens: turn.inputTokens,
    outputTokens: turn.outputTokens,
    durationMs,
  };
}
