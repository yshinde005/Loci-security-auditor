import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { searchCodebase, verifyRipgrep } from './search-codebase.js';
import type { AuditConfig } from '../config.js';
import { DEFAULT_TOOL_CONFIG } from '../config.js';

vi.mock('./spawn.js', () => ({
  spawnWithTimeout: vi.fn(),
}));

import { spawnWithTimeout } from './spawn.js';
const mockSpawn = vi.mocked(spawnWithTimeout);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../../test-fixtures/repo-root');

function makeConfig(): AuditConfig {
  return {
    target: { repo: repoRoot, name: 'test', commit: 'abc123' },
    scope: { allowed_roots: ['src'] },
    models: { supervisor: 'test', executor: 'test' },
    budget: {},
    phases: { recon: true, deep: true, chain: true },
    languages: [],
  };
}

function rgMatchLine(file: string, lineNum: number, text: string): string {
  const matchEvent = {
    type: 'match',
    data: {
      path: { text: file },
      lines: { text: text + '\n' },
      line_number: lineNum,
      submatches: [],
    },
  };
  return JSON.stringify(matchEvent);
}

function rgBeginLine(file: string): string {
  return JSON.stringify({ type: 'begin', data: { path: { text: file } } });
}

function rgEndLine(file: string): string {
  return JSON.stringify({ type: 'end', data: { path: { text: file }, binary_offset: null, stats: {} } });
}

function rgContextLine(file: string, lineNum: number, text: string): string {
  return JSON.stringify({
    type: 'context',
    data: { path: { text: file }, lines: { text: text + '\n' }, line_number: lineNum },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('searchCodebase — happy path', () => {
  it('returns matches with context from rg JSON output', async () => {
    const stdout = [
      rgBeginLine('src/sample.ts'),
      rgContextLine('src/sample.ts', 9, '// before'),
      rgMatchLine('src/sample.ts', 10, "const x = eval(input);"),
      rgContextLine('src/sample.ts', 11, '// after'),
      rgEndLine('src/sample.ts'),
    ].join('\n');

    mockSpawn.mockResolvedValueOnce({ stdout, stderr: '', exitCode: 0, timedOut: false });

    const result = await searchCodebase({ pattern: 'eval' }, makeConfig(), DEFAULT_TOOL_CONFIG.searchCodebase);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0].line).toBe(10);
    expect(result.matches[0].excerpt).toBe('const x = eval(input);');
    expect(result.matches[0].context_before).toEqual(['// before']);
    expect(result.matches[0].context_after).toEqual(['// after']);
    expect(result.truncated).toBe(false);
  });

  it('returns empty matches when rg finds nothing (exit 1)', async () => {
    mockSpawn.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 1, timedOut: false });

    const result = await searchCodebase({ pattern: 'nonexistent_xyz' }, makeConfig(), DEFAULT_TOOL_CONFIG.searchCodebase);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.matches).toHaveLength(0);
    expect(result.truncated).toBe(false);
  });

  it('passes pattern via -e flag to prevent flag injection', async () => {
    mockSpawn.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 1, timedOut: false });

    await searchCodebase({ pattern: '--dangerous-flag' }, makeConfig(), DEFAULT_TOOL_CONFIG.searchCodebase);

    expect(mockSpawn).toHaveBeenCalledOnce();
    const [, args] = mockSpawn.mock.calls[0];
    const eIdx = args.indexOf('-e');
    expect(eIdx).toBeGreaterThan(-1);
    expect(args[eIdx + 1]).toBe('--dangerous-flag');
    // The pattern must NOT appear before -e
    expect(args.indexOf('--dangerous-flag')).toBe(eIdx + 1);
  });

  it('caps max_results at toolConfig.maxResults even if caller requests more', async () => {
    mockSpawn.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 1, timedOut: false });

    await searchCodebase({ pattern: 'x', max_results: 9999 }, makeConfig(), DEFAULT_TOOL_CONFIG.searchCodebase);

    const [, args] = mockSpawn.mock.calls[0];
    const mIdx = args.indexOf('-m');
    expect(mIdx).toBeGreaterThan(-1);
    expect(Number(args[mIdx + 1])).toBeLessThanOrEqual(DEFAULT_TOOL_CONFIG.searchCodebase.maxResults);
  });
});

describe('searchCodebase — result cap', () => {
  it('truncates results at maxResults and sets truncated: true', async () => {
    // Generate 101 matches across files
    const lines: string[] = [];
    for (let i = 1; i <= 101; i++) {
      lines.push(rgBeginLine(`src/file${i}.ts`));
      lines.push(rgMatchLine(`src/file${i}.ts`, 1, `match ${i}`));
      lines.push(rgEndLine(`src/file${i}.ts`));
    }
    mockSpawn.mockResolvedValueOnce({
      stdout: lines.join('\n'),
      stderr: '',
      exitCode: 0,
      timedOut: false,
    });

    const result = await searchCodebase({ pattern: 'match' }, makeConfig(), DEFAULT_TOOL_CONFIG.searchCodebase);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.matches).toHaveLength(DEFAULT_TOOL_CONFIG.searchCodebase.maxResults);
    expect(result.truncated).toBe(true);
  });
});

describe('searchCodebase — errors', () => {
  it('returns out_of_scope when path_filter is outside allowed roots', async () => {
    const result = await searchCodebase(
      { pattern: 'foo', path_filter: 'testdata/fixture.json' },
      makeConfig(),
      DEFAULT_TOOL_CONFIG.searchCodebase,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('out_of_scope');
  });

  it('returns invalid_args on timeout', async () => {
    mockSpawn.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: null, timedOut: true });

    const result = await searchCodebase({ pattern: 'foo' }, makeConfig(), DEFAULT_TOOL_CONFIG.searchCodebase);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('invalid_args');
    expect(result.message).toMatch(/timed out/);
  });

  it('throws (setup error) when rg is not installed', async () => {
    const notFound = Object.assign(new Error('spawn rg ENOENT'), { code: 'ENOENT' });
    mockSpawn.mockRejectedValueOnce(notFound);

    await expect(searchCodebase({ pattern: 'foo' }, makeConfig(), DEFAULT_TOOL_CONFIG.searchCodebase)).rejects.toThrow('not installed');
  });
});

describe('searchCodebase — toolConfig override', () => {
  it('respects toolConfig.maxResults override', async () => {
    mockSpawn.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 1, timedOut: false });

    await searchCodebase({ pattern: 'x', max_results: 9999 }, makeConfig(), { timeoutMs: 30_000, maxResults: 5 });

    const [, args] = mockSpawn.mock.calls[0];
    const mIdx = args.indexOf('-m');
    expect(Number(args[mIdx + 1])).toBe(5);
  });

  it('passes toolConfig.timeoutMs to spawn', async () => {
    mockSpawn.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 1, timedOut: false });

    await searchCodebase({ pattern: 'x' }, makeConfig(), { timeoutMs: 1234, maxResults: 100 });

    expect(mockSpawn).toHaveBeenCalledWith('rg', expect.any(Array), expect.objectContaining({ timeoutMs: 1234 }));
  });
});

describe('verifyRipgrep', () => {
  it('resolves when rg version is >= 11', async () => {
    mockSpawn.mockResolvedValueOnce({
      stdout: 'ripgrep 14.1.1 (rev abc123)\n',
      stderr: '',
      exitCode: 0,
      timedOut: false,
    });
    await expect(verifyRipgrep()).resolves.toBeUndefined();
  });

  it('throws when rg version is < 11', async () => {
    mockSpawn.mockResolvedValueOnce({
      stdout: 'ripgrep 10.0.0\n',
      stderr: '',
      exitCode: 0,
      timedOut: false,
    });
    await expect(verifyRipgrep()).rejects.toThrow('11.0+ required');
  });

  it('throws when rg is not installed', async () => {
    const notFound = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    mockSpawn.mockRejectedValueOnce(notFound);
    await expect(verifyRipgrep()).rejects.toThrow('not installed');
  });
});
