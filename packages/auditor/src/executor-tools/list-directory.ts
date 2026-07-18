import * as fsPromises from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import * as path from 'node:path';
import type { AuditConfig, ResolvedToolConfig } from '../config.js';
import { DEFAULT_IGNORE_PATTERNS } from '../config.js';
import { checkScope, matchesIgnoreList } from './scope.js';
import type { ListDirectoryInput, ListDirectoryResult, DirectoryEntry } from './types.js';

function sortDirents(dirents: Dirent[]): Dirent[] {
  return [...dirents].sort((a, b) => {
    const aDir = a.isDirectory();
    const bDir = b.isDirectory();
    if (aDir !== bDir) return aDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

export async function listDirectory(
  input: ListDirectoryInput,
  config: AuditConfig,
  toolConfig: ResolvedToolConfig['listDirectory'],
): Promise<ListDirectoryResult> {
  const scope = await checkScope(input.path, config);
  if (!scope.ok) {
    return { ok: false, error: scope.code, message: scope.message };
  }
  const absPath = scope.absolutePath;

  let stat: Awaited<ReturnType<typeof fsPromises.stat>>;
  try {
    stat = await fsPromises.stat(absPath);
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: false, error: 'not_found', message: `directory not found: ${input.path}` };
    }
    throw e;
  }

  if (!stat.isDirectory()) {
    return {
      ok: false,
      error: 'invalid_args',
      message: 'path is a file; use read_file',
    };
  }

  const patterns =
    config.scope.ignore && config.scope.ignore.length > 0
      ? config.scope.ignore
      : DEFAULT_IGNORE_PATTERNS;

  const repo = config.target.repo;

  if (!input.recursive) {
    const dirents = await fsPromises.readdir(absPath, { withFileTypes: true });
    const entries: DirectoryEntry[] = [];

    for (const dirent of sortDirents(dirents)) {
      const entryAbs = path.join(absPath, dirent.name);
      if (matchesIgnoreList(entryAbs, patterns)) continue;
      entries.push({
        name: dirent.name,
        type: dirent.isDirectory() ? 'directory' : 'file',
        path: path.relative(repo, entryAbs),
      });
    }

    return { ok: true, entries, truncated: false };
  }

  // Recursive BFS walk capped at LIST_RECURSIVE_CAP total entries.
  const entries: DirectoryEntry[] = [];
  const queue: string[] = [absPath];

  outer: while (queue.length > 0) {
    const dir = queue.shift()!;
    let dirents: Dirent[];
    try {
      dirents = await fsPromises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const dirent of sortDirents(dirents)) {
      const entryAbs = path.join(dir, dirent.name);
      if (matchesIgnoreList(entryAbs, patterns)) continue;

      entries.push({
        name: dirent.name,
        type: dirent.isDirectory() ? 'directory' : 'file',
        path: path.relative(repo, entryAbs),
      });

      if (entries.length >= toolConfig.recursiveCap) {
        return { ok: true, entries, truncated: true };
      }

      if (dirent.isDirectory()) {
        queue.push(entryAbs);
      }
    }
  }

  return { ok: true, entries, truncated: false };
}
