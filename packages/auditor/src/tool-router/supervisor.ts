import { validateToolInput } from './validate.js';
import type { InputSchema } from './validate.js';
import type { FindingTracker, FindingInput } from '../findings/tracker.js';
import { SUPERVISOR_TOOLS } from '@loci/engine';
import type { ToolCall, ToolDefinition, ToolResult } from '@loci/engine';
import type { ExecutorBridge } from '../executor-bridge/bridge.js';
import { EMIT_HYPOTHESIS_LIST_TOOL } from '../tools/emit-hypothesis-list.js';
import type { EmitHypothesisListInput } from '../tools/emit-hypothesis-list.js';
import type { HypothesisStore } from '../hypothesis-store.js';

/** Subset of @loci/engine Engine used by this router. */
export interface RouterEngine {
  branchFrom(parentId: string, content: string, branchedFrom?: undefined, metadata?: Record<string, unknown>, branchHypothesis?: string): { id: string };
  abandonBranch(nodeId: string, reason: string): void;
  setAnchor(conversationId: string, nodeId: string | null): void;
  createSynthesisNode(parentId: string, content: string, references: string[]): { id: string };
  getNode(id: string): { id: string; parentId: string | null };
  getChildren(nodeId: string): Array<{ id: string }>;
}

// ---------------------------------------------------------------------------
// Audit phases
// ---------------------------------------------------------------------------

type Phase = 'recon' | 'deep' | 'chain' | 'complete';

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

export interface SupervisorRouterDeps {
  engine: RouterEngine;
  conversationId: string;
  findings: FindingTracker;
  /** Optional — if absent, ask_executor is not added to toolNames. */
  executorBridge?: ExecutorBridge;
  /** Called after each executor session completes with the session's token counts. */
  onExecutorSpend?: (inputTokens: number, outputTokens: number) => void;
  /** Optional — required to handle emit_hypothesis_list calls. */
  hypothesisStore?: HypothesisStore;
  /** Run ID passed to HypothesisStore.save. Required when hypothesisStore is provided. */
  runId?: string;
}

// ---------------------------------------------------------------------------
// Input schemas — derived from the canonical SUPERVISOR_TOOLS in @loci/engine,
// plus the auditor-local emit_hypothesis_list tool.
// ---------------------------------------------------------------------------

const SUPERVISOR_TOOL_SCHEMAS: Record<string, InputSchema> = {
  ...Object.fromEntries(SUPERVISOR_TOOLS.map((t) => [t.name, t.input_schema as InputSchema])),
  [EMIT_HYPOTHESIS_LIST_TOOL.name]: EMIT_HYPOTHESIS_LIST_TOOL.input_schema as InputSchema,
};

/** Tools available in every phase. */
const BASE_TOOLS: ToolDefinition[] = SUPERVISOR_TOOLS;

/** Additional tools registered only during recon. */
const RECON_ONLY_TOOLS: ToolDefinition[] = [EMIT_HYPOTHESIS_LIST_TOOL];

// ---------------------------------------------------------------------------
// Input types (subset of fields used by each handler)
// ---------------------------------------------------------------------------

interface BranchInput {
  from_node_id?: string;
  hypothesis: string;
  subsystem?: string;
}

interface AbandonInput {
  node_id?: string;
  reason: string;
}

interface AnchorInput {
  node_id?: string;
}

interface SynthesizeInput {
  source_node_ids?: string[];
  recent_count?: number;
  summary: string;
}

interface AdvancePhaseInput {
  to_phase: 'deep' | 'chain' | 'complete';
  rationale: string;
}

interface AskExecutorInput {
  question: string;
  scope_hint?: string;
  context_excerpt?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function ok(toolUseId: string, content: string): ToolResult {
  return { toolUseId, content, isError: false };
}

function err(toolUseId: string, content: string): ToolResult {
  return { toolUseId, content, isError: true };
}

// ---------------------------------------------------------------------------
// Synthesize source resolution
// ---------------------------------------------------------------------------

function resolveSynthesizeSources(
  input: SynthesizeInput,
  currentNodeId: string,
  engine: RouterEngine,
): string[] {
  if (Array.isArray(input.source_node_ids) && input.source_node_ids.length > 0) {
    return input.source_node_ids;
  }
  const recentCount = input.recent_count ?? 3;
  const currentNode = engine.getNode(currentNodeId);
  const parentId = currentNode.parentId;
  if (parentId === null) {
    // currentNode IS the root — synthesize from its children instead
    const children = engine.getChildren(currentNodeId);
    return children.slice(-recentCount).map((c) => c.id);
  }
  const siblings = engine.getChildren(parentId);
  return siblings.slice(-recentCount).map((s) => s.id);
}

// ---------------------------------------------------------------------------
// SupervisorToolRouter
// ---------------------------------------------------------------------------

/**
 * Dispatches supervisor tool calls to engine mutations and the finding tracker.
 *
 * `ask_executor` is intentionally absent — it will be added in Step 5b when
 * the executor bridge exists.
 *
 * currentNodeId is passed per-dispatch (not captured at construction time)
 * because the supervisor loop advances the current node on every turn.
 */
export class SupervisorToolRouter {
  private readonly engine: RouterEngine;
  private readonly conversationId: string;
  private readonly findings: FindingTracker;
  private readonly executorBridge: ExecutorBridge | undefined;
  private readonly onExecutorSpend: ((inputTokens: number, outputTokens: number) => void) | undefined;
  private readonly hypothesisStore: HypothesisStore | undefined;
  private readonly runId: string | undefined;
  private readonly schemas: Record<string, InputSchema>;

  /** Current audit phase. Mutated by advance_phase and emit_hypothesis_list. Starts at 'recon'. */
  currentPhase: Phase = 'recon';

  /**
   * Number of supervisor turns that ran during the recon phase (including any
   * budget-forced emission turn). Set by the loop before each turn's dispatch
   * batch so the emit_hypothesis_list handler can validate evidence pointers.
   */
  private currentReconTurnCount = 0;

  readonly toolNames: string[];

  constructor(deps: SupervisorRouterDeps) {
    this.engine = deps.engine;
    this.conversationId = deps.conversationId;
    this.findings = deps.findings;
    this.executorBridge = deps.executorBridge;
    this.onExecutorSpend = deps.onExecutorSpend;
    this.hypothesisStore = deps.hypothesisStore;
    this.runId = deps.runId;
    // Schemas include all tools for validation; toolNames is for static inspection only
    // (phase-gated tools like emit_hypothesis_list are exposed via getActiveTools).
    this.schemas = SUPERVISOR_TOOL_SCHEMAS;
    const alwaysActive = Object.keys(SUPERVISOR_TOOL_SCHEMAS).filter(
      (k) => k !== 'emit_hypothesis_list',
    );
    this.toolNames = deps.executorBridge !== undefined
      ? alwaysActive
      : alwaysActive.filter((k) => k !== 'ask_executor');
  }

  /**
   * Returns the ToolDefinition list appropriate for the given phase.
   * emit_hypothesis_list is only included during recon.
   * ask_executor is only included when an executor bridge is configured.
   */
  getActiveTools(phase: Phase): ToolDefinition[] {
    const base = this.executorBridge !== undefined
      ? BASE_TOOLS
      : BASE_TOOLS.filter((t) => t.name !== 'ask_executor');
    if (phase === 'recon') {
      return [...base, ...RECON_ONLY_TOOLS];
    }
    return base;
  }

  /**
   * Force the current phase to advance without going through tool-call
   * validation. Called by the supervisor loop when a per-phase budget cap is
   * hit. The model-initiated path uses the `advance_phase` tool (which runs
   * through Ajv validation); this path is budget-enforcement only.
   */
  advancePhaseInternal(phase: 'deep' | 'chain' | 'complete'): void {
    this.currentPhase = phase;
  }

  /**
   * Update the count of supervisor turns that have run in the recon phase.
   * Called by the supervisor loop before each turn's tool dispatch batch, so
   * the emit_hypothesis_list handler knows the valid turn range for evidence
   * pointer validation.
   */
  setReconTurnCount(n: number): void {
    this.currentReconTurnCount = n;
  }

  /**
   * Dispatch a tool call to the appropriate handler.
   *
   * @param call - The tool call from the model.
   * @param currentNodeId - The node the supervisor is currently operating from.
   *   Passed per-call (not per-constructor) because it changes every turn.
   */
  async dispatch(call: ToolCall, currentNodeId: string): Promise<ToolResult> {
    const schema = this.schemas[call.name];
    if (schema === undefined) {
      return err(call.id, `Unknown supervisor tool: ${call.name}`);
    }

    const validation = validateToolInput(call.name, schema, call.input);
    if (!validation.ok) {
      return err(call.id, `Invalid input for ${call.name}: ${validation.errors.join('; ')}`);
    }

    try {
      return await this.handle(call, validation.value, currentNodeId);
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      return err(call.id, `${call.name} failed: ${message}`);
    }
  }

  private async handle(
    call: ToolCall,
    input: unknown,
    currentNodeId: string,
  ): Promise<ToolResult> {
    switch (call.name) {
      case 'branch': {
        const i = input as BranchInput;
        const nodeId = i.from_node_id ?? currentNodeId;
        const node = this.engine.branchFrom(nodeId, '', undefined, {}, i.hypothesis);
        return ok(
          call.id,
          `Branched. New node: ${node.id}. Hypothesis: ${i.hypothesis}${i.subsystem !== undefined ? `. Subsystem: ${i.subsystem}` : ''}`,
        );
      }

      case 'abandon': {
        const i = input as AbandonInput;
        const nodeId = i.node_id ?? currentNodeId;
        this.engine.abandonBranch(nodeId, i.reason);
        return ok(call.id, `Abandoned node ${nodeId}.`);
      }

      case 'anchor': {
        const i = input as AnchorInput;
        const nodeId = i.node_id ?? currentNodeId;
        this.engine.setAnchor(this.conversationId, nodeId);
        return ok(call.id, `Anchor set to node ${nodeId}.`);
      }

      case 'synthesize': {
        const i = input as SynthesizeInput;
        const sources = resolveSynthesizeSources(i, currentNodeId, this.engine);
        // currentNodeId is used as the structural parent of the synthesis node.
        const node = this.engine.createSynthesisNode(currentNodeId, i.summary, sources);
        return ok(
          call.id,
          `Synthesized ${sources.length} branches. New node: ${node.id}.`,
        );
      }

      case 'record_finding': {
        // NOTE (canonical 7b, 2026-05-18): This handler is unreachable in the
        // canonical 7b architecture. Recon exits via emit_hypothesis_list; the
        // supervisor never enters the deep or chain phases. Findings are recorded
        // by per-hypothesis VerifierToolRouter sessions, not the supervisor.
        // This code is preserved for 7c (chain analysis), which may repurpose
        // the 'chain' phase value. Do not remove without confirming 7c intent.
        const phase = this.currentPhase;
        if (phase !== 'deep' && phase !== 'chain') {
          return err(
            call.id,
            `record_finding is not valid during '${phase}' phase; must be called during 'deep' or 'chain'`,
          );
        }
        const finding = this.findings.record(input as FindingInput, {
          nodeId: currentNodeId,
          phase,
        });
        return ok(
          call.id,
          `Finding recorded. id: ${finding.id}. severity: ${finding.severity}${finding.verification.notes !== undefined ? ` (${finding.verification.notes})` : ''}`,
        );
      }

      case 'advance_phase': {
        const i = input as AdvancePhaseInput;
        if (this.currentPhase === 'recon' && i.to_phase !== 'complete') {
          return err(
            call.id,
            `advance_phase to '${i.to_phase}' is not allowed during recon. Call emit_hypothesis_list to end the recon phase.`,
          );
        }
        this.currentPhase = i.to_phase;
        return ok(call.id, `Phase advanced to '${i.to_phase}'.`);
      }

      case 'emit_hypothesis_list': {
        if (this.currentPhase !== 'recon') {
          return err(
            call.id,
            `emit_hypothesis_list is only valid during recon phase. Current phase: ${this.currentPhase}.`,
          );
        }
        if (this.hypothesisStore === undefined || this.runId === undefined) {
          return err(call.id, 'emit_hypothesis_list: hypothesisStore not configured');
        }
        const i = input as EmitHypothesisListInput;
        const validReconTurns = Array.from(
          { length: this.currentReconTurnCount },
          (_, idx) => idx + 1,
        );
        const list = this.hypothesisStore.save(this.runId, i, validReconTurns);
        this.currentPhase = 'deep';
        return ok(
          call.id,
          `Recon complete. Hypothesis list saved: findings/${this.runId}/recon-output.json ` +
          `(${list.hypotheses.length} hypothesis${list.hypotheses.length !== 1 ? 'es' : ''}, ` +
          `${list.unexplored.length} unexplored subsystem${list.unexplored.length !== 1 ? 's' : ''}).`,
        );
      }

      case 'ask_executor': {
        if (this.executorBridge === undefined) {
          return err(call.id, 'ask_executor is not available: no executor bridge configured');
        }
        const i = input as AskExecutorInput;
        const result = await this.executorBridge.run({ task: i.question, parentNodeId: currentNodeId });
        this.onExecutorSpend?.(result.inputTokens, result.outputTokens);
        const budgetNote = result.budgetExceeded ? ' [budget exceeded]' : '';
        return ok(
          call.id,
          `${result.summary}\n\n[executor: ${result.toolCallCount} tool calls, ${result.inputTokens} in, ${result.outputTokens} out${budgetNote}]`,
        );
      }

      default:
        return err(call.id, `Unknown supervisor tool: ${call.name}`);
    }
  }
}
