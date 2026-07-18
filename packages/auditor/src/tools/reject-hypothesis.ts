/**
 * Auditor-side type definitions for the reject_hypothesis tool.
 *
 * The tool schema itself lives in
 * packages/engine/src/providers/tools.ts (engine cannot depend
 * on auditor). This file holds the TypeScript types that
 * auditor-side consumers — the verifier router, rejection
 * persistence, tests — use when building or handling tool calls.
 *
 * The enum values in SafePatternKind MUST stay in sync with
 * the safe_pattern_detected enum in the engine-side schema.
 * If you change one, change the other.
 */

export type SafePatternKind =
  | 'sanitizer'
  | 'trust_boundary'
  | 'type_check'
  | 'unreachable_sink'
  | 'input_not_attacker_controlled'
  | 'other';

export interface SafePatternCitation {
  file: string;
  line: number;
  excerpt: string;
}

export interface RejectHypothesisInput {
  hypothesis_id: string;
  reason: string;
  safe_pattern_detected?: SafePatternKind;
  safe_pattern_citation?: SafePatternCitation;
}
