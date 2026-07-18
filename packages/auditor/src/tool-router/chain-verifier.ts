import { RECORD_CHAIN_TOOL, REJECT_CHAIN_TOOL } from '../tools/index.js';
import type { RecordChainInput } from '../tools/record-chain.js';
import type { RejectChainInput } from '../tools/reject-chain.js';
import type { FindingTracker, FindingInput } from '../findings/tracker.js';
import type { ChainRejectionStore } from '../chain/chain-rejection-store.js';
import type { RecordedFinding } from '../findings/tracker.js';
import type { JsonLLogger } from '../logging/json-l-logger.js';
import { validateToolInput } from './validate.js';
import type { InputSchema } from './validate.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ChainVerifierToolRouterDeps {
  /** The candidate ID this session is verifying. */
  candidateId: string;
  /** The component findings cited in the candidate. */
  componentFindings: RecordedFinding[];
  findingTracker: FindingTracker;
  chainRejectionStore: ChainRejectionStore;
  logger?: JsonLLogger;
}

export type ChainVerifierVerdict = 'record_chain' | 'reject_chain' | 'no_call';

export type HandleToolCallResult =
  | { verdict: 'record_chain'; recordedId: string }
  | { verdict: 'reject_chain'; recordedId: string }
  | { verdict: 'no_call'; reason: string };

// ---------------------------------------------------------------------------
// Pre-compiled schema references
// ---------------------------------------------------------------------------

const RECORD_CHAIN_SCHEMA = RECORD_CHAIN_TOOL.input_schema as InputSchema;
const REJECT_CHAIN_SCHEMA = REJECT_CHAIN_TOOL.input_schema as InputSchema;

// ---------------------------------------------------------------------------
// ChainVerifierToolRouter
// ---------------------------------------------------------------------------

/**
 * Validates and dispatches the chain verifier's two tool calls:
 * `record_chain` and `reject_chain`.
 *
 * Each chain verifier session judges exactly one candidate. The router
 * enforces a one-call-per-session contract: a second `handleToolCall`
 * invocation throws.
 *
 * Unlike `VerifierToolRouter`, this router does not return `ToolResult`
 * objects — chain verifier sessions are single-shot and do not feed
 * results back to the model for a follow-up turn.
 *
 * Auto-downgrade is delegated to `FindingTracker.record()`, which
 * applies `PLACEHOLDER_RE` to all poc fields including `poc.intermediate`.
 * This router passes `initialVerificationStatus: 'verified'`; the tracker
 * overrides it to 'unverified' if any PoC field is incomplete.
 */
export class ChainVerifierToolRouter {
  private readonly _candidateId: string;
  private readonly _componentFindings: RecordedFinding[];
  private readonly _findingTracker: FindingTracker;
  private readonly _chainRejectionStore: ChainRejectionStore;
  private readonly _logger: JsonLLogger | undefined;
  private _verdict: ChainVerifierVerdict | undefined = undefined;

  constructor(deps: ChainVerifierToolRouterDeps) {
    this._candidateId = deps.candidateId;
    this._componentFindings = deps.componentFindings;
    this._findingTracker = deps.findingTracker;
    this._chainRejectionStore = deps.chainRejectionStore;
    this._logger = deps.logger;
  }

  /** The verdict, or undefined if no tool call has been processed yet. */
  get verdict(): ChainVerifierVerdict | undefined {
    return this._verdict;
  }

  /**
   * Handle a single tool call from the chain verifier stream.
   *
   * @throws If called a second time on the same router instance.
   * @throws If the tool name is neither 'record_chain' nor 'reject_chain'.
   */
  handleToolCall(toolName: string, input: unknown): HandleToolCallResult {
    if (this._verdict !== undefined) {
      throw new Error(
        `ChainVerifierToolRouter: handleToolCall called twice on the same instance ` +
          `(candidateId: ${this._candidateId}, existing verdict: ${this._verdict}). ` +
          `Each chain verifier session may call exactly one tool.`,
      );
    }

    if (toolName === 'record_chain') {
      return this._handleRecordChain(input);
    } else if (toolName === 'reject_chain') {
      return this._handleRejectChain(input);
    } else {
      throw new Error(
        `ChainVerifierToolRouter: unknown tool '${toolName}'. ` +
          `The chain verifier may only call 'record_chain' or 'reject_chain'.`,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Handlers
  // ---------------------------------------------------------------------------

  private _handleRecordChain(input: unknown): HandleToolCallResult {
    const validation = validateToolInput<RecordChainInput>(
      'record_chain',
      RECORD_CHAIN_SCHEMA,
      input,
    );
    if (!validation.ok) {
      const reason = `Invalid input for record_chain: ${validation.errors.join('; ')}`;
      this._verdict = 'no_call';
      return { verdict: 'no_call', reason };
    }

    const raw = validation.value;

    // Validate candidate_id matches this session
    if (raw.candidate_id !== this._candidateId) {
      const reason =
        `candidate_id mismatch: this session is verifying '${this._candidateId}'; ` +
        `record_chain was called with '${raw.candidate_id}'.`;
      this._verdict = 'no_call';
      return { verdict: 'no_call', reason };
    }

    // Validate all component_finding_ids are present in componentFindings
    const knownIds = new Set(this._componentFindings.map((f) => f.id));
    const unknownIds = raw.component_finding_ids.filter((id) => !knownIds.has(id));
    if (unknownIds.length > 0) {
      const reason =
        `component_finding_ids contains unknown finding IDs: ${unknownIds.join(', ')}. ` +
        `Valid IDs for this candidate: ${[...knownIds].join(', ')}.`;
      this._verdict = 'no_call';
      return { verdict: 'no_call', reason };
    }

    // Build FindingInput and delegate auto-downgrade to FindingTracker.record()
    const findingInput: FindingInput = {
      attack_class: raw.attack_class,
      severity: raw.combined_severity,
      cwe: raw.cwe,
      description: raw.description,
      poc: {
        source: raw.poc.source,
        intermediate: raw.poc.intermediate,
        sink: raw.poc.sink,
        payload: raw.poc.payload,
        impact: raw.poc.impact,
      },
      citations: raw.citations,
      chain_of: raw.component_finding_ids,
    };

    const nodeId = `chain-verifier-${this._candidateId}`;
    const finding = this._findingTracker.record(findingInput, {
      nodeId,
      phase: 'chain',
      initialVerificationStatus: 'verified',
    });

    this._verdict = 'record_chain';

    this._logger?.log({
      type: 'chain_finding_recorded',
      id: finding.id,
      candidateId: this._candidateId,
      severity: finding.severity,
      verificationStatus: finding.verification.status,
    });

    return { verdict: 'record_chain', recordedId: finding.id };
  }

  private _handleRejectChain(input: unknown): HandleToolCallResult {
    const validation = validateToolInput<RejectChainInput>(
      'reject_chain',
      REJECT_CHAIN_SCHEMA,
      input,
    );
    if (!validation.ok) {
      const reason = `Invalid input for reject_chain: ${validation.errors.join('; ')}`;
      this._verdict = 'no_call';
      return { verdict: 'no_call', reason };
    }

    const raw = validation.value;

    // Validate candidate_id matches this session
    if (raw.candidate_id !== this._candidateId) {
      const reason =
        `candidate_id mismatch: this session is verifying '${this._candidateId}'; ` +
        `reject_chain was called with '${raw.candidate_id}'.`;
      this._verdict = 'no_call';
      return { verdict: 'no_call', reason };
    }

    const nodeId = `chain-verifier-${this._candidateId}`;
    const rejection = this._chainRejectionStore.record(
      {
        candidate_id: raw.candidate_id,
        reason: raw.reason,
        incompatibility_type: raw.incompatibility_type,
      },
      { nodeId },
    );

    this._verdict = 'reject_chain';

    this._logger?.log({
      type: 'chain_rejection_recorded',
      id: rejection.id,
      candidateId: this._candidateId,
      incompatibilityType: rejection.incompatibilityType,
    });

    return { verdict: 'reject_chain', recordedId: rejection.id };
  }
}
