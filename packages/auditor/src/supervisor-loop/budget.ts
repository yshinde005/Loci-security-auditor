import type { AuditConfig } from '../config.js';

export interface ResolvedBudget {
  /** Total input token cap for the full audit run. */
  totalInputTokens: number;
  /** Absolute input token cap for the Recon phase. */
  phaseRecon: number;
  /** Absolute input token cap for the Deep Analysis phase. */
  phaseDeep: number;
  /** Absolute input token cap for the Chain Analysis phase. */
  phaseChain: number;
  /** Max executor calls the supervisor may make per node. */
  perNodeExecutorCalls: number;
  /** Max executor calls used to verify a single finding. */
  perFindingVerifications: number;
  /**
   * Tokens reserved for the forced-termination turn at the end of recon and
   * verify phases. When remaining phase budget drops below this value, the
   * loop injects a synthetic user message and forces the phase-exit tool via
   * tool_choice.
   */
  terminationReserveTokens: number;
}

const DEFAULT_TOTAL = 500_000;
const DEFAULT_RECON_PCT = 0.30;
const DEFAULT_DEEP_PCT = 0.50;
const DEFAULT_CHAIN_PCT = 0.20;
const DEFAULT_PER_NODE_EXECUTOR_CALLS = 5;
const DEFAULT_PER_FINDING_VERIFICATIONS = 3;
const DEFAULT_TERMINATION_RESERVE = 8_000;

/**
 * Resolve an AuditConfig budget into absolute token caps.
 *
 * Phase caps are Math.floor(total × pct) so the sum never exceeds the total.
 * Emits a console.warn if the configured percentages sum to > 1.0, since that
 * would allow phase spending to exceed the total cap.
 */
export function resolveBudget(budget: AuditConfig['budget']): ResolvedBudget {
  const total = budget.total_input_tokens ?? DEFAULT_TOTAL;
  const reconPct = budget.phase_recon_pct ?? DEFAULT_RECON_PCT;
  const deepPct = budget.phase_deep_pct ?? DEFAULT_DEEP_PCT;
  const chainPct = budget.phase_chain_pct ?? DEFAULT_CHAIN_PCT;

  if (reconPct + deepPct + chainPct > 1.0) {
    console.warn(
      `resolveBudget: phase percentages sum to ${(reconPct + deepPct + chainPct).toFixed(2)}, which exceeds 1.0. ` +
        'Per-phase caps will exceed the total; the total cap is the binding constraint.',
    );
  }

  return {
    totalInputTokens: total,
    phaseRecon: Math.floor(total * reconPct),
    phaseDeep: Math.floor(total * deepPct),
    phaseChain: Math.floor(total * chainPct),
    perNodeExecutorCalls: budget.per_node_executor_calls ?? DEFAULT_PER_NODE_EXECUTOR_CALLS,
    perFindingVerifications: budget.per_finding_verifications ?? DEFAULT_PER_FINDING_VERIFICATIONS,
    terminationReserveTokens: budget.termination_reserve_tokens ?? DEFAULT_TERMINATION_RESERVE,
  };
}
