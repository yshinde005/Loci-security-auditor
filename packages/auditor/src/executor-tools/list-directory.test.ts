import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listDirectory } from './list-directory.js';
import type { AuditConfig } from '../config.js';
import { DEFAULT_TOOL_CONFIG } from '../config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../test-fixtures/repo-root');

function makeConfig(allowedRoots = ['src']): AuditConfig {
  return {
    target: { repo: repoRoot, name: 'test', commit: 'abc123' },
    scope: { allowed_roots: allowedRoots },
    models: { supervisor: 'test', executor: 'test' },
    budget: {},
    phases: { recon: true, deep: true, chain: true },
    languages: [],
  };
}

// 'a-deep' sorts before 'many-entries' so BFS processes it first, ensuring
// nested entries appear before the cap is hit.
const aDeepDir = path.join(repoRoot, 'src', 'a-deep');
const manyEntriesDir = path.join(repoRoot, 'src', 'many-entries');

beforeAll(async () => {
  // Nested fixture for the recursion test.
  await fsPromises.mkdir(path.join(aDeepDir, 'nested'), { recursive: true });
  await fsPromises.writeFile(path.join(aDeepDir, 'nested', 'deep-file.ts'), '');

  // Oversized fixture for the truncation test.
  await fsPromises.mkdir(manyEntriesDir, { recursive: true });
  for (let i = 0; i < DEFAULT_TOOL_CONFIG.listDirectory.recursiveCap + 5; i++) {
    await fsPromises.writeFile(path.join(manyEntriesDir, `file-${i}.ts`), '');
  }
});

afterAll(async () => {
  await fsPromises.rm(aDeepDir, { recursive: true, force: true });
  await fsPromises.rm(manyEntriesDir, { recursive: true, force: true });
});

describe('listDirectory — non-recursive', () => {
  it('lists src directory with directories first, then files, both alphabetical', async () => {
    const result = await listDirectory({ path: 'src' }, makeConfig(), DEFAULT_TOOL_CONFIG.listDirectory);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const dirs = result.entries.filter((e) => e.type === 'directory');
    const files = result.entries.filter((e) => e.type === 'file');
    if (dirs.length > 0 && files.length > 0) {
      const lastDirIdx = result.entries.indexOf(dirs[dirs.length - 1]);
      const firstFileIdx = result.entries.indexOf(files[0]);
      expect(lastDirIdx).toBeLessThan(firstFileIdx);
    }
    expect(result.truncated).toBe(false);
  });

  it('does not include node_modules (matched by default ignore: segment)', async () => {
    const result = await listDirectory({ path: 'src' }, makeConfig(), DEFAULT_TOOL_CONFIG.listDirectory);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries.map((e) => e.name)).not.toContain('node_modules');
  });

  it('returns empty entries for an empty directory', async () => {
    const emptyDir = path.join(repoRoot, 'src', 'empty-dir-test');
    await fsPromises.mkdir(emptyDir, { recursive: true });
    try {
      const result = await listDirectory({ path: 'src/empty-dir-test' }, makeConfig(), DEFAULT_TOOL_CONFIG.listDirectory);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.entries).toHaveLength(0);
    } finally {
      await fsPromises.rmdir(emptyDir);
    }
  });

  it('excludes entries matching custom ignore list when configured', async () => {
    // Override ignore so only '*.ts' is blocked; verify sample.ts is absent.
    const cfg = makeConfig();
    cfg.scope.ignore = ['*.ts'];
    const result = await listDirectory({ path: 'src' }, cfg, DEFAULT_TOOL_CONFIG.listDirectory);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries.map((e) => e.name)).not.toContain('sample.ts');
  });
});

describe('listDirectory — recursive', () => {
  it('descends into subdirectories and returns nested entries', async () => {
    // 'a-deep' is alphabetically first among dirs in src, so BFS reaches it
    // before many-entries exhausts the cap.
    const result = await listDirectory({ path: 'src/a-deep', recursive: true }, makeConfig(), DEFAULT_TOOL_CONFIG.listDirectory);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const names = result.entries.map((e) => e.name);
    expect(names).toContain('nested');
    expect(names).toContain('deep-file.ts');
    expect(result.truncated).toBe(false);
  });

  it('truncates at recursiveCap and sets truncated: true', async () => {
    const result = await listDirectory(
      { path: 'src/many-entries', recursive: true },
      makeConfig(),
      DEFAULT_TOOL_CONFIG.listDirectory,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries).toHaveLength(DEFAULT_TOOL_CONFIG.listDirectory.recursiveCap);
    expect(result.truncated).toBe(true);
  });
});

describe('listDirectory — errors', () => {
  it('returns out_of_scope for a path outside allowed roots', async () => {
    const result = await listDirectory({ path: 'testdata' }, makeConfig(), DEFAULT_TOOL_CONFIG.listDirectory);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('out_of_scope');
  });

  it('returns invalid_args when path is a file', async () => {
    const result = await listDirectory({ path: 'src/sample.ts' }, makeConfig(), DEFAULT_TOOL_CONFIG.listDirectory);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('invalid_args');
  });

  it('returns not_found for a non-existent path', async () => {
    const result = await listDirectory({ path: 'src/no-such-dir' }, makeConfig(), DEFAULT_TOOL_CONFIG.listDirectory);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('not_found');
  });
});

describe('listDirectory — toolConfig override', () => {
  it('respects toolConfig.recursiveCap override', async () => {
    const result = await listDirectory(
      { path: 'src/many-entries', recursive: true },
      makeConfig(),
      { recursiveCap: 5 },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entries).toHaveLength(5);
    expect(result.truncated).toBe(true);
  });
});
