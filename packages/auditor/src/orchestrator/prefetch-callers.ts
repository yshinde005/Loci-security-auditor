/**
 * Caller discovery for verifier sessions.
 *
 * Finds files within the audit scope that contain call expressions for a
 * given symbol (function or method). Used by the orchestrator to collect
 * "caller context" that lets the verifier reason about whether the primary
 * file's security-relevant primitive is reachable from an attacker-controlled
 * source.
 *
 * This module is standalone — it does not integrate with
 * prefetchCodeForHypothesis or CodeContext yet. That wiring is Checkpoint 3.
 *
 * Import deviation from the build spec: DEFAULT_IGNORE_PATTERNS is not
 * exported by executor-tools/scope.ts (it is only imported there). It is
 * imported here directly from config.ts, which is the authoritative source.
 */
import { join, relative } from 'node:path';
import * as fsPromises from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { matchesIgnoreList } from '../executor-tools/scope.js';
import { DEFAULT_IGNORE_PATTERNS } from '../config.js';
import type { JsonLLogger } from '../logging/json-l-logger.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const PREFETCH_CALLER_MAX_FILES = 5;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Caller-supplied I/O capabilities injected at the orchestrator level. */
export interface GatherCallersDeps {
  /** Read a file at an absolute path; throws on missing or unreadable. */
  readFile: (absolutePath: string) => Promise<string>;
  /**
   * Return all absolute file paths (files only, not directories) under
   * the given absolute directory. Need not apply ignore patterns — that
   * is done inside gatherCallers as a second-pass guard. In production,
   * use listFilesRecursive; in tests, supply an in-memory mock.
   */
  listFiles: (absoluteDir: string) => Promise<string[]>;
  /** Absolute path to the repository root. */
  repoRoot: string;
  /** Roots to search, relative to repoRoot. */
  allowedRoots: string[];
  /**
   * The primary file for this hypothesis, relative to repoRoot.
   * Excluded from results — the primary cannot be its own caller.
   */
  primaryFile: string;
  /** Patterns to exclude. Defaults to DEFAULT_IGNORE_PATTERNS. */
  ignorePatterns?: string[];
  logger?: JsonLLogger;
}

export interface CallersResult {
  /** Relative paths (relative to repoRoot), lexicographic order, capped. */
  callerFiles: string[];
  /**
   * Always true when returned from gatherCallers. The `false` case is
   * constructed by the Checkpoint 3/4 integration code when the feature
   * is off or when the hypothesis has no symbol.
   */
  callersSearched: true;
  /** True when more files matched than PREFETCH_CALLER_MAX_FILES. */
  callersTruncated: boolean;
}

// ---------------------------------------------------------------------------
// buildCallSitePattern
// ---------------------------------------------------------------------------

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build a regex that matches call expressions for the given symbol.
 *
 * - Method symbol (contains a dot): uses the name after the last dot.
 *   Pattern: /\.<methodName>\s*\(/ — matches `.method(` and `.method (`
 *   Intentionally does not use the class name; a grep for `.set(` will
 *   match all .set() calls, not only FileSystemCache's. This imprecision
 *   is accepted (design Q5 / Test 5's known-false-positive assertion).
 *
 * - Function symbol (no dot): pattern is /\b<symbol>\s*\(/ — matches
 *   `extractBody(` but not `extractBodyHelper(` (word boundary).
 *
 * Pattern is tested against raw file content without filtering strings or
 * comments — v1 accepts this imprecision. See design Q5.
 */
export function buildCallSitePattern(symbol: string): RegExp {
  const dotIndex = symbol.lastIndexOf('.');
  if (dotIndex !== -1) {
    // Method symbol: 'FileSystemCache.set' → /\.set\s*\(/
    const methodName = symbol.slice(dotIndex + 1);
    return new RegExp(`\\.${escapeRegex(methodName)}\\s*\\(`);
  }
  // Function symbol: 'extractBody' → /\bextractBody\s*\(/
  return new RegExp(`\\b${escapeRegex(symbol)}\\s*\\(`);
}

// ---------------------------------------------------------------------------
// gatherCallers
// ---------------------------------------------------------------------------

/**
 * Find in-scope files that contain a call expression for the given symbol.
 *
 * Searches each directory in deps.allowedRoots, applies ignore patterns,
 * excludes the primary file, and tests the call-site regex against each
 * file's content. Results are deduplicated, sorted lexicographically, and
 * capped at PREFETCH_CALLER_MAX_FILES.
 */
export async function gatherCallers(
  symbol: string,
  deps: GatherCallersDeps,
): Promise<CallersResult> {
  const pattern = buildCallSitePattern(symbol);
  const ignores = deps.ignorePatterns ?? DEFAULT_IGNORE_PATTERNS;
  // Build a set of all absolute paths the primary file could resolve to, mirroring
  // the resolveLocationFile strategy: try each allowed_root + primaryFile, then
  // repoRoot + primaryFile. This ensures primary-file exclusion works even when
  // hypothesis.location.file is a prefix-stripped path relative to an allowed_root.
  const primaryAbsCandidates = new Set<string>([
    ...deps.allowedRoots.map((root) => join(deps.repoRoot, root, deps.primaryFile)),
    join(deps.repoRoot, deps.primaryFile),
  ]);
  const seen = new Set<string>();
  const candidates: string[] = [];

  for (const root of deps.allowedRoots) {
    const absRoot = join(deps.repoRoot, root);
    let files: string[];
    try {
      files = await deps.listFiles(absRoot);
    } catch (err) {
      deps.logger?.log({
        type: 'caller_list_error',
        root,
        absoluteRoot: absRoot,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    for (const absFile of files) {
      // Second-pass ignore guard (in case the injected listFiles doesn't filter).
      if (matchesIgnoreList(absFile, ignores)) continue;
      if (primaryAbsCandidates.has(absFile)) continue;

      let content: string;
      try {
        content = await deps.readFile(absFile);
      } catch (err) {
        deps.logger?.log({
          type: 'caller_read_error',
          absolutePath: absFile,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      if (pattern.test(content)) {
        const relPath = relative(deps.repoRoot, absFile).replace(/\\/g, '/');
        if (!seen.has(relPath)) {
          seen.add(relPath);
          candidates.push(relPath);
        }
      }
    }
  }

  candidates.sort();
  const truncated = candidates.length > PREFETCH_CALLER_MAX_FILES;

  return {
    callerFiles: candidates.slice(0, PREFETCH_CALLER_MAX_FILES),
    callersSearched: true,
    callersTruncated: truncated,
  };
}

// ---------------------------------------------------------------------------
// listFilesRecursive  (production listFiles implementation)
// ---------------------------------------------------------------------------

/**
 * Recursively enumerate all files under absoluteDir, applying ignorePatterns
 * during the walk so ignored subtrees are never descended into.
 *
 * Exported for Checkpoint 4 wiring — pass as deps.listFiles in the
 * orchestrator's prefetch pipeline.
 *
 * BFS walk; same pattern as executor-tools/list-directory.ts.
 * Unreadable directories are skipped silently.
 * Returns absolute paths of files only (not directories).
 */
export async function listFilesRecursive(
  absoluteDir: string,
  ignorePatterns: readonly string[],
): Promise<string[]> {
  const results: string[] = [];
  const queue: string[] = [absoluteDir];

  while (queue.length > 0) {
    const dir = queue.shift()!;
    let entries: Dirent[];
    try {
      entries = await fsPromises.readdir(dir, { withFileTypes: true });
    } catch {
      continue; // unreadable directory — skip silently
    }

    for (const entry of entries) {
      const abs = join(dir, entry.name);
      if (matchesIgnoreList(abs, ignorePatterns)) continue;
      if (entry.isDirectory()) {
        queue.push(abs);
      } else if (entry.isFile()) {
        results.push(abs);
      }
    }
  }

  return results;
}
