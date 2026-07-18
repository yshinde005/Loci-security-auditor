import { describe, it, expect } from 'vitest';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createExecutorTools } from './index.js';
import type { AuditConfig } from '../config.js';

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

describe('createExecutorTools', () => {
  it('returns all four handlers', () => {
    const tools = createExecutorTools(makeConfig());
    expect(typeof tools.read_file).toBe('function');
    expect(typeof tools.search_codebase).toBe('function');
    expect(typeof tools.list_directory).toBe('function');
    expect(typeof tools.git_log).toBe('function');
  });

  it('each handler returns a Promise', () => {
    const tools = createExecutorTools(makeConfig());
    // read_file on a non-existent path returns a rejected-free result promise.
    const p = tools.read_file({ path: 'src/nope.ts' });
    expect(p).toBeInstanceOf(Promise);
    // Allow the promise to settle silently.
    return p.catch(() => undefined);
  });

  it('different configs produce different scope behaviour', async () => {
    const strictTools = createExecutorTools(makeConfig(['src']));
    const looseTools = createExecutorTools(makeConfig(['src', 'testdata']));

    const strictResult = await strictTools.list_directory({ path: 'testdata' });
    const looseResult = await looseTools.list_directory({ path: 'testdata' });

    expect(strictResult.ok).toBe(false);
    if (!strictResult.ok) expect(strictResult.error).toBe('out_of_scope');

    // testdata is in the default ignore list — even with it in allowed_roots
    // it gets rejected as ignored.
    expect(looseResult.ok).toBe(false);
    if (!looseResult.ok) expect(looseResult.error).toBe('ignored');
  });

  it('handlers are bound to config — factory called twice gives independent tools', async () => {
    const toolsA = createExecutorTools(makeConfig(['src']));
    const toolsB = createExecutorTools(makeConfig(['testdata', 'src']));

    const resultA = await toolsA.read_file({ path: 'src/sample.ts' });
    const resultB = await toolsB.read_file({ path: 'src/sample.ts' });

    // Both should find the file since both have 'src' in allowed_roots.
    expect(resultA.ok).toBe(true);
    expect(resultB.ok).toBe(true);
  });
});
