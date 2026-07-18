import { describe, it, expect, vi } from 'vitest';
import { readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extractPatchedFiles,
  buildPatchContext,
  findImmediateCallers,
  extractModifiedFunctionNames,
  findParallelImplementations,
  prioritizeScopeFiles,
  resolveScopeFiles,
  ANSWER_KEY_BASENAME_RE,
  PATCH_CONTEXT_FULL_DIFF_THRESHOLD,
  MAX_SCOPE_FILES,
  MAX_PARALLEL_IMPLS,
} from './extractor.js';
import type { ExtractedPatch } from './extractor.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makePatch(overrides: Partial<ExtractedPatch> = {}): ExtractedPatch {
  return {
    files: ['src/runtime/internal/route-rules.ts'],
    linesChanged: 4,
    diffText: '+guard one\n-old line\n+guard two\n-old line2',
    patchCommit: 'bc1dd9dcd76ec08cbc029024edb2622d256da1dc',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// extractPatchedFiles
// ---------------------------------------------------------------------------

describe('extractPatchedFiles', () => {
  it('returns parsed file list and linesChanged from git output', async () => {
    const execGit = vi
      .fn()
      .mockResolvedValueOnce(
        // --name-only call
        '\nsrc/runtime/internal/route-rules.ts\ntest/tests.ts\n',
      )
      .mockResolvedValueOnce(
        // --unified=5 call
        'diff --git a/src/runtime/internal/route-rules.ts\n' +
          '+  if (targetPath.startsWith("//")) return;\n' +
          '+  if (proxyPath.startsWith("//")) return;\n' +
          '-  // no guard here\n' +
          '   context line\n',
      );

    const result = await extractPatchedFiles('bc1dd9dc', '/repo', { execGit });

    expect(result.patchCommit).toBe('bc1dd9dc');
    expect(result.files).toEqual([
      'src/runtime/internal/route-rules.ts',
      'test/tests.ts',
    ]);
    // 2 added lines + 1 removed line = 3
    expect(result.linesChanged).toBe(3);
    expect(result.diffText).toContain('targetPath.startsWith');
  });

  it('passes correct git args: --name-only first, then --unified=5', async () => {
    const execGit = vi.fn().mockResolvedValue('');

    await extractPatchedFiles('abc123', '/repo', { execGit });

    expect(execGit).toHaveBeenCalledTimes(2);
    expect(execGit).toHaveBeenNthCalledWith(
      1,
      ['show', 'abc123', '--name-only', '--format='],
      '/repo',
    );
    expect(execGit).toHaveBeenNthCalledWith(
      2,
      ['show', 'abc123', '--unified=5', '--format='],
      '/repo',
    );
  });

  it('linesChanged counts + and - lines but not +++ or --- headers', async () => {
    const execGit = vi
      .fn()
      .mockResolvedValueOnce('file.ts\n')
      .mockResolvedValueOnce(
        '--- a/file.ts\n' +    // header: not counted
        '+++ b/file.ts\n' +    // header: not counted
        '+added line\n' +      // counted
        '-removed line\n' +    // counted
        ' context line\n',     // not counted (no +/-)
      );

    const result = await extractPatchedFiles('abc', '/repo', { execGit });

    expect(result.linesChanged).toBe(2);
  });

  it('returns empty files array when git name-only output is blank', async () => {
    const execGit = vi
      .fn()
      .mockResolvedValueOnce('\n\n  \n')  // only whitespace
      .mockResolvedValueOnce('');

    const result = await extractPatchedFiles('abc', '/repo', { execGit });

    expect(result.files).toEqual([]);
    expect(result.linesChanged).toBe(0);
  });

  it('propagates git execution errors', async () => {
    const execGit = vi.fn().mockRejectedValue(new Error('fatal: bad object abc'));

    await expect(
      extractPatchedFiles('abc', '/repo', { execGit }),
    ).rejects.toThrow('fatal: bad object abc');
  });

  it('uses the actual fix commit bc1dd9dcd76ec08cbc029024edb2622d256da1dc', async () => {
    // Ensures the production commit hash passes through un-modified.
    const execGit = vi.fn().mockResolvedValue('');

    const result = await extractPatchedFiles(
      'bc1dd9dcd76ec08cbc029024edb2622d256da1dc',
      '/repo',
      { execGit },
    );

    expect(result.patchCommit).toBe('bc1dd9dcd76ec08cbc029024edb2622d256da1dc');
    expect(execGit).toHaveBeenNthCalledWith(
      1,
      ['show', 'bc1dd9dcd76ec08cbc029024edb2622d256da1dc', '--name-only', '--format='],
      '/repo',
    );
  });
});

// ---------------------------------------------------------------------------
// buildPatchContext
// ---------------------------------------------------------------------------

describe('buildPatchContext', () => {
  it('returns full diff when linesChanged is below threshold', () => {
    const patch = makePatch({ linesChanged: PATCH_CONTEXT_FULL_DIFF_THRESHOLD - 1 });
    const ctx = buildPatchContext(patch);
    expect(ctx).toBe(patch.diffText.trim());
  });

  it('returns prose summary when linesChanged equals threshold', () => {
    const patch = makePatch({ linesChanged: PATCH_CONTEXT_FULL_DIFF_THRESHOLD });
    const ctx = buildPatchContext(patch);
    expect(ctx).toContain('Patch commit:');
    expect(ctx).toContain(patch.patchCommit);
    expect(ctx).not.toBe(patch.diffText.trim());
  });

  it('returns prose summary when linesChanged exceeds threshold', () => {
    const patch = makePatch({ linesChanged: 200 });
    const ctx = buildPatchContext(patch);
    expect(ctx).toContain('Patch commit:');
    expect(ctx).toContain('route-rules.ts');
    expect(ctx).not.toContain(patch.diffText);
  });

  it('prose summary includes file count and file names', () => {
    const patch = makePatch({
      linesChanged: 100,
      files: ['src/a.ts', 'src/b.ts'],
    });
    const ctx = buildPatchContext(patch);
    expect(ctx).toContain('Changed files (2)');
    expect(ctx).toContain('src/a.ts');
    expect(ctx).toContain('src/b.ts');
  });

  it('full diff is returned verbatim (trimmed) for small patches', () => {
    const diffText = '  +new guard\n  -old code  \n';
    const patch = makePatch({ linesChanged: 2, diffText });
    const ctx = buildPatchContext(patch);
    expect(ctx).toBe(diffText.trim());
  });

  it('PATCH_CONTEXT_FULL_DIFF_THRESHOLD is 50', () => {
    expect(PATCH_CONTEXT_FULL_DIFF_THRESHOLD).toBe(50);
  });
});

// ---------------------------------------------------------------------------
// findImmediateCallers
// ---------------------------------------------------------------------------

describe('findImmediateCallers', () => {
  it('returns empty array for empty patchedFiles input', async () => {
    const readFile = vi.fn();
    const listFiles = vi.fn();
    const result = await findImmediateCallers([], '/repo', [], { readFile, listFiles });
    expect(result).toEqual([]);
    expect(listFiles).not.toHaveBeenCalled();
  });

  it('finds a caller that has an import referencing the patched file stem', async () => {
    const listFiles = vi.fn().mockResolvedValue([
      '/repo/src/config/resolvers/route-rules.ts',
    ]);
    const readFile = vi.fn().mockResolvedValue(
      "import { applyRouteRules } from '../../runtime/internal/route-rules.js';\n" +
        'export function resolveRules() {}',
    );

    const result = await findImmediateCallers(
      ['src/runtime/internal/route-rules.ts'],
      '/repo',
      [],
      { readFile, listFiles },
    );

    expect(result).toContain('src/config/resolvers/route-rules.ts');
  });

  it('excludes the patched files themselves from callers', async () => {
    const patchedFile = 'src/runtime/internal/route-rules.ts';
    const listFiles = vi.fn().mockResolvedValue([
      '/repo/src/runtime/internal/route-rules.ts',  // the patched file itself
      '/repo/src/other/handler.ts',
    ]);
    const readFile = vi.fn().mockImplementation((path: string) => {
      if (path.includes('handler')) {
        return Promise.resolve("import './route-rules.js'");
      }
      return Promise.resolve("// patched file content, route-rules");
    });

    const result = await findImmediateCallers(
      [patchedFile],
      '/repo',
      [],
      { readFile, listFiles },
    );

    expect(result).not.toContain(patchedFile);
    expect(result).toContain('src/other/handler.ts');
  });

  it('does not include files that have no reference to the patched stem', async () => {
    const listFiles = vi.fn().mockResolvedValue([
      '/repo/src/build/virtual.ts',
    ]);
    const readFile = vi.fn().mockResolvedValue(
      'export function buildVirtual() { return "unrelated"; }',
    );

    const result = await findImmediateCallers(
      ['src/runtime/internal/route-rules.ts'],
      '/repo',
      [],
      { readFile, listFiles },
    );

    expect(result).toEqual([]);
  });

  it('finds callers for multiple patched files', async () => {
    const listFiles = vi.fn().mockResolvedValue([
      '/repo/src/entry.ts',
      '/repo/src/middleware.ts',
    ]);
    const readFile = vi.fn().mockImplementation((path: string) => {
      if (path.includes('entry')) {
        return Promise.resolve("import { X } from './handler.js'");
      }
      if (path.includes('middleware')) {
        return Promise.resolve("import { Y } from './utils.js'");
      }
      return Promise.resolve('');
    });

    const result = await findImmediateCallers(
      ['src/handler.ts', 'src/utils.ts'],
      '/repo',
      [],
      { readFile, listFiles },
    );

    // Both files matched (each has an import of one of the patched stems)
    expect(result).toContain('src/entry.ts');
    expect(result).toContain('src/middleware.ts');
  });

  it('returns results sorted lexicographically', async () => {
    const listFiles = vi.fn().mockResolvedValue([
      '/repo/src/z-caller.ts',
      '/repo/src/a-caller.ts',
    ]);
    const readFile = vi.fn().mockResolvedValue(
      "import { x } from './route-rules.js'",
    );

    const result = await findImmediateCallers(
      ['src/route-rules.ts'],
      '/repo',
      [],
      { readFile, listFiles },
    );

    expect(result).toEqual(['src/a-caller.ts', 'src/z-caller.ts']);
  });

  it('skips unreadable files silently and continues', async () => {
    const listFiles = vi.fn().mockResolvedValue([
      '/repo/src/unreadable.ts',
      '/repo/src/readable.ts',
    ]);
    const readFile = vi.fn().mockImplementation((path: string) => {
      if (path.includes('unreadable')) {
        return Promise.reject(new Error('EACCES: permission denied'));
      }
      return Promise.resolve("import from './route-rules.js'");
    });

    const result = await findImmediateCallers(
      ['src/route-rules.ts'],
      '/repo',
      [],
      { readFile, listFiles },
    );

    expect(result).toContain('src/readable.ts');
    expect(result).not.toContain('src/unreadable.ts');
  });

  it('MAX_SCOPE_FILES is 10', () => {
    expect(MAX_SCOPE_FILES).toBe(10);
  });

  it('caps callers so total (patched + callers) does not exceed MAX_SCOPE_FILES', async () => {
    // 5 patched files + cap of (10-5)=5 callers
    const patchedFiles = Array.from({ length: 5 }, (_, i) => `src/file${i}.ts`);

    // 20 candidate caller files
    const allFiles = Array.from(
      { length: 20 },
      (_, i) => `/repo/src/caller${i}.ts`,
    );
    const listFiles = vi.fn().mockResolvedValue(allFiles);
    const readFile = vi.fn().mockResolvedValue("import from './file0.js'");

    const result = await findImmediateCallers(patchedFiles, '/repo', [], {
      readFile,
      listFiles,
    });

    expect(result.length).toBeLessThanOrEqual(MAX_SCOPE_FILES - patchedFiles.length);
  });

  it('optional cap parameter overrides the default cap', async () => {
    const patchedFiles = ['src/file0.ts'];
    // 20 files, all matching; default cap = MAX_SCOPE_FILES - 1 = 9
    const allFiles = Array.from({ length: 20 }, (_, i) => `/repo/src/caller${i}.ts`);
    const listFiles = vi.fn().mockResolvedValue(allFiles);
    const readFile = vi.fn().mockResolvedValue("import from './file0.js'");

    const capped = await findImmediateCallers(patchedFiles, '/repo', [], { readFile, listFiles });
    const uncapped = await findImmediateCallers(patchedFiles, '/repo', [], { readFile, listFiles }, Number.MAX_SAFE_INTEGER);

    expect(capped.length).toBeLessThanOrEqual(MAX_SCOPE_FILES - patchedFiles.length);
    expect(uncapped.length).toBe(20);
  });
});

// ---------------------------------------------------------------------------
// extractModifiedFunctionNames
// ---------------------------------------------------------------------------

describe('extractModifiedFunctionNames', () => {
  it('extracts function names from @@ hunk header context', () => {
    const diff =
      '@@ -10,5 +10,9 @@ function fchmod(fd, mode, callback) {\n' +
      '+  if (permission.isEnabled()) return;\n' +
      ' context\n' +
      '@@ -20,3 +24,6 @@ function fchmodSync(fd, mode) {\n' +
      '+  if (permission.isEnabled()) throw new Error();\n';

    expect(extractModifiedFunctionNames(diff)).toEqual(['fchmod', 'fchmodSync']);
  });

  it('extracts async function names from hunk headers', () => {
    const diff = '@@ -5,3 +5,7 @@ async function handleRequest(req, res) {\n+  validate();\n';
    expect(extractModifiedFunctionNames(diff)).toContain('handleRequest');
  });

  it('ignores non-function hunk header context (const, class, etc.)', () => {
    const diff =
      '@@ -462,0 +465,28 @@ const relativeProtectedFolder = process.env.VAR;\n' +
      '+  someCode();\n';
    expect(extractModifiedFunctionNames(diff)).toEqual([]);
  });

  it('deduplicates names that appear in multiple hunks', () => {
    const diff =
      '@@ -1,2 +1,3 @@ function fchmod(fd, mode, callback) {\n+a\n' +
      '@@ -10,2 +11,3 @@ function fchmod(fd, mode) {\n+b\n';
    const names = extractModifiedFunctionNames(diff);
    expect(names).toEqual(['fchmod']);
  });

  it('returns empty array for empty diff', () => {
    expect(extractModifiedFunctionNames('')).toEqual([]);
  });

  it('falls back to scanning body lines when headers have no function context', () => {
    const diff =
      '@@ -1,3 +1,5 @@\n' +  // no function context after @@
      ' function fchmod(fd, mode) {\n' +
      '+  guard();\n';
    expect(extractModifiedFunctionNames(diff)).toContain('fchmod');
  });
});

// ---------------------------------------------------------------------------
// findParallelImplementations
// ---------------------------------------------------------------------------

describe('findParallelImplementations', () => {
  const DIFF_WITH_FCHMOD =
    '@@ -10,3 +10,6 @@ function fchmod(fd, mode, callback) {\n' +
    '+  guard();\n' +
    '@@ -20,3 +23,5 @@ function fchown(fd, uid, gid, callback) {\n' +
    '+  guard();\n';

  it('finds a file with a top-level async function definition of the same name', async () => {
    const listFiles = vi.fn().mockResolvedValue(['/repo/lib/internal/fs/promises.js']);
    const readFile = vi.fn().mockResolvedValue(
      'async function fchmod(handle, mode) {\n' +
      '  return binding.fchmod(handle.fd, mode);\n' +
      '}\n',
    );

    const result = await findParallelImplementations(
      ['lib/fs.js'],
      DIFF_WITH_FCHMOD,
      '/repo',
      [],
      { readFile, listFiles },
    );

    expect(result).toContain('lib/internal/fs/promises.js');
  });

  it('finds a file with a method shorthand definition (pattern 2 — requires () { )', async () => {
    const listFiles = vi.fn().mockResolvedValue(['/repo/src/file-handle.ts']);
    const readFile = vi.fn().mockResolvedValue(
      'class FileHandle {\n' +
      '  fchmod(mode) {\n' +
      '    return call(this, mode);\n' +
      '  }\n' +
      '}\n',
    );

    const result = await findParallelImplementations(
      ['lib/fs.js'],
      DIFF_WITH_FCHMOD,
      '/repo',
      [],
      { readFile, listFiles },
    );

    expect(result).toContain('src/file-handle.ts');
  });

  it('does NOT flag a file that only calls the function — not a parallel implementation', async () => {
    const listFiles = vi.fn().mockResolvedValue(['/repo/benchmark/bench.js']);
    // This file calls fchmod() but never defines it
    const readFile = vi.fn().mockResolvedValue(
      "const result = await fchmod(fd, 0o755);\n" +
      "fs.fchmod(fd, 0o644, callback);\n",
    );

    const result = await findParallelImplementations(
      ['lib/fs.js'],
      DIFF_WITH_FCHMOD,
      '/repo',
      [],
      { readFile, listFiles },
    );

    expect(result).not.toContain('benchmark/bench.js');
  });

  it('finds a file with a const arrow function assignment', async () => {
    const listFiles = vi.fn().mockResolvedValue(['/repo/src/compat.ts']);
    const readFile = vi.fn().mockResolvedValue(
      'const fchmod = async (fd: number, mode: number) => {\n' +
      '  return syscall(fd, mode);\n' +
      '};\n',
    );

    const result = await findParallelImplementations(
      ['lib/fs.js'],
      DIFF_WITH_FCHMOD,
      '/repo',
      [],
      { readFile, listFiles },
    );

    expect(result).toContain('src/compat.ts');
  });

  it('excludes patched files from results', async () => {
    const listFiles = vi.fn().mockResolvedValue([
      '/repo/lib/fs.js',          // patched file — must be excluded
      '/repo/lib/internal/promises.js',  // parallel impl
    ]);
    const readFile = vi.fn().mockImplementation((p: string) => {
      if (p.includes('fs.js')) return Promise.resolve('async function fchmod(fd, mode) {}');
      return Promise.resolve('async function fchmod(handle, mode) {}');
    });

    const result = await findParallelImplementations(
      ['lib/fs.js'],
      DIFF_WITH_FCHMOD,
      '/repo',
      [],
      { readFile, listFiles },
    );

    expect(result).not.toContain('lib/fs.js');
    expect(result).toContain('lib/internal/promises.js');
  });

  it('returns empty array when diff has no function names', async () => {
    const listFiles = vi.fn().mockResolvedValue(['/repo/src/other.ts']);
    const readFile = vi.fn().mockResolvedValue('function fchmod() {}');

    const diff = '@@ -1,2 +1,3 @@ const x = 1;\n+y;\n';  // no function context
    const result = await findParallelImplementations(['lib/fs.js'], diff, '/repo', [], {
      readFile,
      listFiles,
    });

    // With no function names extracted, no files should be returned
    expect(result).toEqual([]);
  });

  it('skips unreadable files silently', async () => {
    const listFiles = vi.fn().mockResolvedValue([
      '/repo/src/bad.ts',
      '/repo/src/good.ts',
    ]);
    const readFile = vi.fn().mockImplementation((p: string) => {
      if (p.includes('bad')) return Promise.reject(new Error('EACCES'));
      return Promise.resolve('async function fchmod(fd, mode) {}');
    });

    const result = await findParallelImplementations(
      ['lib/fs.js'],
      DIFF_WITH_FCHMOD,
      '/repo',
      [],
      { readFile, listFiles },
    );

    expect(result).toContain('src/good.ts');
    expect(result).not.toContain('src/bad.ts');
  });
});

// ---------------------------------------------------------------------------
// prioritizeScopeFiles
// ---------------------------------------------------------------------------

describe('prioritizeScopeFiles', () => {
  it('places lib/ files before benchmark/ files', () => {
    const input = ['benchmark/_cli.js', 'lib/internal/fs/promises.js'];
    const result = prioritizeScopeFiles(input);
    expect(result[0]).toBe('lib/internal/fs/promises.js');
    expect(result[1]).toBe('benchmark/_cli.js');
  });

  it('places src/ files before test/ files', () => {
    const input = ['test/unit/handler.ts', 'src/handler.ts'];
    const result = prioritizeScopeFiles(input);
    expect(result[0]).toBe('src/handler.ts');
    expect(result[1]).toBe('test/unit/handler.ts');
  });

  it('sorts lexicographically within the same tier', () => {
    const input = ['lib/z-utils.js', 'lib/a-utils.js', 'lib/m-utils.js'];
    const result = prioritizeScopeFiles(input);
    expect(result).toEqual(['lib/a-utils.js', 'lib/m-utils.js', 'lib/z-utils.js']);
  });

  it('returns empty array unchanged', () => {
    expect(prioritizeScopeFiles([])).toEqual([]);
  });

  it('places packages/ before docs/', () => {
    const input = ['docs/api.md', 'packages/core/index.ts'];
    const result = prioritizeScopeFiles(input);
    expect(result[0]).toBe('packages/core/index.ts');
  });
});

// ---------------------------------------------------------------------------
// resolveScopeFiles
// ---------------------------------------------------------------------------

describe('resolveScopeFiles', () => {
  const DIFF_WITH_FCHMOD =
    '@@ -10,3 +10,6 @@ function fchmod(fd, mode) {\n+  guard();\n';

  it('returns parallel impl ahead of benchmark caller after priority sort', async () => {
    // benchmark/_cli.js is an importer (caller); lib/internal/fs/promises.js defines fchmod
    const allFiles = [
      '/repo/benchmark/_cli.js',
      '/repo/lib/internal/fs/promises.js',
    ];
    const listFiles = vi.fn().mockResolvedValue(allFiles);
    const readFile = vi.fn().mockImplementation((p: string) => {
      if (p.includes('_cli')) return Promise.resolve("require('./fs.js')");
      return Promise.resolve('async function fchmod(handle, mode) {}');
    });

    const result = await resolveScopeFiles(
      ['lib/fs.js'],
      DIFF_WITH_FCHMOD,
      '/repo',
      [],
      { readFile, listFiles },
    );

    expect(result.candidates[0]).toBe('lib/internal/fs/promises.js');
    expect(result.candidates).toContain('benchmark/_cli.js');
    expect(result.parallelImplsAdded).toBe(1);
    expect(result.callersAdded).toBe(1);
  });

  it('excludes answer-key (truth.json) files from candidates', async () => {
    const allFiles = [
      '/repo/truth.json',
      '/repo/lib/internal/fs/promises.js',
    ];
    const listFiles = vi.fn().mockResolvedValue(allFiles);
    const readFile = vi.fn().mockImplementation((p: string) => {
      if (p.includes('truth')) {
        // truth.json mentions fchmod in its notes — potential contamination
        return Promise.resolve('{"notes":"fchmod bypass in promises.js"}');
      }
      return Promise.resolve('async function fchmod(handle, mode) {}');
    });

    const result = await resolveScopeFiles(
      ['lib/fs.js'],
      DIFF_WITH_FCHMOD,
      '/repo',
      [],
      { readFile, listFiles },
    );

    const allPaths = result.candidates.join(' ');
    expect(allPaths).not.toContain('truth.json');
    expect(result.candidates).toContain('lib/internal/fs/promises.js');
  });

  it('respects MAX_SCOPE_FILES cap over combined callers and parallel impls', async () => {
    // 1 patched file → cap = MAX_SCOPE_FILES - 1 = 9
    // Generate 20 candidate files (all match as callers or parallel impls)
    const allFiles = [
      ...Array.from({ length: 10 }, (_, i) => `/repo/src/impl${i}.ts`),
      ...Array.from({ length: 10 }, (_, i) => `/repo/benchmark/caller${i}.ts`),
    ];
    const listFiles = vi.fn().mockResolvedValue(allFiles);
    const readFile = vi.fn().mockResolvedValue(
      "require('./fs.js');\nasync function fchmod() {}",
    );

    const result = await resolveScopeFiles(['lib/fs.js'], DIFF_WITH_FCHMOD, '/repo', [], {
      readFile,
      listFiles,
    });

    expect(result.candidates.length).toBeLessThanOrEqual(MAX_SCOPE_FILES - 1);
  });

  it('callersAdded + parallelImplsAdded equals candidates length', async () => {
    const allFiles = [
      '/repo/lib/promises.js',   // defines fchmod (parallel impl, not a caller)
      '/repo/src/caller.ts',     // imports fs.js (caller, doesn't define fchmod)
    ];
    const listFiles = vi.fn().mockResolvedValue(allFiles);
    const readFile = vi.fn().mockImplementation((p: string) => {
      if (p.includes('promises')) return Promise.resolve('async function fchmod(h, m) {}');
      return Promise.resolve("import './fs.js'");
    });

    const result = await resolveScopeFiles(['lib/fs.js'], DIFF_WITH_FCHMOD, '/repo', [], {
      readFile,
      listFiles,
    });

    expect(result.callersAdded + result.parallelImplsAdded).toBe(result.candidates.length);
  });

  it('parallel impl beats alphabetically-earlier callers under tight cap', async () => {
    // 9 callers, all lib/ (tier-0), all alphabetically before the parallel impl.
    // Old sort (tier+alpha only): parallel impl lands at position 10, cut by cap=9.
    // New sort (isParallelImpl first): parallel impl takes position 1; last caller pushed out.
    const callerNames = ['aaa', 'bbb', 'ccc', 'ddd', 'eee', 'fff', 'ggg', 'hhh', 'iii'];
    const callerFiles = callerNames.map((n) => `/repo/lib/${n}-caller.js`);
    const implFile = '/repo/lib/zzz-impl.js';
    const listFiles = vi.fn().mockResolvedValue([...callerFiles, implFile]);
    const readFile = vi.fn().mockImplementation((p: string) => {
      if (p.includes('zzz-impl')) return Promise.resolve('async function fchmod(h, m) {}');
      return Promise.resolve("require('./fs.js')");
    });

    const result = await resolveScopeFiles(
      ['lib/fs.js'],
      DIFF_WITH_FCHMOD,
      '/repo',
      [],
      { readFile, listFiles },
    );

    // Parallel impl must be included despite being alphabetically last.
    expect(result.candidates).toContain('lib/zzz-impl.js');
    // The alphabetically-last caller (iii) must be pushed out (cap = MAX_SCOPE_FILES - 1 = 9).
    expect(result.candidates).not.toContain('lib/iii-caller.js');
    expect(result.parallelImplsAdded).toBe(1);
  });

  it('MAX_PARALLEL_IMPLS safety valve caps parallel-impl priority slots', async () => {
    // MAX_PARALLEL_IMPLS + 1 parallel impls: only MAX_PARALLEL_IMPLS should enter scope.
    // 3 callers fill remaining slots.
    const implFiles = Array.from(
      { length: MAX_PARALLEL_IMPLS + 1 },
      (_, i) => `/repo/lib/impl${i}.js`,
    );
    const callerFiles = Array.from({ length: 3 }, (_, i) => `/repo/lib/caller${i}.js`);
    const listFiles = vi.fn().mockResolvedValue([...implFiles, ...callerFiles]);
    const readFile = vi.fn().mockImplementation((p: string) => {
      if (p.includes('/impl')) return Promise.resolve('async function fchmod(h, m) {}');
      return Promise.resolve("require('./fs.js')");
    });

    const result = await resolveScopeFiles(
      ['lib/fs.js'],
      DIFF_WITH_FCHMOD,
      '/repo',
      [],
      { readFile, listFiles },
    );

    expect(result.parallelImplsAdded).toBe(MAX_PARALLEL_IMPLS);
    expect(result.callersAdded).toBe(3);
    expect(result.candidates.length).toBe(MAX_PARALLEL_IMPLS + 3);
  });

  it('ANSWER_KEY_BASENAME_RE matches truth.json and variants', () => {
    expect(ANSWER_KEY_BASENAME_RE.test('truth.json')).toBe(true);
    expect(ANSWER_KEY_BASENAME_RE.test('ground-truth.json')).toBe(true);
    expect(ANSWER_KEY_BASENAME_RE.test('my-truth.json')).toBe(true);
    expect(ANSWER_KEY_BASENAME_RE.test('TRUTH.JSON')).toBe(true);
    expect(ANSWER_KEY_BASENAME_RE.test('truthy.ts')).toBe(false);
    expect(ANSWER_KEY_BASENAME_RE.test('config.json')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// OQ9 structural guarantee: answer-key files must NOT live under any auditable
// repo path. These tests lock in the file-layout fix so a guard regex alone is
// never the only line of defence.
// ---------------------------------------------------------------------------

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..', '..');
const TEST_REPOS_DIR = join(REPO_ROOT, 'test-repos');
const GROUND_TRUTH_DIR = join(REPO_ROOT, 'ground-truth');

describe('OQ9 answer-key structural guarantee', () => {
  // Fixtures that MUST have a relocated ground-truth file.
  const FIXTURES_WITH_GROUND_TRUTH = [
    'nitro',
    'node-oq8',
    'jwt-go-v3.2.0',
    'next-js-server-lib',
    'planted-bugs-multifile',
    'undici',
  ] as const;

  it('no answer-key file (truth*.json) exists under any test-repos/<fixture>/ directory', () => {
    const testRepoNames = readdirSync(TEST_REPOS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);

    const violations: string[] = [];
    for (const repoName of testRepoNames) {
      const found = walkForAnswerKeys(join(TEST_REPOS_DIR, repoName));
      violations.push(...found);
    }

    expect(violations).toEqual([]);
  });

  it('every fixture that needs ground-truth has its file in ground-truth/', () => {
    const missing: string[] = [];
    for (const fixture of FIXTURES_WITH_GROUND_TRUTH) {
      const expected = join(GROUND_TRUTH_DIR, `${fixture}.json`);
      if (!existsSync(expected)) missing.push(expected);
    }
    expect(missing).toEqual([]);
  });

  it('planted-bugs-multifile ground truth is at ground-truth/planted-bugs-multifile.json (synthetic type)', () => {
    const path = join(GROUND_TRUTH_DIR, 'planted-bugs-multifile.json');
    expect(existsSync(path)).toBe(true);
    // Confirm the file is absent from its old location.
    const oldPath = join(TEST_REPOS_DIR, 'planted-bugs-multifile', 'truth.json');
    expect(existsSync(oldPath)).toBe(false);
  });
});

/** Recursively walks a directory and returns paths matching ANSWER_KEY_BASENAME_RE. */
function walkForAnswerKeys(dir: string): string[] {
  const results: string[] = [];
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...walkForAnswerKeys(full));
      } else if (ANSWER_KEY_BASENAME_RE.test(entry.name)) {
        results.push(full);
      }
    }
  } catch {
    // skip unreadable dirs (e.g. inside node_modules symlinks)
  }
  return results;
}
