import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkScope } from './scope.js';
import type { AuditConfig } from '../config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.resolve(__dirname, '../../test-fixtures');
const repoRoot = path.join(fixturesDir, 'repo-root');
const outsideScope = path.join(fixturesDir, 'outside-scope');
const symlinkPath = path.join(repoRoot, 'src', 'escape-link');

function makeConfig(overrides: Partial<AuditConfig['scope']> = {}): AuditConfig {
  return {
    target: { repo: repoRoot, name: 'test', commit: 'abc123' },
    scope: { allowed_roots: ['src'], ...overrides },
    models: { supervisor: 'test', executor: 'test' },
    budget: {},
    phases: { recon: true, deep: true, chain: true },
    languages: [],
  };
}

beforeAll(async () => {
  // Defensive unlink before creating, so re-runs after crashes don't fail.
  try {
    await fsPromises.unlink(symlinkPath);
  } catch {
    // not present — fine
  }
  // Symlink points to ../../outside-scope/secret.txt, which is inside the
  // project tree but outside repoRoot. Canonical path escapes the repo.
  const target = path.relative(path.dirname(symlinkPath), path.join(outsideScope, 'secret.txt'));
  await fsPromises.symlink(target, symlinkPath);
});

afterAll(async () => {
  try {
    await fsPromises.unlink(symlinkPath);
  } catch {
    // already gone
  }
});

describe('checkScope — happy paths', () => {
  it('returns ok for a path under an allowed root', async () => {
    const result = await checkScope('src/sample.ts', makeConfig());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.absolutePath).toBe(path.join(repoRoot, 'src', 'sample.ts'));
    }
  });

  it('returns ok when path equals an allowed root exactly', async () => {
    const result = await checkScope('src', makeConfig());
    expect(result.ok).toBe(true);
  });

  it('normalises ./src/sample.ts correctly', async () => {
    const result = await checkScope('./src/sample.ts', makeConfig());
    expect(result.ok).toBe(true);
  });

  it('normalises trailing slash on directory', async () => {
    const result = await checkScope('src/', makeConfig());
    expect(result.ok).toBe(true);
  });

  it('allows a path with .. that stays inside the repo', async () => {
    const result = await checkScope('src/../src/sample.ts', makeConfig());
    expect(result.ok).toBe(true);
  });

  it('accepts an absolute path inside the repo', async () => {
    const abs = path.join(repoRoot, 'src', 'sample.ts');
    const result = await checkScope(abs, makeConfig());
    expect(result.ok).toBe(true);
  });

  it('returns ok under second of multiple allowed_roots', async () => {
    const result = await checkScope('src/sample.ts', makeConfig({ allowed_roots: ['node_modules', 'src'] }));
    expect(result.ok).toBe(true);
  });

  it('returns ok for a non-existent path inside scope (existence is handler concern)', async () => {
    const result = await checkScope('src/does-not-exist.ts', makeConfig());
    expect(result.ok).toBe(true);
  });
});

describe('checkScope — out_of_scope', () => {
  it('rejects ../../etc/passwd (escapes repo root)', async () => {
    const result = await checkScope('../../etc/passwd', makeConfig());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('out_of_scope');
  });

  it('rejects multiple .. that escape the repo', async () => {
    const result = await checkScope('../../../tmp/evil', makeConfig());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('out_of_scope');
  });

  it('rejects an absolute path outside the repo', async () => {
    const result = await checkScope('/etc/passwd', makeConfig());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('out_of_scope');
  });

  it('rejects a path under repo but not under any allowed_root', async () => {
    const result = await checkScope('testdata/fixture.json', makeConfig());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('out_of_scope');
  });

  it('rejects when allowed_roots is empty', async () => {
    const result = await checkScope('src/sample.ts', makeConfig({ allowed_roots: [] }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('out_of_scope');
  });

  it('rejects a symlink that resolves outside the repo', async () => {
    const result = await checkScope('src/escape-link', makeConfig());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('out_of_scope');
      expect(result.message).toMatch(/resolves outside repo root/);
    }
  });
});

describe('checkScope — ignored', () => {
  it('rejects node_modules/ignored-lib.ts (default ignore: segment match)', async () => {
    const result = await checkScope('node_modules/ignored-lib.ts', makeConfig({ allowed_roots: ['node_modules', 'src'] }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('ignored');
  });

  it('rejects testdata/fixture.json via default ignore when under allowed root', async () => {
    const result = await checkScope('testdata/fixture.json', makeConfig({ allowed_roots: ['testdata', 'src'] }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('ignored');
  });

  it('rejects *.min.js basename glob (default ignore)', async () => {
    const result = await checkScope('src/bundle.min.js', makeConfig());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('ignored');
  });

  it('applies custom ignore patterns instead of defaults when provided', async () => {
    // Custom ignore only — node_modules should NOT be ignored, but secret is.
    const result = await checkScope('src/bundle.min.js', makeConfig({ allowed_roots: ['src'], ignore: ['*.txt'] }));
    // *.min.js not in custom list → should be ok
    expect(result.ok).toBe(true);
  });
});
