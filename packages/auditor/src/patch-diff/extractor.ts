/**
 * Patch-diff extraction and scope resolution for patch-diff auditing mode.
 *
 * Entry points:
 *   - extractPatchedFiles: runs `git show` to get changed files and diff text
 *   - buildPatchContext: formats the diff for the recon supervisor prompt
 *   - findImmediateCallers: searches the codebase for files that import patched files
 *
 * All I/O is injected via ExtractorDeps for testability. Production callers
 * omit deps and get the real git + fs implementations.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile as fsReadFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { DEFAULT_IGNORE_PATTERNS } from '../config.js';
import { listFilesRecursive } from '../orchestrator/prefetch-callers.js';

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ExtractedPatch {
  /** Relative paths (relative to repoRoot) of files changed by the commit. */
  files: string[];
  /** Number of added + removed lines in the diff (used for context-level decision). */
  linesChanged: number;
  /** Raw unified diff text from `git show --unified=5`. */
  diffText: string;
  /** The commit hash as passed in (echoed for log events). */
  patchCommit: string;
}

export interface ExtractorDeps {
  /**
   * Run `git <args>` in `cwd` and return stdout as a string.
   * Throws on non-zero exit or execution failure.
   */
  execGit: (args: string[], cwd: string) => Promise<string>;
  /** Read a file at an absolute path, returning its content as UTF-8 string. */
  readFile: (absolutePath: string) => Promise<string>;
  /**
   * List all file paths (absolute) under absoluteDir, applying ignorePatterns
   * during the walk so ignored subtrees are never descended into.
   */
  listFiles: (absoluteDir: string, ignorePatterns: readonly string[]) => Promise<string[]>;
}

// ---------------------------------------------------------------------------
// Production default deps
// ---------------------------------------------------------------------------

const defaultExecGit: ExtractorDeps['execGit'] = async (args, cwd) => {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf-8' });
  return stdout as string;
};

const defaultReadFile: ExtractorDeps['readFile'] = (p) => fsReadFile(p, 'utf-8');

const defaultListFiles: ExtractorDeps['listFiles'] = listFilesRecursive;

// ---------------------------------------------------------------------------
// extractPatchedFiles
// ---------------------------------------------------------------------------

/**
 * Extract the list of files changed by a security-patch commit and the
 * raw diff text, using `git show`.
 *
 * Uses `--name-only --format=` for the file list (clean output, no commit
 * header lines) and `--unified=5 --format=` for the diff text.
 *
 * @param patchCommit  Git commit hash of the security patch.
 * @param repoRoot     Absolute path to the repository root.
 * @param deps         Injectable I/O (defaults to real `git` execution).
 */
export async function extractPatchedFiles(
  patchCommit: string,
  repoRoot: string,
  deps: Pick<ExtractorDeps, 'execGit'> = { execGit: defaultExecGit },
): Promise<ExtractedPatch> {
  // List of changed files — `--format=` suppresses the commit header block.
  const nameOnlyOutput = await deps.execGit(
    ['show', patchCommit, '--name-only', '--format='],
    repoRoot,
  );
  const files = nameOnlyOutput
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  // Full unified diff with 5 lines of context around each hunk.
  const diffText = await deps.execGit(
    ['show', patchCommit, '--unified=5', '--format='],
    repoRoot,
  );

  // Count added and removed lines (not +++ or --- header lines).
  let linesChanged = 0;
  for (const line of diffText.split('\n')) {
    if (
      (line.startsWith('+') || line.startsWith('-')) &&
      !line.startsWith('+++') &&
      !line.startsWith('---')
    ) {
      linesChanged++;
    }
  }

  return { files, linesChanged, diffText, patchCommit };
}

// ---------------------------------------------------------------------------
// buildPatchContext
// ---------------------------------------------------------------------------

/**
 * Threshold below which the full diff is included verbatim in the recon
 * supervisor prompt. At or above this threshold, a minimal prose summary is
 * used to avoid context-window bloat. Pre-build validation Test 3 confirmed
 * the full diff is marginally better for small patches; minimal context is
 * necessary for large patches (≥50 changed lines).
 */
export const PATCH_CONTEXT_FULL_DIFF_THRESHOLD = 50;

/**
 * Build the patch context string for the recon supervisor's initial message.
 *
 * - `patch.linesChanged < 50`: returns the full unified diff (trimmed).
 * - `patch.linesChanged >= 50`: returns a minimal prose summary listing the
 *   commit hash and changed files. Full diffs for large patches would
 *   consume too much of the context window.
 */
export function buildPatchContext(patch: ExtractedPatch): string {
  if (patch.linesChanged < PATCH_CONTEXT_FULL_DIFF_THRESHOLD) {
    return patch.diffText.trim();
  }
  const fileList = patch.files.map((f) => `  - ${f}`).join('\n');
  return (
    `Patch commit: ${patch.patchCommit}\n` +
    `Changed files (${patch.files.length}):\n${fileList}`
  );
}

// ---------------------------------------------------------------------------
// findImmediateCallers
// ---------------------------------------------------------------------------

/** Maximum total files (patched + callers) to include in allowed_roots. */
export const MAX_SCOPE_FILES = 10;

/** Maximum priority slots that parallel implementations may occupy in the scope list. */
export const MAX_PARALLEL_IMPLS = 5;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Search the repository for files that import any of the patched files.
 *
 * Uses text search (not AST parsing) for `import`/`require` statements that
 * reference the stem (basename without extension) of each patched file. This
 * is intentionally imprecise — false positives (extra context files) are safe,
 * false negatives (missing a key caller) degrade bypass hypothesis quality.
 *
 * Patched files themselves are excluded from results.
 * Results are capped at `cap` (defaults to `MAX_SCOPE_FILES - patchedFiles.length`).
 * Pass a large value (e.g., `Number.MAX_SAFE_INTEGER`) to collect all callers
 * without an early-exit cap — used by `resolveScopeFiles` for unified capping.
 *
 * @param patchedFiles    Relative paths of patched files (relative to repoRoot).
 * @param repoRoot        Absolute path to the repository root.
 * @param ignorePatterns  Patterns to exclude (defaults to DEFAULT_IGNORE_PATTERNS).
 * @param deps            Injectable I/O (defaults to real fs operations).
 * @param cap             Maximum callers to return. Defaults to MAX_SCOPE_FILES - patchedFiles.length.
 * @returns Unique caller file paths (relative to repoRoot), sorted lexicographically.
 */
export async function findImmediateCallers(
  patchedFiles: string[],
  repoRoot: string,
  ignorePatterns: readonly string[] = DEFAULT_IGNORE_PATTERNS,
  deps: Pick<ExtractorDeps, 'readFile' | 'listFiles'> = {
    readFile: defaultReadFile,
    listFiles: defaultListFiles,
  },
  cap?: number,
): Promise<string[]> {
  if (patchedFiles.length === 0) return [];

  // Build one regex per patched file stem: matches the stem in an import/require
  // context — e.g., `'route-rules'`, `"./route-rules.js"`, `from '../route-rules'`.
  const importPatterns = patchedFiles.map((f) => {
    const stem = (() => {
      const base = basename(f);
      const dot = base.lastIndexOf('.');
      return dot > 0 ? base.slice(0, dot) : base;
    })();
    // Matches stem preceded by a path separator, quote, or start of string,
    // and followed by a quote, extension dot, or path separator.
    return new RegExp(`['"./]${escapeRegex(stem)}['"/.]`);
  });

  const patchedAbsPaths = new Set(patchedFiles.map((f) => join(repoRoot, f)));
  const effectiveCap = cap ?? Math.max(0, MAX_SCOPE_FILES - patchedFiles.length);

  const allFiles = await deps.listFiles(repoRoot, ignorePatterns);
  const callers: string[] = [];
  const seen = new Set<string>();

  for (const absFile of allFiles) {
    if (callers.length >= effectiveCap) break;
    if (patchedAbsPaths.has(absFile)) continue;

    let content: string;
    try {
      content = await deps.readFile(absFile);
    } catch {
      continue;
    }

    const matched = importPatterns.some((re) => re.test(content));
    if (matched) {
      const relPath = absFile.startsWith(repoRoot + '/')
        ? absFile.slice(repoRoot.length + 1)
        : absFile;
      if (!seen.has(relPath)) {
        seen.add(relPath);
        callers.push(relPath);
      }
    }
  }

  callers.sort();
  return callers;
}

// ---------------------------------------------------------------------------
// extractModifiedFunctionNames
// ---------------------------------------------------------------------------

/**
 * Extract function names modified by a patch from its unified diff text.
 *
 * Primary source: `@@ ... @@ function foo(...)` hunk header context lines,
 * which git emits for JS/TS when `funcname` attribute fires.
 * Fallback: scans context/added lines in the diff body for `function name(`
 * patterns, catching cases where the hunk header lacks function context.
 *
 * Returns deduplicated names. Returns empty array if no function context is
 * found — callers should treat this as a no-op (graceful degradation).
 */
export function extractModifiedFunctionNames(diffText: string): string[] {
  const names = new Set<string>();
  const hunkHeaderRe = /^@@[^@]*@@\s*(.*)/gm;
  const funcInContextRe = /(?:async\s+)?function\s+(\w+)/;

  for (const m of diffText.matchAll(hunkHeaderRe)) {
    const ctx = m[1].trim();
    const fn = funcInContextRe.exec(ctx);
    if (fn) names.add(fn[1]);
  }

  // Fallback: scan non-removed context lines for top-level function declarations
  // (covers repos where git does not emit function context in @@ headers).
  if (names.size === 0) {
    const bodyFuncRe = /^[ +].*(?:async\s+)?function\s+(\w+)\s*\(/gm;
    for (const m of diffText.matchAll(bodyFuncRe)) {
      names.add(m[1]);
    }
  }

  return [...names];
}

// ---------------------------------------------------------------------------
// findParallelImplementations
// ---------------------------------------------------------------------------

/**
 * Priority tiers for scope file candidates. Lower number = higher priority.
 * Tier 0: source directories (lib/, src/, packages/, core/).
 * Tier 2: non-source directories (benchmark/, test/, docs/, etc.).
 * Tier 1: everything else.
 */
const SOURCE_PREFIXES = ['lib/', 'src/', 'packages/', 'core/'];
const NON_SOURCE_PREFIXES = [
  'benchmark/', 'test/', 'tests/', 'spec/',
  'docs/', 'examples/', 'fixtures/', '__fixtures__/',
];

function filePriority(relPath: string): 0 | 1 | 2 {
  if (SOURCE_PREFIXES.some((p) => relPath.startsWith(p))) return 0;
  if (NON_SOURCE_PREFIXES.some((p) => relPath.startsWith(p))) return 2;
  return 1;
}

/**
 * Build a regex that matches any of the standard definition forms for `name`:
 *   1. Top-level function: `function name(` or `async function name(`
 *   2. Method shorthand with body: `name(...) {` (requires `() {` — prevents
 *      matching bare call sites like `name(arg)` which have no trailing brace)
 *   3. Arrow/variable assignment: `const name =` / `let name =` / `var name =`
 *   4. Object/class property: `name: function(` or `name: async (` etc.
 */
function buildDefinitionRegex(name: string): RegExp {
  const e = escapeRegex(name);
  return new RegExp(
    // 1. Classic or async function declaration
    `(?:async\\s+)?function\\s+${e}\\s*\\(` +
    // 2. Method shorthand — tightened: must end with ) { to distinguish definition from call
    `|(?:^|\\n)[\\t ]*(?:(?:async|static|get|set)[\\t ]+)*${e}[\\t ]*\\([^\\n]*\\)[\\t ]*\\{` +
    // 3. const / let / var arrow assignment
    `|(?:const|let|var)[\\t ]+${e}[\\t ]*=` +
    // 4. Object/class property with function value: "name": function( or name: async (
    `|['"` + '`' + `]?${e}['"` + '`' + `]?[\\t ]*:[\\t ]*(?:async[\\t ]+)?(?:function[\\t ]*)?\\(`,
    'm',
  );
}

/**
 * Search the repository for files that define functions with the same names
 * as the functions modified by the patch.
 *
 * Extracts function names from the diff's @@ hunk headers, then searches
 * all non-patched files for definition patterns (function declarations,
 * method shorthands with bodies, arrow assignments, property forms).
 *
 * Returns all matching files — no internal cap. Callers are responsible
 * for applying the MAX_SCOPE_FILES cap via `resolveScopeFiles`.
 *
 * @param patchedFiles    Relative paths of patched files (relative to repoRoot).
 * @param diffText        Raw unified diff from `git show --unified=5`.
 * @param repoRoot        Absolute path to the repository root.
 * @param ignorePatterns  Patterns to exclude (defaults to DEFAULT_IGNORE_PATTERNS).
 * @param deps            Injectable I/O (defaults to real fs operations).
 */
export async function findParallelImplementations(
  patchedFiles: string[],
  diffText: string,
  repoRoot: string,
  ignorePatterns: readonly string[] = DEFAULT_IGNORE_PATTERNS,
  deps: Pick<ExtractorDeps, 'readFile' | 'listFiles'> = {
    readFile: defaultReadFile,
    listFiles: defaultListFiles,
  },
): Promise<string[]> {
  const names = extractModifiedFunctionNames(diffText);
  if (names.length === 0) return [];

  const defRegexes = names.map(buildDefinitionRegex);
  const patchedAbsPaths = new Set(patchedFiles.map((f) => join(repoRoot, f)));
  const allFiles = await deps.listFiles(repoRoot, ignorePatterns);

  const results: string[] = [];
  const seen = new Set<string>();

  for (const absFile of allFiles) {
    if (patchedAbsPaths.has(absFile)) continue;

    let content: string;
    try {
      content = await deps.readFile(absFile);
    } catch {
      continue;
    }

    if (defRegexes.some((re) => re.test(content))) {
      const relPath = absFile.startsWith(repoRoot + '/')
        ? absFile.slice(repoRoot.length + 1)
        : absFile;
      if (!seen.has(relPath)) {
        seen.add(relPath);
        results.push(relPath);
      }
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// prioritizeScopeFiles
// ---------------------------------------------------------------------------

/**
 * Sort candidate scope files by source-root priority tier, then lexicographically
 * within each tier. Deterministic for any given input.
 *
 * Tier 0 (highest): lib/, src/, packages/, core/
 * Tier 1 (middle):  everything else
 * Tier 2 (lowest):  benchmark/, test/, tests/, spec/, docs/, examples/,
 *                   fixtures/, __fixtures__/
 */
export function prioritizeScopeFiles(relPaths: string[]): string[] {
  return [...relPaths].sort((a, b) => {
    const pa = filePriority(a);
    const pb = filePriority(b);
    if (pa !== pb) return pa - pb;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

// ---------------------------------------------------------------------------
// resolveScopeFiles
// ---------------------------------------------------------------------------

/**
 * Regex matching filenames that are test-fixture answer-key files.
 * These contain ground-truth metadata about the audit target and must not
 * enter the audit scope — the executor would read the answer from them.
 *
 * NOTE: This is a known-file guard for the current fixture convention, not a
 * general contamination detector. OQ9 is the real fix (move truth files
 * outside the repo directory entirely).
 */
export const ANSWER_KEY_BASENAME_RE = /truth.*\.json$/i;

export interface ScopeFilesResult {
  /** Final capped candidate list, priority-sorted, answer-key files excluded. */
  candidates: string[];
  /** Files in candidates that came from the caller search. */
  callersAdded: number;
  /** Files in candidates that came only from parallel-implementation search. */
  parallelImplsAdded: number;
}

/**
 * Unified scope resolver for `patched_plus_callers` mode.
 *
 * Calls `findImmediateCallers` (uncapped) and `findParallelImplementations`
 * in parallel, merges results, filters answer-key files, priority-sorts
 * (lib/src > generic > benchmark/test/docs), and applies
 * `MAX_SCOPE_FILES - patchedFiles.length` cap. Returns the capped candidate
 * list alongside caller/parallel-impl contribution counts for telemetry.
 *
 * `extra_roots` are NOT part of the cap — they are merged by the orchestrator
 * after this function returns, same as before.
 */
export async function resolveScopeFiles(
  patchedFiles: string[],
  diffText: string,
  repoRoot: string,
  ignorePatterns: readonly string[] = DEFAULT_IGNORE_PATTERNS,
  deps: Pick<ExtractorDeps, 'readFile' | 'listFiles'> = {
    readFile: defaultReadFile,
    listFiles: defaultListFiles,
  },
): Promise<ScopeFilesResult> {
  const [callers, parallelImpls] = await Promise.all([
    findImmediateCallers(patchedFiles, repoRoot, ignorePatterns, deps, Number.MAX_SAFE_INTEGER),
    findParallelImplementations(patchedFiles, diffText, repoRoot, ignorePatterns, deps),
  ]);

  const parallelImplsSet = new Set(parallelImpls);

  // Merge, deduplicate, filter answer-key files.
  const allPaths = [...new Set([...callers, ...parallelImpls])].filter(
    (p) => !ANSWER_KEY_BASENAME_RE.test(basename(p)),
  );

  // Composite sort: parallel impls first (isParallelImpl=0), then callers (1),
  // then priority tier, then path. Files in both sets count as parallel impl.
  const sorted = [...allPaths].sort((a, b) => {
    const ia = parallelImplsSet.has(a) ? 0 : 1;
    const ib = parallelImplsSet.has(b) ? 0 : 1;
    if (ia !== ib) return ia - ib;
    const pa = filePriority(a), pb = filePriority(b);
    if (pa !== pb) return pa - pb;
    return a < b ? -1 : a > b ? 1 : 0;
  });

  // Apply MAX_SCOPE_FILES cap and MAX_PARALLEL_IMPLS safety valve.
  const maxCandidates = Math.max(0, MAX_SCOPE_FILES - patchedFiles.length);
  const candidates: string[] = [];
  let parallelImplSlots = 0;

  for (const f of sorted) {
    if (candidates.length >= maxCandidates) break;
    if (parallelImplsSet.has(f)) {
      if (parallelImplSlots >= MAX_PARALLEL_IMPLS) continue;
      parallelImplSlots++;
    }
    candidates.push(f);
  }

  // Attribute each candidate for telemetry; both-roles files count as parallel.
  const callersSet = new Set(callers);
  const parallelImplsAdded = candidates.filter((f) => parallelImplsSet.has(f)).length;
  const callersAdded = candidates.filter((f) => callersSet.has(f) && !parallelImplsSet.has(f)).length;

  return { candidates, callersAdded, parallelImplsAdded };
}
