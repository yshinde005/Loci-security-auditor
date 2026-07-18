import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { runAudit } from './orchestrator.js';
import type { AuditConfig } from './config.js';
import { FakeProvider } from './test-utils/fake-provider.js';
import type { FakeStreamResult } from './test-utils/fake-provider.js';
import {
  BUILTIN_VERIFIER_PROMPT,
  BUILTIN_SUPERVISOR_RECON_PROMPT,
  BUILTIN_SUPERVISOR_PATCH_DIFF_RECON_PROMPT,
  BUILTIN_PATCH_DIFF_VERIFIER_PROMPT,
} from './prompts/builtin.js';
import { StreamInactivityError } from '@loci/engine';
import { createInMemoryLogger } from './logging/json-l-logger.js';
import { extractPatchedFiles, resolveScopeFiles, buildPatchContext } from './patch-diff/extractor.js';

// ---------------------------------------------------------------------------
// Module-level mocks — stub out side-effectful verify functions and the
// external provider so no network calls happen.
// ---------------------------------------------------------------------------

vi.mock('./executor-tools/index.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./executor-tools/index.js')>();
  return {
    ...orig,
    verifyRipgrep: vi.fn().mockResolvedValue(undefined),
    verifyGitState: vi.fn().mockResolvedValue(undefined),
  };
});

// Stub extractPatchedFiles and resolveScopeFiles so patch-diff tests don't
// need a real git repository. Existing tests omit patchDiff from config so the
// stubs are never called during non-patch-diff runs.
vi.mock('./patch-diff/extractor.js', () => ({
  extractPatchedFiles: vi.fn(),
  resolveScopeFiles: vi.fn(),
  buildPatchContext: vi.fn(),
  ANSWER_KEY_BASENAME_RE: /truth.*\.json$/i,
}));

// Override withRetry to use baseDelayMs: 0 so retry tests don't need fake timers.
vi.mock('./stream-errors.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./stream-errors.js')>();
  const { withRetry: origWithRetry } = orig;
  return {
    ...orig,
    withRetry: <T>(fn: () => Promise<T>, opts?: Parameters<typeof origWithRetry>[1]) =>
      origWithRetry(fn, { ...opts, baseDelayMs: 0 }),
  };
});

// Stub the AnthropicProvider in the engine package to return a controlled response.
vi.mock('@loci/engine', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@loci/engine')>();

  class FakeAnthropicProvider {
    async *streamCompletion() {
      // Single turn: no tools → loop returns no_progress immediately
      yield { type: 'textDelta' as const, delta: 'Recon complete.' };
      yield { type: 'usage' as const, usage: { inputTokens: 50, outputTokens: 20 } };
      yield { type: 'done' as const };
    }
  }

  return {
    ...orig,
    AnthropicProvider: FakeAnthropicProvider,
  };
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makePromptsDir(): string {
  const dir = join(tmpdir(), `loci-orch-test-${randomUUID()}`);
  for (const subdir of [
    'supervisor/shared',
    'executor/shared',
    'verifier/shared',
    'languages',
  ]) {
    mkdirSync(join(dir, subdir), { recursive: true });
  }
  const placeholder = '<!-- TODO: placeholder -->';
  const files = [
    'supervisor/shared/role.md',
    'supervisor/shared/tool-usage.md',
    'supervisor/shared/poc-rules.md',
    'supervisor/recon.md',
    'supervisor/patch-diff-recon.md',
    'supervisor/deep-analysis.md',
    'supervisor/chain-analysis.md',
    'executor/shared/role.md',
    'executor/shared/citation-rules.md',
    'executor/base.md',
    'verifier/shared/role.md',
    'verifier/shared/patch-diff-classification.md',
    'verifier/main.md',
    'verifier/chain-verification.md',
    'languages/typescript.md',
  ];
  for (const f of files) {
    writeFileSync(join(dir, f), placeholder, 'utf-8');
  }
  return dir;
}

// ---------------------------------------------------------------------------
// FakeStreamResult builders (for verifier-phase tests)
// ---------------------------------------------------------------------------

function makeEmitCall(hypotheses: unknown[]): FakeStreamResult {
  return {
    text: '',
    inputTokens: 100,
    toolCalls: [{
      id: 'call-emit',
      name: 'emit_hypothesis_list',
      input: { hypotheses, reconSummary: 'Recon complete.', unexplored: [] },
    }],
  };
}

function makeDeepNoOp(): FakeStreamResult {
  return { text: 'Analysis complete.', toolCalls: [], inputTokens: 100 };
}

function makeRejectResult(hypothesisId: string, inputTokens = 50): FakeStreamResult {
  return {
    text: '',
    inputTokens,
    toolCalls: [{
      id: `call-reject-${hypothesisId}`,
      name: 'reject_hypothesis',
      input: {
        hypothesis_id: hypothesisId,
        reason: 'No exploitable path found in the analyzed code. The input is sanitized before reaching the sink.',
      },
    }],
  };
}

function makeRecordResult(hypothesisId: string): FakeStreamResult {
  return {
    text: '',
    inputTokens: 50,
    toolCalls: [{
      id: `call-record-${hypothesisId}`,
      name: 'record_finding',
      input: {
        hypothesis_id: hypothesisId,
        attack_class: 'SQL Injection',
        severity: 'critical',
        description: 'Direct string concatenation in SQL query allows injection of arbitrary SQL code via user-controlled input passed to the database layer.',
        poc: {
          source: 'main.go',
          sink: 'db.Query()',
          payload: "' OR '1'='1",
          impact: 'Unauthorized data access and potential data exfiltration.',
        },
        citations: [{
          file: 'main.go',
          line: 42,
          excerpt: 'db.Query("SELECT * FROM users WHERE id=" + userId)',
          role: 'sink',
        }],
      },
    }],
  };
}

function makeEmitCandidatesCall(
  candidateIds: string[],
  findingIds: string[],
): FakeStreamResult {
  return {
    text: '',
    inputTokens: 200,
    outputTokens: 100,
    toolCalls: [{
      id: 'call-emit-candidates',
      name: 'emit_chain_candidates',
      input: {
        candidates: candidateIds.map((candidateId) => ({
          candidate_id: candidateId,
          component_finding_ids: findingIds,
          rationale: 'These two findings compose because the first finding establishes a precondition that enables the second finding to be exploited via the shared code path.',
          estimated_combined_severity: 'critical',
        })),
        analysis_summary: 'Chain analysis complete. Identified candidates from confirmed verifier findings based on precondition and data-flow relationships.',
      },
    }],
  };
}

function makeRejectChainResult(candidateId: string, inputTokens = 80): FakeStreamResult {
  return {
    text: '',
    inputTokens,
    outputTokens: 30,
    toolCalls: [{
      id: `call-reject-chain-${candidateId}`,
      name: 'reject_chain',
      input: {
        candidate_id: candidateId,
        incompatibility_type: 'components_independent',
        reason: 'The two findings address independent attack surfaces with no data flow or capability dependency between them under the confirmed evidence.',
      },
    }],
  };
}

function makeHypothesisInput(file: string): Record<string, unknown> {
  return {
    subsystem: 'auth',
    vulnClass: 'SQL injection',
    location: { file },
    whySuspicious: 'Direct string concatenation in SQL query.',
    evidencePointers: [{ reconTurn: 1, description: `Observed unsafe pattern in ${file}.` }],
    confidence: 'high',
    estimatedSeverity: 'critical',
  };
}

function makeConfig(repoPath: string): AuditConfig {
  return {
    target: { repo: repoPath, name: 'test-org/test-repo', commit: 'abc123' },
    scope: { allowed_roots: ['.'] },
    models: { supervisor: 'claude-test', executor: 'claude-test' },
    budget: {},
    phases: { recon: true, deep: true, chain: true },
    languages: ['typescript'],
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

let promptsDir: string;
let tmpRepoDir: string;

beforeEach(() => {
  promptsDir = makePromptsDir();
  tmpRepoDir = join(tmpdir(), `loci-repo-${randomUUID()}`);
  mkdirSync(tmpRepoDir, { recursive: true });
});

afterEach(() => {
  rmSync(promptsDir, { recursive: true, force: true });
  rmSync(tmpRepoDir, { recursive: true, force: true });
});

describe('runAudit orchestrator', () => {
  it('full flow with fake provider returns AuditRunResult without throwing', async () => {
    const config = makeConfig(tmpRepoDir);
    const result = await runAudit({ config, promptsDir, apiKey: 'fake-key' });

    expect(result.runId).toMatch(/^run-\d{4}-\d{2}-\d{2}-test-org-test-repo-\d{3}$/);
    expect(result.tokenSpend).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(result.findings)).toBe(true);
    expect(typeof result.treeDump).toBe('string');
    expect(result.treeDump.length).toBeGreaterThan(0);
  });

  it('verifyRipgrep failure surfaces before loop starts', async () => {
    const { verifyRipgrep } = await import('./executor-tools/index.js');
    vi.mocked(verifyRipgrep).mockRejectedValueOnce(new Error('rg not installed'));

    const config = makeConfig(tmpRepoDir);
    await expect(runAudit({ config, promptsDir, apiKey: 'fake-key' })).rejects.toThrow(
      'rg not installed',
    );
  });

  it('verifyGitState failure surfaces before loop starts', async () => {
    const { verifyGitState } = await import('./executor-tools/index.js');
    vi.mocked(verifyGitState).mockRejectedValueOnce(
      new Error('commit does not match audit config commit'),
    );

    const config = makeConfig(tmpRepoDir);
    await expect(runAudit({ config, promptsDir, apiKey: 'fake-key' })).rejects.toThrow(
      'commit does not match',
    );
  });

  it('loopResult is included in the return value with expected shape', async () => {
    const config = makeConfig(tmpRepoDir);
    const result = await runAudit({ config, promptsDir, apiKey: 'fake-key' });

    expect(result.loopResult).toBeDefined();
    expect(['phase_complete', 'budget_exhausted', 'no_progress', 'error']).toContain(
      result.loopResult.endReason,
    );
    expect(result.loopResult.turnCount).toBeGreaterThanOrEqual(1);
  });

  // ---------------------------------------------------------------------------
  // Verifier phase integration tests (provider injected via opts.provider)
  // ---------------------------------------------------------------------------

  describe('verifier phase', () => {
    it('verifies three hypotheses and produces one finding and two rejections', async () => {
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc main() {}', 'utf-8');
      const h = makeHypothesisInput('main.go');

      const provider = new FakeProvider([
        makeEmitCall([h, h, h]),
        makeDeepNoOp(),
        makeRejectResult('h_001'),
        makeRejectResult('h_002'),
        makeRecordResult('h_003'),
      ]);

      const result = await runAudit({ config: makeConfig(tmpRepoDir), promptsDir, apiKey: 'fake-key', provider });

      expect(result.status).toBe('findings_produced');
      expect(result.findings).toHaveLength(1);
      expect(result.verifierSessions).toHaveLength(3);
      expect(result.verifierSessions[0]!.verdict).toBe('rejection');
      expect(result.verifierSessions[1]!.verdict).toBe('rejection');
      expect(result.verifierSessions[2]!.verdict).toBe('finding');
    });

    it('returns clean_recon when hypothesis list is empty', async () => {
      const provider = new FakeProvider([
        makeEmitCall([]),
        makeDeepNoOp(),
      ]);

      const result = await runAudit({ config: makeConfig(tmpRepoDir), promptsDir, apiKey: 'fake-key', provider });

      expect(result.status).toBe('clean_recon');
      expect(result.verifierSessions).toHaveLength(0);
      expect(result.findings).toHaveLength(0);
      expect(result.hypothesisList!.hypotheses).toHaveLength(0);
    });

    it('returns errored when supervisor exits without emitting a hypothesis list', async () => {
      const provider = new FakeProvider([
        { text: 'I need more time to investigate.', toolCalls: [], inputTokens: 50 },
      ]);

      const result = await runAudit({ config: makeConfig(tmpRepoDir), promptsDir, apiKey: 'fake-key', provider });

      expect(result.status).toBe('errored');
      expect(result.hypothesisList).toBeUndefined();
      expect(result.verifierSessions).toHaveLength(0);
    });

    it('records prefetch_failed when hypothesis points to non-existent file', async () => {
      const h = makeHypothesisInput('nonexistent.go');

      const provider = new FakeProvider([
        makeEmitCall([h]),
        makeDeepNoOp(),
        // no verifier call: prefetch fails before the loop runs
      ]);

      const result = await runAudit({ config: makeConfig(tmpRepoDir), promptsDir, apiKey: 'fake-key', provider });

      expect(result.verifierSessions).toHaveLength(1);
      expect(result.verifierSessions[0]!.verdict).toBe('prefetch_failed');
      expect(result.verifierSessions[0]!.prefetchFailureReason).toBe('no_readable_files');
      expect(result.rejections).toHaveLength(1);
    });

    it('records no_call verdict and synthetic rejection when verifier returns no tool call', async () => {
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc main() {}', 'utf-8');
      const h = makeHypothesisInput('main.go');

      const provider = new FakeProvider([
        makeEmitCall([h]),
        makeDeepNoOp(),
        { text: 'I cannot determine from the context provided.', toolCalls: [], inputTokens: 50 },
      ]);

      const result = await runAudit({ config: makeConfig(tmpRepoDir), promptsDir, apiKey: 'fake-key', provider });

      expect(result.verifierSessions).toHaveLength(1);
      expect(result.verifierSessions[0]!.verdict).toBe('no_call');
      expect(result.verifierSessions[0]!.syntheticRejectionReason).toBeDefined();
      expect(result.rejections).toHaveLength(1);
      expect(result.status).toBe('clean_recon');
    });

    it('hard-stops remaining hypotheses when verifier spend exceeds 80% of budget', async () => {
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc main() {}', 'utf-8');
      const h = makeHypothesisInput('main.go');

      const provider = new FakeProvider([
        makeEmitCall([h, h]),
        makeDeepNoOp(),
        makeRejectResult('h_001', 8_000), // large spend → triggers hard stop before h_002
      ]);

      const config: AuditConfig = { ...makeConfig(tmpRepoDir), budget: { total_input_tokens: 10_000 } };
      const result = await runAudit({ config, promptsDir, apiKey: 'fake-key', provider });

      expect(result.status).toBe('budget_exhausted');
      expect(result.verifierSessions).toHaveLength(2);
      expect(result.verifierSessions[0]!.verdict).toBe('rejection');
      expect(result.verifierSessions[1]!.verdict).toBe('budget_hard_stop');
    });

    it('assigns the correct hypothesisId to each verifier session', async () => {
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc main() {}', 'utf-8');
      const h = makeHypothesisInput('main.go');

      const provider = new FakeProvider([
        makeEmitCall([h, h]),
        makeDeepNoOp(),
        makeRejectResult('h_001'),
        makeRejectResult('h_002'),
      ]);

      const result = await runAudit({ config: makeConfig(tmpRepoDir), promptsDir, apiKey: 'fake-key', provider });

      expect(result.verifierSessions).toHaveLength(2);
      expect(result.verifierSessions[0]!.hypothesisId).toBe('h_001');
      expect(result.verifierSessions[1]!.hypothesisId).toBe('h_002');
    });

    it('uses the verifier system prompt (not the supervisor prompt) for verifier calls', async () => {
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc main() {}', 'utf-8');
      const h = makeHypothesisInput('main.go');

      const provider = new FakeProvider([
        makeEmitCall([h]),
        makeDeepNoOp(),
        makeRejectResult('h_001'),
      ]);

      await runAudit({ config: makeConfig(tmpRepoDir), promptsDir, apiKey: 'fake-key', provider });

      // Verifier calls are identified by toolChoice: { type: 'any' }
      const verifierCalls = provider.callLog.filter((c) => c.toolChoice !== undefined);
      expect(verifierCalls).toHaveLength(1);
      // All prompt parts are placeholder — falls back to BUILTIN_VERIFIER_PROMPT
      expect(verifierCalls[0]!.systemPrompt).toBe(BUILTIN_VERIFIER_PROMPT);
    });

    it('use_canonical_verifier:true exits recon immediately and runs verifier sessions', async () => {
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc main() {}', 'utf-8');
      const h = makeHypothesisInput('main.go');

      // No makeDeepNoOp() — the loop exits after emit_hypothesis_list without
      // a deep-phase turn when use_canonical_verifier is true.
      const provider = new FakeProvider([
        makeEmitCall([h, h]),
        makeRejectResult('h_001'),
        makeRecordResult('h_002'),
      ]);

      const config: AuditConfig = {
        ...makeConfig(tmpRepoDir),
        phases: { recon: true, deep: true, chain: true, use_canonical_verifier: true },
      };
      const result = await runAudit({ config, promptsDir, apiKey: 'fake-key', provider });

      expect(result.loopResult.endReason).toBe('recon_complete_canonical');
      expect(result.verifierSessions).toHaveLength(2);
      expect(result.findings).toHaveLength(1);
      expect(result.status).toBe('findings_produced');
      // Only 1 provider call for the supervisor (no deep-phase turn)
      const supervisorCalls = provider.callLog.filter((c) => c.toolChoice === undefined);
      expect(supervisorCalls).toHaveLength(1);
    });

    it('budget-forced recon with failed emit returns errored status with actionable message', async () => {
      // Set up a very tight phase_recon budget so the termination guard fires after
      // the first supervisor turn. The forced emit turn returns no tool calls
      // (emergency termination), which produces an empty hypothesis list.
      // With use_canonical_verifier, the supervisor returns recon_budget_exhausted_no_hypotheses
      // and the orchestrator must surface status: 'errored'.
      const provider = new FakeProvider([
        // Turn 1 (recon): branch tool call to keep the loop alive — costs 60 tokens.
        {
          text: 'Exploring.',
          toolCalls: [{ id: 'br-forced', name: 'branch', input: { hypothesis: 'Checking HTTP headers for injection in auth module.' } }],
          inputTokens: 60,
        },
        // Forced emit turn: model ignores tool_choice and returns nothing.
        { text: 'Budget exhausted, no idea.', toolCalls: [], inputTokens: 0 },
        // No further responses needed — orchestrator returns errored before verifier phase.
      ]);

      const config: AuditConfig = {
        ...makeConfig(tmpRepoDir),
        // phase_recon_pct: 0.001 → phaseRecon = floor(50000 * 0.001) = 50 tokens.
        // terminationReserveTokens defaults to 8000 > 50, so the guard fires after
        // turn 1 spends 60 tokens (remaining = 50 - 60 = -10 < 8000).
        budget: { total_input_tokens: 50_000, phase_recon_pct: 0.001 },
        phases: { recon: true, deep: true, chain: true, use_canonical_verifier: true },
      };

      const result = await runAudit({ config, promptsDir, apiKey: 'fake-key', provider });

      expect(result.status).toBe('errored');
      expect(result.loopResult.endReason).toBe('recon_budget_exhausted_no_hypotheses');
      expect(result.loopResult.endMessage).toMatch(/increase total_input_tokens/i);
      expect(result.verifierSessions).toHaveLength(0);
      expect(result.findings).toHaveLength(0);
      // Provider was called exactly twice: turn 1 + forced emit turn.
      expect(provider.callLog).toHaveLength(2);
    });

    it('verifier exhausts all three attempts for h_002 — orchestrator continues, h_003 finding still lands', async () => {
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc main() {}', 'utf-8');
      const h = makeHypothesisInput('main.go');
      const stall = new StreamInactivityError('stream stalled: no event received in 90000ms');
      const logger = createInMemoryLogger();

      const provider = new FakeProvider([
        makeEmitCall([h, h, h]),
        makeDeepNoOp(),
        // h_001: normal rejection
        makeRejectResult('h_001'),
        // h_002: all three withRetry attempts throw (initial + 2 retries)
        { text: '', toolCalls: [], inputTokens: 0, throwSpecificError: stall },
        { text: '', toolCalls: [], inputTokens: 0, throwSpecificError: stall },
        { text: '', toolCalls: [], inputTokens: 0, throwSpecificError: stall },
        // h_003: normal finding
        makeRecordResult('h_003'),
      ]);

      // withRetry is mocked at module level (baseDelayMs: 0), so no fake timers needed.
      const result = await runAudit({
        config: makeConfig(tmpRepoDir),
        promptsDir,
        apiKey: 'fake-key',
        provider,
        logger,
      });

      // Audit completes without throwing.
      expect(result.status).toBe('findings_produced');
      expect(result.findings).toHaveLength(1);

      // Three verifier sessions recorded.
      expect(result.verifierSessions).toHaveLength(3);
      expect(result.verifierSessions[0]!.hypothesisId).toBe('h_001');
      expect(result.verifierSessions[0]!.verdict).toBe('rejection');

      expect(result.verifierSessions[1]!.hypothesisId).toBe('h_002');
      expect(result.verifierSessions[1]!.verdict).toBe('no_call');
      expect(result.verifierSessions[1]!.syntheticRejectionReason).toMatch(
        /verifier session errored after retry exhaustion/i,
      );

      expect(result.verifierSessions[2]!.hypothesisId).toBe('h_003');
      expect(result.verifierSessions[2]!.verdict).toBe('finding');

      // Rejection store: h_001 real rejection + h_002 synthetic.
      expect(result.rejections).toHaveLength(2);
      const syntheticRejection = result.rejections.find((r) => r.hypothesisId === 'h_002');
      expect(syntheticRejection).toBeDefined();
      expect(syntheticRejection!.reason).toMatch(/verifier session errored/i);

      // Two verifier_stream_retry events for h_002: one after attempt 1, one after attempt 2.
      const retryEvents = logger.events.filter((e) => e.type === 'verifier_stream_retry');
      expect(retryEvents).toHaveLength(2);
      expect(retryEvents[0]!.hypothesisId).toBe('h_002');
      expect(retryEvents[1]!.hypothesisId).toBe('h_002');
    });

    it('default callerDepth=1: verifier_run_complete carries callersSearched:true when hypothesis has symbol', async () => {
      // Write the primary file so prefetch succeeds.
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc queryUser() {}', 'utf-8');

      // Hypothesis WITH a symbol — triggers caller search under the new default depth-1.
      // No prefetch_caller_depth in config.budget → should default to 1 after the flip.
      const h: Record<string, unknown> = {
        ...makeHypothesisInput('main.go'),
        location: { file: 'main.go', symbol: 'queryUser' },
      };

      const logger = createInMemoryLogger();
      const provider = new FakeProvider([
        makeEmitCall([h]),
        makeDeepNoOp(),
        makeRejectResult('h_001'),
      ]);

      // makeConfig produces budget: {} — no prefetch_caller_depth → relies on the default.
      await runAudit({ config: makeConfig(tmpRepoDir), promptsDir, apiKey: 'fake-key', provider, logger });

      // gatherCallers scans tmpRepoDir (one file: main.go, which is the primary and thus
      // excluded from callers). Result: callersSearched=true, callersFound=0, not truncated.
      // The orchestrator forwards codeContext.callersSearched to VerifierLoopDeps, which
      // surfaces in the verifier_run_complete event.
      const completeEvent = logger.events.find((e) => e.type === 'verifier_run_complete');
      expect(completeEvent).toBeDefined();
      expect(completeEvent?.callersSearched).toBe(true);
      expect(completeEvent?.callersTruncated).toBe(false);
    });

    it('passes tool_choice: { type: "any" } for every verifier call', async () => {
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc main() {}', 'utf-8');
      const h = makeHypothesisInput('main.go');

      const provider = new FakeProvider([
        makeEmitCall([h, h]),
        makeDeepNoOp(),
        makeRejectResult('h_001'),
        makeRejectResult('h_002'),
      ]);

      await runAudit({ config: makeConfig(tmpRepoDir), promptsDir, apiKey: 'fake-key', provider });

      const verifierCalls = provider.callLog.filter((c) => c.toolChoice !== undefined);
      expect(verifierCalls).toHaveLength(2);
      for (const call of verifierCalls) {
        expect(call.toolChoice).toEqual({ type: 'any' });
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Chain phase integration tests
  // ---------------------------------------------------------------------------

  describe('chain phase', () => {
    it('skipped when config.phases.chain is false — no emit_chain_candidates call', async () => {
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc main() {}', 'utf-8');
      const h = makeHypothesisInput('main.go');

      const provider = new FakeProvider([
        makeEmitCall([h, h]),
        makeDeepNoOp(),
        makeRecordResult('h_001'),
        makeRecordResult('h_002'),
        // No chain supervisor call should follow
      ]);

      const config: AuditConfig = {
        ...makeConfig(tmpRepoDir),
        phases: { recon: true, deep: true, chain: false },
      };
      const result = await runAudit({ config, promptsDir, apiKey: 'fake-key', provider });

      expect(result.chainSessions).toHaveLength(0);
      const chainSupervisorCalls = provider.callLog.filter(
        (c) => (c.toolChoice as { name?: string } | undefined)?.name === 'emit_chain_candidates',
      );
      expect(chainSupervisorCalls).toHaveLength(0);
      // All provider responses consumed (2 findings produced)
      expect(result.findings).toHaveLength(2);
    });

    it('skipped when fewer than 2 verifier findings — gate not met', async () => {
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc main() {}', 'utf-8');
      const h = makeHypothesisInput('main.go');

      const provider = new FakeProvider([
        makeEmitCall([h]),
        makeDeepNoOp(),
        makeRecordResult('h_001'), // only 1 finding
      ]);

      const result = await runAudit({ config: makeConfig(tmpRepoDir), promptsDir, apiKey: 'fake-key', provider });

      expect(result.chainSessions).toHaveLength(0);
      const chainSupervisorCalls = provider.callLog.filter(
        (c) => (c.toolChoice as { name?: string } | undefined)?.name === 'emit_chain_candidates',
      );
      expect(chainSupervisorCalls).toHaveLength(0);
    });

    it('supervisor called with forced tool_choice when gate met; empty candidates → 0 sessions', async () => {
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc main() {}', 'utf-8');
      const h = makeHypothesisInput('main.go');

      const provider = new FakeProvider([
        makeEmitCall([h, h]),
        makeDeepNoOp(),
        makeRecordResult('h_001'),
        makeRecordResult('h_002'),
        makeEmitCandidatesCall([], []), // supervisor returns no candidates
      ]);

      const result = await runAudit({ config: makeConfig(tmpRepoDir), promptsDir, apiKey: 'fake-key', provider });

      expect(result.findings).toHaveLength(2); // no chain findings added
      expect(result.chainSessions).toHaveLength(0);
      const chainSupervisorCalls = provider.callLog.filter(
        (c) => (c.toolChoice as { type: string; name?: string } | undefined)?.name === 'emit_chain_candidates',
      );
      expect(chainSupervisorCalls).toHaveLength(1);
      expect(chainSupervisorCalls[0]!.toolChoice).toEqual({ type: 'tool', name: 'emit_chain_candidates' });
    });

    it('1 candidate from supervisor; chain verifier rejects it → reject_chain session recorded', async () => {
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc main() {}', 'utf-8');
      const h = makeHypothesisInput('main.go');

      const provider = new FakeProvider([
        makeEmitCall([h, h]),
        makeDeepNoOp(),
        makeRecordResult('h_001'),
        makeRecordResult('h_002'),
        makeEmitCandidatesCall(['cc_001'], ['fake-id-1', 'fake-id-2']),
        makeRejectChainResult('cc_001'),
      ]);

      const result = await runAudit({ config: makeConfig(tmpRepoDir), promptsDir, apiKey: 'fake-key', provider });

      expect(result.chainSessions).toHaveLength(1);
      expect(result.chainSessions[0]!.candidateId).toBe('cc_001');
      expect(result.chainSessions[0]!.verdict).toBe('reject_chain');
      expect(result.findings).toHaveLength(2); // no chain finding added
    });

    it('supervisor error → chainSessions empty, audit still completes with findings', async () => {
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc main() {}', 'utf-8');
      const h = makeHypothesisInput('main.go');

      const provider = new FakeProvider([
        makeEmitCall([h, h]),
        makeDeepNoOp(),
        makeRecordResult('h_001'),
        makeRecordResult('h_002'),
        { text: '', toolCalls: [], inputTokens: 0, outputTokens: 0, throwError: 'Chain supervisor unavailable' },
      ]);

      const result = await runAudit({ config: makeConfig(tmpRepoDir), promptsDir, apiKey: 'fake-key', provider });

      expect(result.status).toBe('findings_produced');
      expect(result.findings).toHaveLength(2);
      expect(result.chainSessions).toHaveLength(0);
    });

    it('budget soft stop skips remaining candidates when chain input spend exceeds threshold', async () => {
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc main() {}', 'utf-8');
      const h = makeHypothesisInput('main.go');

      const provider = new FakeProvider([
        makeEmitCall([h, h]),
        makeDeepNoOp(),
        makeRecordResult('h_001'),
        makeRecordResult('h_002'),
        // Supervisor emits 2 candidates; supervisor inputTokens = 200 (from helper)
        makeEmitCandidatesCall(['cc_001', 'cc_002'], ['fake-id-1', 'fake-id-2']),
        // First chain verifier: 450 tokens → chainInputSpent = 200 + 450 = 650 > 0.8 * 500
        makeRejectChainResult('cc_001', 450),
        // cc_002 should be soft-stopped before this call is reached
      ]);

      // chainBudget = floor(10_000 * 0.05) = 500; soft-stop threshold = 400
      const config: AuditConfig = {
        ...makeConfig(tmpRepoDir),
        budget: { total_input_tokens: 10_000, phase_chain_pct: 0.05 },
      };
      const result = await runAudit({ config, promptsDir, apiKey: 'fake-key', provider });

      expect(result.chainSessions).toHaveLength(2);
      expect(result.chainSessions[0]!.candidateId).toBe('cc_001');
      expect(result.chainSessions[0]!.verdict).toBe('reject_chain');
      expect(result.chainSessions[1]!.candidateId).toBe('cc_002');
      expect(result.chainSessions[1]!.verdict).toBe('budget_soft_stop');
      expect(result.chainSessions[1]!.syntheticSkipReason).toMatch(/budget soft stop/i);
    });
  });

  // ---------------------------------------------------------------------------
  // Patch-diff scope resolution tests
  // ---------------------------------------------------------------------------

  describe('patch-diff scope resolution', () => {
    beforeEach(() => {
      vi.mocked(extractPatchedFiles).mockReset();
      vi.mocked(resolveScopeFiles).mockReset();
    });

    it('does not call extractPatchedFiles when config has no patchDiff', async () => {
      const config = makeConfig(tmpRepoDir);
      // config has no patchDiff field
      await runAudit({ config, promptsDir, apiKey: 'fake-key' });
      expect(extractPatchedFiles).not.toHaveBeenCalled();
      expect(resolveScopeFiles).not.toHaveBeenCalled();
    });

    it('calls extractPatchedFiles with patch_commit and target.repo when patchDiff is set', async () => {
      vi.mocked(extractPatchedFiles).mockResolvedValue({
        files: ['src/runtime/internal/route-rules.ts'],
        linesChanged: 4,
        diffText: '+guard',
        patchCommit: 'bc1dd9dcd76ec08cbc029024edb2622d256da1dc',
      });
      vi.mocked(resolveScopeFiles).mockResolvedValue({ candidates: [], callersAdded: 0, parallelImplsAdded: 0 });

      const config: AuditConfig = {
        ...makeConfig(tmpRepoDir),
        patchDiff: { patch_commit: 'bc1dd9dcd76ec08cbc029024edb2622d256da1dc' },
      };
      await runAudit({ config, promptsDir, apiKey: 'fake-key' });

      expect(extractPatchedFiles).toHaveBeenCalledWith(
        'bc1dd9dcd76ec08cbc029024edb2622d256da1dc',
        tmpRepoDir,
      );
    });

    it('scope patched_plus_callers (default): allowed_roots = patchedFiles + callers', async () => {
      vi.mocked(extractPatchedFiles).mockResolvedValue({
        files: ['src/runtime/internal/route-rules.ts'],
        linesChanged: 4,
        diffText: '+guard',
        patchCommit: 'bc1dd9dc',
      });
      vi.mocked(resolveScopeFiles).mockResolvedValue({
        candidates: ['src/config/resolvers/route-rules.ts'],
        callersAdded: 1,
        parallelImplsAdded: 0,
      });

      const logger = createInMemoryLogger();
      const config: AuditConfig = {
        ...makeConfig(tmpRepoDir),
        // scope absent → defaults to patched_plus_callers
        patchDiff: { patch_commit: 'bc1dd9dc' },
      };
      await runAudit({ config, promptsDir, apiKey: 'fake-key', logger });

      // The patch_diff_scope_resolved event should carry both files
      const scopeEvent = logger.events.find((e) => e.type === 'patch_diff_scope_resolved');
      expect(scopeEvent).toBeDefined();
      expect(scopeEvent?.resolvedRoots).toContain('src/runtime/internal/route-rules.ts');
      expect(scopeEvent?.resolvedRoots).toContain('src/config/resolvers/route-rules.ts');
      expect(scopeEvent?.scope).toBe('patched_plus_callers');
    });

    it('telemetry event includes callersAdded and parallelImplsAdded from resolveScopeFiles', async () => {
      vi.mocked(extractPatchedFiles).mockResolvedValue({
        files: ['lib/fs.js'],
        linesChanged: 10,
        diffText: '+guard',
        patchCommit: 'abc123',
      });
      vi.mocked(resolveScopeFiles).mockResolvedValue({
        candidates: ['lib/internal/fs/promises.js', 'test/fixtures/fs-write.js'],
        callersAdded: 1,
        parallelImplsAdded: 1,
      });

      const logger = createInMemoryLogger();
      const config: AuditConfig = {
        ...makeConfig(tmpRepoDir),
        patchDiff: { patch_commit: 'abc123' },
      };
      await runAudit({ config, promptsDir, apiKey: 'fake-key', logger });

      const scopeEvent = logger.events.find((e) => e.type === 'patch_diff_scope_resolved');
      expect(scopeEvent?.callersAdded).toBe(1);
      expect(scopeEvent?.parallelImplsAdded).toBe(1);
    });

    it('answer-key files are excluded from resolvedRoots even if resolveScopeFiles returns them', async () => {
      vi.mocked(extractPatchedFiles).mockResolvedValue({
        files: ['lib/fs.js'],
        linesChanged: 10,
        diffText: '+guard',
        patchCommit: 'abc123',
      });
      // Simulate resolveScopeFiles returning truth.json (shouldn't happen in practice,
      // but the orchestrator guard must catch it regardless).
      vi.mocked(resolveScopeFiles).mockResolvedValue({
        candidates: ['truth.json', 'lib/internal/fs/promises.js'],
        callersAdded: 1,
        parallelImplsAdded: 1,
      });

      const logger = createInMemoryLogger();
      const config: AuditConfig = {
        ...makeConfig(tmpRepoDir),
        patchDiff: { patch_commit: 'abc123' },
      };
      await runAudit({ config, promptsDir, apiKey: 'fake-key', logger });

      const scopeEvent = logger.events.find((e) => e.type === 'patch_diff_scope_resolved');
      expect(scopeEvent?.resolvedRoots).not.toContain('truth.json');
      expect(scopeEvent?.resolvedRoots).toContain('lib/internal/fs/promises.js');
    });

    it('scope patched_only: allowed_roots = patchedFiles only; resolveScopeFiles not called', async () => {
      vi.mocked(extractPatchedFiles).mockResolvedValue({
        files: ['src/runtime/internal/route-rules.ts'],
        linesChanged: 4,
        diffText: '+guard',
        patchCommit: 'bc1dd9dc',
      });

      const logger = createInMemoryLogger();
      const config: AuditConfig = {
        ...makeConfig(tmpRepoDir),
        patchDiff: { patch_commit: 'bc1dd9dc', scope: 'patched_only' },
      };
      await runAudit({ config, promptsDir, apiKey: 'fake-key', logger });

      expect(resolveScopeFiles).not.toHaveBeenCalled();

      const scopeEvent = logger.events.find((e) => e.type === 'patch_diff_scope_resolved');
      expect(scopeEvent?.resolvedRoots).toEqual(['src/runtime/internal/route-rules.ts']);
      expect(scopeEvent?.scope).toBe('patched_only');
    });

    it('extra_roots appended after callers in patched_plus_callers scope', async () => {
      vi.mocked(extractPatchedFiles).mockResolvedValue({
        files: ['lib/fs.js'],
        linesChanged: 15,
        diffText: '+guard',
        patchCommit: '93574335ff',
      });
      vi.mocked(resolveScopeFiles).mockResolvedValue({
        candidates: ['benchmark/_cli.js'],
        callersAdded: 1,
        parallelImplsAdded: 0,
      });

      const logger = createInMemoryLogger();
      const config: AuditConfig = {
        ...makeConfig(tmpRepoDir),
        patchDiff: {
          patch_commit: '93574335ff',
          extra_roots: ['lib/internal/fs/promises.js'],
        },
      };
      await runAudit({ config, promptsDir, apiKey: 'fake-key', logger });

      const scopeEvent = logger.events.find((e) => e.type === 'patch_diff_scope_resolved');
      expect(scopeEvent?.resolvedRoots).toContain('lib/fs.js');
      expect(scopeEvent?.resolvedRoots).toContain('benchmark/_cli.js');
      expect(scopeEvent?.resolvedRoots).toContain('lib/internal/fs/promises.js');
      expect(scopeEvent?.extraRootsAdded).toBe(1);
    });

    it('extra_roots appended in patched_only scope; resolveScopeFiles not called', async () => {
      vi.mocked(extractPatchedFiles).mockResolvedValue({
        files: ['lib/fs.js'],
        linesChanged: 15,
        diffText: '+guard',
        patchCommit: '93574335ff',
      });

      const logger = createInMemoryLogger();
      const config: AuditConfig = {
        ...makeConfig(tmpRepoDir),
        patchDiff: {
          patch_commit: '93574335ff',
          scope: 'patched_only',
          extra_roots: ['lib/internal/fs/promises.js'],
        },
      };
      await runAudit({ config, promptsDir, apiKey: 'fake-key', logger });

      expect(resolveScopeFiles).not.toHaveBeenCalled();

      const scopeEvent = logger.events.find((e) => e.type === 'patch_diff_scope_resolved');
      expect(scopeEvent?.resolvedRoots).toEqual(['lib/fs.js', 'lib/internal/fs/promises.js']);
      expect(scopeEvent?.extraRootsAdded).toBe(1);
    });

    it('does not mutate the original config object (shallow copy)', async () => {
      vi.mocked(extractPatchedFiles).mockResolvedValue({
        files: ['src/runtime/internal/route-rules.ts'],
        linesChanged: 4,
        diffText: '+guard',
        patchCommit: 'bc1dd9dc',
      });
      vi.mocked(resolveScopeFiles).mockResolvedValue({
        candidates: ['src/config/resolvers/route-rules.ts'],
        callersAdded: 1,
        parallelImplsAdded: 0,
      });

      const config: AuditConfig = {
        ...makeConfig(tmpRepoDir),
        scope: { allowed_roots: ['original-root'] },
        patchDiff: { patch_commit: 'bc1dd9dc' },
      };
      const originalRoots = config.scope.allowed_roots;

      await runAudit({ config, promptsDir, apiKey: 'fake-key' });

      // Original config.scope.allowed_roots must remain unchanged
      expect(config.scope.allowed_roots).toBe(originalRoots);
      expect(config.scope.allowed_roots).toEqual(['original-root']);
    });

    it('extractPatchedFiles failure propagates and rejects the audit', async () => {
      vi.mocked(extractPatchedFiles).mockRejectedValue(
        new Error('fatal: bad object bc1dd9dc'),
      );

      const config: AuditConfig = {
        ...makeConfig(tmpRepoDir),
        patchDiff: { patch_commit: 'bc1dd9dc' },
      };
      await expect(
        runAudit({ config, promptsDir, apiKey: 'fake-key' }),
      ).rejects.toThrow('fatal: bad object bc1dd9dc');
    });
  });

  // ---------------------------------------------------------------------------
  // Patch-diff prompt and context injection tests
  // ---------------------------------------------------------------------------

  describe('patch-diff prompt and context injection', () => {
    beforeEach(() => {
      vi.mocked(extractPatchedFiles).mockReset();
      vi.mocked(resolveScopeFiles).mockReset();
      vi.mocked(buildPatchContext).mockReset();
    });

    it('recon initial message includes ## Security Patch Context header when patchDiff is set', async () => {
      vi.mocked(extractPatchedFiles).mockResolvedValue({
        files: ['src/runtime/internal/route-rules.ts'],
        linesChanged: 4,
        diffText: '+guard',
        patchCommit: 'bc1dd9dc',
      });
      vi.mocked(resolveScopeFiles).mockResolvedValue({ candidates: [], callersAdded: 0, parallelImplsAdded: 0 });
      vi.mocked(buildPatchContext).mockReturnValue('+guard line\n-old line');

      const provider = new FakeProvider([makeEmitCall([]), makeDeepNoOp()]);
      const config: AuditConfig = {
        ...makeConfig(tmpRepoDir),
        patchDiff: { patch_commit: 'bc1dd9dc' },
      };

      await runAudit({ config, promptsDir, apiKey: 'fake-key', provider });

      const firstMessages = JSON.stringify(provider.callLog[0]!.messages);
      expect(firstMessages).toContain('## Security Patch Context');
      expect(firstMessages).toContain('+guard line');
    });

    it('recon supervisor system prompt is BUILTIN_SUPERVISOR_PATCH_DIFF_RECON_PROMPT when patchDiff is set', async () => {
      vi.mocked(extractPatchedFiles).mockResolvedValue({
        files: ['src/runtime/internal/route-rules.ts'],
        linesChanged: 4,
        diffText: '+guard',
        patchCommit: 'bc1dd9dc',
      });
      vi.mocked(resolveScopeFiles).mockResolvedValue({ candidates: [], callersAdded: 0, parallelImplsAdded: 0 });
      vi.mocked(buildPatchContext).mockReturnValue('+guard line\n-old line');

      const provider = new FakeProvider([makeEmitCall([]), makeDeepNoOp()]);
      const config: AuditConfig = {
        ...makeConfig(tmpRepoDir),
        patchDiff: { patch_commit: 'bc1dd9dc' },
      };

      await runAudit({ config, promptsDir, apiKey: 'fake-key', provider });

      // All on-disk prompt parts are placeholder → falls back to builtin.
      // With patchDiff:true the builtin must be the patch-diff variant.
      expect(provider.callLog[0]!.systemPrompt).toBe(BUILTIN_SUPERVISOR_PATCH_DIFF_RECON_PROMPT);
    });

    it('initial message is unmodified when patchDiff is absent', async () => {
      const provider = new FakeProvider([makeEmitCall([]), makeDeepNoOp()]);

      await runAudit({ config: makeConfig(tmpRepoDir), promptsDir, apiKey: 'fake-key', provider });

      const firstMessages = JSON.stringify(provider.callLog[0]!.messages);
      expect(firstMessages).not.toContain('## Security Patch Context');
    });

    it('recon supervisor system prompt is BUILTIN_SUPERVISOR_RECON_PROMPT when patchDiff is absent', async () => {
      const provider = new FakeProvider([makeEmitCall([]), makeDeepNoOp()]);

      await runAudit({ config: makeConfig(tmpRepoDir), promptsDir, apiKey: 'fake-key', provider });

      expect(provider.callLog[0]!.systemPrompt).toBe(BUILTIN_SUPERVISOR_RECON_PROMPT);
    });

    it('extractPatchedFiles is called exactly once — shared between scope resolution and context injection', async () => {
      vi.mocked(extractPatchedFiles).mockResolvedValue({
        files: ['src/runtime/internal/route-rules.ts'],
        linesChanged: 4,
        diffText: '+guard',
        patchCommit: 'bc1dd9dc',
      });
      vi.mocked(resolveScopeFiles).mockResolvedValue({ candidates: [], callersAdded: 0, parallelImplsAdded: 0 });
      vi.mocked(buildPatchContext).mockReturnValue('+guard line');

      const config: AuditConfig = {
        ...makeConfig(tmpRepoDir),
        patchDiff: { patch_commit: 'bc1dd9dc' },
      };

      await runAudit({ config, promptsDir, apiKey: 'fake-key' });

      expect(extractPatchedFiles).toHaveBeenCalledTimes(1);
    });
  });

  // ---------------------------------------------------------------------------
  // Patch-diff verifier context injection tests
  // ---------------------------------------------------------------------------

  describe('patch-diff verifier context injection', () => {
    beforeEach(() => {
      vi.mocked(extractPatchedFiles).mockReset();
      vi.mocked(resolveScopeFiles).mockReset();
      vi.mocked(buildPatchContext).mockReset();
    });

    it('verifier user message includes ## Security Patch Context when patchDiff is set', async () => {
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc main() {}', 'utf-8');
      const h = makeHypothesisInput('main.go');

      vi.mocked(extractPatchedFiles).mockResolvedValue({
        files: ['main.go'],
        linesChanged: 4,
        diffText: '+guard',
        patchCommit: 'bc1dd9dc',
      });
      vi.mocked(resolveScopeFiles).mockResolvedValue({ candidates: [], callersAdded: 0, parallelImplsAdded: 0 });
      vi.mocked(buildPatchContext).mockReturnValue('+guard line\n-old line');

      const provider = new FakeProvider([
        makeEmitCall([h]),
        makeDeepNoOp(),
        makeRejectResult('h_001'),
      ]);
      const config: AuditConfig = {
        ...makeConfig(tmpRepoDir),
        patchDiff: { patch_commit: 'bc1dd9dc' },
      };

      await runAudit({ config, promptsDir, apiKey: 'fake-key', provider });

      // Verifier calls have toolChoice: { type: 'any' }
      const verifierCalls = provider.callLog.filter((c) => c.toolChoice !== undefined);
      expect(verifierCalls).toHaveLength(1);
      const messages = JSON.stringify(verifierCalls[0]!.messages);
      expect(messages).toContain('## Security Patch Context');
      expect(messages).toContain('+guard line');
    });

    it('verifier system prompt is BUILTIN_PATCH_DIFF_VERIFIER_PROMPT when patchDiff is set', async () => {
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc main() {}', 'utf-8');
      const h = makeHypothesisInput('main.go');

      vi.mocked(extractPatchedFiles).mockResolvedValue({
        files: ['main.go'],
        linesChanged: 4,
        diffText: '+guard',
        patchCommit: 'bc1dd9dc',
      });
      vi.mocked(resolveScopeFiles).mockResolvedValue({ candidates: [], callersAdded: 0, parallelImplsAdded: 0 });
      vi.mocked(buildPatchContext).mockReturnValue('+guard line');

      const provider = new FakeProvider([
        makeEmitCall([h]),
        makeDeepNoOp(),
        makeRejectResult('h_001'),
      ]);
      const config: AuditConfig = {
        ...makeConfig(tmpRepoDir),
        patchDiff: { patch_commit: 'bc1dd9dc' },
      };

      await runAudit({ config, promptsDir, apiKey: 'fake-key', provider });

      // All on-disk prompt parts are placeholder → falls back to builtin.
      // With patchDiff:true the builtin must be the patch-diff verifier variant.
      const verifierCalls = provider.callLog.filter((c) => c.toolChoice !== undefined);
      expect(verifierCalls[0]!.systemPrompt).toBe(BUILTIN_PATCH_DIFF_VERIFIER_PROMPT);
    });

    it('verifier user message is unmodified when patchDiff is absent', async () => {
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc main() {}', 'utf-8');
      const h = makeHypothesisInput('main.go');

      const provider = new FakeProvider([
        makeEmitCall([h]),
        makeDeepNoOp(),
        makeRejectResult('h_001'),
      ]);

      await runAudit({ config: makeConfig(tmpRepoDir), promptsDir, apiKey: 'fake-key', provider });

      const verifierCalls = provider.callLog.filter((c) => c.toolChoice !== undefined);
      expect(verifierCalls).toHaveLength(1);
      const messages = JSON.stringify(verifierCalls[0]!.messages);
      expect(messages).not.toContain('## Security Patch Context');
    });

    it('verifier system prompt is BUILTIN_VERIFIER_PROMPT when patchDiff is absent', async () => {
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc main() {}', 'utf-8');
      const h = makeHypothesisInput('main.go');

      const provider = new FakeProvider([
        makeEmitCall([h]),
        makeDeepNoOp(),
        makeRejectResult('h_001'),
      ]);

      await runAudit({ config: makeConfig(tmpRepoDir), promptsDir, apiKey: 'fake-key', provider });

      const verifierCalls = provider.callLog.filter((c) => c.toolChoice !== undefined);
      expect(verifierCalls[0]!.systemPrompt).toBe(BUILTIN_VERIFIER_PROMPT);
    });

    it('bypass_variant_type on record_finding input is persisted to findings tracker', async () => {
      writeFileSync(join(tmpRepoDir, 'main.go'), 'package main\n\nfunc main() {}', 'utf-8');
      const h = makeHypothesisInput('main.go');

      vi.mocked(extractPatchedFiles).mockResolvedValue({
        files: ['main.go'],
        linesChanged: 4,
        diffText: '+guard',
        patchCommit: 'bc1dd9dc',
      });
      vi.mocked(resolveScopeFiles).mockResolvedValue({ candidates: [], callersAdded: 0, parallelImplsAdded: 0 });
      vi.mocked(buildPatchContext).mockReturnValue('+guard line');

      // Verifier records a finding with bypass_variant_type: 'bypass'
      const bypassFinding: FakeStreamResult = {
        text: '',
        inputTokens: 50,
        toolCalls: [{
          id: 'call-record-bypass',
          name: 'record_finding',
          input: {
            hypothesis_id: 'h_001',
            attack_class: 'path-traversal',
            severity: 'high',
            description:
              'The route-rules handler does not apply the isPathInScope guard when the path ' +
              'contains a percent-encoded slash, allowing open redirect via encoded separator.',
            poc: {
              source: 'event.url.pathname',
              sink: 'proxyRequest(targetPath)',
              payload: '/%2Fevil.com',
              impact: 'Open redirect to arbitrary external host via percent-encoded path separator.',
            },
            citations: [
              { file: 'main.go', line: 1, excerpt: 'func main() {}', role: 'sink' },
            ],
            bypass_variant_type: 'bypass',
          },
        }],
      };

      const provider = new FakeProvider([
        makeEmitCall([h]),
        makeDeepNoOp(),
        bypassFinding,
      ]);
      const config: AuditConfig = {
        ...makeConfig(tmpRepoDir),
        patchDiff: { patch_commit: 'bc1dd9dc' },
      };

      const result = await runAudit({ config, promptsDir, apiKey: 'fake-key', provider });

      expect(result.findings).toHaveLength(1);
      expect(result.findings[0]!.bypass_variant_type).toBe('bypass');
    });
  });
});
