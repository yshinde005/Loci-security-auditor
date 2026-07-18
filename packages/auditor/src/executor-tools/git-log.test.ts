import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitLog, verifyGitState } from './git-log.js';
import type { AuditConfig } from '../config.js';
import { DEFAULT_TOOL_CONFIG } from '../config.js';

vi.mock('./spawn.js', () => ({
  spawnWithTimeout: vi.fn(),
}));

import { spawnWithTimeout } from './spawn.js';
const mockSpawn = vi.mocked(spawnWithTimeout);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../test-fixtures/repo-root');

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

// Field / record separators matching git-log.ts internals.
const F = '\x1f';
const R = '\x1e';

function makeGitLogOutput(commits: Array<{
  sha: string;
  author: string;
  date: string;
  subject: string;
  body: string;
}>): string {
  return commits.map((c) => `${c.sha}${F}${c.author}${F}${c.date}${F}${c.subject}${F}${c.body}${R}`).join('');
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('gitLog — happy path', () => {
  it('parses multiple commits correctly', async () => {
    const stdout = makeGitLogOutput([
      { sha: 'aaa', author: 'Alice', date: '2026-01-01T00:00:00Z', subject: 'fix: thing', body: 'details' },
      { sha: 'bbb', author: 'Bob', date: '2026-01-02T00:00:00Z', subject: 'feat: other', body: '' },
    ]);

    mockSpawn.mockResolvedValueOnce({ stdout, stderr: '', exitCode: 0, timedOut: false });

    const result = await gitLog({ path: 'src/sample.ts' }, makeConfig(), DEFAULT_TOOL_CONFIG.gitLog);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.commits).toHaveLength(2);
    expect(result.commits[0].sha).toBe('aaa');
    expect(result.commits[0].author).toBe('Alice');
    expect(result.commits[0].subject).toBe('fix: thing');
    expect(result.commits[1].sha).toBe('bbb');
  });

  it('returns empty commits array when path has no history', async () => {
    mockSpawn.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0, timedOut: false });

    const result = await gitLog({ path: 'src/sample.ts' }, makeConfig(), DEFAULT_TOOL_CONFIG.gitLog);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.commits).toHaveLength(0);
  });

  it('truncates body longer than bodyTruncate with ...', async () => {
    const longBody = 'x'.repeat(DEFAULT_TOOL_CONFIG.gitLog.bodyTruncate + 10);
    const stdout = makeGitLogOutput([
      { sha: 'ccc', author: 'Carol', date: '2026-01-03T00:00:00Z', subject: 'chore: big', body: longBody },
    ]);

    mockSpawn.mockResolvedValueOnce({ stdout, stderr: '', exitCode: 0, timedOut: false });

    const result = await gitLog({ path: 'src/sample.ts' }, makeConfig(), DEFAULT_TOOL_CONFIG.gitLog);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.commits[0].body.length).toBe(DEFAULT_TOOL_CONFIG.gitLog.bodyTruncate + 3); // + '...'
    expect(result.commits[0].body.endsWith('...')).toBe(true);
  });

  it('respects max_commits default of 10 in spawn args', async () => {
    mockSpawn.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0, timedOut: false });

    await gitLog({ path: 'src/sample.ts' }, makeConfig(), DEFAULT_TOOL_CONFIG.gitLog);

    const [, args] = mockSpawn.mock.calls[0];
    expect(args).toContain('--max-count=10');
  });

  it('caps max_commits at 50', async () => {
    mockSpawn.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0, timedOut: false });

    await gitLog({ path: 'src/sample.ts', max_commits: 999 }, makeConfig(), DEFAULT_TOOL_CONFIG.gitLog);

    const [, args] = mockSpawn.mock.calls[0];
    expect(args).toContain('--max-count=50');
  });
});

describe('gitLog — errors', () => {
  it('returns out_of_scope for a path outside allowed roots', async () => {
    const result = await gitLog({ path: 'testdata/fixture.json' }, makeConfig(), DEFAULT_TOOL_CONFIG.gitLog);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('out_of_scope');
  });

  it('returns invalid_args when audit target is not a git repo', async () => {
    const nonGitConfig: AuditConfig = {
      ...makeConfig(),
      target: { repo: '/tmp', name: 'not-git', commit: 'abc' },
      scope: { allowed_roots: ['/tmp'] },
    };
    // /tmp does not contain a .git — should fail fast without spawning.
    const result = await gitLog({ path: '/tmp' }, nonGitConfig, DEFAULT_TOOL_CONFIG.gitLog);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('invalid_args');
    expect(result.message).toMatch(/not a git repository/);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('returns invalid_args on timeout', async () => {
    mockSpawn.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: null, timedOut: true });

    const result = await gitLog({ path: 'src/sample.ts' }, makeConfig(), DEFAULT_TOOL_CONFIG.gitLog);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('invalid_args');
    expect(result.message).toMatch(/timed out/);
  });
});

describe('gitLog — toolConfig override', () => {
  it('respects toolConfig.bodyTruncate override', async () => {
    const body = 'x'.repeat(20);
    const stdout = makeGitLogOutput([
      { sha: 'ddd', author: 'Dave', date: '2026-01-04T00:00:00Z', subject: 'chore: test', body },
    ]);
    mockSpawn.mockResolvedValueOnce({ stdout, stderr: '', exitCode: 0, timedOut: false });

    const result = await gitLog(
      { path: 'src/sample.ts' },
      makeConfig(),
      { timeoutMs: 10_000, bodyTruncate: 5, subjectTruncate: 200 },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.commits[0].body).toBe('x'.repeat(5) + '...');
  });

  it('passes toolConfig.timeoutMs to spawn', async () => {
    mockSpawn.mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0, timedOut: false });

    await gitLog(
      { path: 'src/sample.ts' },
      makeConfig(),
      { timeoutMs: 1234, bodyTruncate: 500, subjectTruncate: 200 },
    );

    expect(mockSpawn).toHaveBeenCalledWith('git', expect.any(Array), expect.objectContaining({ timeoutMs: 1234 }));
  });
});

describe('verifyGitState', () => {
  it('resolves when HEAD matches config commit', async () => {
    mockSpawn.mockResolvedValueOnce({
      stdout: 'abc123\n',
      stderr: '',
      exitCode: 0,
      timedOut: false,
    });
    await expect(verifyGitState(makeConfig())).resolves.toBeUndefined();
  });

  it('throws when HEAD does not match config commit', async () => {
    mockSpawn.mockResolvedValueOnce({
      stdout: 'deadbeef\n',
      stderr: '',
      exitCode: 0,
      timedOut: false,
    });
    await expect(verifyGitState(makeConfig())).rejects.toThrow('does not match audit config commit');
  });

  it('throws when not a git repository', async () => {
    mockSpawn.mockResolvedValueOnce({
      stdout: '',
      stderr: 'fatal: not a git repository',
      exitCode: 128,
      timedOut: false,
    });
    await expect(verifyGitState(makeConfig())).rejects.toThrow('not a git repository');
  });
});
