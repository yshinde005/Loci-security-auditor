import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AuditConfig } from '../config.js';
import type { ToolCall } from '@loci/engine';

// ---------------------------------------------------------------------------
// Mock createExecutorTools before importing the router
// ---------------------------------------------------------------------------

const mockReadFile = vi.fn();
const mockSearchCodebase = vi.fn();
const mockListDirectory = vi.fn();
const mockGitLog = vi.fn();

vi.mock('../executor-tools/index.js', () => ({
  createExecutorTools: vi.fn(() => ({
    read_file: mockReadFile,
    search_codebase: mockSearchCodebase,
    list_directory: mockListDirectory,
    git_log: mockGitLog,
  })),
}));

// Import router after mock is registered (Vitest hoists vi.mock calls).
const { ExecutorToolRouter } = await import('./executor.js');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const AUDIT_CONFIG: AuditConfig = {
  target: { repo: '/repo', name: 'test/repo', commit: 'abc123' },
  scope: { allowed_roots: ['/repo/src'] },
  models: { supervisor: 'claude-sonnet-4-6', executor: 'claude-sonnet-4-6' },
  budget: {},
  phases: { recon: true, deep: true, chain: true },
  languages: ['typescript'],
};

function makeRouter() {
  return new ExecutorToolRouter({ config: AUDIT_CONFIG });
}

function call(name: string, input: unknown): ToolCall {
  return { id: `tc-${name}`, name, input };
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// read_file
// ---------------------------------------------------------------------------

describe('ExecutorToolRouter — read_file', () => {
  it('happy path: returns line-numbered file content directly', async () => {
    mockReadFile.mockResolvedValue({
      ok: true,
      path: 'src/auth.ts',
      content: '  1\tconst x = 1;\n  2\treturn x;',
      lineCount: 2,
    });
    const router = makeRouter();
    const result = await router.dispatch(call('read_file', { path: 'src/auth.ts' }));
    expect(result.isError).toBe(false);
    expect(result.content).toBe('  1\tconst x = 1;\n  2\treturn x;');
    expect(result.toolUseId).toBe('tc-read_file');
  });

  it('validation failure: missing path returns isError with error JSON', async () => {
    const router = makeRouter();
    const result = await router.dispatch(call('read_file', {}));
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content) as { error: string };
    expect(parsed.error).toBe('invalid_args');
  });

  it('scope error: handler returns out_of_scope → isError with error JSON', async () => {
    mockReadFile.mockResolvedValue({
      ok: false,
      error: 'out_of_scope',
      message: 'path is not under any allowed root',
    });
    const router = makeRouter();
    const result = await router.dispatch(call('read_file', { path: '/etc/passwd' }));
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content) as { error: string; message: string };
    expect(parsed.error).toBe('out_of_scope');
    expect(parsed.message).toMatch(/allowed root/);
  });

  it('not_found error is returned as isError', async () => {
    mockReadFile.mockResolvedValue({
      ok: false,
      error: 'not_found',
      message: 'file not found: src/missing.ts',
    });
    const router = makeRouter();
    const result = await router.dispatch(call('read_file', { path: 'src/missing.ts' }));
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content) as { error: string };
    expect(parsed.error).toBe('not_found');
  });
});

// ---------------------------------------------------------------------------
// search_codebase
// ---------------------------------------------------------------------------

describe('ExecutorToolRouter — search_codebase', () => {
  it('happy path: returns JSON-stringified matches array', async () => {
    mockSearchCodebase.mockResolvedValue({
      ok: true,
      matches: [
        {
          file: 'src/auth.ts',
          line: 42,
          excerpt: 'db.query(id)',
          context_before: ['const id = req.query.id;'],
          context_after: ['}'],
        },
      ],
      truncated: false,
    });
    const router = makeRouter();
    const result = await router.dispatch(call('search_codebase', { pattern: 'db.query' }));
    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.content) as unknown[];
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
    const match = parsed[0] as { file: string; line: number; excerpt: string };
    expect(match.file).toBe('src/auth.ts');
    expect(match.line).toBe(42);
    expect(match.excerpt).toBe('db.query(id)');
  });

  it('long excerpts are truncated at 500 chars with ellipsis', async () => {
    const longExcerpt = 'x'.repeat(600);
    mockSearchCodebase.mockResolvedValue({
      ok: true,
      matches: [{ file: 'a.ts', line: 1, excerpt: longExcerpt, context_before: [], context_after: [] }],
      truncated: false,
    });
    const router = makeRouter();
    const result = await router.dispatch(call('search_codebase', { pattern: 'x' }));
    const parsed = JSON.parse(result.content) as Array<{ excerpt: string }>;
    expect(parsed[0].excerpt.length).toBeLessThanOrEqual(502); // 500 + '…'
    expect(parsed[0].excerpt).toMatch(/…$/);
  });

  it('validation failure: missing pattern returns isError', async () => {
    const router = makeRouter();
    const result = await router.dispatch(call('search_codebase', {}));
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content) as { error: string };
    expect(parsed.error).toBe('invalid_args');
  });

  it('scope error from handler is returned as isError', async () => {
    mockSearchCodebase.mockResolvedValue({
      ok: false,
      error: 'out_of_scope',
      message: 'path is not under any allowed root',
    });
    const router = makeRouter();
    const result = await router.dispatch(call('search_codebase', { pattern: 'x', path_filter: '/etc' }));
    expect(result.isError).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// list_directory
// ---------------------------------------------------------------------------

describe('ExecutorToolRouter — list_directory', () => {
  it('happy path: returns tree-style text with type prefixes', async () => {
    mockListDirectory.mockResolvedValue({
      ok: true,
      entries: [
        { name: 'auth', type: 'directory', path: 'src/auth' },
        { name: 'login.ts', type: 'file', path: 'src/auth/login.ts' },
        { name: 'session.ts', type: 'file', path: 'src/auth/session.ts' },
      ],
      truncated: false,
    });
    const router = makeRouter();
    const result = await router.dispatch(call('list_directory', { path: 'src' }));
    expect(result.isError).toBe(false);
    expect(result.content).toContain('[dir] src/auth');
    expect(result.content).toContain('[file] src/auth/login.ts');
    expect(result.content).toContain('[file] src/auth/session.ts');
  });

  it('includes truncation notice when result is truncated', async () => {
    mockListDirectory.mockResolvedValue({
      ok: true,
      entries: [{ name: 'a.ts', type: 'file', path: 'a.ts' }],
      truncated: true,
    });
    const router = makeRouter();
    const result = await router.dispatch(call('list_directory', { path: '.' }));
    expect(result.isError).toBe(false);
    expect(result.content).toMatch(/truncated/i);
  });

  it('validation failure: missing path returns isError', async () => {
    const router = makeRouter();
    const result = await router.dispatch(call('list_directory', {}));
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content) as { error: string };
    expect(parsed.error).toBe('invalid_args');
  });

  it('scope error from handler is returned as isError', async () => {
    mockListDirectory.mockResolvedValue({
      ok: false,
      error: 'out_of_scope',
      message: 'path is not under any allowed root',
    });
    const router = makeRouter();
    const result = await router.dispatch(call('list_directory', { path: '/etc' }));
    expect(result.isError).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// git_log
// ---------------------------------------------------------------------------

describe('ExecutorToolRouter — git_log', () => {
  it('happy path: returns per-line formatted commits', async () => {
    mockGitLog.mockResolvedValue({
      ok: true,
      commits: [
        {
          sha: 'abc1234567890def',
          date: '2024-01-15',
          author: 'Alice Smith',
          subject: 'Add input validation',
          body: '',
        },
        {
          sha: 'def456',
          date: '2024-01-10',
          author: 'Bob Jones',
          subject: 'Initial auth',
          body: 'Handles basic login flow\nWith session management',
        },
      ],
    });
    const router = makeRouter();
    const result = await router.dispatch(call('git_log', { path: 'src/auth.ts' }));
    expect(result.isError).toBe(false);
    // SHA truncated to 8 chars
    expect(result.content).toContain('abc12345');
    expect(result.content).toContain('2024-01-15');
    expect(result.content).toContain('Alice Smith');
    expect(result.content).toContain('Add input validation');
    // Commit with body has body indented
    expect(result.content).toContain('  Handles basic login flow');
  });

  it('commit body is indented 2 spaces', async () => {
    mockGitLog.mockResolvedValue({
      ok: true,
      commits: [
        { sha: 'aabbccdd', date: '2024-01-01', author: 'Dev', subject: 'feat', body: 'Details here' },
      ],
    });
    const router = makeRouter();
    const result = await router.dispatch(call('git_log', { path: 'src/x.ts' }));
    expect(result.content).toContain('  Details here');
  });

  it('validation failure: missing path returns isError', async () => {
    const router = makeRouter();
    const result = await router.dispatch(call('git_log', {}));
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content) as { error: string };
    expect(parsed.error).toBe('invalid_args');
  });

  it('scope error from handler is returned as isError', async () => {
    mockGitLog.mockResolvedValue({
      ok: false,
      error: 'out_of_scope',
      message: 'path is not under any allowed root',
    });
    const router = makeRouter();
    const result = await router.dispatch(call('git_log', { path: '/etc/something' }));
    expect(result.isError).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Unknown tool
// ---------------------------------------------------------------------------

describe('ExecutorToolRouter — unknown tool', () => {
  it('returns isError for an unknown tool name', async () => {
    const router = makeRouter();
    const result = await router.dispatch(call('write_file', { path: 'x', content: 'y' }));
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/write_file/);
  });

  it('toolNames contains exactly the four executor tools', () => {
    const router = makeRouter();
    const expected = ['read_file', 'search_codebase', 'list_directory', 'git_log'];
    for (const name of expected) {
      expect(router.toolNames).toContain(name);
    }
    expect(router.toolNames).toHaveLength(4);
  });

  it('result.toolUseId matches call.id for unknown tool', async () => {
    const router = makeRouter();
    const result = await router.dispatch({ id: 'my-id', name: 'nope', input: {} });
    expect(result.toolUseId).toBe('my-id');
  });
});
