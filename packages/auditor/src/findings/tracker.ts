import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { JsonLLogger } from '../logging/json-l-logger.js';

/** Regex matching placeholder values that indicate an incomplete PoC field. */
const PLACEHOLDER_RE = /^(todo|tbd|unknown|n\/a|placeholder)$/i;

function isIncomplete(val: string): boolean {
  return val.trim() === '' || PLACEHOLDER_RE.test(val.trim());
}

export interface FindingInput {
  attack_class: string;
  severity: 'info' | 'low' | 'medium' | 'high' | 'critical';
  cwe?: string;
  description: string;
  poc: {
    source: string;
    sink: string;
    payload: string;
    impact: string;
    /**
     * Chain findings only. Describes the specific handoff between chain
     * components — the mechanism by which finding A's sink feeds finding B's
     * source. Subject to the same PLACEHOLDER_RE auto-downgrade as the other
     * PoC fields when present.
     */
    intermediate?: string;
  };
  citations: Array<{ file: string; line: number; excerpt: string; role: string }>;
  chain_of?: string[];
  execution_path?: Array<{ file: string; line: number; note: string }>;
  /**
   * Patch-diff mode only. Classification of this finding relative to the
   * patched vulnerability: 'bypass' = the patch's guards do not cover this
   * code path; 'rediscovery' = finding exploits the same path the patch
   * addressed; 'unclear' = insufficient evidence to classify. Absent in
   * standard (non-patch-diff) audits.
   */
  bypass_variant_type?: 'bypass' | 'rediscovery' | 'unclear';
}

export interface RecordedFinding extends FindingInput {
  id: string;
  runId: string;
  nodeId: string;
  phase: 'verify' | 'deep' | 'chain';
  verification: { status: 'unverified' | 'theoretical' | 'verified'; notes?: string };
  createdAt: number;
}

/**
 * In-memory + disk store for findings recorded during an audit run.
 *
 * Applies PoC auto-downgrade: any poc field that is empty or matches a
 * placeholder pattern (todo/tbd/unknown/n/a/placeholder) forces
 * severity → 'info' and verification.status → 'unverified'.
 *
 * When `outputDir` is provided, each recorded finding is appended to
 * `<outputDir>/findings.jsonl` after auto-downgrade processing. Disk writes
 * are synchronous (same pattern as RejectionStore). If `outputDir` is absent,
 * the tracker is in-memory only (backward-compatible for tests).
 *
 * Citation root validation is deferred to a future step.
 */
export class FindingTracker {
  private readonly runId: string;
  private readonly outputDir: string | undefined;
  private sequence = 0;
  private readonly store: RecordedFinding[] = [];
  private readonly logger: JsonLLogger | undefined;

  constructor(opts: { runId: string; outputDir?: string; logger?: JsonLLogger }) {
    this.runId = opts.runId;
    this.outputDir = opts.outputDir;
    this.logger = opts.logger;
  }

  /**
   * Record a finding. Applies PoC auto-downgrade before storing.
   * Returns the stored finding (which may have a downgraded severity).
   */
  record(
    input: FindingInput,
    opts: {
      nodeId: string;
      phase: 'verify' | 'deep' | 'chain';
      /**
       * Override the initial verification status. When omitted, defaults to
       * 'unverified'. The auto-downgrade rule always wins: if any PoC field is
       * empty or a placeholder, status is forced back to 'unverified' regardless
       * of this value.
       */
      initialVerificationStatus?: RecordedFinding['verification']['status'];
    },
  ): RecordedFinding {
    this.sequence++;
    const id = `${this.runId}-finding-${this.sequence}`;

    const incompleteFields: string[] = [];
    if (isIncomplete(input.poc.source)) incompleteFields.push('source');
    if (isIncomplete(input.poc.sink)) incompleteFields.push('sink');
    if (isIncomplete(input.poc.payload)) incompleteFields.push('payload');
    if (isIncomplete(input.poc.impact)) incompleteFields.push('impact');
    // Chain findings only: intermediate is checked when present.
    if (input.poc.intermediate !== undefined && isIncomplete(input.poc.intermediate)) {
      incompleteFields.push('intermediate');
    }

    const severity: RecordedFinding['severity'] =
      incompleteFields.length > 0 ? 'info' : input.severity;

    const verification: RecordedFinding['verification'] =
      incompleteFields.length > 0
        ? {
            status: 'unverified',
            notes: `auto-downgraded: incomplete PoC (${incompleteFields.join(', ')})`,
          }
        : { status: opts.initialVerificationStatus ?? 'unverified' };

    const finding: RecordedFinding = {
      ...input,
      id,
      runId: this.runId,
      nodeId: opts.nodeId,
      phase: opts.phase,
      severity,
      verification,
      createdAt: Date.now(),
    };

    // TODO(future step): validate citations against config.scope.allowed_roots

    this.store.push(finding);

    if (this.outputDir !== undefined) {
      mkdirSync(this.outputDir, { recursive: true });
      appendFileSync(
        join(this.outputDir, 'findings.jsonl'),
        JSON.stringify(finding) + '\n',
        'utf-8',
      );
    }

    this.logger?.log({
      type: 'finding_recorded',
      id: finding.id,
      severity: finding.severity,
      attackClass: finding.attack_class,
      phase: finding.phase,
    });
    return finding;
  }

  /** Returns all recorded findings in insertion order. */
  getAll(): RecordedFinding[] {
    return [...this.store];
  }

  /** Returns the finding with the given id, or undefined if not found. */
  getById(id: string): RecordedFinding | undefined {
    return this.store.find((f) => f.id === id);
  }
}
