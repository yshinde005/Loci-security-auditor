import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { JsonLLogger } from '../logging/json-l-logger.js';
import type { RejectChainInput } from '../tools/reject-chain.js';
import type { RecordedChainRejection } from './types.js';

/**
 * In-memory + disk store for chain candidate rejections during an audit run.
 *
 * Each call to `record()` appends one JSON line to
 * `<findingsDir>/<runId>/chain-rejections.jsonl`. Mirrors RejectionStore's
 * pattern exactly (synchronous append, per-record, no deferred flush).
 */
export class ChainRejectionStore {
  private readonly runId: string;
  private readonly findingsDir: string;
  private sequence = 0;
  private readonly store: RecordedChainRejection[] = [];
  private readonly logger: JsonLLogger | undefined;

  constructor(opts: { runId: string; findingsDir: string; logger?: JsonLLogger }) {
    this.runId = opts.runId;
    this.findingsDir = opts.findingsDir;
    this.logger = opts.logger;
  }

  /**
   * Record a chain rejection. Appends to disk immediately and returns the
   * stored artifact.
   */
  record(input: RejectChainInput, opts: { nodeId: string }): RecordedChainRejection {
    this.sequence++;
    const id = `chain-rejection-${String(this.sequence).padStart(3, '0')}`;

    const rejection: RecordedChainRejection = {
      id,
      runId: this.runId,
      candidateId: input.candidate_id,
      nodeId: opts.nodeId,
      reason: input.reason,
      incompatibilityType: input.incompatibility_type,
      rejectedAt: Date.now(),
    };

    this.store.push(rejection);

    const runDir = join(this.findingsDir, this.runId);
    mkdirSync(runDir, { recursive: true });
    appendFileSync(
      join(runDir, 'chain-rejections.jsonl'),
      JSON.stringify(rejection) + '\n',
      'utf-8',
    );

    this.logger?.log({
      type: 'chain_rejected',
      id: rejection.id,
      candidateId: rejection.candidateId,
      incompatibilityType: rejection.incompatibilityType,
    });

    return rejection;
  }

  /** Returns all chain rejections in insertion order. Snapshot — not the internal store. */
  getAll(): RecordedChainRejection[] {
    return [...this.store];
  }

  /** Returns the rejection with the given id, or undefined if not found. */
  getById(id: string): RecordedChainRejection | undefined {
    return this.store.find((r) => r.id === id);
  }
}
