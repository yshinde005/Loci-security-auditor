import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { JsonLLogger } from '../logging/json-l-logger.js';
import type { EmitChainCandidatesInput } from '../tools/emit-chain-candidates.js';
import type { ChainCandidateList, ChainCandidate } from './types.js';

/**
 * In-memory accumulator for chain candidates proposed by the chain supervisor.
 *
 * Design: candidates are held in memory during the chain phase. `flushToDisk()`
 * writes the complete list to `chain-candidates.json` at phase completion.
 * If the chain phase errors before `flushToDisk()` is called, no file is
 * written — this enforces "either a complete candidate set or no record"
 * semantics (mirrors HypothesisStore.save() for the same invariant).
 */
export class ChainCandidateStore {
  private readonly runId: string;
  private readonly findingsDir: string;
  private readonly logger: JsonLLogger | undefined;
  private candidates: ChainCandidate[] = [];
  private analysisSummary = '';
  private stored: ChainCandidateList | undefined;

  constructor(opts: { runId: string; findingsDir: string; logger?: JsonLLogger }) {
    this.runId = opts.runId;
    this.findingsDir = opts.findingsDir;
    this.logger = opts.logger;
  }

  /**
   * Accumulate the chain supervisor's emission in memory.
   * Replaces any previously recorded candidates (supervisor runs once).
   */
  record(input: EmitChainCandidatesInput): void {
    this.candidates = input.candidates.map((c) => ({ ...c }));
    this.analysisSummary = input.analysis_summary;

    this.logger?.log({
      type: 'chain_candidates_recorded',
      candidateCount: this.candidates.length,
    });
  }

  /**
   * Returns all candidates in insertion order. Snapshot — not the internal store.
   * Returns an empty array if `record()` has not been called.
   */
  getAll(): ChainCandidate[] {
    return [...this.candidates];
  }

  /**
   * Write the accumulated candidate list to
   * `<findingsDir>/<runId>/chain-candidates.json`.
   *
   * Calling `flushToDisk()` before `record()` writes an empty candidate list
   * (valid: the supervisor found no chains). Calling it twice overwrites the
   * previous file.
   *
   * Returns the persisted artifact.
   */
  flushToDisk(): ChainCandidateList {
    const list: ChainCandidateList = {
      runId: this.runId,
      candidates: [...this.candidates],
      analysisSummary: this.analysisSummary,
      createdAt: Date.now(),
    };

    const runDir = join(this.findingsDir, this.runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(runDir, 'chain-candidates.json'),
      JSON.stringify(list, null, 2),
      'utf-8',
    );

    this.stored = list;

    this.logger?.log({
      type: 'chain_candidates_flushed',
      candidateCount: list.candidates.length,
    });

    return list;
  }

  /**
   * Returns the last persisted ChainCandidateList, or undefined if
   * `flushToDisk()` has not been called.
   */
  get(): ChainCandidateList | undefined {
    return this.stored;
  }
}
