import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import {
  composeSupervisorPrompt,
  composeExecutorPrompt,
  composeVerifierPrompt,
  composeChainVerifierPrompt,
} from './loader.js';
import {
  BUILTIN_SUPERVISOR_RECON_PROMPT,
  BUILTIN_SUPERVISOR_PATCH_DIFF_RECON_PROMPT,
  BUILTIN_EXECUTOR_PROMPT,
  BUILTIN_VERIFIER_PROMPT,
  BUILTIN_PATCH_DIFF_VERIFIER_PROMPT,
  BUILTIN_CHAIN_VERIFIER_PROMPT,
} from './builtin.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SEPARATOR = '\n\n---\n\n';

/** Create an isolated prompts directory with the full expected file tree. */
function makePromptsDir(contents: Record<string, string>): string {
  const dir = join(tmpdir(), `loci-test-${randomUUID()}`);

  // Create all subdirectories
  for (const subdirPath of [
    'supervisor/shared',
    'executor/shared',
    'verifier/shared',
    'languages',
  ]) {
    mkdirSync(join(dir, subdirPath), { recursive: true });
  }

  // Write every file
  for (const [relPath, content] of Object.entries(contents)) {
    writeFileSync(join(dir, relPath), content, 'utf-8');
  }

  return dir;
}

const PLACEHOLDER = '<!-- TODO: placeholder -->';

const ALL_PROMPT_FILES: Record<string, string> = {
  'supervisor/shared/role.md': PLACEHOLDER,
  'supervisor/shared/tool-usage.md': PLACEHOLDER,
  'supervisor/shared/poc-rules.md': PLACEHOLDER,
  'supervisor/recon.md': PLACEHOLDER,
  'supervisor/patch-diff-recon.md': PLACEHOLDER,
  'supervisor/deep-analysis.md': PLACEHOLDER,
  'supervisor/chain-analysis.md': PLACEHOLDER,
  'executor/shared/role.md': PLACEHOLDER,
  'executor/shared/citation-rules.md': PLACEHOLDER,
  'executor/base.md': PLACEHOLDER,
  'verifier/shared/role.md': PLACEHOLDER,
  'verifier/shared/patch-diff-classification.md': PLACEHOLDER,
  'verifier/main.md': PLACEHOLDER,
  'verifier/chain-verification.md': PLACEHOLDER,
  'languages/typescript.md': PLACEHOLDER,
  'languages/go.md': PLACEHOLDER,
};

let tmpDir: string;

beforeEach(() => {
  tmpDir = makePromptsDir(ALL_PROMPT_FILES);
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Supervisor prompt tests
// ---------------------------------------------------------------------------

describe('composeSupervisorPrompt', () => {
  it('all non-placeholder files → composition includes all parts joined with separator', () => {
    const files = {
      ...ALL_PROMPT_FILES,
      'supervisor/shared/role.md': 'Role content.',
      'supervisor/shared/tool-usage.md': 'Tool usage content.',
      'supervisor/recon.md': 'Recon content.',
      'languages/typescript.md': 'TS content.',
    };
    const dir = makePromptsDir(files);

    const result = composeSupervisorPrompt({ phase: 'recon', languages: ['typescript'], promptsDir: dir });

    expect(result.systemPrompt).toContain('Role content.');
    expect(result.systemPrompt).toContain('Tool usage content.');
    expect(result.systemPrompt).toContain('Recon content.');
    expect(result.systemPrompt).toContain('TS content.');
    expect(result.systemPrompt).toContain(SEPARATOR);

    rmSync(dir, { recursive: true, force: true });
  });

  it('poc-rules.md included for deep phase', () => {
    const files = {
      ...ALL_PROMPT_FILES,
      'supervisor/shared/poc-rules.md': 'PoC rules here.',
      'supervisor/deep-analysis.md': 'Deep content.',
    };
    const dir = makePromptsDir(files);

    const result = composeSupervisorPrompt({ phase: 'deep', languages: [], promptsDir: dir });
    expect(result.systemPrompt).toContain('PoC rules here.');

    rmSync(dir, { recursive: true, force: true });
  });

  it('poc-rules.md included for chain phase', () => {
    const files = {
      ...ALL_PROMPT_FILES,
      'supervisor/shared/poc-rules.md': 'PoC rules here.',
      'supervisor/chain-analysis.md': 'Chain content.',
    };
    const dir = makePromptsDir(files);

    const result = composeSupervisorPrompt({ phase: 'chain', languages: [], promptsDir: dir });
    expect(result.systemPrompt).toContain('PoC rules here.');

    rmSync(dir, { recursive: true, force: true });
  });

  it('poc-rules.md NOT included for recon phase', () => {
    const files = {
      ...ALL_PROMPT_FILES,
      'supervisor/shared/poc-rules.md': 'PoC rules here.',
      'supervisor/recon.md': 'Recon content.',
    };
    const dir = makePromptsDir(files);

    const result = composeSupervisorPrompt({ phase: 'recon', languages: [], promptsDir: dir });
    expect(result.systemPrompt).not.toContain('PoC rules here.');

    rmSync(dir, { recursive: true, force: true });
  });

  it('language modules appended in declared order', () => {
    const files = {
      ...ALL_PROMPT_FILES,
      'languages/typescript.md': 'TS stuff.',
      'languages/go.md': 'Go stuff.',
    };
    const dir = makePromptsDir(files);

    const result = composeSupervisorPrompt({
      phase: 'recon',
      languages: ['typescript', 'go'],
      promptsDir: dir,
    });

    const tsIdx = result.systemPrompt.indexOf('TS stuff.');
    const goIdx = result.systemPrompt.indexOf('Go stuff.');
    expect(tsIdx).toBeGreaterThan(-1);
    expect(goIdx).toBeGreaterThan(-1);
    expect(tsIdx).toBeLessThan(goIdx);

    rmSync(dir, { recursive: true, force: true });
  });

  it('missing required file throws with the file path', () => {
    // Remove recon.md from the dir
    const { 'supervisor/recon.md': _removed, ...filesWithout } = ALL_PROMPT_FILES;
    const dir = makePromptsDir(filesWithout);

    expect(() =>
      composeSupervisorPrompt({ phase: 'recon', languages: [], promptsDir: dir }),
    ).toThrow('supervisor/recon.md');

    rmSync(dir, { recursive: true, force: true });
  });

  it('all placeholders → fallbackToBuiltin:false returns composed string with placeholder content', () => {
    // Placeholder files contain HTML comments (not whitespace), so they pass the
    // non-empty filter and are joined into the output. The result is "useless" but
    // structurally valid — the loop runs and produces model output (probably garbage).
    const result = composeSupervisorPrompt({
      phase: 'recon',
      languages: [],
      promptsDir: tmpDir,
      fallbackToBuiltin: false,
    });
    // Placeholder HTML comment content is included as-is
    expect(result.systemPrompt).toContain('TODO');
    expect(result.sources.length).toBeGreaterThan(0);
  });

  it('all placeholders + fallbackToBuiltin:true returns builtin constant', () => {
    const result = composeSupervisorPrompt({
      phase: 'recon',
      languages: [],
      promptsDir: tmpDir,
      fallbackToBuiltin: true,
    });
    expect(result.systemPrompt).toBe(BUILTIN_SUPERVISOR_RECON_PROMPT);
  });

  it('sources includes all contributing file paths', () => {
    const result = composeSupervisorPrompt({
      phase: 'recon',
      languages: ['typescript'],
      promptsDir: tmpDir,
    });
    expect(result.sources.some((s) => s.includes('role.md'))).toBe(true);
    expect(result.sources.some((s) => s.includes('recon.md'))).toBe(true);
    expect(result.sources.some((s) => s.includes('typescript.md'))).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // patchDiff flag tests
  // ---------------------------------------------------------------------------

  it('patchDiff:true routes recon phase to patch-diff-recon.md', () => {
    const files = {
      ...ALL_PROMPT_FILES,
      'supervisor/patch-diff-recon.md': 'Bypass discovery content.',
    };
    const dir = makePromptsDir(files);

    const result = composeSupervisorPrompt({
      phase: 'recon',
      patchDiff: true,
      languages: [],
      promptsDir: dir,
    });

    expect(result.sources.some((s) => s.includes('patch-diff-recon.md'))).toBe(true);
    // standard recon.md must NOT appear in sources when patchDiff:true
    expect(result.sources.some((s) => s.endsWith('recon.md') && !s.includes('patch-diff'))).toBe(false);
    expect(result.systemPrompt).toContain('Bypass discovery content.');

    rmSync(dir, { recursive: true, force: true });
  });

  it('patchDiff:false routes recon phase to standard recon.md', () => {
    const files = {
      ...ALL_PROMPT_FILES,
      'supervisor/recon.md': 'Standard recon content.',
    };
    const dir = makePromptsDir(files);

    const result = composeSupervisorPrompt({
      phase: 'recon',
      patchDiff: false,
      languages: [],
      promptsDir: dir,
    });

    expect(result.sources.some((s) => s.includes('patch-diff-recon.md'))).toBe(false);
    expect(result.systemPrompt).toContain('Standard recon content.');

    rmSync(dir, { recursive: true, force: true });
  });

  it('patchDiff absent defaults to standard recon.md (no behavioral change)', () => {
    const result = composeSupervisorPrompt({ phase: 'recon', languages: [], promptsDir: tmpDir });
    expect(result.sources.some((s) => s.includes('patch-diff-recon.md'))).toBe(false);
    expect(result.sources.some((s) => s.includes('recon.md'))).toBe(true);
  });

  it('patchDiff:true has no effect on deep phase — uses deep-analysis.md', () => {
    const result = composeSupervisorPrompt({
      phase: 'deep',
      patchDiff: true,
      languages: [],
      promptsDir: tmpDir,
    });
    expect(result.sources.some((s) => s.includes('deep-analysis.md'))).toBe(true);
    expect(result.sources.some((s) => s.includes('patch-diff-recon.md'))).toBe(false);
  });

  it('patchDiff:true has no effect on chain phase — uses chain-analysis.md', () => {
    const result = composeSupervisorPrompt({
      phase: 'chain',
      patchDiff: true,
      languages: [],
      promptsDir: tmpDir,
    });
    expect(result.sources.some((s) => s.includes('chain-analysis.md'))).toBe(true);
    expect(result.sources.some((s) => s.includes('patch-diff-recon.md'))).toBe(false);
  });

  it('patchDiff:true + fallbackToBuiltin:true returns BUILTIN_SUPERVISOR_PATCH_DIFF_RECON_PROMPT', () => {
    // tmpDir has all files as placeholders (including patch-diff-recon.md) →
    // every part is placeholder → fallback fires → patch-diff builtin returned.
    const result = composeSupervisorPrompt({
      phase: 'recon',
      patchDiff: true,
      languages: [],
      promptsDir: tmpDir,
      fallbackToBuiltin: true,
    });
    expect(result.systemPrompt).toBe(BUILTIN_SUPERVISOR_PATCH_DIFF_RECON_PROMPT);
    // Sanity: must differ from standard recon builtin
    expect(result.systemPrompt).not.toBe(BUILTIN_SUPERVISOR_RECON_PROMPT);
  });
});

// ---------------------------------------------------------------------------
// Executor prompt tests
// ---------------------------------------------------------------------------

describe('composeExecutorPrompt', () => {
  it('all non-placeholder files → composition includes all parts', () => {
    const files = {
      ...ALL_PROMPT_FILES,
      'executor/shared/role.md': 'Executor role.',
      'executor/shared/citation-rules.md': 'Citation rules.',
      'executor/base.md': 'Base instructions.',
      'languages/go.md': 'Go patterns.',
    };
    const dir = makePromptsDir(files);

    const result = composeExecutorPrompt({ languages: ['go'], promptsDir: dir });
    expect(result.systemPrompt).toContain('Executor role.');
    expect(result.systemPrompt).toContain('Citation rules.');
    expect(result.systemPrompt).toContain('Base instructions.');
    expect(result.systemPrompt).toContain('Go patterns.');

    rmSync(dir, { recursive: true, force: true });
  });

  it('all placeholders + fallbackToBuiltin:true returns builtin executor prompt', () => {
    const result = composeExecutorPrompt({
      languages: [],
      promptsDir: tmpDir,
      fallbackToBuiltin: true,
    });
    expect(result.systemPrompt).toBe(BUILTIN_EXECUTOR_PROMPT);
  });

  it('missing required file throws', () => {
    const { 'executor/base.md': _removed, ...filesWithout } = ALL_PROMPT_FILES;
    const dir = makePromptsDir(filesWithout);

    expect(() =>
      composeExecutorPrompt({ languages: [], promptsDir: dir }),
    ).toThrow('executor/base.md');

    rmSync(dir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// Verifier prompt tests
// ---------------------------------------------------------------------------

describe('composeVerifierPrompt', () => {
  it('composes role + poc-rules + main in that order, joined with separator', () => {
    const files = {
      ...ALL_PROMPT_FILES,
      'verifier/shared/role.md': 'Verifier role content.',
      'supervisor/shared/poc-rules.md': 'PoC rules content.',
      'verifier/main.md': 'Verifier main content.',
    };
    const dir = makePromptsDir(files);

    const result = composeVerifierPrompt({ languages: [], promptsDir: dir });

    const roleIdx = result.systemPrompt.indexOf('Verifier role content.');
    const pocIdx = result.systemPrompt.indexOf('PoC rules content.');
    const mainIdx = result.systemPrompt.indexOf('Verifier main content.');
    expect(roleIdx).toBeGreaterThan(-1);
    expect(pocIdx).toBeGreaterThan(-1);
    expect(mainIdx).toBeGreaterThan(-1);
    expect(roleIdx).toBeLessThan(pocIdx);
    expect(pocIdx).toBeLessThan(mainIdx);
    expect(result.systemPrompt).toContain(SEPARATOR);

    rmSync(dir, { recursive: true, force: true });
  });

  it('appends language prompts after main when specified', () => {
    const files = {
      ...ALL_PROMPT_FILES,
      'verifier/main.md': 'Verifier main content.',
      'languages/go.md': 'Go-specific patterns.',
    };
    const dir = makePromptsDir(files);

    const result = composeVerifierPrompt({ languages: ['go'], promptsDir: dir });

    const mainIdx = result.systemPrompt.indexOf('Verifier main content.');
    const goIdx = result.systemPrompt.indexOf('Go-specific patterns.');
    expect(goIdx).toBeGreaterThan(-1);
    expect(mainIdx).toBeLessThan(goIdx);

    rmSync(dir, { recursive: true, force: true });
  });

  it('empty languages array produces no trailing sections', () => {
    const files = {
      ...ALL_PROMPT_FILES,
      'verifier/shared/role.md': 'Role.',
      'supervisor/shared/poc-rules.md': 'PoC.',
      'verifier/main.md': 'Main.',
    };
    const dir = makePromptsDir(files);

    const result = composeVerifierPrompt({ languages: [], promptsDir: dir });
    // Three sections, two separators
    const separatorCount = result.systemPrompt.split(SEPARATOR).length - 1;
    expect(separatorCount).toBe(2);

    rmSync(dir, { recursive: true, force: true });
  });

  it('falls back to builtin when all files are placeholder-only', () => {
    const result = composeVerifierPrompt({
      languages: [],
      promptsDir: tmpDir,
      fallbackToBuiltin: true,
    });
    expect(result.systemPrompt).toBe(BUILTIN_VERIFIER_PROMPT);
  });

  it('sources includes paths for all composed files', () => {
    const result = composeVerifierPrompt({
      languages: ['go'],
      promptsDir: tmpDir,
    });
    expect(result.sources.some((s) => s.includes('verifier/shared/role.md'))).toBe(true);
    expect(result.sources.some((s) => s.includes('poc-rules.md'))).toBe(true);
    expect(result.sources.some((s) => s.includes('verifier/main.md'))).toBe(true);
    expect(result.sources.some((s) => s.includes('go.md'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Chain verifier prompt tests
// ---------------------------------------------------------------------------

describe('composeChainVerifierPrompt', () => {
  it('composes role + poc-rules + chain-verification in that order, joined with separator', () => {
    const files = {
      ...ALL_PROMPT_FILES,
      'verifier/shared/role.md': 'Verifier role content.',
      'supervisor/shared/poc-rules.md': 'PoC rules content.',
      'verifier/chain-verification.md': 'Chain verification instructions.',
    };
    const dir = makePromptsDir(files);

    const result = composeChainVerifierPrompt({ languages: [], promptsDir: dir });

    const roleIdx = result.systemPrompt.indexOf('Verifier role content.');
    const pocIdx = result.systemPrompt.indexOf('PoC rules content.');
    const chainIdx = result.systemPrompt.indexOf('Chain verification instructions.');
    expect(roleIdx).toBeGreaterThan(-1);
    expect(pocIdx).toBeGreaterThan(-1);
    expect(chainIdx).toBeGreaterThan(-1);
    expect(roleIdx).toBeLessThan(pocIdx);
    expect(pocIdx).toBeLessThan(chainIdx);
    expect(result.systemPrompt).toContain(SEPARATOR);

    rmSync(dir, { recursive: true, force: true });
  });

  it('appends language prompts after chain-verification', () => {
    const files = {
      ...ALL_PROMPT_FILES,
      'verifier/chain-verification.md': 'Chain verification content.',
      'languages/go.md': 'Go-specific patterns.',
    };
    const dir = makePromptsDir(files);

    const result = composeChainVerifierPrompt({ languages: ['go'], promptsDir: dir });

    const chainIdx = result.systemPrompt.indexOf('Chain verification content.');
    const goIdx = result.systemPrompt.indexOf('Go-specific patterns.');
    expect(goIdx).toBeGreaterThan(-1);
    expect(chainIdx).toBeLessThan(goIdx);

    rmSync(dir, { recursive: true, force: true });
  });

  it('falls back to BUILTIN_CHAIN_VERIFIER_PROMPT when all files are placeholder-only', () => {
    // tmpDir already has chain-verification.md as placeholder (in ALL_PROMPT_FILES)
    const result = composeChainVerifierPrompt({
      languages: [],
      promptsDir: tmpDir,
      fallbackToBuiltin: true,
    });
    expect(result.systemPrompt).toBe(BUILTIN_CHAIN_VERIFIER_PROMPT);
  });

  it('sources includes chain-verification.md, role.md, and poc-rules.md paths', () => {
    const result = composeChainVerifierPrompt({ languages: ['go'], promptsDir: tmpDir });
    expect(result.sources.some((s) => s.includes('verifier/shared/role.md'))).toBe(true);
    expect(result.sources.some((s) => s.includes('poc-rules.md'))).toBe(true);
    expect(result.sources.some((s) => s.includes('chain-verification.md'))).toBe(true);
    expect(result.sources.some((s) => s.includes('go.md'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// patch-diff-recon.md content smoke test
// ---------------------------------------------------------------------------

describe('patch-diff-recon.md content', () => {
  it('production prompt file contains required bypass-discovery phrases', () => {
    const promptPath = fileURLToPath(
      new URL('../../prompts/supervisor/patch-diff-recon.md', import.meta.url),
    );
    const content = readFileSync(promptPath, 'utf-8');
    expect(content).toMatch(/bypass.variant/i);
    expect(content).toMatch(/patched/i);
    expect(content).toMatch(/vulnerability class/i);
  });
});

// ---------------------------------------------------------------------------
// composeVerifierPrompt — patchDiff flag tests
// ---------------------------------------------------------------------------

describe('composeVerifierPrompt — patchDiff flag', () => {
  it('patchDiff:true includes patch-diff-classification.md after verifier/main.md', () => {
    const files = {
      ...ALL_PROMPT_FILES,
      'verifier/main.md': 'Main verifier instructions.',
      'verifier/shared/patch-diff-classification.md': 'Patch-diff classification instructions.',
    };
    const dir = makePromptsDir(files);

    const result = composeVerifierPrompt({ languages: [], promptsDir: dir, patchDiff: true });

    const mainIdx = result.systemPrompt.indexOf('Main verifier instructions.');
    const classIdx = result.systemPrompt.indexOf('Patch-diff classification instructions.');
    expect(classIdx).toBeGreaterThan(-1);
    expect(mainIdx).toBeLessThan(classIdx);
    expect(result.sources.some((s) => s.includes('patch-diff-classification.md'))).toBe(true);

    rmSync(dir, { recursive: true, force: true });
  });

  it('patchDiff:false does not include patch-diff-classification.md', () => {
    const result = composeVerifierPrompt({ languages: [], promptsDir: tmpDir, patchDiff: false });
    expect(result.sources.some((s) => s.includes('patch-diff-classification.md'))).toBe(false);
  });

  it('patchDiff absent defaults to no patch-diff-classification.md', () => {
    const result = composeVerifierPrompt({ languages: [], promptsDir: tmpDir });
    expect(result.sources.some((s) => s.includes('patch-diff-classification.md'))).toBe(false);
  });

  it('patchDiff:true + fallbackToBuiltin:true returns BUILTIN_PATCH_DIFF_VERIFIER_PROMPT', () => {
    // tmpDir has all files as placeholders (including patch-diff-classification.md) →
    // every part is placeholder → fallback fires → patch-diff verifier builtin returned.
    const result = composeVerifierPrompt({
      languages: [],
      promptsDir: tmpDir,
      patchDiff: true,
      fallbackToBuiltin: true,
    });
    expect(result.systemPrompt).toBe(BUILTIN_PATCH_DIFF_VERIFIER_PROMPT);
    // Sanity: must differ from standard verifier builtin
    expect(result.systemPrompt).not.toBe(BUILTIN_VERIFIER_PROMPT);
  });
});

// ---------------------------------------------------------------------------
// patch-diff-classification.md content smoke test
// ---------------------------------------------------------------------------

describe('patch-diff-classification.md content', () => {
  it('production prompt file contains required classification terms', () => {
    const promptPath = fileURLToPath(
      new URL('../../prompts/verifier/shared/patch-diff-classification.md', import.meta.url),
    );
    const content = readFileSync(promptPath, 'utf-8');
    expect(content).toMatch(/\bbypass\b/i);
    expect(content).toMatch(/\brediscovery\b/i);
    expect(content).toMatch(/\bunclear\b/i);
    expect(content).toMatch(/patched/i);
  });
});
