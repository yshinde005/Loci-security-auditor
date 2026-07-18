import { join, relative } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  PREFETCH_CALLER_MAX_FILES,
  buildCallSitePattern,
  gatherCallers,
} from './prefetch-callers.js';
import type { GatherCallersDeps } from './prefetch-callers.js';

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

type MockFS = Record<string, string>; // relative-to-repoRoot path → content

function makeCallerDeps(
  fs: MockFS,
  opts: { allowedRoots?: string[]; primaryFile?: string } = {},
): GatherCallersDeps {
  const repoRoot = '/repo';
  const allowedRoots = opts.allowedRoots ?? ['lib'];
  const primaryFile = opts.primaryFile ?? 'lib/primary.ts';

  return {
    repoRoot,
    allowedRoots,
    primaryFile,
    readFile: async (absPath: string) => {
      const rel = relative(repoRoot, absPath).replace(/\\/g, '/');
      if (rel in fs) return fs[rel]!;
      throw Object.assign(new Error(`ENOENT: ${absPath}`), { code: 'ENOENT' });
    },
    listFiles: async (absDir: string) => {
      const relDir = relative(repoRoot, absDir).replace(/\\/g, '/');
      // path.relative('/repo', '/repo') returns '' on Linux (not '.'), so check both.
      const prefix = relDir === '' || relDir === '.' ? '' : relDir + '/';
      return Object.keys(fs)
        .filter((rel) => rel.startsWith(prefix))
        .map((rel) => join(repoRoot, rel));
    },
  };
}

// ---------------------------------------------------------------------------
// 1. buildCallSitePattern unit tests
// ---------------------------------------------------------------------------

describe('buildCallSitePattern', () => {
  it('function symbol: matches bare call expression, not a longer name', () => {
    const pattern = buildCallSitePattern('extractBody');
    expect(pattern.test('extractBody(')).toBe(true);
    expect(pattern.test('extractBody (')).toBe(true);    // optional space
    expect(pattern.test('extractBodyHelper(')).toBe(false); // word boundary
    expect(pattern.test('const extractBody = ')).toBe(false); // no open paren
  });

  it('method symbol: matches dot-call expression, not bare call or assignment', () => {
    const pattern = buildCallSitePattern('Cache.get');
    expect(pattern.test('.get(')).toBe(true);
    expect(pattern.test('.get (')).toBe(true);           // optional space
    expect(pattern.test('get(')).toBe(false);            // no leading dot
    expect(pattern.test('.get = ')).toBe(false);         // assignment, no paren
    expect(pattern.test('.getter(')).toBe(false);        // 'get' not whole token? actually 'getter' starts with 'get' but pattern is \.get\s*\( so 'getter(' matches if there's a `.` before)
    // Verify .getter( is NOT matched — the method name is 'get' not 'getter'
    // \.get\s*\( — for '.getter(' the chars after '.get' are 't(' not '\s*(' so no match
    expect(pattern.test('.getter(')).toBe(false);
  });

  it('method symbol: uses last dot for dotted class names', () => {
    // 'some.Nested.method' → pattern based on 'method' only
    const pattern = buildCallSitePattern('some.Nested.method');
    expect(pattern.test('.method(')).toBe(true);
    expect(pattern.test('.Nested.method(')).toBe(true);
    expect(pattern.test('.Nested(')).toBe(false);        // different method
  });
});

// ---------------------------------------------------------------------------
// 2. Design Test 1 — Simple function discovery
// ---------------------------------------------------------------------------

describe('gatherCallers — Design Test 1 (function discovery)', () => {
  it('finds file containing a direct function call', async () => {
    const deps = makeCallerDeps(
      {
        'lib/body.js': 'export function extractBody(input) { return input; }',
        'lib/index.js': 'const result = extractBody(init);',
      },
      { allowedRoots: ['lib'], primaryFile: 'lib/body.js' },
    );

    const result = await gatherCallers('extractBody', deps);

    expect(result.callersSearched).toBe(true);
    expect(result.callerFiles).toEqual(['lib/index.js']);
    expect(result.callersTruncated).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. Design Test 2 — Method discovery
// ---------------------------------------------------------------------------

describe('gatherCallers — Design Test 2 (method discovery)', () => {
  it('finds file containing a method call via dot pattern', async () => {
    const deps = makeCallerDeps(
      {
        'lib/cache.ts': 'export class FileSystemCache { set(k: string, v: string) {} }',
        'lib/handler.ts': 'const c = new FileSystemCache(); c.set("key", val);',
      },
      { allowedRoots: ['lib'], primaryFile: 'lib/cache.ts' },
    );

    const result = await gatherCallers('FileSystemCache.set', deps);

    expect(result.callersSearched).toBe(true);
    expect(result.callerFiles).toContain('lib/handler.ts');
    expect(result.callerFiles).not.toContain('lib/cache.ts'); // primary excluded
  });
});

// ---------------------------------------------------------------------------
// 4. Design Test 3 — Cap overflow
// ---------------------------------------------------------------------------

describe('gatherCallers — Design Test 3 (cap overflow)', () => {
  it('caps at PREFETCH_CALLER_MAX_FILES and sets callersTruncated', async () => {
    const fs: MockFS = { 'lib/primary.ts': 'export function fn() {}' };
    for (let i = 1; i <= 20; i++) {
      fs[`lib/caller-${String(i).padStart(2, '0')}.ts`] = 'fn();';
    }
    const deps = makeCallerDeps(fs, {
      allowedRoots: ['lib'],
      primaryFile: 'lib/primary.ts',
    });

    const result = await gatherCallers('fn', deps);

    expect(result.callerFiles).toHaveLength(PREFETCH_CALLER_MAX_FILES);
    expect(result.callersTruncated).toBe(true);
    // First 5 in lexicographic order
    expect(result.callerFiles[0]).toBe('lib/caller-01.ts');
    expect(result.callerFiles[4]).toBe('lib/caller-05.ts');
  });
});

// ---------------------------------------------------------------------------
// 5. Design Test 5 — Common-name noise filtering
// ---------------------------------------------------------------------------

describe('gatherCallers — Design Test 5 (common-name noise filtering)', () => {
  it('method pattern: excludes assignments and constructors; accepts other method calls', async () => {
    const deps = makeCallerDeps(
      {
        'cache.ts': '/* primary */',
        'a.ts': 'obj.set = value;',          // property assignment — no (
        'b.ts': 'const s = new Set();',       // constructor — no leading .
        'c.ts': 'headers.set("key", val);',   // different .set() call — accepted FP
        'd.ts': 'cache.set("foo", "bar");',   // correct caller
      },
      { allowedRoots: ['.'], primaryFile: 'cache.ts' },
    );

    const result = await gatherCallers('FileSystemCache.set', deps);

    expect(result.callerFiles).not.toContain('a.ts'); // excluded: assignment
    expect(result.callerFiles).not.toContain('b.ts'); // excluded: constructor
    expect(result.callerFiles).toContain('c.ts');     // included: known false-positive
    expect(result.callerFiles).toContain('d.ts');     // included: actual caller
  });
});

// ---------------------------------------------------------------------------
// 6. Edge cases
// ---------------------------------------------------------------------------

describe('gatherCallers — edge cases', () => {
  it('returns empty result when nothing matches', async () => {
    const deps = makeCallerDeps(
      {
        'lib/primary.ts': 'export function fn() {}',
        'lib/other.ts': 'const x = 42;', // no call to fn
      },
      { primaryFile: 'lib/primary.ts', allowedRoots: ['lib'] },
    );

    const result = await gatherCallers('fn', deps);

    expect(result.callersSearched).toBe(true);
    expect(result.callerFiles).toEqual([]);
    expect(result.callersTruncated).toBe(false);
  });

  it('excludes primary file even when it contains the call-site pattern', async () => {
    const deps = makeCallerDeps(
      {
        'lib/primary.ts': 'export function fn() {} fn(); // recursive call',
        'lib/caller.ts': 'fn();',
      },
      { primaryFile: 'lib/primary.ts', allowedRoots: ['lib'] },
    );

    const result = await gatherCallers('fn', deps);

    expect(result.callerFiles).not.toContain('lib/primary.ts');
    expect(result.callerFiles).toContain('lib/caller.ts');
  });

  it('merges results from multiple allowedRoots', async () => {
    const deps = makeCallerDeps(
      {
        'src/primary.ts': 'export function fn() {}',
        'src/a.ts': 'fn();',
        'lib/b.ts': 'fn();',
      },
      { allowedRoots: ['src', 'lib'], primaryFile: 'src/primary.ts' },
    );

    const result = await gatherCallers('fn', deps);

    expect(result.callerFiles).toContain('src/a.ts');
    expect(result.callerFiles).toContain('lib/b.ts');
  });

  it('deduplicates a file that appears under multiple allowedRoots', async () => {
    // Both roots resolve to the same directory; the shared file should appear once.
    const deps = makeCallerDeps(
      {
        'lib/caller.ts': 'fn();',
        'lib/primary.ts': 'export function fn() {}',
      },
      { allowedRoots: ['lib', 'lib'], primaryFile: 'lib/primary.ts' },
    );

    const result = await gatherCallers('fn', deps);

    expect(result.callerFiles.filter((f) => f === 'lib/caller.ts')).toHaveLength(1);
  });

  it('skips files that throw on read; other candidates still appear', async () => {
    const deps = makeCallerDeps(
      {
        'lib/primary.ts': 'function fn() {}',
        'lib/caller.ts': 'fn();',
        // lib/broken.ts NOT in the map — readFile will throw
      },
      { primaryFile: 'lib/primary.ts', allowedRoots: ['lib'] },
    );

    // Override listFiles to also return a "broken" file not in the mock fs.
    const originalList = deps.listFiles;
    deps.listFiles = async (dir: string) => {
      const files = await originalList(dir);
      return [...files, join('/repo', 'lib/broken.ts')];
    };

    const result = await gatherCallers('fn', deps);

    expect(result.callerFiles).toContain('lib/caller.ts');
    expect(result.callerFiles).not.toContain('lib/broken.ts');
  });

  it('returns results in lexicographic order regardless of listFiles return order', async () => {
    const deps = makeCallerDeps(
      {
        'lib/primary.ts': 'export function fn() {}',
        'lib/z-caller.ts': 'fn();',
        'lib/a-caller.ts': 'fn();',
        'lib/m-caller.ts': 'fn();',
      },
      { primaryFile: 'lib/primary.ts', allowedRoots: ['lib'] },
    );

    // Override listFiles to return in reverse lexicographic order.
    const originalList = deps.listFiles;
    deps.listFiles = async (dir: string) => {
      const files = await originalList(dir);
      return [...files].reverse();
    };

    const result = await gatherCallers('fn', deps);

    expect(result.callerFiles).toEqual([
      'lib/a-caller.ts',
      'lib/m-caller.ts',
      'lib/z-caller.ts',
    ]);
  });

  it('does not throw when symbol contains regex-special characters', async () => {
    const deps = makeCallerDeps(
      { 'lib/primary.ts': 'export function $connect() {}' },
      { primaryFile: 'lib/primary.ts', allowedRoots: ['lib'] },
    );
    // Building the pattern and calling gatherCallers must not throw.
    await expect(gatherCallers('$connect', deps)).resolves.not.toThrow();
    await expect(gatherCallers('my.fn$', deps)).resolves.not.toThrow();
  });

  it('logs caller_list_error when listFiles throws', async () => {
    const events: Array<Record<string, unknown>> = [];
    const logger = {
      log: (e: Record<string, unknown>) => { events.push(e); },
      close: () => {},
    };

    const deps: GatherCallersDeps = {
      repoRoot: '/repo',
      allowedRoots: ['lib'],
      primaryFile: 'lib/primary.ts',
      readFile: async () => '',
      listFiles: async () => { throw new Error('permission denied'); },
      logger,
    };

    const result = await gatherCallers('fn', deps);

    expect(result.callerFiles).toEqual([]);
    const errors = events.filter((e) => e['type'] === 'caller_list_error');
    expect(errors).toHaveLength(1);
    expect(errors[0]!['root']).toBe('lib');
  });

  it('logs caller_read_error when readFile throws', async () => {
    const events: Array<Record<string, unknown>> = [];
    const logger = {
      log: (e: Record<string, unknown>) => { events.push(e); },
      close: () => {},
    };

    const deps = makeCallerDeps(
      { 'lib/primary.ts': 'export function fn() {}' },
      { primaryFile: 'lib/primary.ts', allowedRoots: ['lib'] },
    );

    // Inject logger and a broken extra file.
    deps.logger = logger;
    const originalList = deps.listFiles;
    deps.listFiles = async (dir: string) => {
      const files = await originalList(dir);
      return [...files, join('/repo', 'lib/broken.ts')];
    };

    await gatherCallers('fn', deps);

    const errors = events.filter((e) => e['type'] === 'caller_read_error');
    expect(errors).toHaveLength(1);
    expect(errors[0]!['absolutePath']).toBe('/repo/lib/broken.ts');
  });
});
