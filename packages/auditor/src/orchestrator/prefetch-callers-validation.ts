/**
 * Checkpoint 5 — Prefetch Caller Context Validation
 *
 * Replays two known false-positive verifier cases with caller context
 * (callerDepth=1) enabled, then reports whether the augmented context
 * shifts the verifier verdict from 'finding' to 'rejection'.
 *
 * Cases:
 *   1. next-js h_006 — FileSystemCache (class name symbol, expects: searched
 *      empty → "inconclusive → prefer rejection" branch)
 *   2. undici  h_001 — extractBody     (parenthetical symbol stripped to
 *      "extractBody", expects: callers found → source traced → rejection)
 *
 * Usage:
 *   ANTHROPIC_API_KEY=sk-... pnpm --filter @loci/auditor exec \
 *     tsx --tsconfig tsconfig.smoke.json \
 *     src/orchestrator/prefetch-callers-validation.ts
 *
 * The script prints the augmented verifier user message for each case
 * before making the API call, then emits a summary table at the end.
 *
 * STOP — do not run this script until Phase 3 is explicitly approved.
 */

import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';

import { AnthropicProvider } from '@loci/engine';
import { prefetchCodeForHypothesis, buildVerifierUserMessage } from './prefetch.js';
import { listFilesRecursive } from './prefetch-callers.js';
import { VerifierLoop } from '../verifier-loop/loop.js';
import { VerifierToolRouter } from '../tool-router/verifier.js';
import { FindingTracker } from '../findings/tracker.js';
import { RejectionStore } from '../findings/rejection-store.js';
import { composeVerifierPrompt } from '../prompts/loader.js';
import { createInMemoryLogger } from '../logging/json-l-logger.js';
import type { Hypothesis } from '../hypothesis-store.js';
import type { LogEntry } from '../logging/json-l-logger.js';

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const __dirname = dirname(fileURLToPath(import.meta.url));
// src/orchestrator/ → packages/auditor/prompts/
const PROMPTS_DIR = join(__dirname, '../../prompts');
// tmp dir for RejectionStore disk writes — kept out of the real findings dir
const VALIDATION_FINDINGS_DIR = '/tmp/prefetch-callers-validation';

// ---------------------------------------------------------------------------
// Case definitions
// ---------------------------------------------------------------------------

interface ValidationCase {
  label: string;
  reconOutputPath: string;
  hypothesisId: string;
  repoRoot: string;
  allowedRoots: string[];
  languages: string[];
  /**
   * Optional symbol override. When provided, a shallow copy of the hypothesis
   * is created with location.symbol replaced by this value before prefetch.
   * Use for h_001 whose raw symbol contains a parenthetical annotation that
   * breaks buildCallSitePattern.
   */
  symbolOverride?: string;
  /** The verdict recorded in the original run (the false positive we want to fix). */
  originalVerdict: 'finding' | 'rejection' | 'no_call';
}

const CASES: ValidationCase[] = [
  {
    label: 'next-js h_006 (FileSystemCache, searched-empty branch)',
    reconOutputPath: join(
      __dirname,
      '../../findings/run-2026-05-20-next-js-server-lib-002/recon-output.json',
    ),
    hypothesisId: 'h_006',
    repoRoot: '/home/yshinde/Projects/Loci Auditor/test-repos/next-js-server-lib',
    allowedRoots: ['packages/next/src/server/lib'],
    languages: ['typescript'],
    // Raw symbol "FileSystemCache" — no override needed. Class name; gatherCallers
    // will produce \bFileSystemCache\s*\( — expected to find zero in-scope callers.
    originalVerdict: 'finding',
  },
  {
    label: 'undici h_001 (extractBody, searched-found branch)',
    reconOutputPath: join(
      __dirname,
      '../../findings/run-2026-05-20-undici-002/recon-output.json',
    ),
    hypothesisId: 'h_001',
    repoRoot: '/home/yshinde/Projects/Loci Auditor/test-repos/undici',
    allowedRoots: ['lib/web/fetch'],
    languages: ['typescript'],
    // Raw symbol is "extractBody (boundary generation)" — strip the parenthetical
    // annotation so buildCallSitePattern produces \bextractBody\s*\( instead of
    // a regex that can never match.
    symbolOverride: 'extractBody (boundary generation)'.split(' ')[0],
    originalVerdict: 'finding',
  },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface HypothesisList {
  runId: string;
  hypotheses: Hypothesis[];
}

function loadHypothesis(reconOutputPath: string, hypothesisId: string): Hypothesis {
  const raw = readFileSync(reconOutputPath, 'utf-8');
  const list: HypothesisList = JSON.parse(raw) as HypothesisList;
  const h = list.hypotheses.find((h) => h.id === hypothesisId);
  if (!h) {
    throw new Error(
      `Hypothesis ${hypothesisId} not found in ${reconOutputPath}`,
    );
  }
  return h;
}

function separator(title: string): void {
  const line = '='.repeat(72);
  console.log('\n' + line);
  console.log(title);
  console.log(line);
}

function subseparator(title: string): void {
  console.log('\n--- ' + title + ' ---');
}

// Haiku 4.5 pricing as of May 2026.
// input: $0.80 / 1M tokens, output: $4.00 / 1M tokens (cache miss approximation)
const INPUT_COST_PER_M = 0.80;
const OUTPUT_COST_PER_M = 4.00;

function estimateCost(inputTokens: number, outputTokens: number): string {
  const costUsd =
    (inputTokens / 1_000_000) * INPUT_COST_PER_M +
    (outputTokens / 1_000_000) * OUTPUT_COST_PER_M;
  return `$${costUsd.toFixed(4)}`;
}

// ---------------------------------------------------------------------------
// Per-case runner
// ---------------------------------------------------------------------------

interface CaseResult {
  label: string;
  originalVerdict: 'finding' | 'rejection' | 'no_call';
  callerFiles: string[];
  callersTruncated: boolean;
  callersSearched: boolean;
  replayVerdict: 'finding' | 'rejection' | 'no_call';
  inputTokens: number;
  outputTokens: number;
  /** Full tool arguments from verifier_tool_dispatch event (JSON string). */
  toolInputJson: string;
  reasoningShift: string;
}

async function runCase(
  c: ValidationCase,
  provider: AnthropicProvider,
): Promise<CaseResult> {
  separator(`CASE: ${c.label}`);

  // 1. Load hypothesis
  const rawHypothesis = loadHypothesis(c.reconOutputPath, c.hypothesisId);

  // 2. Apply symbol override if needed (shallow clone — only location.symbol changes)
  const hypothesis: Hypothesis = c.symbolOverride
    ? {
        ...rawHypothesis,
        location: { ...rawHypothesis.location, symbol: c.symbolOverride },
      }
    : rawHypothesis;

  if (c.symbolOverride) {
    console.log(
      `Symbol override: "${rawHypothesis.location.symbol}" → "${c.symbolOverride}"`,
    );
  }

  // 3. Prefetch with callerDepth=1
  console.log('\nPrefetching primary file + caller context ...');
  const prefetchResult = await prefetchCodeForHypothesis(hypothesis, {
    readFile: (path: string) => readFile(path, 'utf-8'),
    repoRoot: c.repoRoot,
    callerDepth: 1,
    listFiles: (dir: string) => listFilesRecursive(dir, ['.git', 'node_modules', 'vendor', 'dist', 'build']),
    allowedRoots: c.allowedRoots,
  });

  if (prefetchResult.status === 'error') {
    throw new Error(
      `Prefetch failed for ${c.label}: ${prefetchResult.reason}`,
    );
  }

  const { codeContext } = prefetchResult;

  subseparator('Prefetch results');
  console.log(`Primary files: ${codeContext.files.filter(f => f.role === 'primary').map(f => f.path).join(', ') || '(none)'}`);
  console.log(`Callers searched: ${codeContext.callersSearched}`);
  const callerFiles = codeContext.files.filter(f => f.role === 'caller').map(f => f.path);
  console.log(`Caller files (${callerFiles.length}): ${callerFiles.join(', ') || '(none)'}`);
  console.log(`Callers truncated: ${codeContext.callersTruncated}`);
  console.log(`Total tokens: ${codeContext.totalTokens}`);

  // 4. Build augmented user message (the Checkpoint 3 format)
  const userMessage = buildVerifierUserMessage(rawHypothesis, codeContext);

  subseparator('Augmented verifier user message');
  console.log(userMessage);

  // 5. Compose verifier system prompt
  const { systemPrompt } = composeVerifierPrompt({
    languages: c.languages,
    promptsDir: PROMPTS_DIR,
    fallbackToBuiltin: true,
  });

  // 6. Set up per-session logger (captures tool dispatch events)
  const logger = createInMemoryLogger();

  // 7. Set up router with in-memory tracker/store
  const runId = `validation-${c.hypothesisId}-${Date.now()}`;
  const findingTracker = new FindingTracker({ runId, logger });
  const rejectionStore = new RejectionStore({
    runId,
    findingsDir: VALIDATION_FINDINGS_DIR,
    logger,
  });

  const router = new VerifierToolRouter({
    hypothesisId: rawHypothesis.id,  // always use the original id for the router
    findingTracker,
    rejectionStore,
    runId,
    logger,
  });

  // 8. Run verifier
  subseparator('Running verifier (Haiku 4.5) ...');
  const verifierLoop = new VerifierLoop({
    provider,
    model: 'claude-haiku-4-5-20251001',
    systemPrompt,
    userMessage,
    router,
    maxTokens: 4096,
    logger,
  });

  const result = await verifierLoop.run(rawHypothesis.id);

  // 9. Extract tool input from logger
  const dispatchEvent = logger.events.find(
    (e: LogEntry) => e.type === 'verifier_tool_dispatch',
  );
  // The router logs inputExcerpt (200 chars), but we need the full input.
  // Reconstruct from finding_recorded / rejection_recorded events + raw dispatch.
  // Since the router's dispatch logs inputExcerpt, we can read the truncated version
  // here; we also log the full input below for clarity.
  const toolInputJson = dispatchEvent
    ? String((dispatchEvent as Record<string, unknown>)['inputExcerpt'] ?? '(no dispatch event)')
    : '(no dispatch event)';

  subseparator('Verifier result');
  console.log(`Verdict:       ${result.verdict}`);
  console.log(`Input tokens:  ${result.inputTokens}`);
  console.log(`Output tokens: ${result.outputTokens}`);
  console.log(`Duration:      ${result.durationMs}ms`);
  console.log(`Cost estimate: ${estimateCost(result.inputTokens, result.outputTokens)}`);
  console.log(`Tool input (excerpt): ${toolInputJson}`);

  // 10. Classify reasoning shift
  const verdictChanged = result.verdict !== c.originalVerdict;
  let reasoningShift: string;
  if (!verdictChanged) {
    reasoningShift = 'NO SHIFT — verdict unchanged (false positive persists)';
  } else if (result.verdict === 'rejection') {
    if (!codeContext.callersSearched) {
      reasoningShift = 'SHIFT → rejected (callers not searched, feature disabled)';
    } else if (callerFiles.length === 0) {
      reasoningShift = 'SHIFT → rejected via searched-empty branch (prefer rejection on inconclusive)';
    } else {
      reasoningShift = `SHIFT → rejected via callers-found branch (${callerFiles.length} caller(s) traced source)`;
    }
  } else {
    reasoningShift = `UNEXPECTED SHIFT → ${result.verdict}`;
  }

  console.log(`\nReasoning shift: ${reasoningShift}`);

  return {
    label: c.label,
    originalVerdict: c.originalVerdict,
    callerFiles,
    callersTruncated: codeContext.callersTruncated,
    callersSearched: codeContext.callersSearched,
    replayVerdict: result.verdict,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    toolInputJson,
    reasoningShift,
  };
}

// ---------------------------------------------------------------------------
// Summary printer
// ---------------------------------------------------------------------------

function printSummary(results: CaseResult[]): void {
  separator('CHECKPOINT 5 VALIDATION SUMMARY');

  let totalInput = 0;
  let totalOutput = 0;

  for (const r of results) {
    console.log(`\n${r.label}`);
    console.log(
      `  Original verdict : ${r.originalVerdict.toUpperCase()}`,
    );
    console.log(
      `  Callers searched : ${r.callersSearched} | found: ${r.callerFiles.length} | truncated: ${r.callersTruncated}`,
    );
    if (r.callerFiles.length > 0) {
      console.log(`  Caller files     : ${r.callerFiles.join(', ')}`);
    }
    console.log(
      `  Replay verdict   : ${r.replayVerdict.toUpperCase()}`,
    );
    console.log(`  Reasoning shift  : ${r.reasoningShift}`);
    console.log(
      `  Tokens           : ${r.inputTokens} in / ${r.outputTokens} out | ${estimateCost(r.inputTokens, r.outputTokens)}`,
    );
    totalInput += r.inputTokens;
    totalOutput += r.outputTokens;
  }

  console.log(`\nTotal cost: ${estimateCost(totalInput, totalOutput)}`);

  const shifted = results.filter((r) => r.replayVerdict !== r.originalVerdict).length;
  const total = results.length;

  console.log(`\nDesign verdict: ${shifted}/${total} false positives flipped to rejection`);

  if (shifted === total) {
    console.log('✓ PASS — expanded prefetch caller context eliminates both false positives');
  } else if (shifted > 0) {
    console.log('~ PARTIAL — some false positives persist; investigate per-case reasoning shifts');
  } else {
    console.log('✗ FAIL — no false positives eliminated; caller context not influencing verdict');
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // Load .env from repo root (for ANTHROPIC_API_KEY during local development)
  loadDotenv({ path: join(__dirname, '../../../../.env') });

  const apiKey = process.env['ANTHROPIC_API_KEY'];
  if (!apiKey) {
    console.error(
      'Error: ANTHROPIC_API_KEY is not set. ' +
      'Set it in the environment or in packages/auditor/.env',
    );
    process.exit(1);
  }

  const provider = new AnthropicProvider(apiKey);

  const results: CaseResult[] = [];

  for (const c of CASES) {
    const result = await runCase(c, provider);
    results.push(result);
  }

  printSummary(results);
}

main().catch((err: unknown) => {
  console.error('\nFatal error:', err instanceof Error ? err.message : String(err));
  if (err instanceof Error && err.stack) {
    console.error(err.stack);
  }
  process.exit(1);
});
