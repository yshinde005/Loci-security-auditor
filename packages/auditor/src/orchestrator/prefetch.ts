/**
 * Code prefetch for verifier sessions.
 *
 * Reads files directly via the `readFile` dependency rather than delegating to
 * the executor agent. The executor is an LLM-based agent designed for code
 * exploration — overkill for the verifier's needs, which are: get specific
 * file contents into context, bounded by token budget. Direct reads are
 * cheaper, more deterministic, and easier to test.
 *
 * Trade-off: large files cannot be summarised down to symbol bodies. Files
 * that exceed the per-file token budget are dropped and the result is flagged
 * truncated. If verifier accuracy on hypotheses pointing at large files
 * becomes a problem, revisit this decision.
 *
 * Caller discovery (callerDepth >= 1): after the primary files are assembled,
 * gatherCallers scans in-scope files for call expressions matching the
 * hypothesis symbol. Caller files are added to the context after primaries,
 * subject to the same shared token budget cap. When callerDepth is 0 (default),
 * gatherCallers is never called and behavior is identical to pre-Checkpoint-3.
 */
import { join, dirname } from 'node:path';
import type { Hypothesis } from '../hypothesis-store.js';
import type { JsonLLogger } from '../logging/json-l-logger.js';
import {
  gatherCallers,
  PREFETCH_CALLER_MAX_FILES,
} from './prefetch-callers.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const PREFETCH_MAX_TOKENS = 30_000;
export const PREFETCH_MAX_FILES = 5;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Caller-supplied I/O capabilities injected at the orchestrator level. */
export interface PrefetchDeps {
  /** Read a file at an absolute path; throws on missing or unreadable. */
  readFile: (path: string) => Promise<string>;
  /** Absolute path to the repository root. */
  repoRoot: string;
  logger?: JsonLLogger;
  /**
   * Caller-context depth. 0 = disabled (default). 1 = one hop of callers.
   * When 0, gatherCallers is never called and callersSearched is always false.
   */
  callerDepth?: number;
  /**
   * Override the per-hypothesis caller file cap. Defaults to
   * PREFETCH_CALLER_MAX_FILES (5). Ignored when callerDepth < 1.
   */
  callerMaxFiles?: number;
  /**
   * Required when callerDepth >= 1. Lists all absolute file paths under
   * a given absolute directory. Production: use listFilesRecursive from
   * prefetch-callers.ts. Tests: inject an in-memory mock.
   */
  listFiles?: (absoluteDir: string) => Promise<string[]>;
  /**
   * Required when callerDepth >= 1. The allowed_roots from the audit scope
   * config — directories to search for callers, relative to repoRoot.
   */
  allowedRoots?: string[];
}

/** Result of a single file read attempt. */
export type FileReadResult =
  | { status: 'ok'; path: string; content: string; tokens: number }
  | { status: 'error'; path: string; error: string };

/** A single code file in the prefetch result. */
export interface CodeContextFile {
  path: string;
  content: string;
  /**
   * primary — the file nominated by hypothesis.location.file or evidence pointers.
   * caller  — a file that contains a call expression for hypothesis.location.symbol.
   */
  role: 'primary' | 'caller';
}

/** Aggregated code snippets that fit within the token budget. */
export interface CodeContext {
  files: CodeContextFile[];
  totalTokens: number;
  /**
   * True when at least one candidate primary file was skipped because adding it
   * would have exceeded PREFETCH_MAX_TOKENS or the file count hit PREFETCH_MAX_FILES.
   */
  truncated: boolean;
  /**
   * True when gatherCallers was invoked for this hypothesis (callerDepth >= 1
   * and hypothesis.location.symbol was present). False when caller search was
   * skipped (feature off, or no symbol).
   */
  callersSearched: boolean;
  /**
   * True when gatherCallers found more caller candidates than could fit (either
   * the PREFETCH_CALLER_MAX_FILES cap or the shared token budget was exhausted).
   */
  callersTruncated: boolean;
}

export interface PrefetchSuccess {
  status: 'ok';
  codeContext: CodeContext;
}

export interface PrefetchFailure {
  status: 'error';
  reason: 'budget_exceeded' | 'no_readable_files';
}

export type PrefetchResult = PrefetchSuccess | PrefetchFailure;

// ---------------------------------------------------------------------------
// resolveLocationFile
// ---------------------------------------------------------------------------

/**
 * Resolve a hypothesis.location.file value to an absolute path on disk.
 * Recon may emit paths in three forms:
 * - Sub-path relative to an allowed_root (most common with scoped targets
 *   like next-js-server-lib where allowed_roots = ['packages/next/src/server/lib'])
 * - Bare filename within an allowed_root (less precise; only resolves when the
 *   file lives directly in the allowed_root, not in a subdirectory)
 * - Full repo-relative path (if recon prepended the scope prefix; handled by
 *   the repoRoot fallback)
 *
 * Strategy: try each allowed_root prefix + the reportedPath first; if none
 * resolves, try repoRoot + reportedPath (handles jwt-go-style
 * allowed_roots: ['.'] and targets where recon emits full paths). If all
 * candidates fail, throw with a diagnostic listing every path attempted.
 */
export async function resolveLocationFile(opts: {
  reportedPath: string;
  repoRoot: string;
  allowedRoots: string[];
  readFile: (path: string) => Promise<string>;
}): Promise<{ absolutePath: string; content: string }> {
  const candidates: string[] = [];

  // Try each allowed_root + reportedPath (primary strategy).
  for (const root of opts.allowedRoots) {
    candidates.push(join(opts.repoRoot, root, opts.reportedPath));
  }

  // Try each allowed_root's parent + reportedPath.
  // Handles the case where recon emits paths relative to the parent of an
  // allowed_root rather than the root itself. Example: allowed_root is
  // 'src/runtime' and recon emits 'runtime/internal/routes/dev-tasks.ts'
  // (relative to 'src/') instead of 'internal/routes/dev-tasks.ts' (relative
  // to 'src/runtime'). Without this, the resolver builds the doubled path
  // 'src/runtime/runtime/internal/routes/dev-tasks.ts' which does not exist.
  for (const root of opts.allowedRoots) {
    const parent = dirname(root);
    if (parent !== '.' && parent !== root) {
      candidates.push(join(opts.repoRoot, parent, opts.reportedPath));
    }
  }

  // Fallback: repoRoot + reportedPath.
  candidates.push(join(opts.repoRoot, opts.reportedPath));

  // Deduplicate: multiple allowed_roots may share a parent
  // (e.g., 'src/runtime' and 'src/prerender' both yield parent 'src').
  const uniqueCandidates = Array.from(new Set(candidates));

  for (const candidate of uniqueCandidates) {
    try {
      const content = await opts.readFile(candidate);
      return { absolutePath: candidate, content };
    } catch {
      continue;
    }
  }

  throw new Error(
    `Could not resolve file '${opts.reportedPath}' under any of: ${uniqueCandidates.join(', ')}`,
  );
}

// ---------------------------------------------------------------------------
// File-path extraction
// ---------------------------------------------------------------------------

const FILE_PATTERN =
  /(?:[\w./\\-]+)\.(?:go|tsx?|jsx?|py|rs|java|c(?:pp)?|h|rb)\b/g;

function extractFilePaths(text: string): string[] {
  const matches = text.match(FILE_PATTERN);
  return matches ?? [];
}

/** Returns a deduplicated, ordered list of candidate relative paths. */
function candidatePaths(hypothesis: Hypothesis): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];

  function add(path: string): void {
    const normalised = path.replace(/\\/g, '/');
    if (!seen.has(normalised)) {
      seen.add(normalised);
      ordered.push(normalised);
    }
  }

  // Primary candidate — always first.
  add(hypothesis.location.file);

  // Secondary candidates — evidence pointer descriptions, then whySuspicious.
  for (const ep of hypothesis.evidencePointers) {
    for (const p of extractFilePaths(ep.description)) add(p);
  }
  for (const p of extractFilePaths(hypothesis.whySuspicious)) add(p);

  return ordered;
}

// ---------------------------------------------------------------------------
// buildVerifierUserMessage
// ---------------------------------------------------------------------------

function callerSearchStatusLine(codeContext: CodeContext): string {
  if (!codeContext.callersSearched) {
    return 'Caller search status: not performed (feature disabled).';
  }
  const callerCount = codeContext.files.filter((f) => f.role === 'caller').length;
  if (callerCount === 0) {
    return 'Caller search status: performed; no in-scope callers found.';
  }
  const truncNote = codeContext.callersTruncated ? 'truncated.' : 'not truncated.';
  return `Caller search status: performed; ${callerCount} caller file${callerCount === 1 ? '' : 's'} found; ${truncNote}`;
}

export function buildVerifierUserMessage(
  hypothesis: Hypothesis,
  codeContext: CodeContext,
): string {
  const lines: string[] = [];

  lines.push('You are verifying one hypothesis from a security audit.');
  lines.push('');
  lines.push('## Hypothesis');
  lines.push(`ID: ${hypothesis.id}`);
  lines.push(`Subsystem: ${hypothesis.subsystem}`);
  lines.push(`Vulnerability class: ${hypothesis.vulnClass}`);

  const loc = hypothesis.location;
  const locParts = [loc.file, loc.symbol, loc.lineHint != null ? `line ${loc.lineHint}` : undefined]
    .filter(Boolean)
    .join(' — ');
  lines.push(`Location: ${locParts}`);

  lines.push(`Why suspicious: ${hypothesis.whySuspicious}`);
  lines.push(`Confidence: ${hypothesis.confidence}`);
  lines.push(`Estimated severity: ${hypothesis.estimatedSeverity}`);
  lines.push('');
  lines.push('## Evidence pointers');
  for (const ep of hypothesis.evidencePointers) {
    lines.push(`- Turn ${ep.reconTurn}: ${ep.description}`);
  }
  lines.push('');
  lines.push('## Code');
  lines.push('');
  lines.push(callerSearchStatusLine(codeContext));
  lines.push('');
  for (const file of codeContext.files) {
    lines.push(`### ${file.path} — ${file.role}`);
    lines.push('```');
    lines.push(file.content);
    lines.push('```');
    lines.push('');
  }
  lines.push('## Your task');
  lines.push('Call exactly one tool: record_finding or reject_hypothesis.');
  lines.push(`Set hypothesis_id: "${hypothesis.id}"`);
  lines.push('');
  lines.push(
    'If the vulnerability is confirmed, call record_finding with full evidence. ' +
    'If the code is safe or the hypothesis is unfounded, call reject_hypothesis with a clear reason.',
  );

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// prefetchCodeForHypothesis
// ---------------------------------------------------------------------------

function estimateTokens(content: string): number {
  return Math.ceil(content.length / 4);
}

export async function prefetchCodeForHypothesis(
  hypothesis: Hypothesis,
  deps: PrefetchDeps,
): Promise<PrefetchResult> {
  const candidates = candidatePaths(hypothesis);
  const callerDepth = deps.callerDepth ?? 0;

  const accepted: CodeContextFile[] = [];
  let totalTokens = 0;
  let truncated = false;
  let readsSucceeded = 0;

  // --- Primary file collection ---
  for (const relativePath of candidates) {
    if (accepted.length >= PREFETCH_MAX_FILES) {
      truncated = true;
      break;
    }

    let readResult: { absolutePath: string; content: string } | null = null;
    try {
      readResult = await resolveLocationFile({
        reportedPath: relativePath,
        repoRoot: deps.repoRoot,
        allowedRoots: deps.allowedRoots ?? [],
        readFile: deps.readFile,
      });
      readsSucceeded++;
    } catch (err) {
      // All candidates failed. Build the candidate list for the error event
      // so the log records which paths were tried.
      const roots = deps.allowedRoots ?? [];
      const allCandidates = [
        ...roots.map((r) => join(deps.repoRoot, r, relativePath)),
        join(deps.repoRoot, relativePath),
      ];
      deps.logger?.log({
        type: 'prefetch_read_error',
        path: relativePath,
        absolutePath: allCandidates.at(-1)!,
        attempted: allCandidates,
        hypothesisId: hypothesis.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (!readResult) continue;

    const tokens = estimateTokens(readResult.content);
    if (totalTokens + tokens > PREFETCH_MAX_TOKENS) {
      truncated = true;
      continue;
    }

    accepted.push({ path: relativePath, content: readResult.content, role: 'primary' });
    totalTokens += tokens;
  }

  if (accepted.length === 0) {
    if (readsSucceeded > 0) {
      return { status: 'error', reason: 'budget_exceeded' };
    }
    return { status: 'error', reason: 'no_readable_files' };
  }

  // --- Caller discovery (callerDepth >= 1 only) ---
  let callersSearched = false;
  let callersTruncated = false;

  if (callerDepth >= 1) {
    const symbol = hypothesis.location.symbol;

    if (!symbol) {
      deps.logger?.log({
        type: 'caller_discovery_skipped',
        hypothesisId: hypothesis.id,
        reason: 'no_symbol',
      });
      // callersSearched stays false
    } else {
      if (!deps.listFiles || !deps.allowedRoots) {
        throw new Error(
          'prefetchCodeForHypothesis: callerDepth >= 1 requires deps.listFiles and ' +
          'deps.allowedRoots to be provided.',
        );
      }

      const callersResult = await gatherCallers(symbol, {
        readFile: deps.readFile,
        listFiles: deps.listFiles,
        repoRoot: deps.repoRoot,
        allowedRoots: deps.allowedRoots,
        primaryFile: hypothesis.location.file,
        logger: deps.logger,
      });

      callersSearched = true;
      callersTruncated = callersResult.callersTruncated;

      // Add caller files subject to the shared token budget.
      const maxCallerFiles = deps.callerMaxFiles ?? PREFETCH_CALLER_MAX_FILES;
      let callerFilesAdded = 0;

      for (const relPath of callersResult.callerFiles) {
        if (callerFilesAdded >= maxCallerFiles) break;

        const absolutePath = join(deps.repoRoot, relPath);
        let content: string;
        try {
          content = await deps.readFile(absolutePath);
        } catch (err) {
          deps.logger?.log({
            type: 'prefetch_read_error',
            path: relPath,
            absolutePath,
            hypothesisId: hypothesis.id,
            error: err instanceof Error ? err.message : String(err),
          });
          continue;
        }

        const tokens = estimateTokens(content);
        if (totalTokens + tokens > PREFETCH_MAX_TOKENS) {
          callersTruncated = true;
          continue;
        }

        accepted.push({ path: relPath, content, role: 'caller' });
        totalTokens += tokens;
        callerFilesAdded++;
      }

      deps.logger?.log({
        type: 'caller_discovery_complete',
        hypothesisId: hypothesis.id,
        callersFound: callerFilesAdded,
        callersTruncated,
      });
    }
  }

  return {
    status: 'ok',
    codeContext: { files: accepted, totalTokens, truncated, callersSearched, callersTruncated },
  };
}
