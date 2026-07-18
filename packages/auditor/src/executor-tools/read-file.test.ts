import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from './read-file.js';
import type { AuditConfig } from '../config.js';
import { DEFAULT_TOOL_CONFIG } from '../config.js';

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

const largeFilePath = path.join(repoRoot, 'src', 'large-file.ts');
const binaryFilePath = path.join(repoRoot, 'src', 'binary.bin');

beforeAll(async () => {
  // large-file.ts: just over the default maxBytes
  const line = 'const x = 1; // padding to make this file large enough\n';
  const repeats = Math.ceil((DEFAULT_TOOL_CONFIG.readFile.maxBytes + 1024) / line.length);
  await fsPromises.writeFile(largeFilePath, line.repeat(repeats));

  // binary.bin: contains null bytes
  const buf = Buffer.alloc(64, 0x41); // 'A' * 60 then null bytes
  buf[10] = 0x00;
  buf[11] = 0x00;
  await fsPromises.writeFile(binaryFilePath, buf);
});

afterAll(async () => {
  await fsPromises.unlink(largeFilePath).catch(() => undefined);
  await fsPromises.unlink(binaryFilePath).catch(() => undefined);
});

describe('readFile — happy path', () => {
  it('reads a full file with correct content and line count', async () => {
    const result = await readFile({ path: 'src/sample.ts' }, makeConfig(), DEFAULT_TOOL_CONFIG.readFile);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lineCount).toBeGreaterThan(0);
    expect(result.content).toContain('hashPassword');
    // Line numbers should be present
    expect(result.content).toMatch(/^\s*1\t/);
  });

  it('reads a specific line range', async () => {
    const result = await readFile(
      { path: 'src/sample.ts', start_line: 1, end_line: 3 },
      makeConfig(),
      DEFAULT_TOOL_CONFIG.readFile,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lineCount).toBe(3);
    expect(result.content.split('\n')).toHaveLength(3);
    // First line number in content should be 1
    expect(result.content).toMatch(/^\s*1\t/);
  });

  it('clamps end_line past EOF to actual last line', async () => {
    const full = await readFile({ path: 'src/sample.ts' }, makeConfig(), DEFAULT_TOOL_CONFIG.readFile);
    expect(full.ok).toBe(true);
    if (!full.ok) return;
    const totalLines = full.lineCount;

    const result = await readFile(
      { path: 'src/sample.ts', start_line: 1, end_line: totalLines + 1000 },
      makeConfig(),
      DEFAULT_TOOL_CONFIG.readFile,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lineCount).toBe(totalLines);
  });

  it('reads an empty file returning empty content and lineCount 0', async () => {
    const result = await readFile({ path: 'src/empty.txt' }, makeConfig(), DEFAULT_TOOL_CONFIG.readFile);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lineCount).toBe(0);
    expect(result.content).toBe('');
  });

  it('reads a large file when a valid line range is provided', async () => {
    const result = await readFile(
      { path: 'src/large-file.ts', start_line: 1, end_line: 5 },
      makeConfig(),
      DEFAULT_TOOL_CONFIG.readFile,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lineCount).toBe(5);
  });
});

describe('readFile — errors', () => {
  it('returns out_of_scope for a path outside allowed roots', async () => {
    const result = await readFile({ path: 'testdata/fixture.json' }, makeConfig(), DEFAULT_TOOL_CONFIG.readFile);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('out_of_scope');
  });

  it('returns not_found for a non-existent file', async () => {
    const result = await readFile({ path: 'src/no-such-file.ts' }, makeConfig(), DEFAULT_TOOL_CONFIG.readFile);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('not_found');
  });

  it('returns invalid_args when path is a directory', async () => {
    const result = await readFile({ path: 'src' }, makeConfig(), DEFAULT_TOOL_CONFIG.readFile);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('invalid_args');
    expect(result.message).toMatch(/directory/);
  });

  it('returns too_large for a large file without a line range', async () => {
    const result = await readFile({ path: 'src/large-file.ts' }, makeConfig(), DEFAULT_TOOL_CONFIG.readFile);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('too_large');
    expect(result.context?.sizeBytes).toBeGreaterThan(DEFAULT_TOOL_CONFIG.readFile.maxBytes);
  });

  it('returns invalid_args for a binary file', async () => {
    const result = await readFile({ path: 'src/binary.bin' }, makeConfig(), DEFAULT_TOOL_CONFIG.readFile);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('invalid_args');
    expect(result.message).toMatch(/binary/);
  });

  it('returns invalid_args when end_line < start_line', async () => {
    const result = await readFile(
      { path: 'src/sample.ts', start_line: 10, end_line: 5 },
      makeConfig(),
      DEFAULT_TOOL_CONFIG.readFile,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('invalid_args');
    expect(result.message).toMatch(/end_line/);
  });

  it('returns invalid_args when start_line exceeds file length', async () => {
    const result = await readFile(
      { path: 'src/sample.ts', start_line: 99999 },
      makeConfig(),
      DEFAULT_TOOL_CONFIG.readFile,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('invalid_args');
    expect(result.message).toMatch(/start_line/);
  });
});

describe('readFile — toolConfig override', () => {
  it('respects toolConfig.maxBytes override', async () => {
    const result = await readFile(
      { path: 'src/sample.ts' },
      makeConfig(),
      { maxBytes: 1 },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe('too_large');
  });
});
