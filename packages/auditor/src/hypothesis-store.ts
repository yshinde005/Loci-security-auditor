import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { HypothesisInput, EvidencePointer } from './tools/emit-hypothesis-list.js';

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

export interface Hypothesis extends Omit<HypothesisInput, 'evidencePointers'> {
  /** Sequentially assigned by the store, e.g. h_001. */
  id: string;
  /** Evidence pointers with validation results applied. */
  evidencePointers: EvidencePointer[];
}

export interface UnexploredSubsystem {
  subsystem: string;
  whySkipped: string;
}

export interface HypothesisList {
  runId: string;
  hypotheses: Hypothesis[];
  reconSummary: string;
  unexplored: UnexploredSubsystem[];
  /**
   * Recon turn numbers that actually ran during this audit (1-indexed,
   * inclusive of any budget-forced emission turn). Used by 7b's verifier
   * to spot-check evidence pointer citations.
   */
  validReconTurns: number[];
  /** Unix epoch ms at the time the list was persisted. */
  createdAt: number;
}

// ---------------------------------------------------------------------------
// HypothesisStore
// ---------------------------------------------------------------------------

/**
 * Persists the recon-phase HypothesisList artifact to
 * `findings/<runId>/recon-output.json` and holds the result in memory.
 *
 * IDs are assigned here (h_001, h_002, …) so the supervisor never has to
 * manage them.
 */
export class HypothesisStore {
  private readonly findingsDir: string;
  private stored: HypothesisList | undefined;

  constructor(findingsDir: string) {
    this.findingsDir = findingsDir;
  }

  /**
   * Assign IDs, validate evidence pointers, build the artifact, persist to
   * disk, and return the result. Calling twice on the same store replaces the
   * previous value.
   *
   * @param validReconTurns - The turn numbers that actually ran during recon
   *   (e.g., [1, 2, 3, 4]). When non-empty, any evidence pointer whose
   *   `reconTurn` is not in this set is tagged `valid: false`. When empty
   *   (default), all pointers are tagged `valid: true` (no validation basis).
   */
  save(
    runId: string,
    input: {
      hypotheses: HypothesisInput[];
      reconSummary: string;
      unexplored: Array<{ subsystem: string; whySkipped: string }>;
    },
    validReconTurns: number[] = [],
  ): HypothesisList {
    const validTurnSet = new Set(validReconTurns);
    const maxTurn = validReconTurns.length > 0 ? Math.max(...validReconTurns) : 0;

    const hypotheses: Hypothesis[] = input.hypotheses.map((h, i) => ({
      ...h,
      id: `h_${String(i + 1).padStart(3, '0')}`,
      evidencePointers: h.evidencePointers.map((ep) => {
        const isValid = validTurnSet.size === 0 || validTurnSet.has(ep.reconTurn);
        return isValid
          ? { ...ep, valid: true }
          : {
              ...ep,
              valid: false,
              validationNote:
                `Cited turn ${ep.reconTurn} but recon ran turns 1-${maxTurn}.`,
            };
      }),
    }));

    const list: HypothesisList = {
      runId,
      hypotheses,
      reconSummary: input.reconSummary,
      unexplored: input.unexplored,
      validReconTurns,
      createdAt: Date.now(),
    };

    const runDir = join(this.findingsDir, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'recon-output.json'), JSON.stringify(list, null, 2), 'utf-8');

    this.stored = list;
    return list;
  }

  /** Returns the persisted HypothesisList, or undefined if save has not been called. */
  get(): HypothesisList | undefined {
    return this.stored;
  }
}
