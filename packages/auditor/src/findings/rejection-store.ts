import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { JsonLLogger } from '../logging/json-l-logger.js';
import type {
  RejectHypothesisInput,
  SafePatternKind,
  SafePatternCitation,
} from '../tools/reject-hypothesis.js';

/** Auditor-side record of a hypothesis rejection. */
export interface RecordedRejection {
  id: string;
  runId: string;
  hypothesisId: string;
  nodeId: string;
  reason: string;
  safePatternDetected?: SafePatternKind;
  safePatternCitation?: SafePatternCitation;
  rejectedAt: number;
}

/**
 * In-memory + disk store for hypothesis rejections during an audit run.
 *
 * Each call to `record()` appends one JSON line to
 * `<findingsDir>/<runId>/rejections.jsonl`. Mirrors FindingTracker's
 * in-memory shape; disk writes are synchronous (same pattern as
 * hypothesis-store.ts and json-l-logger.ts).
 */
export class RejectionStore {
  private readonly runId: string;
  private readonly findingsDir: string;
  private sequence = 0;
  private readonly store: RecordedRejection[] = [];
  private readonly logger: JsonLLogger | undefined;

  constructor(opts: { runId: string; findingsDir: string; logger?: JsonLLogger }) {
    this.runId = opts.runId;
    this.findingsDir = opts.findingsDir;
    this.logger = opts.logger;
  }

  /**
   * Record a rejection. Returns the stored artifact.
   */
  record(
    input: RejectHypothesisInput,
    opts: { nodeId: string },
  ): RecordedRejection {
    this.sequence++;
    const id = `rejection-${String(this.sequence).padStart(3, '0')}`;

    const rejection: RecordedRejection = {
      id,
      runId: this.runId,
      hypothesisId: input.hypothesis_id,
      nodeId: opts.nodeId,
      reason: input.reason,
      ...(input.safe_pattern_detected !== undefined && {
        safePatternDetected: input.safe_pattern_detected,
      }),
      ...(input.safe_pattern_citation !== undefined && {
        safePatternCitation: input.safe_pattern_citation,
      }),
      rejectedAt: Date.now(),
    };

    this.store.push(rejection);

    const runDir = join(this.findingsDir, this.runId);
    mkdirSync(runDir, { recursive: true });
    appendFileSync(
      join(runDir, 'rejections.jsonl'),
      JSON.stringify(rejection) + '\n',
      'utf-8',
    );

    this.logger?.log({
      type: 'rejection_recorded',
      id: rejection.id,
      hypothesisId: rejection.hypothesisId,
      safePatternDetected: rejection.safePatternDetected,
    });
    return rejection;
  }

  /** Returns all rejections in insertion order. Snapshot — not the internal store. */
  getAll(): RecordedRejection[] {
    return [...this.store];
  }

  /** Returns the rejection with the given id, or undefined if not found. */
  getById(id: string): RecordedRejection | undefined {
    return this.store.find((r) => r.id === id);
  }
}
