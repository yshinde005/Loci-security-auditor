import { describe, it, expect, vi } from 'vitest';
import {
  PREFETCH_MAX_TOKENS,
  PREFETCH_MAX_FILES,
  buildVerifierUserMessage,
  prefetchCodeForHypothesis,
  resolveLocationFile,
} from './prefetch.js';
import type { PrefetchDeps, CodeContext, CodeContextFile } from './prefetch.js';
import type { Hypothesis } from '../hypothesis-store.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeHypothesis(overrides?: Partial<Hypothesis>): Hypothesis {
  return {
    id: 'h_001',
    subsystem: 'auth',
    vulnClass: 'SQL injection',
    location: { file: 'src/auth.ts', symbol: 'queryUser', lineHint: 42 },
    whySuspicious: 'Unparameterised query built by string concatenation.',
    evidencePointers: [
      { reconTurn: 1, description: 'Raw SQL concatenation in src/auth.ts', valid: true },
    ],
    confidence: 'high',
    estimatedSeverity: 'critical',
    ...overrides,
  };
}

function makeFile(overrides?: Partial<CodeContextFile>): CodeContextFile {
  return { path: 'src/auth.ts', content: 'const x = db.query(sql);', role: 'primary', ...overrides };
}

function makeCodeContext(overrides?: Partial<CodeContext>): CodeContext {
  return {
    files: [makeFile()],
    totalTokens: 6,
    truncated: false,
    callersSearched: false,
    callersTruncated: false,
    ...overrides,
  };
}

function makeDeps(files: Record<string, string> = {}): PrefetchDeps & { readCalls: string[] } {
  const readCalls: string[] = [];
  return {
    repoRoot: '/repo',
    readCalls,
    readFile: async (absolutePath: string) => {
      readCalls.push(absolutePath);
      const relative = absolutePath.slice('/repo/'.length);
      if (relative in files) return files[relative];
      throw new Error(`ENOENT: no such file: ${absolutePath}`);
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Constants
// ---------------------------------------------------------------------------

describe('prefetch — constants', () => {
  it('PREFETCH_MAX_TOKENS is 30 000', () => {
    expect(PREFETCH_MAX_TOKENS).toBe(30_000);
  });

  it('PREFETCH_MAX_FILES is 5', () => {
    expect(PREFETCH_MAX_FILES).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// 2. resolveLocationFile
// ---------------------------------------------------------------------------

describe('resolveLocationFile', () => {
  function makeReadFile(files: Record<string, string>): (p: string) => Promise<string> {
    return async (absolutePath: string) => {
      if (absolutePath in files) return files[absolutePath]!;
      throw Object.assign(new Error(`ENOENT: no such file: ${absolutePath}`), { code: 'ENOENT' });
    };
  }

  it('resolves via the first matching allowed_root prefix', async () => {
    // next-js-server-lib pattern: reportedPath is sub-path relative to allowed_root.
    const result = await resolveLocationFile({
      reportedPath: 'router-utils/resolve-routes.ts',
      repoRoot: '/r',
      allowedRoots: ['packages/next/src/server/lib'],
      readFile: makeReadFile({
        '/r/packages/next/src/server/lib/router-utils/resolve-routes.ts': 'export {}',
      }),
    });
    expect(result.absolutePath).toBe('/r/packages/next/src/server/lib/router-utils/resolve-routes.ts');
    expect(result.content).toBe('export {}');
  });

  it('falls back to repoRoot + reportedPath when no allowed_root candidate resolves', async () => {
    // Recon emitted a full repo-relative path; allowed_root prefix is wrong.
    const result = await resolveLocationFile({
      reportedPath: 'packages/next/src/file.ts',
      repoRoot: '/r',
      allowedRoots: ['some/other/path'],
      readFile: makeReadFile({
        '/r/packages/next/src/file.ts': 'const x = 1;',
      }),
    });
    expect(result.absolutePath).toBe('/r/packages/next/src/file.ts');
    expect(result.content).toBe('const x = 1;');
  });

  it('throws with a diagnostic message when all candidates fail', async () => {
    await expect(
      resolveLocationFile({
        reportedPath: 'missing.ts',
        repoRoot: '/r',
        allowedRoots: ['x'],
        readFile: makeReadFile({}),
      }),
    ).rejects.toThrow(/Could not resolve file 'missing\.ts' under any of:/);
  });

  it('tries multiple allowed_roots in order; uses the first that resolves', async () => {
    // First root ('a') has no file; second root ('b') has it.
    const result = await resolveLocationFile({
      reportedPath: 'file.ts',
      repoRoot: '/r',
      allowedRoots: ['a', 'b'],
      readFile: makeReadFile({
        '/r/b/file.ts': 'found',
      }),
    });
    expect(result.absolutePath).toBe('/r/b/file.ts');
    expect(result.content).toBe('found');
  });

  it('bare filename resolves when file is directly in the allowed_root', async () => {
    // Works when file lives at the root level of the allowed_root directory.
    const result = await resolveLocationFile({
      reportedPath: 'router-server.ts',
      repoRoot: '/r',
      allowedRoots: ['packages/next/src/server/lib'],
      readFile: makeReadFile({
        '/r/packages/next/src/server/lib/router-server.ts': 'server code',
      }),
    });
    expect(result.absolutePath).toBe('/r/packages/next/src/server/lib/router-server.ts');
    expect(result.content).toBe('server code');
  });

  it('resolves via parent-of-allowed-root (nitro pattern)', async () => {
    // Observed in run-2026-05-26-nitro-001: allowed_root='src/runtime', recon
    // emitted 'runtime/internal/routes/dev-tasks.ts' (relative to 'src/', the
    // parent), not 'internal/routes/dev-tasks.ts' (relative to 'src/runtime').
    // Without the parent-candidate loop the resolver would attempt
    // 'src/runtime/runtime/internal/routes/dev-tasks.ts' which does not exist.
    const result = await resolveLocationFile({
      reportedPath: 'runtime/internal/routes/dev-tasks.ts',
      repoRoot: '/repo',
      allowedRoots: ['src/runtime'],
      readFile: makeReadFile({
        '/repo/src/runtime/internal/routes/dev-tasks.ts': 'export const devRoutes = [];',
      }),
    });
    expect(result.absolutePath).toBe('/repo/src/runtime/internal/routes/dev-tasks.ts');
    expect(result.content).toBe('export const devRoutes = [];');
  });

  it('multiple allowed_roots sharing the same parent deduplicate the parent candidate', async () => {
    // 'src/runtime' and 'src/prerender' both have parent 'src'.
    // The parent candidate '/repo/src/runtime/cache.ts' should be tried only once
    // (not twice). We verify by counting calls to readFile.
    const readCalls: string[] = [];
    const readFile = async (p: string): Promise<string> => {
      readCalls.push(p);
      if (p === '/repo/src/runtime/cache.ts') return 'cache code';
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    };
    const result = await resolveLocationFile({
      reportedPath: 'runtime/cache.ts',
      repoRoot: '/repo',
      allowedRoots: ['src/runtime', 'src/prerender'],
      readFile,
    });
    expect(result.absolutePath).toBe('/repo/src/runtime/cache.ts');
    // The parent candidate '/repo/src/runtime/cache.ts' and '/repo/src/prerender/cache.ts'
    // both have parent 'src'. After dedup, '/repo/src/runtime/cache.ts' appears once as
    // the primary candidate (root+reportedPath) and the shared parent path '/repo/src/runtime/cache.ts'
    // is also deduplicated. Verify the successful path was tried exactly once.
    const successfulCandidateCalls = readCalls.filter(
      (c) => c === '/repo/src/runtime/cache.ts',
    );
    expect(successfulCandidateCalls).toHaveLength(1);
  });

  it('single-file allowed_root: dirname does not traverse to grandparent', async () => {
    // allowed_root is 'src/task.ts' (a file path, not a directory).
    // dirname('src/task.ts') = 'src'. Parent candidate = '/repo/src/task.ts'.
    // Verifies we don't accidentally climb multiple levels.
    const result = await resolveLocationFile({
      reportedPath: 'task.ts',
      repoRoot: '/repo',
      allowedRoots: ['src/task.ts'],
      readFile: makeReadFile({
        '/repo/src/task.ts': 'export function runTask() {}',
      }),
    });
    // Succeeds via parent-of-allowed-root: dirname('src/task.ts') = 'src'
    // -> '/repo/src/task.ts'
    expect(result.absolutePath).toBe('/repo/src/task.ts');
    expect(result.content).toBe('export function runTask() {}');
  });

  it('root-level allowed_root "." does not add a parent candidate or break resolution', async () => {
    // dirname('.') === '.', so the parent guard (`parent !== '.'`) prevents
    // adding a redundant parent candidate. path.join('/repo', '.', 'parser.go')
    // normalises to '/repo/parser.go', so the primary strategy already resolves.
    const result = await resolveLocationFile({
      reportedPath: 'parser.go',
      repoRoot: '/repo',
      allowedRoots: ['.'],
      readFile: makeReadFile({
        '/repo/parser.go': 'package main',
      }),
    });
    expect(result.absolutePath).toBe('/repo/parser.go');
    expect(result.content).toBe('package main');
  });
});

// ---------------------------------------------------------------------------
// 3. buildVerifierUserMessage
// ---------------------------------------------------------------------------

describe('buildVerifierUserMessage', () => {
  it('includes the hypothesis ID', () => {
    const msg = buildVerifierUserMessage(makeHypothesis(), makeCodeContext());
    expect(msg).toContain('ID: h_001');
  });

  it('includes the subsystem', () => {
    const msg = buildVerifierUserMessage(makeHypothesis(), makeCodeContext());
    expect(msg).toContain('Subsystem: auth');
  });

  it('includes each file as a heading in the Code section', () => {
    const ctx = makeCodeContext({
      files: [
        { path: 'src/auth.ts', content: 'a', role: 'primary' },
        { path: 'src/db.ts', content: 'b', role: 'primary' },
      ],
    });
    const msg = buildVerifierUserMessage(makeHypothesis(), ctx);
    expect(msg).toContain('### src/auth.ts');
    expect(msg).toContain('### src/db.ts');
  });

  it('includes the "Call exactly one tool" task instruction', () => {
    const msg = buildVerifierUserMessage(makeHypothesis(), makeCodeContext());
    expect(msg).toContain('Call exactly one tool: record_finding or reject_hypothesis');
  });

  it('quotes the hypothesis_id in the task section', () => {
    const msg = buildVerifierUserMessage(makeHypothesis({ id: 'h_042' }), makeCodeContext());
    expect(msg).toContain('Set hypothesis_id: "h_042"');
  });
});

// ---------------------------------------------------------------------------
// 3. prefetchCodeForHypothesis
// ---------------------------------------------------------------------------

describe('prefetchCodeForHypothesis — file reading', () => {
  it('reads location.file', async () => {
    const deps = makeDeps({ 'src/auth.ts': 'const x = 1;' });
    const result = await prefetchCodeForHypothesis(makeHypothesis(), deps);
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.codeContext.files[0].path).toBe('src/auth.ts');
      expect(result.codeContext.files[0].content).toBe('const x = 1;');
    }
  });

  it('deduplicates: location.file mentioned again in evidence description appears only once', async () => {
    // location.file = 'src/auth.ts'; evidence description also references 'src/auth.ts'
    const deps = makeDeps({ 'src/auth.ts': 'code' });
    const result = await prefetchCodeForHypothesis(makeHypothesis(), deps);
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.codeContext.files).toHaveLength(1);
    }
  });

  it('reads at most PREFETCH_MAX_FILES files, sets truncated=true when more candidates exist', async () => {
    const h = makeHypothesis({
      whySuspicious: 'Issues in b.ts c.ts d.ts e.ts f.ts g.ts',
      evidencePointers: [],
    });
    // src/auth.ts (location.file) + 6 extracted = 7 candidates; cap at 5
    const deps = makeDeps({
      'src/auth.ts': 'a',
      'b.ts': 'b', 'c.ts': 'c', 'd.ts': 'd', 'e.ts': 'e', 'f.ts': 'f', 'g.ts': 'g',
    });
    const result = await prefetchCodeForHypothesis(h, deps);
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.codeContext.files).toHaveLength(PREFETCH_MAX_FILES);
      expect(result.codeContext.truncated).toBe(true);
    }
  });

  it('skips a file that would exceed PREFETCH_MAX_TOKENS, sets truncated=true', async () => {
    const h = makeHypothesis({
      whySuspicious: 'Also check large.ts',
    });
    const smallContent = 'x'.repeat(100);         // 25 tokens — fits
    const largeContent = 'x'.repeat(PREFETCH_MAX_TOKENS * 4 + 4); // > budget
    const deps = makeDeps({ 'src/auth.ts': smallContent, 'large.ts': largeContent });
    const result = await prefetchCodeForHypothesis(h, deps);
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.codeContext.files.some((f) => f.path === 'src/auth.ts')).toBe(true);
      expect(result.codeContext.files.some((f) => f.path === 'large.ts')).toBe(false);
      expect(result.codeContext.truncated).toBe(true);
    }
  });

  it('skips unreadable files gracefully; readable files still appear', async () => {
    const h = makeHypothesis({
      whySuspicious: 'Also check missing.ts',
    });
    const deps = makeDeps({ 'src/auth.ts': 'const x = 1;' }); // missing.ts not in store
    const result = await prefetchCodeForHypothesis(h, deps);
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.codeContext.files.some((f) => f.path === 'src/auth.ts')).toBe(true);
      expect(result.codeContext.files.some((f) => f.path === 'missing.ts')).toBe(false);
    }
  });

  it('extracts file paths from whySuspicious', async () => {
    const h = makeHypothesis({
      evidencePointers: [{ reconTurn: 1, description: 'no file ref here', valid: true }],
      whySuspicious: 'The vulnerable call is in helper.go line 77.',
    });
    const deps = makeDeps({ 'src/auth.ts': 'a', 'helper.go': 'package main' });
    const result = await prefetchCodeForHypothesis(h, deps);
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.codeContext.files.some((f) => f.path === 'helper.go')).toBe(true);
    }
  });

  it('extracts file paths from evidence pointer descriptions', async () => {
    const h = makeHypothesis({
      evidencePointers: [
        { reconTurn: 1, description: 'Saw taint flow in models/user.py at line 34.', valid: true },
      ],
      whySuspicious: 'Generic text with no path.',
    });
    const deps = makeDeps({ 'src/auth.ts': 'a', 'models/user.py': 'def query(): pass' });
    const result = await prefetchCodeForHypothesis(h, deps);
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.codeContext.files.some((f) => f.path === 'models/user.py')).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. PrefetchFailure paths and logger events
// ---------------------------------------------------------------------------

describe('prefetchCodeForHypothesis — failure paths and logging', () => {
  it('returns no_readable_files when all candidates throw on read', async () => {
    const h = makeHypothesis({
      whySuspicious: 'Also check helper.ts',
    });
    const deps = makeDeps({}); // nothing is readable
    const result = await prefetchCodeForHypothesis(h, deps);
    expect(result).toEqual({ status: 'error', reason: 'no_readable_files' });
  });

  it('returns budget_exceeded when the sole candidate exceeds PREFETCH_MAX_TOKENS', async () => {
    // Single candidate (location.file only — no file refs in whySuspicious or evidence).
    const h = makeHypothesis({
      whySuspicious: 'No path references here.',
      evidencePointers: [{ reconTurn: 1, description: 'No path here either.', valid: true }],
    });
    const hugeContent = 'x'.repeat(PREFETCH_MAX_TOKENS * 4 + 4); // > 30 000 tokens
    const deps = makeDeps({ 'src/auth.ts': hugeContent });
    const result = await prefetchCodeForHypothesis(h, deps);
    expect(result).toEqual({ status: 'error', reason: 'budget_exceeded' });
  });

  it('logs prefetch_read_error for the failing file; readable sibling still appears in result', async () => {
    const events: Array<Record<string, unknown>> = [];
    const logger = { log: (e: Record<string, unknown>) => { events.push(e); }, close: () => {} };

    const h = makeHypothesis({
      whySuspicious: 'Also check missing.ts',
    });
    // src/auth.ts is readable; missing.ts is not
    const deps = { ...makeDeps({ 'src/auth.ts': 'const x = 1;' }), logger };
    const result = await prefetchCodeForHypothesis(h, deps);

    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.codeContext.files.some((f) => f.path === 'src/auth.ts')).toBe(true);
    }

    const errorEvents = events.filter((e) => e['type'] === 'prefetch_read_error');
    expect(errorEvents).toHaveLength(1);
    expect(errorEvents[0]!['path']).toBe('missing.ts');
    expect(errorEvents[0]!['hypothesisId']).toBe('h_001');
  });
});

// ---------------------------------------------------------------------------
// 5. role: 'primary' on all primary files
// ---------------------------------------------------------------------------

describe('prefetchCodeForHypothesis — primary role', () => {
  it('all accepted primary files carry role: primary', async () => {
    const deps = makeDeps({ 'src/auth.ts': 'const x = 1;' });
    const result = await prefetchCodeForHypothesis(makeHypothesis(), deps);
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.codeContext.files.every((f) => f.role === 'primary')).toBe(true);
    }
  });

  it('callerDepth: 0 leaves callersSearched: false and callersTruncated: false', async () => {
    const deps = makeDeps({ 'src/auth.ts': 'const x = 1;' });
    const result = await prefetchCodeForHypothesis(makeHypothesis(), { ...deps, callerDepth: 0 });
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.codeContext.callersSearched).toBe(false);
      expect(result.codeContext.callersTruncated).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Caller discovery integration
// ---------------------------------------------------------------------------

describe('prefetchCodeForHypothesis — caller integration', () => {
  // Shared mock listFiles: returns all absolute paths in a given directory.
  function makeCallerDeps(
    files: Record<string, string>,
    primaryFile = 'src/auth.ts',
    allowedRoots = ['src'],
  ): PrefetchDeps {
    return {
      repoRoot: '/repo',
      allowedRoots,
      callerDepth: 1,
      readFile: async (absPath: string) => {
        const rel = absPath.slice('/repo/'.length);
        if (rel in files) return files[rel]!;
        throw Object.assign(new Error(`ENOENT: ${absPath}`), { code: 'ENOENT' });
      },
      listFiles: async (absDir: string) => {
        const relDir = absDir.slice('/repo/'.length);
        const prefix = relDir === '' ? '' : relDir + '/';
        return Object.keys(files)
          .filter((rel) => rel.startsWith(prefix))
          .map((rel) => `/repo/${rel}`);
      },
    };
  }

  it('callerDepth: 1 with symbol adds caller files with role: caller', async () => {
    const files = {
      'src/auth.ts': 'export function queryUser() {}',
      'src/routes.ts': 'queryUser(req.params.id);',
    };
    const deps = makeCallerDeps(files);
    const h = makeHypothesis({ location: { file: 'src/auth.ts', symbol: 'queryUser' } });
    const result = await prefetchCodeForHypothesis(h, deps);

    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.codeContext.callersSearched).toBe(true);
      const callerFile = result.codeContext.files.find((f) => f.path === 'src/routes.ts');
      expect(callerFile).toBeDefined();
      expect(callerFile!.role).toBe('caller');
    }
  });

  it('callerDepth: 1 without symbol logs caller_discovery_skipped and skips caller search', async () => {
    const events: Array<Record<string, unknown>> = [];
    const logger = { log: (e: Record<string, unknown>) => { events.push(e); }, close: () => {} };
    const files = { 'src/auth.ts': 'export function queryUser() {}' };
    const deps: PrefetchDeps = {
      ...makeCallerDeps(files),
      logger,
    };
    const h = makeHypothesis({ location: { file: 'src/auth.ts' } }); // no symbol
    const result = await prefetchCodeForHypothesis(h, deps);

    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.codeContext.callersSearched).toBe(false);
      expect(result.codeContext.files.every((f) => f.role === 'primary')).toBe(true);
    }
    const skipEvents = events.filter((e) => e['type'] === 'caller_discovery_skipped');
    expect(skipEvents).toHaveLength(1);
    expect(skipEvents[0]!['reason']).toBe('no_symbol');
  });

  it('callerDepth: 1 with primary failure still returns PrefetchFailure without calling callers', async () => {
    const listFilesCalled = vi.fn(async () => []);
    const deps: PrefetchDeps = {
      repoRoot: '/repo',
      allowedRoots: ['src'],
      callerDepth: 1,
      readFile: async () => { throw new Error('ENOENT'); },
      listFiles: listFilesCalled,
    };
    const result = await prefetchCodeForHypothesis(makeHypothesis(), deps);
    expect(result.status).toBe('error');
    expect(listFilesCalled).not.toHaveBeenCalled();
  });

  it('caller file exceeding remaining token budget is dropped; callersTruncated: true', async () => {
    const largeContent = 'x'.repeat(PREFETCH_MAX_TOKENS * 4); // > 30 000 tokens
    const files = {
      'src/auth.ts': 'export function queryUser() {}',   // small primary
      'src/big-caller.ts': `queryUser(${largeContent});`, // huge caller
    };
    const deps = makeCallerDeps(files);
    const h = makeHypothesis({ location: { file: 'src/auth.ts', symbol: 'queryUser' } });
    const result = await prefetchCodeForHypothesis(h, deps);

    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.codeContext.callersSearched).toBe(true);
      expect(result.codeContext.callersTruncated).toBe(true);
      expect(result.codeContext.files.some((f) => f.path === 'src/big-caller.ts')).toBe(false);
    }
  });

  it('callerDepth: 1 without listFiles throws loudly', async () => {
    const deps: PrefetchDeps = {
      repoRoot: '/repo',
      allowedRoots: ['src'],
      callerDepth: 1,
      // listFiles intentionally omitted
      readFile: async (absPath: string) => {
        if (absPath === '/repo/src/auth.ts') return 'content';
        throw new Error('ENOENT');
      },
    };
    const h = makeHypothesis({ location: { file: 'src/auth.ts', symbol: 'queryUser' } });
    await expect(prefetchCodeForHypothesis(h, deps)).rejects.toThrow(/callerDepth >= 1 requires/);
  });
});

// ---------------------------------------------------------------------------
// 8. caller_discovery_complete event
// ---------------------------------------------------------------------------

describe('prefetchCodeForHypothesis — caller_discovery_complete event', () => {
  function makeCallerDeps(
    files: Record<string, string>,
    allowedRoots = ['src'],
  ): PrefetchDeps {
    return {
      repoRoot: '/repo',
      allowedRoots,
      callerDepth: 1,
      readFile: async (absPath: string) => {
        const rel = absPath.slice('/repo/'.length);
        if (rel in files) return files[rel]!;
        throw Object.assign(new Error(`ENOENT: ${absPath}`), { code: 'ENOENT' });
      },
      listFiles: async (absDir: string) => {
        const relDir = absDir.slice('/repo/'.length);
        const prefix = relDir === '' ? '' : relDir + '/';
        return Object.keys(files)
          .filter((rel) => rel.startsWith(prefix))
          .map((rel) => `/repo/${rel}`);
      },
    };
  }

  it('fires with correct callersFound count when callers are discovered', async () => {
    const events: Array<Record<string, unknown>> = [];
    const logger = { log: (e: Record<string, unknown>) => { events.push(e); }, close: () => {} };
    const files = {
      'src/auth.ts': 'export function queryUser() {}',
      'src/routes.ts': 'queryUser(req.params.id);',
      'src/admin.ts': 'queryUser(adminId);',
    };
    const deps: PrefetchDeps = { ...makeCallerDeps(files), logger };
    const h = makeHypothesis({ location: { file: 'src/auth.ts', symbol: 'queryUser' } });
    await prefetchCodeForHypothesis(h, deps);

    const evt = events.find((e) => e['type'] === 'caller_discovery_complete');
    expect(evt).toBeDefined();
    expect(evt!['hypothesisId']).toBe('h_001');
    expect(evt!['callersFound']).toBe(2);
    expect(evt!['callersTruncated']).toBe(false);
  });

  it('fires with callersFound: 0 when symbol exists but no callers match', async () => {
    const events: Array<Record<string, unknown>> = [];
    const logger = { log: (e: Record<string, unknown>) => { events.push(e); }, close: () => {} };
    const files = {
      'src/auth.ts': 'export function queryUser() {}',
      'src/other.ts': 'doSomethingElse();',
    };
    const deps: PrefetchDeps = { ...makeCallerDeps(files), logger };
    const h = makeHypothesis({ location: { file: 'src/auth.ts', symbol: 'queryUser' } });
    await prefetchCodeForHypothesis(h, deps);

    const evt = events.find((e) => e['type'] === 'caller_discovery_complete');
    expect(evt).toBeDefined();
    expect(evt!['callersFound']).toBe(0);
    expect(evt!['callersTruncated']).toBe(false);
  });

  it('fires with callersTruncated: true when a caller file exceeds the shared token budget', async () => {
    const events: Array<Record<string, unknown>> = [];
    const logger = { log: (e: Record<string, unknown>) => { events.push(e); }, close: () => {} };
    const largeContent = 'x'.repeat(PREFETCH_MAX_TOKENS * 4);
    const files = {
      'src/auth.ts': 'export function queryUser() {}',
      'src/big-caller.ts': `queryUser(${largeContent});`,
    };
    const deps: PrefetchDeps = { ...makeCallerDeps(files), logger };
    const h = makeHypothesis({ location: { file: 'src/auth.ts', symbol: 'queryUser' } });
    await prefetchCodeForHypothesis(h, deps);

    const evt = events.find((e) => e['type'] === 'caller_discovery_complete');
    expect(evt).toBeDefined();
    expect(evt!['callersTruncated']).toBe(true);
  });

  it('does NOT fire (only caller_discovery_skipped fires) when hypothesis has no symbol', async () => {
    const events: Array<Record<string, unknown>> = [];
    const logger = { log: (e: Record<string, unknown>) => { events.push(e); }, close: () => {} };
    const files = { 'src/auth.ts': 'export function queryUser() {}' };
    const deps: PrefetchDeps = { ...makeCallerDeps(files), logger };
    const h = makeHypothesis({ location: { file: 'src/auth.ts' } }); // no symbol

    await prefetchCodeForHypothesis(h, deps);

    expect(events.find((e) => e['type'] === 'caller_discovery_complete')).toBeUndefined();
    expect(events.find((e) => e['type'] === 'caller_discovery_skipped')).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// 7. buildVerifierUserMessage — caller-aware output
// ---------------------------------------------------------------------------

describe('buildVerifierUserMessage — caller context', () => {
  it('primary-only: status line says not performed', () => {
    const msg = buildVerifierUserMessage(makeHypothesis(), makeCodeContext());
    expect(msg).toContain('Caller search status: not performed (feature disabled).');
  });

  it('primary-only: file headings include role annotation', () => {
    const msg = buildVerifierUserMessage(makeHypothesis(), makeCodeContext());
    expect(msg).toContain('### src/auth.ts — primary');
  });

  it('with callers: status line reflects caller count', () => {
    const ctx = makeCodeContext({
      files: [
        makeFile({ path: 'src/auth.ts', role: 'primary' }),
        makeFile({ path: 'src/routes.ts', content: 'queryUser();', role: 'caller' }),
      ],
      callersSearched: true,
      callersTruncated: false,
    });
    const msg = buildVerifierUserMessage(makeHypothesis(), ctx);
    expect(msg).toContain('Caller search status: performed; 1 caller file found; not truncated.');
  });

  it('with callers: primary files appear before caller files', () => {
    const ctx = makeCodeContext({
      files: [
        makeFile({ path: 'src/auth.ts', role: 'primary' }),
        makeFile({ path: 'src/routes.ts', content: 'queryUser();', role: 'caller' }),
      ],
      callersSearched: true,
      callersTruncated: false,
    });
    const msg = buildVerifierUserMessage(makeHypothesis(), ctx);
    const primaryIdx = msg.indexOf('### src/auth.ts — primary');
    const callerIdx = msg.indexOf('### src/routes.ts — caller');
    expect(primaryIdx).toBeLessThan(callerIdx);
  });

  it('callersSearched: true with zero callers shows no in-scope callers found', () => {
    const ctx = makeCodeContext({ callersSearched: true, callersTruncated: false });
    const msg = buildVerifierUserMessage(makeHypothesis(), ctx);
    expect(msg).toContain('Caller search status: performed; no in-scope callers found.');
  });

  it('callersTruncated: true reflected in status line', () => {
    const ctx = makeCodeContext({
      files: [
        makeFile({ path: 'src/auth.ts', role: 'primary' }),
        makeFile({ path: 'src/r1.ts', content: 'queryUser();', role: 'caller' }),
        makeFile({ path: 'src/r2.ts', content: 'queryUser();', role: 'caller' }),
      ],
      callersSearched: true,
      callersTruncated: true,
    });
    const msg = buildVerifierUserMessage(makeHypothesis(), ctx);
    expect(msg).toContain('Caller search status: performed; 2 caller files found; truncated.');
  });
});
