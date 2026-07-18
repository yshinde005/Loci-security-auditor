import type { ChainCandidateInput } from '../tools/emit-chain-candidates.js';
import type { IncompatibilityType } from '../tools/reject-chain.js';

/**
 * A chain candidate as recorded by ChainCandidateStore.
 * The model supplies the candidate_id; we preserve it here verbatim.
 */
export interface ChainCandidate extends ChainCandidateInput {}

/**
 * The full chain candidate list artifact — written to
 * `<findingsDir>/<runId>/chain-candidates.json` on phase completion.
 */
export interface ChainCandidateList {
  runId: string;
  candidates: ChainCandidate[];
  analysisSummary: string;
  createdAt: number;
}

/**
 * An auditor-side record of a chain rejection.
 * Written to `<findingsDir>/<runId>/chain-rejections.jsonl` one line per rejection.
 */
export interface RecordedChainRejection {
  id: string;
  runId: string;
  candidateId: string;
  nodeId: string;
  reason: string;
  incompatibilityType: IncompatibilityType;
  rejectedAt: number;
}
