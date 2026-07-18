import { readFileSync, readdirSync, mkdirSync } from 'node:fs';
import { readFile as fsReadFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { createEngine, AnthropicProvider } from '@loci/engine';
import type { Provider } from '@loci/engine';
import type { AuditConfig } from './config.js';
import { resolveExecutorConfig } from './config.js';
import {
  composeSupervisorPrompt,
  composeExecutorPrompt,
  composeVerifierPrompt,
  composeChainVerifierPrompt,
} from './prompts/loader.js';
import { resolveBudget } from './supervisor-loop/budget.js';
import { SupervisorLoop } from './supervisor-loop/loop.js';
import type { LoopRunResult } from './supervisor-loop/loop.js';
import { SpendTracker } from './supervisor-loop/spend-tracker.js';
import { FindingTracker } from './findings/tracker.js';
import type { RecordedFinding } from './findings/tracker.js';
import { RejectionStore } from './findings/rejection-store.js';
import type { RecordedRejection } from './findings/rejection-store.js';
import { SupervisorToolRouter } from './tool-router/supervisor.js';
import { ExecutorToolRouter } from './tool-router/executor.js';
import { VerifierToolRouter } from './tool-router/verifier.js';
import { VerifierLoop } from './verifier-loop/loop.js';
import { ExecutorBridge } from './executor-bridge/bridge.js';
import { verifyRipgrep, verifyGitState } from './executor-tools/index.js';
import { createJsonLLogger } from './logging/json-l-logger.js';
import type { JsonLLogger } from './logging/json-l-logger.js';
import { HypothesisStore } from './hypothesis-store.js';
import type { HypothesisList } from './hypothesis-store.js';
import {
  prefetchCodeForHypothesis,
  buildVerifierUserMessage,
} from './orchestrator/prefetch.js';
import { listFilesRecursive } from './orchestrator/prefetch-callers.js';
import { DEFAULT_IGNORE_PATTERNS } from './config.js';
import {
  extractPatchedFiles,
  resolveScopeFiles,
  buildPatchContext,
  ANSWER_KEY_BASENAME_RE,
} from './patch-diff/extractor.js';
import type { ExtractedPatch } from './patch-diff/extractor.js';
import { runChainSupervisor } from './chain/chain-supervisor-runner.js';
import { runChainVerifier } from './chain/chain-verifier-runner.js';
import { ChainCandidateStore } from './chain/chain-candidate-store.js';
import { ChainRejectionStore } from './chain/chain-rejection-store.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface VerifierSessionRecord {
  hypothesisId: string;
  verdict: 'finding' | 'rejection' | 'no_call' | 'prefetch_failed' | 'budget_hard_stop';
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  prefetchFailureReason?: 'budget_exceeded' | 'no_readable_files';
  /** Present when verdict is 'no_call', 'prefetch_failed', or 'budget_hard_stop'. */
  syntheticRejectionReason?: string;
}

export interface ChainSessionRecord {
  candidateId: string;
  verdict: 'record_chain' | 'reject_chain' | 'no_call' | 'budget_soft_stop' | 'error';
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  /** Present when verdict is 'no_call', 'budget_soft_stop', or 'error'. */
  syntheticSkipReason?: string;
}

export interface RunAuditOptions {
  config: AuditConfig;
  /** Absolute path to the prompts/ directory. */
  promptsDir: string;
  /** Anthropic API key for the real provider. */
  apiKey: string;
  /** Override the default Recon start message. */
  initialMessage?: string;
  /**
   * Path to the JSON-L log file. Defaults to `findings/<runId>/audit.jsonl`.
   * Pass an empty string to disable logging.
   */
  logFile?: string;
  /** Optional provider override. Used in tests; production omits this field. */
  provider?: Provider;
  /** Optional logger override. Used in tests to capture log events without writing files. */
  logger?: JsonLLogger;
}

export interface AuditRunResult {
  runId: string;
  status: 'findings_produced' | 'clean_recon' | 'budget_exhausted' | 'errored';
  finalPhase: string;
  tokenSpend: number;
  findings: RecordedFinding[];
  rejections: RecordedRejection[];
  verifierSessions: VerifierSessionRecord[];
  /** Chain verifier sessions — one per candidate. Empty when chain phase did not run. */
  chainSessions: ChainSessionRecord[];
  loopResult: LoopRunResult;
  /** Hypothesis list from recon phase, if recon completed normally. */
  hypothesisList: HypothesisList | undefined;
  /** Human-readable indented dump of the engine tree. */
  treeDump: string;
}

const DEFAULT_INITIAL_MESSAGE =
  'Begin reconnaissance of the audit target. Use ask_executor to map the codebase ' +
  'structure, identify subsystems, and surface entry points and trust boundaries.';

// Hard-stop threshold: if cumulative input spend exceeds this fraction of the
// total budget before a hypothesis is verified, remaining hypotheses are skipped.
const VERIFIER_HARD_STOP_THRESHOLD = 0.8;

// ---------------------------------------------------------------------------
// Run ID generation
// ---------------------------------------------------------------------------

function generateRunId(config: AuditConfig, findingsDir: string): string {
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const slug = config.target.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  let existingCount = 0;
  try {
    const entries = readdirSync(findingsDir);
    const prefix = `run-${today}-${slug}-`;
    existingCount = entries.filter((e) => e.startsWith(prefix)).length;
  } catch {
    // findings dir doesn't exist yet; count stays 0
  }

  const seq = String(existingCount + 1).padStart(3, '0');
  return `run-${today}-${slug}-${seq}`;
}

// ---------------------------------------------------------------------------
// Tree dump (placeholder serializer)
// ---------------------------------------------------------------------------

function dumpTree(engine: ReturnType<typeof createEngine>, rootId: string): string {
  const lines: string[] = [];

  function walk(nodeId: string, depth: number): void {
    const node = engine.getNode(nodeId);
    const indent = '  '.repeat(depth);
    const excerpt = node.content.slice(0, 100).replace(/\n/g, '↵');
    lines.push(`${indent}[${node.id.slice(0, 8)}] role=${node.role} status=${node.status}`);
    if (excerpt.length > 0) {
      lines.push(`${indent}  content: ${excerpt}${node.content.length > 100 ? '…' : ''}`);
    }
    for (const child of engine.getChildren(nodeId)) {
      walk(child.id, depth + 1);
    }
  }

  walk(rootId, 0);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Run a full audit against the given config. Wires engine, router, bridge,
 * supervisor loop, and per-hypothesis verifier sessions together.
 *
 * No CLI wiring in this step; that's Step 8+.
 */
export async function runAudit(opts: RunAuditOptions): Promise<AuditRunResult> {
  const { config: inputConfig, promptsDir, apiKey, initialMessage = DEFAULT_INITIAL_MESSAGE } = opts;

  // -------------------------------------------------------------------------
  // Environment checks (fail fast before any expensive setup)
  // -------------------------------------------------------------------------
  await verifyRipgrep();
  await verifyGitState(inputConfig);

  // -------------------------------------------------------------------------
  // Patch-diff scope resolution (no-op when patchDiff is absent)
  //
  // When patchDiff is set, derive allowed_roots from the patch commit's changed
  // files (+ optional callers) instead of the static allowed_roots field.
  // Produces a shallow copy so the caller's config object is never mutated.
  // -------------------------------------------------------------------------
  let resolvedConfig = inputConfig;
  // Retained for buildPatchContext in the recon initial message (Checkpoint 2).
  // Assigned inside the patchDiff block so both scope resolution and prompt
  // construction share the single extractPatchedFiles call.
  let extractedPatch: ExtractedPatch | undefined;
  let extraRootsAdded = 0;
  let callersAdded = 0;
  let parallelImplsAdded = 0;

  if (inputConfig.patchDiff) {
    extractedPatch = await extractPatchedFiles(
      inputConfig.patchDiff.patch_commit,
      inputConfig.target.repo,
    );

    const scope = inputConfig.patchDiff.scope ?? 'patched_plus_callers';
    const extraRoots = inputConfig.patchDiff.extra_roots ?? [];
    let allowedRoots: string[];

    if (scope === 'patched_plus_callers') {
      const result = await resolveScopeFiles(
        extractedPatch.files,
        extractedPatch.diffText,
        inputConfig.target.repo,
      );
      allowedRoots = [...new Set([...extractedPatch.files, ...result.candidates, ...extraRoots])];
      callersAdded = result.callersAdded;
      parallelImplsAdded = result.parallelImplsAdded;
    } else {
      allowedRoots = [...new Set([...extractedPatch.files, ...extraRoots])];
    }
    extraRootsAdded = extraRoots.length;

    // Guard: remove answer-key files from the final scope regardless of source.
    // Known-file guard for test-fixture convention — OQ9 is the real fix.
    const filteredRoots = allowedRoots.filter((p) => !ANSWER_KEY_BASENAME_RE.test(basename(p)));

    resolvedConfig = {
      ...inputConfig,
      scope: { ...inputConfig.scope, allowed_roots: filteredRoots },
    };
  }

  // -------------------------------------------------------------------------
  // Setup
  // -------------------------------------------------------------------------
  const findingsDir = join(process.cwd(), 'findings');
  const runId = generateRunId(resolvedConfig, findingsDir);

  mkdirSync(join(findingsDir, runId), { recursive: true });

  const logPath = opts.logFile === ''
    ? undefined
    : (opts.logFile ?? join(findingsDir, runId, 'audit.jsonl'));
  const logger = opts.logger ?? (logPath !== undefined ? createJsonLLogger(logPath) : undefined);
  const auditStartMs = Date.now();

  const resolvedExecutor = resolveExecutorConfig(resolvedConfig);
  const budget = resolveBudget(resolvedConfig.budget);
  const retryConfig = {
    maxAttempts: resolvedConfig.budget.stream_retry_max_attempts,
    baseDelayMs: resolvedConfig.budget.stream_retry_base_delay_ms,
  };

  const composeSupervisorPromptForPhase = (phase: 'recon' | 'deep' | 'chain'): string => {
    const result = composeSupervisorPrompt({
      phase,
      languages: resolvedConfig.languages,
      promptsDir,
      fallbackToBuiltin: true,
      // Patch-diff recon prompt is used only for the recon phase when patchDiff is active.
      // Deep and chain phases use their standard prompts unchanged.
      patchDiff: phase === 'recon' && !!inputConfig.patchDiff,
    });
    return result.systemPrompt;
  };

  const executorPromptResult = composeExecutorPrompt({
    languages: resolvedConfig.languages,
    promptsDir,
    fallbackToBuiltin: true,
  });

  // -------------------------------------------------------------------------
  // Engine (in-memory; real audits will use a file path — Step 8+)
  // -------------------------------------------------------------------------
  const engine = createEngine(':memory:', {
    providers: { anthropic: { apiKey } },
  });

  // When patch-diff mode is active, prepend the patch context block to the recon
  // supervisor's first user turn. The supervisor sees the patch diff before being
  // asked to begin reconnaissance, which grounds bypass-variant hypothesis generation.
  // When patchDiff is absent, reconUserMessage === initialMessage (no change in behavior).
  const reconUserMessage =
    inputConfig.patchDiff && extractedPatch
      ? `## Security Patch Context\n\n${buildPatchContext(extractedPatch)}\n\n---\n\n${initialMessage}`
      : initialMessage;

  const conversation = engine.createConversation(reconUserMessage);

  // Persist snapshot of config alongside findings (write-only, no runtime dependency)
  try {
    const snapshotPath = join(findingsDir, runId, 'audit.config.json');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(snapshotPath, JSON.stringify(resolvedConfig, null, 2), 'utf-8');
  } catch {
    // Config snapshot is best-effort; don't fail the run for it.
  }

  logger?.log({ type: 'audit_start', runId, repoPath: resolvedConfig.target.repo });

  if (inputConfig.patchDiff) {
    logger?.log({
      type: 'patch_diff_scope_resolved',
      patchCommit: inputConfig.patchDiff.patch_commit,
      scope: inputConfig.patchDiff.scope ?? 'patched_plus_callers',
      resolvedRoots: resolvedConfig.scope.allowed_roots,
      extraRootsAdded,
      callersAdded,
      parallelImplsAdded,
    });
  }

  // -------------------------------------------------------------------------
  // Build executor stack
  // -------------------------------------------------------------------------
  const findingTracker = new FindingTracker({ runId, logger, outputDir: join(findingsDir, runId) });
  const rejectionStore = new RejectionStore({ runId, findingsDir, logger });
  const spend = new SpendTracker();
  const hypothesisStore = new HypothesisStore(findingsDir);

  // Provider — injected for tests, constructed from API key in production.
  const provider = opts.provider ?? new AnthropicProvider(apiKey);

  const executorRouter = new ExecutorToolRouter({ config: resolvedConfig });

  const executorBridge = new ExecutorBridge({
    provider,
    router: executorRouter,
    config: {
      ...resolvedExecutor,
      systemPrompt: executorPromptResult.systemPrompt,
    },
    logger,
    retryConfig,
  });

  const supervisorRouter = new SupervisorToolRouter({
    engine,
    conversationId: conversation.id,
    findings: findingTracker,
    executorBridge,
    onExecutorSpend: (inp, out) => spend.addExecutorSpend(inp, out),
    hypothesisStore,
    runId,
  });

  // -------------------------------------------------------------------------
  // Supervisor loop (recon phase)
  // -------------------------------------------------------------------------

  const loop = new SupervisorLoop({
    engine,
    provider,
    initialNodeId: conversation.rootId,
    router: supervisorRouter,
    composePrompt: composeSupervisorPromptForPhase,
    budget,
    models: { supervisor: resolvedConfig.models.supervisor },
    logger,
    spend,
    getFindingCount: () => findingTracker.getAll().length,
    hypothesisStore,
    runId,
    useCanonicalVerifier: resolvedConfig.phases.use_canonical_verifier ?? false,
    retryConfig,
  });

  let loopResult: LoopRunResult;
  try {
    loopResult = await loop.run(reconUserMessage);
  } catch (e) {
    logger?.log({
      type: 'orchestrator_loop_error',
      error: e instanceof Error ? e.message : String(e),
      stack: e instanceof Error ? e.stack : undefined,
    });
    throw e;
  }

  // -------------------------------------------------------------------------
  // After recon: check hypothesis list
  // -------------------------------------------------------------------------
  const treeDump = dumpTree(engine, conversation.rootId);
  const hypothesisList = hypothesisStore.get();

  if (loopResult.endReason === 'recon_complete_canonical' && hypothesisList === undefined) {
    // Internal contradiction: recon_complete_canonical requires emit_hypothesis_list
    // to have succeeded, but the hypothesis store is empty. Surface as errored.
    logger?.log({
      type: 'orchestrator_contradiction',
      endReason: loopResult.endReason,
      detail: 'recon_complete_canonical fired but hypothesisStore returned undefined',
    });
  }

  if (loopResult.endReason === 'recon_budget_exhausted_no_hypotheses') {
    // Budget-forced recon termination where the forced emit_hypothesis_list call
    // either failed or returned no usable hypotheses. No verifier sessions can run.
    logger?.log({
      type: 'audit_end',
      runId,
      status: 'errored',
      durationMs: Date.now() - auditStartMs,
      findingCount: 0,
      endReason: loopResult.endReason,
      finalPhase: loopResult.finalPhase,
      detail: loopResult.endMessage,
    });
    logger?.close();
    return {
      runId,
      status: 'errored',
      finalPhase: loopResult.finalPhase,
      tokenSpend: loopResult.tokenSpend,
      findings: findingTracker.getAll(),
      rejections: rejectionStore.getAll(),
      verifierSessions: [],
      chainSessions: [],
      loopResult,
      hypothesisList: hypothesisStore.get(),
      treeDump,
    };
  }

  if (hypothesisList === undefined) {
    // Recon ended without calling emit_hypothesis_list (budget exhausted, error, etc.)
    logger?.log({
      type: 'audit_end',
      runId,
      status: 'errored',
      durationMs: Date.now() - auditStartMs,
      findingCount: 0,
      endReason: loopResult.endReason,
      finalPhase: loopResult.finalPhase,
    });
    logger?.close();
    return {
      runId,
      status: 'errored',
      finalPhase: loopResult.finalPhase,
      tokenSpend: loopResult.tokenSpend,
      findings: findingTracker.getAll(),
      rejections: rejectionStore.getAll(),
      verifierSessions: [],
      chainSessions: [],
      loopResult,
      hypothesisList: undefined,
      treeDump,
    };
  }

  if (hypothesisList.hypotheses.length === 0) {
    logger?.log({
      type: 'audit_end',
      runId,
      status: 'clean_recon',
      durationMs: Date.now() - auditStartMs,
      findingCount: 0,
      endReason: loopResult.endReason,
      finalPhase: loopResult.finalPhase,
    });
    logger?.close();
    return {
      runId,
      status: 'clean_recon',
      finalPhase: loopResult.finalPhase,
      tokenSpend: loopResult.tokenSpend,
      findings: findingTracker.getAll(),
      rejections: rejectionStore.getAll(),
      verifierSessions: [],
      chainSessions: [],
      loopResult,
      hypothesisList,
      treeDump,
    };
  }

  // -------------------------------------------------------------------------
  // Verifier phase — one session per hypothesis, sequential
  // -------------------------------------------------------------------------
  const verifierSessions: VerifierSessionRecord[] = [];

  const verifierPrompt = composeVerifierPrompt({
    languages: resolvedConfig.languages,
    promptsDir,
    fallbackToBuiltin: true,
    // Pass the patch-diff flag so the verifier receives classification instructions.
    // Uses inputConfig (not resolvedConfig) for consistency with Checkpoint 2's pattern.
    patchDiff: !!inputConfig.patchDiff,
  });

  for (let i = 0; i < hypothesisList.hypotheses.length; i++) {
    const hypothesis = hypothesisList.hypotheses[i]!;

    // Budget hard stop: check cumulative spend before each hypothesis.
    if (spend.totalInputTokens > VERIFIER_HARD_STOP_THRESHOLD * budget.totalInputTokens) {
      const remaining = hypothesisList.hypotheses.slice(i);
      const syntheticReason =
        'Budget hard stop reached during verifier phase; this hypothesis was not verified. ' +
        'Reduce hypothesis count or increase budget to verify all hypotheses.';
      for (const rem of remaining) {
        rejectionStore.record(
          { hypothesis_id: rem.id, reason: syntheticReason },
          { nodeId: conversation.rootId },
        );
        verifierSessions.push({
          hypothesisId: rem.id,
          verdict: 'budget_hard_stop',
          durationMs: 0,
          inputTokens: 0,
          outputTokens: 0,
          syntheticRejectionReason: syntheticReason,
        });
      }
      break;
    }

    // Prefetch code context for this hypothesis.
    const callerDepth = resolvedConfig.budget?.prefetch_caller_depth ?? 1;
    const ignorePatterns =
      resolvedConfig.scope.ignore && resolvedConfig.scope.ignore.length > 0
        ? resolvedConfig.scope.ignore
        : DEFAULT_IGNORE_PATTERNS;
    const prefetchResult = await prefetchCodeForHypothesis(hypothesis, {
      readFile: (path) => fsReadFile(path, 'utf-8'),
      repoRoot: resolvedConfig.target.repo,
      logger,
      callerDepth,
      callerMaxFiles: resolvedConfig.budget?.prefetch_caller_max_files,
      allowedRoots: callerDepth >= 1 ? resolvedConfig.scope.allowed_roots : undefined,
      listFiles:
        callerDepth >= 1
          ? (dir) => listFilesRecursive(dir, ignorePatterns)
          : undefined,
    });

    if (prefetchResult.status === 'error') {
      const syntheticReason =
        `Prefetch failed (${prefetchResult.reason}): the verifier could not be run ` +
        'because the code context could not be assembled.';
      rejectionStore.record(
        { hypothesis_id: hypothesis.id, reason: syntheticReason },
        { nodeId: conversation.rootId },
      );
      verifierSessions.push({
        hypothesisId: hypothesis.id,
        verdict: 'prefetch_failed',
        durationMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        prefetchFailureReason: prefetchResult.reason,
        syntheticRejectionReason: syntheticReason,
      });
      continue;
    }

    // Run the verifier session.
    const userMessage = buildVerifierUserMessage(hypothesis, prefetchResult.codeContext);

    // In patch-diff mode, prepend the patch context to the verifier's user message
    // so the verifier can assess whether the finding's code path is covered by the
    // patch's guard (bypass vs rediscovery vs unclear). Uses the same extractedPatch
    // cached at scope-resolution time — no additional git invocations.
    const effectiveUserMessage =
      inputConfig.patchDiff && extractedPatch
        ? `## Security Patch Context\n\n${buildPatchContext(extractedPatch)}\n\n---\n\n${userMessage}`
        : userMessage;

    const router = new VerifierToolRouter({
      hypothesisId: hypothesis.id,
      findingTracker,
      rejectionStore,
      runId,
      logger,
    });

    const verifierLoop = new VerifierLoop({
      provider,
      model: resolvedConfig.models.verifier ?? 'claude-haiku-4-5-20251001',
      systemPrompt: verifierPrompt.systemPrompt,
      userMessage: effectiveUserMessage,
      router,
      logger,
      retryConfig,
      callersSearched: prefetchResult.codeContext.callersSearched,
      callersTruncated: prefetchResult.codeContext.callersTruncated,
    });

    let verifierResult;
    try {
      verifierResult = await verifierLoop.run(conversation.rootId);
    } catch (verifierErr) {
      const syntheticReason =
        `Verifier session errored after retry exhaustion: ${verifierErr instanceof Error ? verifierErr.message : String(verifierErr)}`;
      rejectionStore.record(
        { hypothesis_id: hypothesis.id, reason: syntheticReason },
        { nodeId: conversation.rootId },
      );
      verifierSessions.push({
        hypothesisId: hypothesis.id,
        verdict: 'no_call',
        durationMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        syntheticRejectionReason: syntheticReason,
      });
      continue;
    }
    spend.addVerifierSpend(verifierResult.inputTokens, verifierResult.outputTokens);

    if (verifierResult.verdict === 'no_call') {
      const syntheticReason =
        'Verifier session produced no tool call. The verifier may have ignored the ' +
        'tool_choice instruction or encountered a model error.';
      rejectionStore.record(
        { hypothesis_id: hypothesis.id, reason: syntheticReason },
        { nodeId: conversation.rootId },
      );
      verifierSessions.push({
        hypothesisId: hypothesis.id,
        verdict: 'no_call',
        durationMs: verifierResult.durationMs,
        inputTokens: verifierResult.inputTokens,
        outputTokens: verifierResult.outputTokens,
        syntheticRejectionReason: syntheticReason,
      });
    } else {
      verifierSessions.push({
        hypothesisId: hypothesis.id,
        verdict: verifierResult.verdict,
        durationMs: verifierResult.durationMs,
        inputTokens: verifierResult.inputTokens,
        outputTokens: verifierResult.outputTokens,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Chain phase — gate: phases.chain && ≥2 non-chain findings
  // -------------------------------------------------------------------------
  const chainSessions: ChainSessionRecord[] = [];
  const findingsForChain = findingTracker.getAll().filter((f) => f.phase !== 'chain');

  if (resolvedConfig.phases.chain && findingsForChain.length >= 2) {
    const chainBudget = Math.floor(
      budget.totalInputTokens * (resolvedConfig.budget.phase_chain_pct ?? 0.15),
    );

    logger?.log({
      type: 'chain_phase_start',
      findingCount: findingsForChain.length,
      rejectionCount: rejectionStore.getAll().length,
      chainBudget,
      model: resolvedConfig.models.supervisor,
    });

    const chainSupervisorPrompt = composeSupervisorPromptForPhase('chain');
    const chainVerifierSystemPrompt = composeChainVerifierPrompt({
      languages: resolvedConfig.languages,
      promptsDir,
      fallbackToBuiltin: true,
    }).systemPrompt;

    const candidateStore = new ChainCandidateStore({ runId, findingsDir, logger });
    const chainRejectionStore = new ChainRejectionStore({ runId, findingsDir, logger });

    // Single-shot chain supervisor call — produces candidate list.
    let supervisorResult: Awaited<ReturnType<typeof runChainSupervisor>> | undefined;
    try {
      supervisorResult = await runChainSupervisor(
        {
          provider,
          systemPrompt: chainSupervisorPrompt,
          model: resolvedConfig.models.supervisor,
          candidateStore,
          logger,
          retryConfig,
        },
        {
          findings: findingsForChain,
          rejections: rejectionStore.getAll(),
        },
      );
      spend.addChainSpend(supervisorResult.inputTokens, supervisorResult.outputTokens);
      candidateStore.flushToDisk();
    } catch (err) {
      logger?.log({
        type: 'chain_supervisor_error',
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
    }

    // Per-candidate chain verifier sessions — soft-stopped by chain budget.
    if (supervisorResult !== undefined) {
      let chainInputSpent = supervisorResult.inputTokens;
      const CHAIN_SOFT_STOP_THRESHOLD = 0.8;

      for (let i = 0; i < supervisorResult.candidates.length; i++) {
        const candidate = supervisorResult.candidates[i]!;

        // Soft stop: check chain-specific spend before each candidate.
        if (chainInputSpent > CHAIN_SOFT_STOP_THRESHOLD * chainBudget) {
          const remaining = supervisorResult.candidates.slice(i);
          const syntheticReason =
            'Chain phase budget soft stop reached; this candidate was not verified. ' +
            'Increase total_input_tokens or phase_chain_pct to verify all candidates.';
          for (const rem of remaining) {
            chainSessions.push({
              candidateId: rem.candidate_id,
              verdict: 'budget_soft_stop',
              durationMs: 0,
              inputTokens: 0,
              outputTokens: 0,
              syntheticSkipReason: syntheticReason,
            });
          }
          break;
        }

        // Resolve component findings from the tracker (by ID).
        const componentFindings = candidate.component_finding_ids
          .map((id) => findingsForChain.find((f) => f.id === id))
          .filter((f): f is RecordedFinding => f !== undefined);

        try {
          const verifierResult = await runChainVerifier(
            {
              provider,
              systemPrompt: chainVerifierSystemPrompt,
              model: resolvedConfig.models.verifier ?? 'claude-haiku-4-5-20251001',
              findingTracker,
              chainRejectionStore,
              logger,
              retryConfig,
            },
            { candidate, componentFindings },
          );
          spend.addChainSpend(verifierResult.inputTokens, verifierResult.outputTokens);
          chainInputSpent += verifierResult.inputTokens;
          chainSessions.push({
            candidateId: candidate.candidate_id,
            verdict: verifierResult.verdict,
            durationMs: verifierResult.durationMs,
            inputTokens: verifierResult.inputTokens,
            outputTokens: verifierResult.outputTokens,
          });
        } catch (err) {
          const syntheticReason = `Chain verifier errored: ${err instanceof Error ? err.message : String(err)}`;
          chainSessions.push({
            candidateId: candidate.candidate_id,
            verdict: 'error',
            durationMs: 0,
            inputTokens: 0,
            outputTokens: 0,
            syntheticSkipReason: syntheticReason,
          });
        }
      }
    }

    logger?.log({
      type: 'chain_phase_complete',
      sessionCount: chainSessions.length,
      chainFindingCount: findingTracker.getAll().filter((f) => f.phase === 'chain').length,
      chainRejectionCount: chainRejectionStore.getAll().length,
    });
  }

  // -------------------------------------------------------------------------
  // Final status determination
  // -------------------------------------------------------------------------
  const allFindings = findingTracker.getAll();
  const anyBudgetStop = verifierSessions.some((s) => s.verdict === 'budget_hard_stop');

  let status: AuditRunResult['status'];
  if (allFindings.length > 0) {
    status = 'findings_produced';
  } else if (verifierSessions.length === 0) {
    status = 'clean_recon';
  } else if (anyBudgetStop) {
    status = 'budget_exhausted';
  } else {
    status = 'clean_recon';
  }

  logger?.log({
    type: 'audit_end',
    runId,
    status,
    durationMs: Date.now() - auditStartMs,
    findingCount: allFindings.length,
    rejectionCount: rejectionStore.getAll().length,
    verifierSessionCount: verifierSessions.length,
    endReason: loopResult.endReason,
    finalPhase: loopResult.finalPhase,
    tokenSpend: loopResult.tokenSpend,
    supervisorTokens: loopResult.supervisorTokens,
    executorInputTokens: loopResult.executorInputTokens,
    executorOutputTokens: loopResult.executorOutputTokens,
  });
  logger?.close();

  return {
    runId,
    status,
    finalPhase: loopResult.finalPhase,
    tokenSpend: loopResult.tokenSpend,
    findings: allFindings,
    rejections: rejectionStore.getAll(),
    verifierSessions,
    chainSessions,
    loopResult,
    hypothesisList,
    treeDump,
  };
}
