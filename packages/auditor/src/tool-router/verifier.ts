import { RECORD_FINDING_TOOL, REJECT_HYPOTHESIS_TOOL } from '@loci/engine';
import type { ToolCall, ToolDefinition, ToolResult } from '@loci/engine';
import type { FindingTracker, FindingInput } from '../findings/tracker.js';
import type { RejectionStore } from '../findings/rejection-store.js';
import type { JsonLLogger } from '../logging/json-l-logger.js';
import type { RejectHypothesisInput } from '../tools/reject-hypothesis.js';
import { validateToolInput } from './validate.js';
import type { InputSchema } from './validate.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface VerifierToolRouterDeps {
  hypothesisId: string;
  findingTracker: FindingTracker;
  rejectionStore: RejectionStore;
  runId: string;
  logger?: JsonLLogger;
}

export type VerifierVerdict = 'finding' | 'rejection' | null;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function ok(toolUseId: string, content: string): ToolResult {
  return { toolUseId, content, isError: false };
}

function err(toolUseId: string, content: string): ToolResult {
  return { toolUseId, content, isError: true };
}

// Pre-compiled schema references (reuse ajv cache across instances).
const RECORD_FINDING_SCHEMA = RECORD_FINDING_TOOL.input_schema as InputSchema;
const REJECT_HYPOTHESIS_SCHEMA = REJECT_HYPOTHESIS_TOOL.input_schema as InputSchema;

// ---------------------------------------------------------------------------
// VerifierToolRouter
// ---------------------------------------------------------------------------

/**
 * Dispatches the verifier's two tool calls: record_finding and reject_hypothesis.
 *
 * Each verifier session judges exactly one hypothesis. The router enforces a
 * one-verdict-per-session contract: once either tool succeeds the session is
 * closed; subsequent calls return an error.
 *
 * Validation layers (in dispatch order):
 *   1. Verdict gate — reject if verdict already reached
 *   2. Schema validation via ajv
 *   3. Verifier-specific rules (V1-V4)
 *   4. Persist via FindingTracker or RejectionStore
 */
export class VerifierToolRouter {
  private readonly _hypothesisId: string;
  private readonly _findingTracker: FindingTracker;
  private readonly _rejectionStore: RejectionStore;
  private readonly _logger: JsonLLogger | undefined;
  private _verdict: VerifierVerdict = null;

  constructor(deps: VerifierToolRouterDeps) {
    this._hypothesisId = deps.hypothesisId;
    this._findingTracker = deps.findingTracker;
    this._rejectionStore = deps.rejectionStore;
    this._logger = deps.logger;
  }

  /** Returns the verifier's two tools, both always active. */
  getActiveTools(): ToolDefinition[] {
    return [RECORD_FINDING_TOOL, REJECT_HYPOTHESIS_TOOL];
  }

  /** The hypothesis ID this session is judging. */
  get hypothesisId(): string {
    return this._hypothesisId;
  }

  /** True after the first successful tool dispatch. */
  get verdictReached(): boolean {
    return this._verdict !== null;
  }

  /** The verdict, or null if none reached yet. */
  get verdict(): VerifierVerdict {
    return this._verdict;
  }

  /** Dispatch a single tool call from the verifier session. */
  async dispatch(call: ToolCall, parentNodeId: string): Promise<ToolResult> {
    this._logger?.log({
      type: 'verifier_tool_dispatch',
      toolName: call.name,
      toolId: call.id,
      hypothesisId: this._hypothesisId,
      inputExcerpt: JSON.stringify(call.input).slice(0, 200),
    });

    let result: ToolResult;

    if (this._verdict !== null) {
      result = err(
        call.id,
        `A verdict has already been reached for this hypothesis (verdict: ${this._verdict}). The verifier may emit exactly one tool call per session.`,
      );
    } else if (call.name === 'record_finding') {
      result = this.handleRecordFinding(call, parentNodeId);
    } else if (call.name === 'reject_hypothesis') {
      result = this.handleRejectHypothesis(call, parentNodeId);
    } else {
      result = err(
        call.id,
        `Unknown tool '${call.name}'. The verifier may only call 'record_finding' or 'reject_hypothesis'.`,
      );
    }

    this._logger?.log({
      type: 'verifier_tool_result',
      toolName: call.name,
      toolId: call.id,
      isError: result.isError,
      contentExcerpt: result.content.slice(0, 200),
      verdict: this._verdict,
    });

    return result;
  }

  // ---------------------------------------------------------------------------
  // Handlers
  // ---------------------------------------------------------------------------

  private handleRecordFinding(call: ToolCall, parentNodeId: string): ToolResult {
    // Step 1 — schema validation
    const validation = validateToolInput('record_finding', RECORD_FINDING_SCHEMA, call.input);
    if (!validation.ok) {
      return err(call.id, `Invalid input for record_finding: ${validation.errors.join('; ')}`);
    }

    const input = validation.value as FindingInput & { hypothesis_id?: string };

    // V1 — hypothesis_id required for verifier calls
    if (input.hypothesis_id === undefined) {
      return err(
        call.id,
        'The verifier must include hypothesis_id when calling record_finding. The engine-side schema marks this field optional for backward compatibility with supervisor-routed calls, but the verifier router requires it.',
      );
    }

    // V2 — hypothesis_id must match this session's hypothesis
    if (input.hypothesis_id !== this._hypothesisId) {
      return err(
        call.id,
        `hypothesis_id mismatch. This verifier session is judging '${this._hypothesisId}'; record_finding was called with '${input.hypothesis_id}'. Each verifier session may only record findings for its assigned hypothesis.`,
      );
    }

    const finding = this._findingTracker.record(input as FindingInput, {
      nodeId: parentNodeId,
      phase: 'verify',
      // The verifier IS the verification step — findings it records are verified by design.
      initialVerificationStatus: 'verified',
    });
    this._verdict = 'finding';

    return ok(
      call.id,
      `Finding recorded for hypothesis ${this._hypothesisId}. ID: ${finding.id}. Severity: ${finding.severity}. Verification status: ${finding.verification.status}.`,
    );
  }

  private handleRejectHypothesis(call: ToolCall, parentNodeId: string): ToolResult {
    // Step 1 — schema validation
    const validation = validateToolInput('reject_hypothesis', REJECT_HYPOTHESIS_SCHEMA, call.input);
    if (!validation.ok) {
      return err(call.id, `Invalid input for reject_hypothesis: ${validation.errors.join('; ')}`);
    }

    const input = validation.value as RejectHypothesisInput;

    // V3 — hypothesis_id must match this session's hypothesis
    if (input.hypothesis_id !== this._hypothesisId) {
      return err(
        call.id,
        `hypothesis_id mismatch. This verifier session is judging '${this._hypothesisId}'; reject_hypothesis was called with '${input.hypothesis_id}'.`,
      );
    }

    // V4a — safe_pattern_detected requires safe_pattern_citation
    if (input.safe_pattern_detected !== undefined && input.safe_pattern_citation === undefined) {
      return err(
        call.id,
        'safe_pattern_citation is required when safe_pattern_detected is set. Provide the file, line, and excerpt of the code making the attack impossible.',
      );
    }

    // V4b — safe_pattern_citation requires safe_pattern_detected
    if (input.safe_pattern_citation !== undefined && input.safe_pattern_detected === undefined) {
      return err(
        call.id,
        'safe_pattern_detected is required when safe_pattern_citation is set. Categorize the safe pattern (sanitizer, trust_boundary, type_check, etc.) so the rejection is filterable.',
      );
    }

    const rejection = this._rejectionStore.record(input, { nodeId: parentNodeId });
    this._verdict = 'rejection';

    const truncatedReason = input.reason.length > 150
      ? `${input.reason.slice(0, 150)}...`
      : input.reason;

    return ok(
      call.id,
      `Hypothesis ${this._hypothesisId} rejected. ID: ${rejection.id}. Reason: ${truncatedReason}. Safe pattern: ${input.safe_pattern_detected ?? 'none'}.`,
    );
  }
}
