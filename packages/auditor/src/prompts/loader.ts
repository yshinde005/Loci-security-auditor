import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BUILTIN_SUPERVISOR_RECON_PROMPT,
  BUILTIN_SUPERVISOR_PATCH_DIFF_RECON_PROMPT,
  BUILTIN_EXECUTOR_PROMPT,
  BUILTIN_VERIFIER_PROMPT,
  BUILTIN_PATCH_DIFF_VERIFIER_PROMPT,
  BUILTIN_CHAIN_VERIFIER_PROMPT,
} from './builtin.js';

export interface PromptComposition {
  /** Composed system message, parts joined with '\n\n---\n\n'. */
  systemPrompt: string;
  /** Absolute file paths that contributed (for debug). */
  sources: string[];
}

export interface SupervisorPromptOptions {
  phase: 'recon' | 'deep' | 'chain';
  languages: string[];
  /** Absolute path to the prompts/ directory. */
  promptsDir: string;
  /** When true and every file is placeholder-only, return the builtin prompt. */
  fallbackToBuiltin?: boolean;
  /**
   * When true and phase === 'recon', use `patch-diff-recon.md` instead of
   * `recon.md`. Has no effect on deep or chain phases.
   */
  patchDiff?: boolean;
}

export interface ExecutorPromptOptions {
  languages: string[];
  /** Absolute path to the prompts/ directory. */
  promptsDir: string;
  /** When true and every file is placeholder-only, return the builtin prompt. */
  fallbackToBuiltin?: boolean;
}

export interface VerifierPromptOptions {
  languages: string[];
  /** Absolute path to the prompts/ directory. */
  promptsDir: string;
  /** When true and every file is placeholder-only, return the builtin prompt. */
  fallbackToBuiltin?: boolean;
  /**
   * When true, appends `verifier/shared/patch-diff-classification.md` to the
   * composition after `verifier/main.md`. That file instructs the verifier to
   * set `bypass_variant_type` when recording a finding. Has no effect on
   * non-verifier prompt functions.
   */
  patchDiff?: boolean;
}

export interface ChainVerifierPromptOptions {
  languages: string[];
  /** Absolute path to the prompts/ directory. */
  promptsDir: string;
  /** When true and every file is placeholder-only, return the builtin prompt. */
  fallbackToBuiltin?: boolean;
}

/** A file whose entire content is an HTML comment (placeholder) or whitespace. */
function isPlaceholder(content: string): boolean {
  return /^\s*$/.test(content) || /^\s*<!--[\s\S]*-->\s*$/.test(content);
}

/** Read one prompt file. Throws with a clear path if the file is missing. */
function readPart(absolutePath: string): string {
  try {
    return readFileSync(absolutePath, 'utf-8');
  } catch {
    throw new Error(`Prompt file not found: ${absolutePath}`);
  }
}

function compose(parts: Array<{ path: string; content: string }>): PromptComposition {
  const nonEmpty = parts.filter((p) => p.content.trim().length > 0);
  return {
    systemPrompt: nonEmpty.map((p) => p.content).join('\n\n---\n\n'),
    sources: parts.map((p) => p.path),
  };
}

/**
 * Compose the system prompt for a supervisor session in the given phase.
 *
 * Composition order (per docs/prompts.md):
 * 1. supervisor/shared/role.md
 * 2. supervisor/shared/tool-usage.md
 * 3. supervisor/shared/poc-rules.md  (deep and chain phases only)
 * 4. supervisor/<phase>.md
 * 5. languages/<lang>.md  (for each language in declared order)
 */
export function composeSupervisorPrompt(opts: SupervisorPromptOptions): PromptComposition {
  const { phase, languages, promptsDir, fallbackToBuiltin = false, patchDiff = false } = opts;

  const phaseFile =
    phase === 'deep' ? 'deep-analysis' :
    phase === 'chain' ? 'chain-analysis' :
    (patchDiff ? 'patch-diff-recon' : 'recon');

  const relativePaths: string[] = [
    'supervisor/shared/role.md',
    'supervisor/shared/tool-usage.md',
    ...(phase !== 'recon' ? ['supervisor/shared/poc-rules.md'] : []),
    `supervisor/${phaseFile}.md`,
    ...languages.map((lang) => `languages/${lang}.md`),
  ];

  const parts = relativePaths.map((rel) => {
    const path = join(promptsDir, rel);
    return { path, content: readPart(path) };
  });

  if (fallbackToBuiltin && parts.every((p) => isPlaceholder(p.content))) {
    return {
      systemPrompt: phase === 'recon' && patchDiff
        ? BUILTIN_SUPERVISOR_PATCH_DIFF_RECON_PROMPT
        : BUILTIN_SUPERVISOR_RECON_PROMPT,
      sources: parts.map((p) => p.path),
    };
  }

  return compose(parts);
}

/**
 * Compose the system prompt for an executor session.
 *
 * Composition order (per docs/prompts.md):
 * 1. executor/shared/role.md
 * 2. executor/shared/citation-rules.md
 * 3. executor/base.md
 * 4. languages/<lang>.md  (for each language in declared order)
 */
export function composeExecutorPrompt(opts: ExecutorPromptOptions): PromptComposition {
  const { languages, promptsDir, fallbackToBuiltin = false } = opts;

  const relativePaths: string[] = [
    'executor/shared/role.md',
    'executor/shared/citation-rules.md',
    'executor/base.md',
    ...languages.map((lang) => `languages/${lang}.md`),
  ];

  const parts = relativePaths.map((rel) => {
    const path = join(promptsDir, rel);
    return { path, content: readPart(path) };
  });

  if (fallbackToBuiltin && parts.every((p) => isPlaceholder(p.content))) {
    return {
      systemPrompt: BUILTIN_EXECUTOR_PROMPT,
      sources: parts.map((p) => p.path),
    };
  }

  return compose(parts);
}

/**
 * Compose the system prompt for a verifier session.
 *
 * Composition order (per docs/prompts.md):
 * 1. verifier/shared/role.md
 * 2. supervisor/shared/poc-rules.md  (reused — verifier calls record_finding)
 * 3. verifier/main.md
 * 4. verifier/shared/patch-diff-classification.md  (patch-diff mode only)
 * 5. languages/<lang>.md  (for each language in declared order)
 */
export function composeVerifierPrompt(opts: VerifierPromptOptions): PromptComposition {
  const { languages, promptsDir, fallbackToBuiltin = false, patchDiff = false } = opts;

  const relativePaths: string[] = [
    'verifier/shared/role.md',
    'supervisor/shared/poc-rules.md',
    'verifier/main.md',
    ...(patchDiff ? ['verifier/shared/patch-diff-classification.md'] : []),
    ...languages.map((lang) => `languages/${lang}.md`),
  ];

  const parts = relativePaths.map((rel) => {
    const path = join(promptsDir, rel);
    return { path, content: readPart(path) };
  });

  if (fallbackToBuiltin && parts.every((p) => isPlaceholder(p.content))) {
    return {
      systemPrompt: patchDiff ? BUILTIN_PATCH_DIFF_VERIFIER_PROMPT : BUILTIN_VERIFIER_PROMPT,
      sources: parts.map((p) => p.path),
    };
  }

  return compose(parts);
}

/**
 * Compose the system prompt for a chain verifier session.
 *
 * Composition order:
 * 1. verifier/shared/role.md
 * 2. supervisor/shared/poc-rules.md  (PoC discipline — chain verifier calls record_chain)
 * 3. verifier/chain-verification.md
 * 4. languages/<lang>.md  (for each language in declared order)
 */
export function composeChainVerifierPrompt(opts: ChainVerifierPromptOptions): PromptComposition {
  const { languages, promptsDir, fallbackToBuiltin = false } = opts;

  const relativePaths: string[] = [
    'verifier/shared/role.md',
    'supervisor/shared/poc-rules.md',
    'verifier/chain-verification.md',
    ...languages.map((lang) => `languages/${lang}.md`),
  ];

  const parts = relativePaths.map((rel) => {
    const path = join(promptsDir, rel);
    return { path, content: readPart(path) };
  });

  if (fallbackToBuiltin && parts.every((p) => isPlaceholder(p.content))) {
    return {
      systemPrompt: BUILTIN_CHAIN_VERIFIER_PROMPT,
      sources: parts.map((p) => p.path),
    };
  }

  return compose(parts);
}
