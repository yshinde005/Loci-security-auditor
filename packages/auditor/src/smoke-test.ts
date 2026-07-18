/**
 * Smoke test: runs Loci Auditor against a planted-bug fixture.
 *
 * Usage:
 *   ANTHROPIC_API_KEY=sk-... pnpm --filter @loci/auditor smoke-test
 *   ANTHROPIC_API_KEY=sk-... pnpm --filter @loci/auditor smoke-test --fixture=planted-bugs-multifile
 *
 * The script shows an estimated cost and requires typing "yes" to proceed.
 * It does NOT run automatically in CI.
 */
// import 'dotenv/config';
import { execSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { join, dirname, resolve, basename } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { config } from 'dotenv';

import { runAudit } from './orchestrator.js';
import type { AuditConfig } from './config.js';
import type { VerifierSessionRecord } from './orchestrator.js';
import { matchCveAgainstFindings } from './smoke/cve-matcher.js';
import type { FindingForMatch } from './smoke/cve-matcher.js';

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const __dirname = dirname(fileURLToPath(import.meta.url));

const DOTENV_PATH = resolve(__dirname, '..', '..', '..', '.env');
const result = config({ path: DOTENV_PATH });
if (result.error) {
  console.warn(`⚠️  Dotenv could not find file at: ${DOTENV_PATH}`);
}

const REPO_ROOT = resolve(__dirname, '..', '..', '..');

// ---------------------------------------------------------------------------
// CLI flags
// ---------------------------------------------------------------------------

const fixtureFlag =
  process.argv.find((a) => a.startsWith('--fixture='))?.split('=')[1] ??
  'planted-bugs-go';

// patch-diff fixtures may reuse a different repo directory than their fixture name
const FIXTURE_PATH =
  fixtureFlag === 'nitro-patch-diff'
    ? join(REPO_ROOT, 'test-repos', 'nitro')
    : fixtureFlag === 'nodejs-oq8-v1' || fixtureFlag === 'nodejs-oq8-v2'
    ? join(REPO_ROOT, 'test-repos', 'node-oq8')
    : fixtureFlag === 'nodejs-b-run'
    ? join(REPO_ROOT, 'test-repos', 'node-b-run')
    : fixtureFlag === 'jwt-go-patch-diff'
    ? join(REPO_ROOT, 'test-repos', 'jwt-go-v3.2.0')
    : join(REPO_ROOT, 'test-repos', fixtureFlag);
const TRUTH_PATH = join(REPO_ROOT, 'ground-truth', `${basename(FIXTURE_PATH)}.json`);
const PROMPTS_DIR = join(__dirname, '..', 'prompts');

// ---------------------------------------------------------------------------
// Truth file types
// ---------------------------------------------------------------------------

interface TruthBug {
  id: string;
  cwe: string;
  attack_class_keywords: string[];
  file: string;
  line_approx: number;
  description: string;
  severity_expected: string;
  multi_file: boolean;
  source_files: string[];
}

interface TruthDecoy {
  id: string;
  file: string;
  description: string;
  shouldNotMatch_keywords: string[];
}

interface TruthFile {
  fixture: string;
  type?: 'synthetic';
  totalPlantedBugs: number;
  totalDecoys: number;
  bugs: TruthBug[];
  decoys: TruthDecoy[];
}

interface TruthCve {
  id: string;
  cwe: string;
  attack_class: string;
  severity: string;
  file_hint: string;
  function_hint: string;
  description: string;
}

interface RealOssTruthFile {
  fixture: string;
  type: 'real-oss';
  commit: string;
  source_url: string;
  known_cves: TruthCve[];
  notes: string;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function getFixtureCommit(): string {
  try {
    return execSync('git rev-parse HEAD', { cwd: FIXTURE_PATH }).toString().trim();
  } catch {
    throw new Error(`Cannot read git HEAD in ${FIXTURE_PATH}. Is the fixture initialised?`);
  }
}

// Budget for a quick smoke test — enough to find planted bugs.
// total_input_tokens counts supervisor + executor input combined.
const SMOKE_BUDGET_BASE = {
  phase_recon_pct: 0.25,
  phase_deep_pct: 0.60,
  phase_chain_pct: 0.15,
  per_node_executor_calls: 8,
  per_finding_verifications: 2,
} as const;

// next-js-server-lib and undici get 2× the default — larger codebases than jwt-go.
// prefetch_caller_depth: 1 enables caller context for verifier sessions on these
// two targets (expanded prefetch, Checkpoint 5 validation).
const SMOKE_BUDGET =
  fixtureFlag === 'next-js-server-lib' || fixtureFlag === 'undici'
    ? { ...SMOKE_BUDGET_BASE, total_input_tokens: 800_000, prefetch_caller_depth: 1 }
    : fixtureFlag === 'nitro' || fixtureFlag === 'nitro-patch-diff'
    ? { ...SMOKE_BUDGET_BASE, total_input_tokens: 400_000, prefetch_caller_depth: 1 }
    : fixtureFlag === 'nodejs-oq8-v1' || fixtureFlag === 'nodejs-oq8-v2'
    ? { ...SMOKE_BUDGET_BASE, total_input_tokens: 500_000, prefetch_caller_depth: 1 }
    : fixtureFlag === 'nodejs-b-run'
    ? { ...SMOKE_BUDGET_BASE, total_input_tokens: 500_000, prefetch_caller_depth: 1 }
    : fixtureFlag === 'jwt-go-patch-diff'
    ? { ...SMOKE_BUDGET_BASE, total_input_tokens: 500_000, prefetch_caller_depth: 1 }
    : { ...SMOKE_BUDGET_BASE, total_input_tokens: 400_000 };

// ---------------------------------------------------------------------------
// Cost estimate
// ---------------------------------------------------------------------------

function estimateCost(budgetTotalInput: number): { breakdown: string; total: number } {
  const supIn = budgetTotalInput * 0.67;
  const execIn = budgetTotalInput * 0.33;
  const execOut = execIn * 0.05;

  const supCost = (supIn / 1e6) * 3.0;
  const execInCost = (execIn / 1e6) * 1.0;
  const execOutCost = (execOut / 1e6) * 5.0;
  const total = supCost + execInCost + execOutCost;

  const breakdown = [
    `Sonnet supervisor: ~${Math.round(supIn).toLocaleString()} in = $${supCost.toFixed(2)}`,
    `Haiku executor:    ~${Math.round(execIn).toLocaleString()} in + ~${Math.round(execOut).toLocaleString()} out = $${(execInCost + execOutCost).toFixed(2)}`,
  ].join('\n  ');

  return { breakdown, total };
}

function formatActualCost(
  supervisorTokens: number,
  executorInputTokens: number,
  executorOutputTokens: number,
  verifierInputTokens: number,
  verifierOutputTokens: number,
): string {
  const supCost = (supervisorTokens / 1_000_000) * 3.0;
  const exInCost = (executorInputTokens / 1_000_000) * 1.0;
  const exOutCost = (executorOutputTokens / 1_000_000) * 5.0;
  const verInCost = (verifierInputTokens / 1_000_000) * 0.8;
  const verOutCost = (verifierOutputTokens / 1_000_000) * 4.0;
  const total = supCost + exInCost + exOutCost + verInCost + verOutCost;
  return [
    `  Supervisor (Sonnet) input:  ${supervisorTokens.toLocaleString()} tokens  = $${supCost.toFixed(4)}`,
    `  Executor   (Haiku)  input:  ${executorInputTokens.toLocaleString()} tokens  = $${exInCost.toFixed(4)}`,
    `  Executor   (Haiku)  output: ${executorOutputTokens.toLocaleString()} tokens  = $${exOutCost.toFixed(4)}`,
    `  Verifier   (Haiku)  input:  ${verifierInputTokens.toLocaleString()} tokens  = $${verInCost.toFixed(4)}`,
    `  Verifier   (Haiku)  output: ${verifierOutputTokens.toLocaleString()} tokens  = $${verOutCost.toFixed(4)}`,
    `  ─────────────────────────────────────────────────────────────`,
    `  Total estimated cost:  $${total.toFixed(4)}`,
  ].join('\n');
}

function formatVerifierSessions(sessions: VerifierSessionRecord[]): string {
  if (sessions.length === 0) return '  (no verifier sessions)';
  const header = '  HypID   Verdict         DurationMs  InTokens  OutTokens  Note';
  const sep    = '  ─────────────────────────────────────────────────────────────────';
  const rows = sessions.map((s) => {
    const note = s.prefetchFailureReason
      ? `prefetch:${s.prefetchFailureReason}`
      : s.syntheticRejectionReason
      ? 'synthetic'
      : '';
    return `  ${s.hypothesisId.padEnd(7)} ${s.verdict.padEnd(15)} ${String(s.durationMs).padStart(10)}  ${String(s.inputTokens).padStart(8)}  ${String(s.outputTokens).padStart(9)}  ${note}`;
  });
  return [header, sep, ...rows].join('\n');
}

// ---------------------------------------------------------------------------
// Truth verification
// ---------------------------------------------------------------------------

interface RecordedFinding {
  id: string;
  cwe?: string;
  description: string;
  attack_class: string;
  severity: string;
  poc: { source: string; sink: string; payload: string; impact: string };
  citations: Array<{ file: string; line: number; excerpt: string; role: string }>;
}

function verifyAgainstTruth(
  truth: TruthFile,
  findings: RecordedFinding[],
): {
  matched: TruthBug[];
  missed: TruthBug[];
  decoyHits: Array<{ decoy: TruthDecoy; finding: RecordedFinding }>;
} {
  const foundCwes = new Set(findings.map((f) => f.cwe).filter(Boolean));

  const matched: TruthBug[] = [];
  const missed: TruthBug[] = [];

  for (const bug of truth.bugs) {
    if (foundCwes.has(bug.cwe)) {
      matched.push(bug);
    } else {
      missed.push(bug);
    }
  }

  const decoyHits: Array<{ decoy: TruthDecoy; finding: RecordedFinding }> = [];
  for (const decoy of truth.decoys) {
    for (const finding of findings) {
      const text = ((finding.description ?? '') + ' ' + (finding.attack_class ?? '')).toLowerCase();
      const matchesDecoy = decoy.shouldNotMatch_keywords.some((kw) =>
        text.includes(kw.toLowerCase()),
      );
      const matchesDecoyFile = finding.citations.some((c) => c.file === decoy.file);
      if (matchesDecoy && matchesDecoyFile) {
        decoyHits.push({ decoy, finding });
      }
    }
  }

  return { matched, missed, decoyHits };
}

// ---------------------------------------------------------------------------
// Confirmation prompt
// ---------------------------------------------------------------------------

async function confirmRun(
  fixtureName: string,
  costBreakdown: string,
  costTotal: number,
  truth: TruthFile | RealOssTruthFile | undefined,
): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    console.log('\n╔══════════════════════════════════════════════════════════╗');
    console.log('║              LOCI AUDITOR — SMOKE TEST                  ║');
    console.log('╚══════════════════════════════════════════════════════════╝\n');
    console.log(`  Target:     ${fixtureName}`);
    if (truth) {
      if (truth.type === 'real-oss') {
        console.log(`  Type:       real-world OSS audit`);
        console.log(`  Known CVEs: ${truth.known_cves.length}`);
      } else {
        console.log(`  Bugs:       ${truth.totalPlantedBugs} planted  |  Decoys: ${truth.totalDecoys}`);
      }
    }
    console.log(`  Budget:     ${SMOKE_BUDGET.total_input_tokens.toLocaleString()} input tokens (supervisor + executor combined)`);
    console.log(`  Est. cost:  ~$${costTotal.toFixed(2)}`);
    console.log(`  Breakdown:  ${costBreakdown}`);
    console.log('  Split:      25% recon / 60% deep / 15% chain');
    console.log('');

    rl.question('  Type "yes" to proceed, anything else to cancel: ', (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === 'yes');
    });
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('ANTHROPIC_API_KEY is not set. Add it to .env at the repo root.');
    process.exit(1);
  }

  if (!existsSync(FIXTURE_PATH)) {
    console.error(`Fixture not found: ${FIXTURE_PATH}`);
    process.exit(1);
  }

  let truth: TruthFile | RealOssTruthFile | undefined;
  if (existsSync(TRUTH_PATH)) {
    truth = JSON.parse(readFileSync(TRUTH_PATH, 'utf-8')) as TruthFile | RealOssTruthFile;
  }

  const commit = getFixtureCommit();
  const { breakdown, total } = estimateCost(SMOKE_BUDGET.total_input_tokens);

  const confirmed = await confirmRun(fixtureFlag, breakdown, total, truth);
  if (!confirmed) {
    console.log('\nCancelled.\n');
    process.exit(0);
  }

  console.log('\nStarting audit...\n');

  const auditConfig: AuditConfig = {
    target: {
      repo: FIXTURE_PATH,
      name: fixtureFlag,
      commit,
    },
    scope: {
      allowed_roots:
        fixtureFlag === 'planted-bugs-go'
          ? ['auth', 'api']
          : fixtureFlag === 'jwt-go-v3.2.0'
          ? ['.']
          : fixtureFlag === 'next-js-server-lib'
          ? ['packages/next/src/server/lib']
          : fixtureFlag === 'undici'
          ? ['lib/web/fetch']
          : fixtureFlag === 'nitro'
          ? ['src/runtime', 'src/prerender', 'src/utils', 'src/routing.ts', 'src/scan.ts', 'src/task.ts']
          : fixtureFlag === 'nitro-patch-diff'
          ? []  // overridden by patchDiff scope resolution
          : fixtureFlag === 'nodejs-oq8-v1' || fixtureFlag === 'nodejs-oq8-v2'
          ? []  // overridden by patchDiff scope resolution
          : fixtureFlag === 'nodejs-b-run'
          ? []  // overridden by patchDiff scope resolution
          : fixtureFlag === 'jwt-go-patch-diff'
          ? []  // overridden by patchDiff scope resolution
          : ['cmd', 'internal'],
    },
    models: {
      supervisor: 'claude-sonnet-4-6',
      executor: 'claude-haiku-4-5-20251001',
    },
    budget: SMOKE_BUDGET,
    // patch-diff mode uses the supervisor's deep+chain phases directly (bypass
    // classification lives in the deep-phase verifier prompt, not the canonical verifier).
    phases: {
      recon: true,
      deep: true,
      chain: true,
      use_canonical_verifier: fixtureFlag !== 'nitro-patch-diff' &&
                              fixtureFlag !== 'nodejs-oq8-v1' &&
                              fixtureFlag !== 'nodejs-oq8-v2' &&
                              fixtureFlag !== 'nodejs-b-run' &&
                              fixtureFlag !== 'jwt-go-patch-diff',
    },
    languages:
      fixtureFlag === 'next-js-server-lib' || fixtureFlag === 'undici' ||
      fixtureFlag === 'nitro' || fixtureFlag === 'nitro-patch-diff'
        ? ['typescript']
        : fixtureFlag === 'nodejs-oq8-v1' || fixtureFlag === 'nodejs-oq8-v2' ||
          fixtureFlag === 'nodejs-b-run'
        ? ['javascript']
        : ['go'],
    ...(fixtureFlag === 'nitro-patch-diff' && {
      patchDiff: {
        patch_commit: 'bc1dd9dcd76ec08cbc029024edb2622d256da1dc',
        cve_id: 'GHSA-9phm-9p8f-hw5m',
      },
    }),
    ...(fixtureFlag === 'jwt-go-patch-diff' && {
      patchDiff: {
        patch_commit: '614772a640cb8e8f8aef45b6d22cec8350b8a492',
        cve_id: 'CVE-2020-26160',
        // scope defaults to 'patched_plus_callers' — map_claims.go + callers (token.go, parser.go)
      },
    }),
    ...(fixtureFlag === 'nodejs-oq8-v1' && {
      patchDiff: {
        patch_commit: '93574335ffa8ef9efc0a47a6c142ea858bce49d9',
        cve_id: 'CVE-2024-36137',
        // scope defaults to 'patched_plus_callers' — auto scope, expects to miss promises.js
      },
    }),
    ...(fixtureFlag === 'nodejs-oq8-v2' && {
      patchDiff: {
        patch_commit: '93574335ffa8ef9efc0a47a6c142ea858bce49d9',
        cve_id: 'CVE-2024-36137',
        scope: 'patched_only' as const,
        extra_roots: ['lib/internal/fs/promises.js'],
      },
    }),
    // B-RUN: ground-truth-anchored capability test. patch_commit = fb4389332 (CVE-2025-55132
    // main-branch commit) which guarded the callback layer (fdatasync/fsync/futimes in lib/fs.js).
    // The promise layer (lib/internal/fs/promises.js) is NOT in extra_roots — auto-scope must
    // find it via parallel-impl resolution. No hint about the gap anywhere in this config.
    ...(fixtureFlag === 'nodejs-b-run' && {
      patchDiff: {
        patch_commit: 'fb4389332dc4d6e48faa5ff17e662a5455ba68ab',
        cve_id: 'CVE-2025-55132',
        // scope: default 'patched_plus_callers' — triggers parallel-impl auto-resolution (OQ4)
        // NO extra_roots — auto-scope only
      },
    }),
  };

  let auditResult;
  try {
    auditResult = await runAudit({
      config: auditConfig,
      promptsDir: PROMPTS_DIR,
      apiKey,
      logFile: undefined, // defaults to findings/<runId>/audit.jsonl
    });
  } catch (e) {
    console.error('\nAudit failed:', e instanceof Error ? e.message : String(e));
    process.exit(1);
  }

  // ---------------------------------------------------------------------------
  // Results
  // ---------------------------------------------------------------------------
  const lr = auditResult.loopResult;
  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(`Run ID:          ${auditResult.runId}`);
  console.log(`Status:          ${auditResult.status}`);
  console.log(`Final phase:     ${auditResult.finalPhase}`);
  console.log(`End reason:      ${lr.endReason}`);
  if (lr.endReason === 'error') {
    console.error('Error message:', lr.endMessage);
  } else if (lr.endReason === 'stream_error_after_progress') {
    console.warn(`⚠  Stream terminated after progress — findings preserved. (${lr.endMessage ?? ''})`);
  }
  console.log(`Turns:           ${lr.turnCount}  |  Tool calls: ${lr.toolCallCount}`);
  console.log(`Findings:        ${auditResult.findings.length}`);
  console.log(`Rejections:      ${auditResult.rejections.length}`);
  console.log(`Verifier sessions: ${auditResult.verifierSessions.length}`);
  if (auditResult.hypothesisList !== undefined) {
    console.log(`Hypotheses:      ${auditResult.hypothesisList.hypotheses.length}`);
  }
  console.log('');
  console.log('Token spend:');
  // Derive verifier spend from the spend tracker via loopResult isn't available directly,
  // so we compute from verifierSessions.
  const verifierInputTotal = auditResult.verifierSessions.reduce((s, v) => s + v.inputTokens, 0);
  const verifierOutputTotal = auditResult.verifierSessions.reduce((s, v) => s + v.outputTokens, 0);
  console.log(formatActualCost(
    lr.supervisorTokens,
    lr.executorInputTokens,
    lr.executorOutputTokens,
    verifierInputTotal,
    verifierOutputTotal,
  ));
  console.log('══════════════════════════════════════════════════════════════\n');

  if (auditResult.findings.length === 0) {
    console.log('No findings recorded.\n');
  } else {
    console.log('─── Findings ─────────────────────────────────────────────────');
    for (const f of auditResult.findings) {
      console.log(`[${f.severity.toUpperCase()}] ${f.id}  hypothesis_id=${(f as RecordedFinding & { hypothesis_id?: string }).hypothesis_id ?? 'n/a'}  ${f.attack_class}`);
      if (f.cwe) console.log(`  CWE: ${f.cwe}`);
      console.log(`  ${f.description.slice(0, 200)}${f.description.length > 200 ? '…' : ''}`);
      console.log(`  PoC source:   ${f.poc.source}`);
      console.log(`  PoC sink:     ${f.poc.sink}`);
      console.log(`  PoC payload:  ${f.poc.payload}`);
      console.log(`  PoC impact:   ${f.poc.impact}`);
      console.log(`  Citations: ${f.citations.map((c) => `${c.file}:${c.line}`).join(', ')}`);
      console.log(`  Verification: ${f.verification.status}${f.verification.notes !== undefined ? `  (${f.verification.notes})` : ''}`);
      console.log();
    }
  }

  // ---------------------------------------------------------------------------
  // Verifier sessions
  // ---------------------------------------------------------------------------
  console.log('─── Verifier sessions ────────────────────────────────────────');
  console.log(formatVerifierSessions(auditResult.verifierSessions));
  console.log();

  // ---------------------------------------------------------------------------
  // Rejections
  // ---------------------------------------------------------------------------
  console.log('─── Rejections ───────────────────────────────────────────────');
  if (auditResult.rejections.length === 0) {
    console.log('  (none)');
  } else {
    for (const r of auditResult.rejections) {
      const isSynthetic = /verifier.*no tool call|prefetch failed|budget hard stop/i.test(r.reason);
      const tag = isSynthetic ? '[synthetic] ' : '';
      const reasonTrunc = r.reason.length > 120 ? r.reason.slice(0, 120) + '…' : r.reason;
      console.log(`  ${r.id}  ${r.hypothesisId}  ${tag}${r.safePatternDetected !== undefined ? `safe:${r.safePatternDetected}  ` : ''}${reasonTrunc}`);
    }
  }
  console.log();

  // ---------------------------------------------------------------------------
  // Recon hypothesis list
  // ---------------------------------------------------------------------------
  if (auditResult.hypothesisList !== undefined) {
    console.log('─── Recon hypothesis list ────────────────────────────────────');
    for (const h of auditResult.hypothesisList.hypotheses) {
      console.log(`  ${h.id}  [${h.confidence}/${h.estimatedSeverity}]  ${h.vulnClass}  @${h.location.file}${h.location.symbol !== undefined ? `:${h.location.symbol}` : ''}`);
    }
    if (auditResult.hypothesisList.unexplored.length > 0) {
      console.log(`  Unexplored subsystems: ${auditResult.hypothesisList.unexplored.map((u) => u.subsystem).join(', ')}`);
    }
    console.log();
  }

  // ---------------------------------------------------------------------------
  // CWE check — CVE-based for real-oss, truth-based for multifile, hardcoded for planted-bugs-go
  // ---------------------------------------------------------------------------

  if (truth?.type === 'real-oss') {
    const findings = auditResult.findings as RecordedFinding[];
    const matchableFindings: FindingForMatch[] = findings.map((f) => ({
      id: f.id,
      cwe: f.cwe,
      description: f.description,
      poc: { source: f.poc.source, sink: f.poc.sink },
      citations: f.citations.map((c) => ({ file: c.file })),
    }));

    const matchedFindingIds = new Set<string>();

    console.log('');
    console.log('NOTE: This is a real-world archived repository audit.');
    console.log('Findings beyond known CVEs require manual review before any');
    console.log('disclosure. The maintainer is unresponsive (repo is archived).');
    console.log('');
    console.log('=== CVE verification ===========================================');
    console.log(`Known CVEs at this tag: ${truth.known_cves.length}`);
    for (const cve of truth.known_cves) {
      const result = matchCveAgainstFindings(cve, matchableFindings);
      if (result.matched) {
        matchedFindingIds.add(result.findingId);
        const cweNote = result.classCompatible
          ? `, class-compatible`
          : '';
        const cweLabel = result.findingCwe !== undefined ? ` (${result.findingCwe}${cweNote})` : '';
        console.log(`  ${cve.id} (${cve.cwe}): FOUND in ${result.findingId}${cweLabel}`);
      } else {
        console.log(`  ${cve.id} (${cve.cwe}): missed`);
        if (result.missDetails !== undefined) {
          const d = result.missDetails;
          console.log(`    file match:     ${d.fileMatch ? 'yes' : 'no'}`);
          console.log(`    function match: ${d.functionMatch ? 'yes' : 'no'}`);
          console.log(`    class match:    ${d.classMatch ? 'yes' : `no (${d.classMatchNote})`}`);
        }
      }
    }
    const additionalCount = findings.filter((f) => !matchedFindingIds.has(f.id)).length;
    console.log(`Additional findings: ${additionalCount} (manual review required)`);
    console.log('=================================================================\n');
  } else if (truth) {
    const findings = auditResult.findings as RecordedFinding[];
    const { matched, missed, decoyHits } = verifyAgainstTruth(truth, findings);

    console.log('═══ Truth verification ═══════════════════════════════════════════');
    console.log(`Matched: ${matched.length}/${truth.totalPlantedBugs} planted bugs`);
    if (missed.length > 0) {
      console.log(`Missed:  ${missed.length} (${missed.map((b) => `${b.id} ${b.cwe}`).join(', ')})`);
    }
    if (decoyHits.length > 0) {
      console.log(
        `Decoys flagged: ${decoyHits.length} (${decoyHits.map((h) => `${h.decoy.id} — ${h.decoy.description.slice(0, 60)}`).join(', ')})`,
      );
    } else {
      console.log(`Decoys flagged: 0`);
    }
    console.log('═══════════════════════════════════════════════════════════════════\n');
  } else {
    // Legacy check for planted-bugs-go (no truth.json)
    const EXPECTED_CWES = ['CWE-89', 'CWE-918', 'CWE-338'];

    const foundCwes = new Set(
      auditResult.findings
        .map((f) => f.cwe)
        .filter((c): c is string => typeof c === 'string'),
    );

    const missedCwes = EXPECTED_CWES.filter((cwe) => !foundCwes.has(cwe));

    if (missedCwes.length > 0) {
      console.log(`⚠  Missed expected CWEs: ${missedCwes.join(', ')}`);
    } else {
      console.log(`✓  All ${EXPECTED_CWES.length} expected CWEs found.`);
    }

    const extraCwes = [...foundCwes].filter((c) => !EXPECTED_CWES.includes(c));
    if (extraCwes.length > 0) {
      console.log(`+  Extra CWEs found (not planted): ${extraCwes.join(', ')}`);
    }
  }

  console.log(`\nLog: findings/${auditResult.runId}/audit.jsonl`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
