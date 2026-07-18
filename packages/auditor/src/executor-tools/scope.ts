import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import type { AuditConfig } from '../config.js';
import { DEFAULT_IGNORE_PATTERNS } from '../config.js';

export type ScopeError =
  | { code: 'out_of_scope'; message: string }
  | { code: 'ignored'; message: string };

export type ScopeResult =
  | { ok: true; absolutePath: string }
  | ({ ok: false } & ScopeError);

/** True if filePath is equal to dir or is nested under it. */
function isInsideDir(filePath: string, dir: string): boolean {
  const rel = path.relative(dir, filePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Convert a simple glob (supporting only `*`) to a RegExp for basename matching. */
function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

/**
 * Check whether an absolute path matches any entry in the ignore list.
 *
 * - Plain strings: matched against every path segment.
 * - Patterns with `*`: matched against the basename only.
 */
export function matchesIgnoreList(
  absolutePath: string,
  ignorePatterns: readonly string[],
): boolean {
  const basename = path.basename(absolutePath);
  const segments = absolutePath.split(path.sep);

  for (const pattern of ignorePatterns) {
    if (pattern.includes('*')) {
      if (globToRegex(pattern).test(basename)) return true;
    } else {
      if (segments.includes(pattern)) return true;
    }
  }
  return false;
}

/**
 * Validate that requestedPath is within the audit scope defined by config.
 *
 * Returns { ok: true, absolutePath } on success.
 * Returns { ok: false, code, message } for out_of_scope or ignored paths.
 *
 * Never returns not_found — existence checking is each handler's responsibility.
 * Uses fs.realpath to resolve symlinks so a symlink pointing outside the repo
 * is caught before any filesystem access occurs.
 */
export async function checkScope(
  requestedPath: string,
  config: AuditConfig,
): Promise<ScopeResult> {
  const repo = config.target.repo;
  const resolved = path.resolve(repo, requestedPath);

  // Pre-realpath check: path.resolve may already escape the repo
  // (e.g. absolute /etc/passwd or relative ../../etc/passwd).
  if (!isInsideDir(resolved, repo)) {
    return {
      ok: false,
      code: 'out_of_scope',
      message: `path escapes repo root: ${resolved}`,
    };
  }

  // Resolve symlinks. ENOENT → path doesn't exist yet; treat as if no symlink.
  // Other errors (EACCES, etc.) are programmer/setup issues — re-throw.
  let canonical: string;
  try {
    canonical = await fsPromises.realpath(resolved);
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      canonical = resolved;
    } else {
      throw e;
    }
  }

  // Post-realpath check: symlink may have pointed outside the repo.
  if (!isInsideDir(canonical, repo)) {
    return {
      ok: false,
      code: 'out_of_scope',
      message: `path resolves outside repo root: ${canonical}`,
    };
  }

  // Allowed roots check.
  const { allowed_roots } = config.scope;
  if (allowed_roots.length === 0) {
    return { ok: false, code: 'out_of_scope', message: 'no allowed_roots configured' };
  }

  const underAllowedRoot = allowed_roots.some((root) => {
    const absRoot = path.resolve(repo, root);
    return canonical === absRoot || canonical.startsWith(absRoot + path.sep);
  });

  if (!underAllowedRoot) {
    return {
      ok: false,
      code: 'out_of_scope',
      message: `path not under any allowed root (allowed: ${allowed_roots.join(', ')})`,
    };
  }

  // Ignore list check.
  const patterns =
    config.scope.ignore && config.scope.ignore.length > 0
      ? config.scope.ignore
      : DEFAULT_IGNORE_PATTERNS;

  if (matchesIgnoreList(canonical, patterns)) {
    return {
      ok: false,
      code: 'ignored',
      message: `path matches ignore list: ${path.basename(canonical)}`,
    };
  }

  return { ok: true, absolutePath: canonical };
}
