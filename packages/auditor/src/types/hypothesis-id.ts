/**
 * Pattern for hypothesis IDs assigned by HypothesisStore.
 * IDs follow the format h_NNN (e.g. h_001, h_042).
 *
 * Centralised here so emit-hypothesis-list and reject-hypothesis
 * (in the auditor package) reference the same literal. The
 * pattern is also duplicated in
 * packages/engine/src/providers/tools.ts for record_finding and
 * reject_hypothesis tool schemas, because the engine package
 * cannot depend on the auditor package.
 */
export const HYPOTHESIS_ID_PATTERN = '^h_\\d{3}$' as const;
