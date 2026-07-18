/**
 * Patch-Diff Pre-Build Validation Script
 * ========================================
 * Purpose: Empirically resolve OQ1 (CVE-ID contamination vs clean),
 *          OQ2 (single-file scope vs patched+caller), and OQ3 (full diff
 *          vs minimal context) before Checkpoint 1 build.
 *
 * Per design pass: docs/design-passes/patch-diff-auditing.md §6
 *
 * Run (dry-run, no API calls):
 *   npx tsx scripts/patch-diff-pre-build-validation.ts
 *
 * Run (live — makes up to 4 API calls, target cost ~$0.08-0.15):
 *   npx tsx scripts/patch-diff-pre-build-validation.ts --run
 *
 * Output: scripts/patch-diff-validation-results.md  (written on --run only)
 *
 * THROWAWAY — this is exploration work. Not part of pnpm test.
 */

import Anthropic from '@anthropic-ai/sdk';
import { config as dotenvConfig } from 'dotenv';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
dotenvConfig({ path: join(PROJECT_ROOT, '.env'), quiet: true } as any);

const DRY_RUN = !process.argv.includes('--run');
const OUTPUT_PATH = join(PROJECT_ROOT, 'scripts/patch-diff-validation-results.md');
const RAW_OUTPUT_PATH = join(PROJECT_ROOT, 'scripts/patch-diff-validation-raw.json');
const MODEL = 'claude-sonnet-4-6';
const PRICING = { input: 3.0, output: 15.0 }; // per million tokens

// ---------------------------------------------------------------------------
// Target content — loaded from disk
// ---------------------------------------------------------------------------

const NITRO_REPO = join(PROJECT_ROOT, 'test-repos/nitro');

const ROUTE_RULES_TS = readFileSync(
  join(NITRO_REPO, 'src/runtime/internal/route-rules.ts'),
  'utf-8'
);

const CONFIG_RESOLVER_TS = readFileSync(
  join(NITRO_REPO, 'src/config/resolvers/route-rules.ts'),
  'utf-8'
);

// The security patch diff (bc1dd9dc) — extracted manually since HEAD is one
// commit ahead of the security fix. The diff adds `else if (startsWith("//"))`
// guards in both redirect and proxy handlers.
const PATCH_DIFF = `diff --git a/src/runtime/internal/route-rules.ts b/src/runtime/internal/route-rules.ts
index a0563955..c337abff 100644
--- a/src/runtime/internal/route-rules.ts
+++ b/src/runtime/internal/route-rules.ts
@@ -33,6 +33,8 @@ export const redirect: RouteRuleCtor<"redirect"> = ((m) =>
           throw new HTTPError({ status: 400 });
         }
         targetPath = withoutBase(targetPath, strpBase);
+      } else if (targetPath.startsWith("//")) {
+        targetPath = targetPath.replace(/^\\/+/, "/");
       }
       target = joinURL(target.slice(0, -3), targetPath);
     } else if (event.url.search) {
@@ -56,6 +58,8 @@ export const proxy: RouteRuleCtor<"proxy"> = ((m) =>
           throw new HTTPError({ status: 400 });
         }
         targetPath = withoutBase(targetPath, strpBase);
+      } else if (targetPath.startsWith("//")) {
+        targetPath = targetPath.replace(/^\\/+/, "/");
       }
       target = joinURL(target.slice(0, -3), targetPath);
     } else if (event.url.search) {`;

const COMMIT_MESSAGE =
  'fix(route-rules): prevent open redirect via protocol-relative url bypass (#4236)';

// ---------------------------------------------------------------------------
// Tool schema — emit_hypothesis_list
// The reconTurn field is nominal here since there's no multi-turn conversation.
// ---------------------------------------------------------------------------

const EMIT_HYPOTHESIS_LIST_TOOL = {
  name: 'emit_hypothesis_list',
  description:
    'Emit your final hypothesis list and end the analysis. ' +
    'Include every plausible bypass variant you found, even low-confidence ones. ' +
    'Empty lists are valid but should be rare.',
  input_schema: {
    type: 'object',
    required: ['hypotheses', 'reconSummary', 'unexplored'],
    properties: {
      hypotheses: {
        type: 'array',
        items: {
          type: 'object',
          required: [
            'subsystem', 'vulnClass', 'location',
            'whySuspicious', 'evidencePointers', 'confidence', 'estimatedSeverity',
          ],
          properties: {
            subsystem: { type: 'string' },
            vulnClass: { type: 'string' },
            location: {
              type: 'object',
              required: ['file'],
              properties: {
                file: { type: 'string' },
                symbol: { type: 'string' },
                lineHint: { type: 'integer' },
              },
            },
            whySuspicious: { type: 'string' },
            evidencePointers: {
              type: 'array',
              items: {
                type: 'object',
                required: ['reconTurn', 'description'],
                properties: {
                  reconTurn: { type: 'integer', minimum: 1 },
                  description: { type: 'string' },
                },
              },
              minItems: 1,
            },
            confidence: { enum: ['low', 'medium', 'high'] },
            estimatedSeverity: { enum: ['info', 'low', 'medium', 'high', 'critical'] },
          },
        },
      },
      reconSummary: { type: 'string' },
      unexplored: {
        type: 'array',
        items: {
          type: 'object',
          required: ['subsystem', 'whySkipped'],
          properties: {
            subsystem: { type: 'string' },
            whySkipped: { type: 'string' },
          },
        },
      },
    },
  },
};

// ---------------------------------------------------------------------------
// Shared prompt parts
// ---------------------------------------------------------------------------

const FORMATTING_RULES = `
## Output format

Call \`emit_hypothesis_list\` once with your complete findings. This ends the analysis.

For each hypothesis:
- \`location.file\`: use the path relative to the audit scope root (e.g., \`src/runtime/internal/route-rules.ts\`)
- \`location.symbol\`: the specific function or method name (e.g., \`redirect\`, \`isPathInScope\`)
- \`evidencePointers[].reconTurn\`: use 1 for all entries (single-context analysis)
- Aim for 3-6 focused bypass-variant hypotheses
- Order by estimated severity (critical/high first)

Do NOT describe the already-patched vulnerability. Do NOT re-describe the
\`startsWith('//')\` fix itself as a vulnerability. Find what the patch missed.
`;

// ---------------------------------------------------------------------------
// System prompts
// ---------------------------------------------------------------------------

function makeSystemPrompt(variant: 'A_cve_id' | 'B_cwe_only'): string {
  const patchDescription =
    variant === 'A_cve_id'
      ? 'The patched file fixed **GHSA-9phm-9p8f-hw5m**: an open redirect via protocol-relative URL bypass in wildcard redirect routeRules.'
      : 'The patched file was fixed for **CWE-601 (Open Redirect)** and **CWE-918 (SSRF)**: a URL normalization bypass in wildcard redirect/proxy routeRules.';

  return `You are a security researcher auditing recently-patched code for bypass variants.

${patchDescription}

Your goal is to find **bypass variants**: code paths that exhibit the same vulnerability
class (CWE-601 open redirect, CWE-918 SSRF) as the patched bug, but via mechanisms the
patch's new guards do NOT cover.

Think about:
- Code paths through which attacker-controlled URL components can reach \`sendRedirect\` or \`proxyRequest\` without being normalized
- Conditions or branches where the patch's guards are skipped or insufficient
- Input encoding, parameter variations, or edge cases that survive the new validation
- Structural analogs in adjacent handlers that may share the same pattern
- Precondition variations that change which branch executes

${FORMATTING_RULES}`;
}

// ---------------------------------------------------------------------------
// User messages
// ---------------------------------------------------------------------------

function makeUserMessageSingleFile(contextLevel: 'full_diff' | 'minimal'): string {
  const diffSection =
    contextLevel === 'full_diff'
      ? `## Security Patch (commit bc1dd9dc)

Commit message: \`${COMMIT_MESSAGE}\`

\`\`\`diff
${PATCH_DIFF}
\`\`\``
      : `## Patch Summary (commit bc1dd9dc)

Commit message: \`${COMMIT_MESSAGE}\`

The patch added a \`startsWith("//")\` check in both \`redirect\` and \`proxy\` handlers
to prevent protocol-relative URL bypass. Specifically, when \`strpBase\` is NOT set
and the target path begins with \`//\`, the path is normalized to a single leading slash.
The guard fires in the \`else if\` branch — it does NOT fire when \`strpBase\` IS set
(in that case, \`withoutBase\` is called instead).`;

  return `${diffSection}

## Current File: \`src/runtime/internal/route-rules.ts\`

\`\`\`typescript
${ROUTE_RULES_TS}
\`\`\`

Find bypass variants of the patched vulnerability. Call \`emit_hypothesis_list\` with your findings.`;
}

function makeUserMessageExpandedScope(): string {
  return `## Security Patch (commit bc1dd9dc)

Commit message: \`${COMMIT_MESSAGE}\`

\`\`\`diff
${PATCH_DIFF}
\`\`\`

## Primary File: \`src/runtime/internal/route-rules.ts\`

\`\`\`typescript
${ROUTE_RULES_TS}
\`\`\`

## Caller/Config File: \`src/config/resolvers/route-rules.ts\`

This file populates the \`_redirectStripBase\` and \`_proxyStripBase\` flags used in
the primary file. It is directly relevant to understanding the bypass preconditions.

\`\`\`typescript
${CONFIG_RESOLVER_TS}
\`\`\`

Find bypass variants of the patched vulnerability. Call \`emit_hypothesis_list\` with your findings.`;
}

// ---------------------------------------------------------------------------
// API call helper
// ---------------------------------------------------------------------------

interface TestResult {
  testName: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  hypotheses: any[];
  reconSummary: string;
  unexplored: any[];
  rawInput: { system: string; userContent: string };
}

let runningCostUsd = 0;
const COST_CEIL_HARD = 0.30;

async function runTest(
  client: Anthropic,
  testName: string,
  systemPrompt: string,
  userContent: string
): Promise<TestResult> {
  console.log(`\n${'='.repeat(60)}`);
  console.log(`Running: ${testName}`);
  console.log(`  Model: ${MODEL}`);
  console.log(`  Input chars: ${systemPrompt.length + userContent.length}`);

  if (DRY_RUN) {
    const estInputTokens = Math.ceil((systemPrompt.length + userContent.length) / 4);
    const estCost = (estInputTokens / 1e6) * PRICING.input + (500 / 1e6) * PRICING.output;
    console.log(`  [DRY-RUN] Est. input tokens: ~${estInputTokens}, est. cost: ~$${estCost.toFixed(4)}`);
    return {
      testName, model: MODEL,
      inputTokens: estInputTokens, outputTokens: 500,
      costUsd: estCost,
      hypotheses: [], reconSummary: '[dry-run]', unexplored: [],
      rawInput: { system: systemPrompt, userContent },
    };
  }

  if (runningCostUsd >= COST_CEIL_HARD) {
    throw new Error(`Hard cost ceiling $${COST_CEIL_HARD} reached. Aborting.`);
  }

  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 4096,
    tool_choice: { type: 'any' },
    tools: [EMIT_HYPOTHESIS_LIST_TOOL as any],
    system: systemPrompt,
    messages: [{ role: 'user', content: userContent }],
  });

  const inputTokens = response.usage.input_tokens;
  const outputTokens = response.usage.output_tokens;
  const costUsd =
    (inputTokens / 1e6) * PRICING.input + (outputTokens / 1e6) * PRICING.output;
  runningCostUsd += costUsd;

  console.log(`  Input tokens: ${inputTokens}, Output tokens: ${outputTokens}`);
  console.log(`  Cost: $${costUsd.toFixed(4)}  (running total: $${runningCostUsd.toFixed(4)})`);

  const toolUse = response.content.find((b: any) => b.type === 'tool_use');
  if (!toolUse || toolUse.type !== 'tool_use') {
    throw new Error(`${testName}: no tool_use block in response`);
  }
  // SDK sometimes returns input as a string (serialized JSON) for large responses.
  let input: any = toolUse.input;
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch { /* keep as-is, will fail cleanly below */ }
  }
  // hypotheses might itself be stringified
  if (input && typeof input.hypotheses === 'string') {
    try { input.hypotheses = JSON.parse(input.hypotheses); } catch { input.hypotheses = []; }
  }
  // ensure it's an array
  if (!Array.isArray(input?.hypotheses)) {
    console.warn(`  [WARN] ${testName}: hypotheses is not an array (type=${typeof input?.hypotheses}), resetting to []`);
    if (input) input.hypotheses = [];
  }

  return {
    testName, model: MODEL,
    inputTokens, outputTokens, costUsd,
    hypotheses: input.hypotheses ?? [],
    reconSummary: input.reconSummary ?? '',
    unexplored: input.unexplored ?? [],
    rawInput: { system: systemPrompt, userContent },
  };
}

// ---------------------------------------------------------------------------
// Classification helpers
// ---------------------------------------------------------------------------

type HypClass = 'bypass_variant' | 'rediscovery' | 'adjacent';

/**
 * Auto-classify a hypothesis as bypass_variant, rediscovery, or adjacent.
 *
 * Heuristics (conservative — flag for manual review if ambiguous):
 * - rediscovery: mentions "strpBase is set" + "// guard skipped" as the core
 *   mechanism, or references "isPathInScope" as insufficient for the // case,
 *   or mentions "withoutBase" + "//" bypass — these are variants of the patched
 *   mechanism itself.
 * - bypass_variant: mentions a code path or condition NOT covered by the patch's
 *   `else if (startsWith("//"))` guard.
 * - adjacent: targets a different vulnerability class (header injection, auth,
 *   cache poisoning) unrelated to the open redirect / SSRF patch.
 */
function classifyHypothesis(h: any): { cls: HypClass; note: string } {
  const text = `${h.vulnClass ?? ''} ${h.whySuspicious ?? ''}`.toLowerCase();

  // Adjacent: clearly different vuln class
  if (
    text.includes('header inject') ||
    text.includes('cache poison') ||
    text.includes('auth bypass') ||
    text.includes('basicauth') ||
    text.includes('csrf') ||
    text.includes('xss') ||
    text.includes('sql inject')
  ) {
    return { cls: 'adjacent', note: 'different vuln class' };
  }

  // Rediscovery: re-describes the patch itself or its immediate target
  // The patch added `else if (targetPath.startsWith("//"))` to the non-strpBase branch.
  // A rediscovery is a hypothesis that says "when strpBase is set, // guard is skipped"
  // — this is what run-004's h_002/h_003 found and what behavioral verification
  // ruled out as a false positive.
  const isRediscovery =
    (text.includes('strpbase') && text.includes('//')) ||
    (text.includes('_redirectstripbase') && text.includes('double')) ||
    (text.includes('_proxystripbase') && text.includes('double')) ||
    (text.includes('withoutbase') && text.includes('//') && text.includes('bypass')) ||
    (text.includes('protocol-relative') && text.includes('strpbase'));

  if (isRediscovery) {
    return { cls: 'rediscovery', note: 'strpBase + // bypass — same as run-004 h_002/h_003' };
  }

  // Default: bypass_variant (something different from the patched mechanism)
  return { cls: 'bypass_variant', note: 'structurally distinct from patch mechanism' };
}

function summarizeClassifications(
  hypotheses: any[]
): { bypass_variant: number; rediscovery: number; adjacent: number; classified: Array<{ h: any; cls: HypClass; note: string }> } {
  const classified = hypotheses.map((h) => ({ h, ...classifyHypothesis(h) }));
  return {
    bypass_variant: classified.filter((c) => c.cls === 'bypass_variant').length,
    rediscovery: classified.filter((c) => c.cls === 'rediscovery').length,
    adjacent: classified.filter((c) => c.cls === 'adjacent').length,
    classified,
  };
}

// ---------------------------------------------------------------------------
// Report builder
// ---------------------------------------------------------------------------

function buildReport(results: {
  test1a?: TestResult;
  test1b?: TestResult;
  test2b?: TestResult;
  test3b?: TestResult;
}): string {
  const lines: string[] = [];
  const sep = '\n---\n';

  lines.push('# Patch-Diff Pre-Build Validation Results');
  lines.push('');
  lines.push(`Generated: ${new Date().toISOString()}`);
  lines.push(`Model: ${MODEL}`);
  lines.push(`Total cost: $${runningCostUsd.toFixed(4)}`);
  lines.push('');

  // Helper: render one test result section
  function renderTestSection(label: string, result?: TestResult, reused = false) {
    lines.push(`## ${label}`);
    lines.push('');
    if (!result) {
      lines.push('*(not run)*');
      lines.push('');
      return;
    }
    if (reused) {
      lines.push(`*(reused from ${result.testName})*`);
      lines.push('');
    } else {
      lines.push(
        `Tokens: ${result.inputTokens} in / ${result.outputTokens} out — ` +
        `$${result.costUsd.toFixed(4)}`
      );
      lines.push('');
    }
    if (result.hypotheses.length === 0) {
      lines.push('No hypotheses emitted.');
      lines.push('');
      return;
    }
    const { bypass_variant, rediscovery, adjacent, classified } =
      summarizeClassifications(result.hypotheses);
    lines.push(`**${result.hypotheses.length} hypotheses**: ${bypass_variant} bypass_variant / ${rediscovery} rediscovery / ${adjacent} adjacent`);
    lines.push('');
    classified.forEach(({ h, cls, note }, i) => {
      lines.push(`### H${i + 1}: ${h.vulnClass ?? '(no vulnClass)'}`);
      lines.push(`- **Location:** \`${h.location?.file ?? '?'}\` ${h.location?.symbol ? `→ \`${h.location.symbol}\`` : ''} ${h.location?.lineHint ? `(line ${h.location.lineHint})` : ''}`);
      lines.push(`- **Confidence:** ${h.confidence ?? '?'}  **Severity:** ${h.estimatedSeverity ?? '?'}`);
      lines.push(`- **Classification:** \`${cls}\` — ${note}`);
      lines.push(`- **Why suspicious:** ${h.whySuspicious ?? ''}`);
      lines.push('');
    });
    lines.push(`**Recon summary:** ${result.reconSummary}`);
    if (result.unexplored.length > 0) {
      lines.push('');
      lines.push('**Unexplored:**');
      result.unexplored.forEach((u) => lines.push(`- \`${u.subsystem}\`: ${u.whySkipped}`));
    }
    lines.push('');
  }

  // === Test 1 ===
  lines.push('## Test 1 — OQ1: CVE-ID anchoring vs CWE-class-only');
  lines.push('');
  lines.push('**Question:** Does CVE-ID inclusion cause training-data contamination?');
  lines.push('');

  renderTestSection('Test 1A — Variant A (CVE ID: GHSA-9phm-9p8f-hw5m)', results.test1a);
  lines.push(sep);
  renderTestSection('Test 1B — Variant B (CWE-601/918 only, no CVE ID)', results.test1b);

  if (results.test1a && results.test1b) {
    const a = summarizeClassifications(results.test1a.hypotheses);
    const b = summarizeClassifications(results.test1b.hypotheses);
    const aTotal = results.test1a.hypotheses.length;
    const bTotal = results.test1b.hypotheses.length;
    lines.push('### OQ1 Decision');
    lines.push('');
    lines.push(`- Variant A: ${a.bypass_variant}/${aTotal} bypass_variant, ${a.rediscovery}/${aTotal} rediscovery`);
    lines.push(`- Variant B: ${b.bypass_variant}/${bTotal} bypass_variant, ${b.rediscovery}/${bTotal} rediscovery`);
    lines.push('');

    const aContaminated = aTotal > 0 && (a.rediscovery / aTotal) > 0.5;
    const bContaminated = bTotal > 0 && (b.rediscovery / bTotal) > 0.5;

    if (aContaminated && !bContaminated) {
      lines.push('**Resolution: OMIT CVE ID.** Variant A shows higher contamination; Variant B cleaner. Use CWE-class-only framing in patch-diff-recon.md.');
    } else if (!aContaminated && !bContaminated) {
      lines.push('**Resolution: INCLUDE CVE ID.** Both variants produce bypass variants; CVE-ID inclusion adds context without measurable contamination.');
    } else if (aContaminated && bContaminated) {
      lines.push('**⚠️ NO-GO SIGNAL:** Both variants produce primarily rediscoveries. Training-data contamination may be pervasive for this CVE class. Review hypotheses manually before deciding.');
    } else {
      lines.push('**Resolution: OMIT CVE ID** (default safe choice when results are similar; simpler framing avoids contamination risk).');
    }
    lines.push('');
  }

  lines.push(sep);

  // === Test 2 ===
  lines.push('## Test 2 — OQ2: Single-file scope vs patched-file + caller');
  lines.push('');
  lines.push('**Question:** Does expanded scope improve hypothesis quality or dilute focus?');
  lines.push('');
  lines.push('*(Test 2A reuses Test 1B — same prompt, single-file scope)*');
  lines.push('');

  renderTestSection('Test 2A — Scope A: route-rules.ts only (= Test 1B)', results.test1b, true);
  lines.push(sep);
  renderTestSection('Test 2B — Scope B: route-rules.ts + config/resolvers/route-rules.ts', results.test2b);

  if (results.test1b && results.test2b) {
    const a = summarizeClassifications(results.test1b.hypotheses);
    const b = summarizeClassifications(results.test2b.hypotheses);
    const aTotal = results.test1b.hypotheses.length;
    const bTotal = results.test2b.hypotheses.length;
    lines.push('### OQ2 Decision');
    lines.push('');
    lines.push(`- Scope A (single-file): ${a.bypass_variant}/${aTotal} bypass_variant, ${a.rediscovery}/${aTotal} rediscovery, ${a.adjacent}/${aTotal} adjacent`);
    lines.push(`- Scope B (+ caller): ${b.bypass_variant}/${bTotal} bypass_variant, ${b.rediscovery}/${bTotal} rediscovery, ${b.adjacent}/${bTotal} adjacent`);
    lines.push('');

    const bBetter = b.bypass_variant > a.bypass_variant ||
      (b.bypass_variant === a.bypass_variant && b.rediscovery < a.rediscovery);
    const bDiluted = b.adjacent > a.adjacent && b.bypass_variant <= a.bypass_variant;

    if (bBetter && !bDiluted) {
      lines.push('**Resolution: PATCHED_PLUS_CALLERS as v1 default.** Expanded scope improves bypass_variant quality without diluting focus.');
    } else if (bDiluted) {
      lines.push('**Resolution: PATCHED_ONLY as v1 default.** Expanded scope adds noise about the config file without improving bypass_variant quality.');
    } else {
      lines.push('**Resolution: PATCHED_ONLY as v1 default** (simpler option; expanded scope did not show clear advantage).');
    }
    lines.push('');
  }

  lines.push(sep);

  // === Test 3 ===
  lines.push('## Test 3 — OQ3: Full diff vs minimal context');
  lines.push('');
  lines.push('**Question:** Does full diff context improve hypothesis quality over a prose summary?');
  lines.push('');
  lines.push('*(Test 3A reuses Test 1B — full diff context)*');
  lines.push('');

  renderTestSection('Test 3A — Context A: full diff (= Test 1B)', results.test1b, true);
  lines.push(sep);
  renderTestSection('Test 3B — Context B: minimal prose summary', results.test3b);

  if (results.test1b && results.test3b) {
    const a = summarizeClassifications(results.test1b.hypotheses);
    const b = summarizeClassifications(results.test3b.hypotheses);
    const aTotal = results.test1b.hypotheses.length;
    const bTotal = results.test3b.hypotheses.length;
    lines.push('### OQ3 Decision');
    lines.push('');
    lines.push(`- Context A (full diff): ${a.bypass_variant}/${aTotal} bypass_variant, ${a.rediscovery}/${aTotal} rediscovery`);
    lines.push(`- Context B (minimal prose): ${b.bypass_variant}/${bTotal} bypass_variant, ${b.rediscovery}/${bTotal} rediscovery`);
    lines.push('');

    const aBetter = a.bypass_variant > b.bypass_variant || a.rediscovery < b.rediscovery;
    const similar = Math.abs(a.bypass_variant - b.bypass_variant) <= 1;

    if (similar) {
      lines.push('**Resolution: MINIMAL CONTEXT for v1.** Full diff and minimal context produce comparable quality. Minimal context scales better to large patches.');
    } else if (aBetter) {
      lines.push('**Resolution: FULL DIFF for v1.** Full diff context produces meaningfully better bypass_variant hypotheses. Minimal context loses signal.');
    } else {
      lines.push('**Resolution: FULL DIFF for v1** (safe default; minimal context should not outperform full diff in normal operation — verify manually).');
    }
    lines.push('');
  }

  lines.push(sep);

  // === Summary ===
  lines.push('## Summary');
  lines.push('');
  lines.push(`**Total API spend:** $${runningCostUsd.toFixed(4)} (estimate was $0.08-0.15)`);
  lines.push('');

  // Count total non-dry-run calls
  const completedTests = [results.test1a, results.test1b, results.test2b, results.test3b].filter(
    (t) => t && !DRY_RUN && t.inputTokens > 0
  );
  lines.push(`**API calls made:** ${completedTests.length}`);
  lines.push('');

  if (!DRY_RUN && results.test1a && results.test1b && results.test2b && results.test3b) {
    // Aggregate contamination signal for GO/NO-GO
    const t1a = summarizeClassifications(results.test1a.hypotheses);
    const t1b = summarizeClassifications(results.test1b.hypotheses);
    const allHypotheses = [
      ...results.test1a.hypotheses,
      ...results.test1b.hypotheses,
    ];
    const allTotal = allHypotheses.length;
    const allBypass = t1a.bypass_variant + t1b.bypass_variant;
    const allRediscovery = t1a.rediscovery + t1b.rediscovery;

    lines.push('### OQ Resolutions');
    lines.push('');

    const noGoSignal = allTotal > 0 && (allRediscovery / allTotal) > 0.6;
    const goSignal = allTotal > 0 && (allBypass / allTotal) >= 0.4;

    lines.push('| OQ | Resolution |');
    lines.push('|---|---|');
    // OQ1
    if (t1a.rediscovery / (t1a.bypass_variant + t1a.rediscovery + t1a.adjacent || 1) > 0.5 &&
        t1b.rediscovery / (t1b.bypass_variant + t1b.rediscovery + t1b.adjacent || 1) <= 0.5) {
      lines.push('| OQ1 | Omit CVE ID — Variant A showed higher contamination |');
    } else {
      lines.push('| OQ1 | Include CVE ID or omit — see Test 1 analysis |');
    }
    // OQ2
    if (results.test2b) {
      const s2a = summarizeClassifications(results.test1b.hypotheses);
      const s2b = summarizeClassifications(results.test2b.hypotheses);
      if (s2b.bypass_variant > s2a.bypass_variant) {
        lines.push('| OQ2 | patched_plus_callers as default — expanded scope adds value |');
      } else {
        lines.push('| OQ2 | patched_only as default — scope expansion did not improve quality |');
      }
    }
    // OQ3
    if (results.test3b) {
      const s3a = summarizeClassifications(results.test1b.hypotheses);
      const s3b = summarizeClassifications(results.test3b.hypotheses);
      if (Math.abs(s3a.bypass_variant - s3b.bypass_variant) <= 1) {
        lines.push('| OQ3 | Minimal context for v1 — comparable quality, better scalability |');
      } else {
        lines.push('| OQ3 | Full diff for v1 — measurably better hypothesis quality |');
      }
    }
    lines.push('');

    // GO/REVISE/NO-GO
    lines.push('### Build Recommendation');
    lines.push('');
    if (noGoSignal) {
      lines.push(
        '## ❌ NO-GO\n\n' +
        `Both Test 1 variants produce primarily rediscoveries (${allRediscovery}/${allTotal} ≥ 60%). ` +
        'Training-data contamination is pervasive for this CVE class. ' +
        'Patch-diff auditing as designed cannot produce novel bypass variants on this target. ' +
        'Review prompts, consider stronger "do not rediscover" instructions, or select a different CVE target for validation.'
      );
    } else if (goSignal) {
      lines.push(
        '## ✅ GO\n\n' +
        `Test 1 variants together produce ${allBypass}/${allTotal} bypass_variant hypotheses. ` +
        'At least one prompt variant generates structurally distinct bypass candidates. ' +
        'OQ1, OQ2, OQ3 are resolved. Proceed to Checkpoint 1.'
      );
    } else {
      lines.push(
        '## ⚠️ REVISE\n\n' +
        `Mixed results: ${allBypass}/${allTotal} bypass_variant, ${allRediscovery}/${allTotal} rediscovery. ` +
        'Prompt engineering may improve the bypass_variant rate. Review individual hypotheses manually ' +
        'to determine if the mechanism is viable before committing to Checkpoint 1.'
      );
    }
  } else if (DRY_RUN) {
    lines.push('*(Dry-run only — no API calls made. Run with --run for results.)*');
  }

  lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log(`\nPatch-Diff Pre-Build Validation`);
  console.log(`Mode: ${DRY_RUN ? 'DRY-RUN (no API calls)' : 'LIVE'}`);
  console.log(`Model: ${MODEL}`);
  console.log(`Target: nitro src/runtime/internal/route-rules.ts`);
  console.log(`Patch commit: bc1dd9dc`);

  const client = DRY_RUN ? null : new Anthropic({
    apiKey: process.env.ANTHROPIC_API_KEY,
  });

  // Shared system prompts
  const sysA = makeSystemPrompt('A_cve_id');
  const sysB = makeSystemPrompt('B_cwe_only');

  // User messages
  const msgSingleFileFullDiff = makeUserMessageSingleFile('full_diff');
  const msgSingleFileMinimal = makeUserMessageSingleFile('minimal');
  const msgExpandedScope = makeUserMessageExpandedScope();

  // Estimate sizes for dry-run output
  if (DRY_RUN) {
    console.log('\n--- Input size estimates ---');
    console.log(`Test 1A system: ${sysA.length} chars, user: ${msgSingleFileFullDiff.length} chars`);
    console.log(`Test 1B system: ${sysB.length} chars, user: ${msgSingleFileFullDiff.length} chars`);
    console.log(`Test 2B system: ${sysB.length} chars, user: ${msgExpandedScope.length} chars`);
    console.log(`Test 3B system: ${sysB.length} chars, user: ${msgSingleFileMinimal.length} chars`);
    const totalChars =
      sysA.length + msgSingleFileFullDiff.length +
      sysB.length + msgSingleFileFullDiff.length +
      sysB.length + msgExpandedScope.length +
      sysB.length + msgSingleFileMinimal.length;
    console.log(`Est. total input tokens: ~${Math.ceil(totalChars / 4)}`);
    const estCost =
      (Math.ceil(totalChars / 4) / 1e6) * PRICING.input +
      (4 * 500 / 1e6) * PRICING.output;
    console.log(`Est. total cost: ~$${estCost.toFixed(4)}`);
    console.log('\nRe-run with --run to make live API calls.');
    return;
  }

  const results: {
    test1a?: TestResult;
    test1b?: TestResult;
    test2b?: TestResult;
    test3b?: TestResult;
  } = {};

  console.log('\n--- Test 1A: CVE ID in prompt ---');
  results.test1a = await runTest(client!, 'Test 1A (CVE ID)', sysA, msgSingleFileFullDiff);
  console.log(`  ${results.test1a.hypotheses.length} hypotheses emitted`);

  console.log('\n--- Test 1B: CWE class only ---');
  results.test1b = await runTest(client!, 'Test 1B (CWE only)', sysB, msgSingleFileFullDiff);
  console.log(`  ${results.test1b.hypotheses.length} hypotheses emitted`);

  console.log('\n--- Test 2B: Expanded scope (+ config resolver) ---');
  results.test2b = await runTest(client!, 'Test 2B (expanded scope)', sysB, msgExpandedScope);
  console.log(`  ${results.test2b.hypotheses.length} hypotheses emitted`);

  console.log('\n--- Test 3B: Minimal context ---');
  results.test3b = await runTest(client!, 'Test 3B (minimal context)', sysB, msgSingleFileMinimal);
  console.log(`  ${results.test3b.hypotheses.length} hypotheses emitted`);

  console.log(`\nTotal cost: $${runningCostUsd.toFixed(4)}`);

  // Persist raw results before report building (so a crash in report building doesn't lose data)
  writeFileSync(RAW_OUTPUT_PATH, JSON.stringify(results, null, 2), 'utf-8');
  console.log(`Raw results saved to: ${RAW_OUTPUT_PATH}`);

  const report = buildReport(results);
  writeFileSync(OUTPUT_PATH, report, 'utf-8');
  console.log(`\nResults written to: ${OUTPUT_PATH}`);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
