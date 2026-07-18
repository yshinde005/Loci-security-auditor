/**
 * 7c Pre-Build Validation Script
 * ================================
 * Purpose: Empirically resolve OQ1 (chain supervisor model: Sonnet vs Haiku)
 *          and OQ2 (chain verifier model: Haiku vs Sonnet) before Checkpoint 1
 *          build. Per design pass: docs/design-passes/step-7c-chain-analysis.md §Q7.
 *
 * Status:  THROWAWAY — deletable once Checkpoint 1 is built and post-build
 *          validation against jwt-go completes. No production scaffolding here.
 *          Not part of pnpm test.
 *
 * Run (dry-run, default — reads artifacts, constructs inputs, estimates cost, NO API calls):
 *   npx tsx scripts/7c-pre-build-validation.ts
 *   npx tsx scripts/7c-pre-build-validation.ts --dry-run
 *
 * Run (live — makes 5 API calls, target cost ~$0.03-0.05):
 *   npx tsx scripts/7c-pre-build-validation.ts --run
 *
 * Output: scripts/7c-validation-results.md  (written on --run only)
 */

import { config as dotenvConfig } from 'dotenv';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
const DOTENV_PATH = join(PROJECT_ROOT, '.env');

dotenvConfig({ path: DOTENV_PATH, quiet: true });

// ---------------------------------------------------------------------------
// Mode + paths
// ---------------------------------------------------------------------------

const DRY_RUN = !process.argv.includes('--run');

const ARTIFACT_RUN = 'run-2026-05-18-jwt-go-v3-2-0-002';
const ARTIFACT_DIR = join(PROJECT_ROOT, 'packages/auditor/findings', ARTIFACT_RUN);
const OUTPUT_PATH = join(PROJECT_ROOT, 'scripts/7c-validation-results.md');

// ---------------------------------------------------------------------------
// Model IDs + pricing
// ---------------------------------------------------------------------------

const SONNET = 'claude-sonnet-4-6';
const HAIKU = 'claude-haiku-4-5-20251001';

/** Per-million-token pricing in USD (matching verifier-test.ts). */
const PRICING: Record<string, { input: number; output: number }> = {
  [SONNET]: { input: 3.0, output: 15.0 },
  [HAIKU]:  { input: 1.0, output: 5.0 },
};

const COST_CEIL_HARD = 0.50;  // abort if running total reaches this
const COST_CEIL_SOFT = 0.15;  // warn if a single test projection exceeds this

// ---------------------------------------------------------------------------
// Inline tool schemas (per design pass v2 §Tool schemas)
// Production versions will be authored fresh in Checkpoint 1 — do NOT import
// these definitions from this throwaway script.
// ---------------------------------------------------------------------------

const EMIT_CHAIN_CANDIDATES_TOOL = {
  name: 'emit_chain_candidates',
  description:
    'Emit your chain candidate list and end the chain supervisor session. ' +
    'A chain candidate is a pairing (or triple) of confirmed findings whose ' +
    'interaction may produce higher-severity impact than either finding alone. ' +
    'Include only plausible candidates — the chain verifier will evaluate each ' +
    'one and reject non-composing pairs, but unnecessary candidates waste budget.',
  input_schema: {
    type: 'object',
    required: ['candidates', 'analysis_summary'],
    properties: {
      candidates: {
        type: 'array',
        maxItems: 5,
        items: {
          type: 'object',
          required: ['candidate_id', 'component_finding_ids', 'rationale', 'estimated_combined_severity'],
          properties: {
            candidate_id: { type: 'string', pattern: '^cc_[0-9]{3}$' },
            component_finding_ids: {
              type: 'array',
              items: { type: 'string' },
              minItems: 2,
              maxItems: 3,
              description:
                'Finding IDs from the 7b run. Must reference confirmed findings (phase: verify). ' +
                'Rejection IDs are not valid here.',
            },
            rationale: {
              type: 'string',
              minLength: 50,
              description: 'Why these components interact to form a chain. Be specific about the connection.',
            },
            estimated_combined_severity: {
              enum: ['info', 'low', 'medium', 'high', 'critical'],
            },
          },
        },
      },
      analysis_summary: {
        type: 'string',
        minLength: 50,
        description:
          'Brief summary of your chain analysis — what patterns you observed, ' +
          'what you considered and discarded.',
      },
    },
  },
} as const;

const RECORD_CHAIN_TOOL = {
  name: 'record_chain',
  description:
    'Record a confirmed attack chain. Call this when you have verified that ' +
    'the component findings compose into a higher-severity chain — that data ' +
    'flows between them, that one enables the other, or that they share ' +
    'attacker-controlled input for compounded impact. ' +
    'The poc.intermediate field must describe the specific handoff between ' +
    'component findings concretely. Placeholder values ("TODO", "unknown") ' +
    'will trigger severity downgrade to info.',
  input_schema: {
    type: 'object',
    required: [
      'candidate_id', 'component_finding_ids', 'chain_type',
      'attack_class', 'combined_severity', 'description',
      'poc', 'citations',
    ],
    properties: {
      candidate_id: { type: 'string' },
      component_finding_ids: {
        type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 3,
      },
      chain_type: { enum: ['sequential', 'precondition_chain', 'shared_source'] },
      attack_class: { type: 'string', minLength: 3 },
      combined_severity: { enum: ['info', 'low', 'medium', 'high', 'critical'] },
      description: { type: 'string', minLength: 50 },
      cwe: { type: 'string', pattern: '^CWE-[0-9]+$' },
      poc: {
        type: 'object',
        required: ['source', 'intermediate', 'sink', 'payload', 'impact'],
        properties: {
          source:       { type: 'string', minLength: 1 },
          intermediate: {
            type: 'string',
            minLength: 1,
            description:
              'The handoff between chain components. Describes how the output of the first ' +
              'finding becomes the input of the second — the mechanism by which the chain ' +
              'composes. Must be specific; "data flows between them" is not sufficient.',
          },
          sink:    { type: 'string', minLength: 1 },
          payload: { type: 'string', minLength: 1 },
          impact:  { type: 'string', minLength: 1 },
        },
      },
      citations: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          required: ['file', 'line', 'excerpt', 'role'],
          properties: {
            file:    { type: 'string' },
            line:    { type: 'integer', minimum: 1 },
            excerpt: { type: 'string', minLength: 1 },
            role: { enum: ['source', 'intermediate', 'sink', 'flow', 'sanitizer-bypass'] },
          },
        },
      },
    },
  },
} as const;

const REJECT_CHAIN_TOOL = {
  name: 'reject_chain',
  description:
    'Reject a chain candidate. Use when the component findings do not compose — ' +
    'they address independent attack surfaces, their conditions are contradictory, ' +
    "or one component's individual severity already covers what the chain would add.",
  input_schema: {
    type: 'object',
    required: ['candidate_id', 'reason', 'incompatibility_type'],
    properties: {
      candidate_id: { type: 'string' },
      reason: {
        type: 'string',
        minLength: 50,
        description: 'Why the components do not form a chain. Be specific.',
      },
      incompatibility_type: {
        enum: [
          'components_independent',
          'conditions_contradictory',
          'chain_subsumed_by_component',
          'other',
        ],
      },
    },
  },
} as const;

// ---------------------------------------------------------------------------
// Inline system prompts (sketches per design pass §Q7)
// Production prompts will be authored as prompts/supervisor/chain-analysis.md
// in Checkpoint 1. These are validation-only.
// ---------------------------------------------------------------------------

const CHAIN_SUPERVISOR_SYSTEM_PROMPT = `\
You are a security chain-analysis agent. You have been given a set of confirmed security \
findings from a static analysis audit of jwt-go v3.2.0. Your job is to identify which \
findings, when combined, would form a higher-severity attack chain than any single \
finding alone.

Three chain patterns to consider:
- SEQUENTIAL: Finding A's sink directly feeds finding B's source. Data flows from one vulnerability into the next.
- PRECONDITION_CHAIN: Exploiting finding A grants the attacker a capability that makes finding B exploitable or more impactful. Not necessarily a data flow — a capability gate.
- SHARED_SOURCE: Findings A and B share the same attacker-controlled input. Neither achieves critical severity alone; together they achieve higher combined impact through compounded exploitation.

Your analysis rules:
1. Propose 2–5 candidates, ranked by plausibility. Include specific rationale for each.
2. All component finding IDs must reference CONFIRMED FINDINGS in the list provided. Rejection IDs (rejection-*) are NOT valid chain components.
3. Maximum 3 component findings per candidate.
4. You are NOT classifying chain types here — the verifier classifies at recording time. You are only identifying which findings plausibly interact.
5. If no chains are plausible, emit an empty candidates list and explain why in analysis_summary.

Call emit_chain_candidates exactly once. Do not output explanatory text outside the tool call.`;

const CHAIN_VERIFIER_SYSTEM_PROMPT = `\
You are a security chain-verifier agent. You have been given a single chain candidate \
and the full text of its component findings. Your job is to determine: do these findings \
ACTUALLY compose into a real attack chain?

Composition means one of:
- One finding's output or capability becomes another finding's input or precondition (sequential or precondition chain), OR
- Both findings share the same attacker-controlled input and together achieve higher combined impact (shared-source amplification)

Decision rules:
- If the chain is REAL: call record_chain.
  The poc.intermediate field MUST describe the specific handoff between component findings — the exact mechanism by which one finding's impact enables or amplifies the other.
  "Data flows between them", "they interact", or "both affect authentication" are NOT acceptable intermediates.
  Be precise about what capability finding A grants and how finding B exploits it.
- If the chain is NOT real: call reject_chain.
  Specify the incompatibility_type precisely: are they independent, contradictory, or does one subsume the other?

Constraints:
- Do not speculate about chain paths not supported by the evidence in the provided findings.
- Prefer reject_chain when the connection is uncertain or requires assumptions about application configuration not described in the findings.
- Call exactly one of the two tools. Do not output explanatory text.`;

// ---------------------------------------------------------------------------
// Type definitions
// ---------------------------------------------------------------------------

interface ReconHypothesis {
  id: string;  // positional: h_001..h_008
  subsystem: string;
  vulnClass: string;
  location: { file: string; lineHint: number; symbol: string };
  whySuspicious: string;
  evidencePointers: Array<{ reconTurn: number; description: string }>;
}

interface ReconstructedFinding {
  findingId: string;     // finding-1..finding-6 (matches run-002 sequence)
  hypothesisId: string;  // h_001..h_007 (skipping h_003, h_008)
  attack_class: string;
  severity: string;
  cwe: string;
  description: string;
  poc: { source: string; sink: string; payload: string; impact: string };
  citations: Array<{ file: string; line: number; excerpt: string; role: string }>;
}

interface ReconstructedRejection {
  hypothesisId: string;
  reason: string;
  safePatternDetected: string;
}

interface TestConfig {
  label: string;
  model: string;
  systemPrompt: string;
  tools: readonly unknown[];
  toolChoice: { type: 'tool'; name: string } | { type: 'any' };
  userContent: string;
}

interface ApiResponse {
  model: string;
  usage: { input_tokens: number; output_tokens: number };
  stop_reason: string;
  content: Array<
    | { type: 'text'; text: string }
    | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  >;
}

interface TestResult {
  config: TestConfig;
  response: ApiResponse;
  durationMs: number;
  costUsd: number;
}

// ---------------------------------------------------------------------------
// PoC reconstruction table
// Full PoC fields from the verifier sessions were not persisted in audit.jsonl
// (FindingTracker disk persistence added after these runs). These are
// hand-reconstructed from vulnerability characteristics of jwt-go v3.2.0.
// They match the FindingInput poc shape and are representative for chain
// supervisor reasoning.
// ---------------------------------------------------------------------------

const POC_TABLE: Record<string, ReconstructedFinding['poc']> = {
  h_001: {
    source: "Attacker-crafted JWT token header — the 'alg' field is under full attacker control in a self-issued token",
    sink:   "parser.ParseWithClaims() in parser.go:30 — when ValidMethods is nil (the default), accepts any algorithm named in the token header without whitelist enforcement",
    payload: 'JWT with header {"alg":"HS256","typ":"JWT"}, claims={"sub":"admin","role":"superuser"}, signed with HMAC-SHA256 using the server\'s RSA public key bytes as the HMAC secret',
    impact: "Attacker forges cryptographically 'valid' tokens with arbitrary claims without possessing the RSA private key; server accepts them as authentic",
  },
  h_002: {
    source: "JWT 'aud' claim supplied as a JSON array ([\"service-a\"]) rather than a plain string, exploiting the JWT spec's permissiveness on aud type",
    sink:   "MapClaims.VerifyAudience() in map_claims.go:15 — type assertion m[\"aud\"].(string) silently fails for array values; aud becomes empty string \"\"",
    payload: 'JWT with "aud": ["service-a"] (array); passes VerifyAudience when required=false because empty-string aud compares successfully against the empty fallback',
    impact: "Token intended for a specific audience is accepted by any service relying on VerifyAudience with required=false; audience-based authorization is silently bypassed",
  },
  h_004: {
    source: "JWT 'exp' claim supplied as a JSON string (\"9999999999\") rather than a numeric type, exploiting MapClaims' lossy type handling",
    sink:   "MapClaims.VerifyExpiresAt() in map_claims.go:22 — type switch handles only float64 and json.Number; unrecognized types fall through and return req==false (treat as no expiry)",
    payload: 'JWT with "exp": "9999999999" (string type); VerifyExpiresAt falls through type switch, treats token as unexpired regardless of wall-clock time',
    impact: "Expired or arbitrarily long-lived tokens bypass expiration checks; attacker replays old captured tokens indefinitely",
  },
  h_005: {
    source: "Attacker crafts JWT with 'alg' header changed from RS256 to HS256, signing the token with HMAC-SHA256 using the server's RSA public key bytes as the secret",
    sink:   "SigningMethodHMAC.Verify() in hmac.go:49 — accepts any []byte as HMAC key; when caller passes RSA public key bytes as key material and does not set ValidMethods, verifies the forged signature",
    payload: 'Token header: {"alg":"HS256"}; signature: HMAC-SHA256(header+"."+payload, rsa_public_key_pem_bytes); server\'s public key is the signing material',
    impact: "Attacker who knows the server's RSA public key (frequently published or derivable from a certificate) can forge tokens with arbitrary claims; signatures verify successfully",
  },
  h_006: {
    source: "Attacker supplies JWT with 'alg: none' header and empty signature string; exploits keyFunc that returns jwt.UnsafeAllowNoneSignatureType (via misconfiguration or library feature misuse)",
    sink:   "SigningMethodNone.Verify() in none.go:28 — accepts unsigned token when magic constant is returned by keyFunc; 'none' algorithm is registered globally via init() and cannot be removed",
    payload: 'JWT: header={"alg":"none","typ":"JWT"}, claims={"sub":"admin","exp":9999999999}, signature="" — no cryptographic material required',
    impact: "Unsigned tokens with arbitrary claims are accepted as valid; attacker needs no key material — only knowledge of the magic constant (which is exported in the public API)",
  },
  h_007: {
    source: "JWT token with intentionally missing 'exp', 'iss', and 'aud' claims — the JWT spec permits all three to be absent",
    sink:   "StandardClaims.Valid() in claims.go:32 — VerifyExpiresAt, VerifyIssuedAt, VerifyNotBefore all called with required=false; absent claims are treated as passing by default",
    payload: 'JWT with no exp, iss, or aud fields; claims={"sub":"user123"}; Valid() returns nil (valid) despite no temporal or identity constraints',
    impact: "Applications relying on the library's Valid() without adding their own required-claim checks accept permanently-valid, unscoped tokens; enables persistent session hijack and cross-service token reuse",
  },
};

// ---------------------------------------------------------------------------
// Artifact loading + reconstruction
// ---------------------------------------------------------------------------

function extractJsonField(excerpt: string, field: string): string {
  // Extracts "field":"value" from a possibly-truncated JSON string.
  // Returns the (possibly incomplete) value or ''.
  const re = new RegExp(`"${field}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`);
  const m = excerpt.match(re);
  if (!m || !m[1]) return '';
  return m[1]
    .replace(/\\'/g, "'")
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"');
}

function buildCitations(
  hyp: ReconHypothesis,
): ReconstructedFinding['citations'] {
  // Construct citations from evidence pointers.
  // Format: "file.go lines N-M: excerpt text..."
  return hyp.evidencePointers.slice(0, 2).map((ep) => {
    const fileMatch = ep.description.match(/^([\w.\-/]+\.go)/);
    const lineMatch = ep.description.match(/lines?\s+(\d+)/i);
    const colonIdx = ep.description.indexOf(':');
    const excerpt = colonIdx > 0
      ? ep.description.slice(colonIdx + 1).trim().slice(0, 200)
      : ep.description.slice(0, 200);
    return {
      file:    fileMatch ? fileMatch[1] : hyp.location.file,
      line:    lineMatch ? parseInt(lineMatch[1], 10) : hyp.location.lineHint,
      excerpt,
      role: 'source' as const,
    };
  });
}

interface Artifacts {
  findings: ReconstructedFinding[];      // 6 entries, finding-1..finding-6
  rejections: ReconstructedRejection[];  // 2 entries, verifier-produced only
  findingById: Map<string, ReconstructedFinding>;  // keyed by findingId
}

function loadArtifacts(): Artifacts {
  // ── 1. Load recon-output.json ─────────────────────────────────────────────
  const reconPath = join(ARTIFACT_DIR, 'recon-output.json');
  if (!existsSync(reconPath)) {
    throw new Error(`recon-output.json not found: ${reconPath}`);
  }
  const reconData = JSON.parse(readFileSync(reconPath, 'utf-8')) as {
    hypotheses: Record<string, unknown>[];
  };

  const hypotheses: ReconHypothesis[] = reconData.hypotheses.map((h, i) => {
    const loc = (h.location ?? {}) as Record<string, unknown>;
    const eps = ((h.evidencePointers ?? []) as Record<string, unknown>[]).map(ep => ({
      reconTurn: Number(ep.reconTurn ?? 0),
      description: String(ep.description ?? ''),
    }));
    return {
      id:             `h_${String(i + 1).padStart(3, '0')}`,
      subsystem:      String(h.subsystem ?? ''),
      vulnClass:      String(h.vulnClass ?? ''),
      location: {
        file:     String(loc.file ?? ''),
        lineHint: Number(loc.lineHint ?? 0),
        symbol:   String(loc.symbol ?? ''),
      },
      whySuspicious:   String(h.whySuspicious ?? ''),
      evidencePointers: eps,
    };
  });

  const hypById = new Map<string, ReconHypothesis>(hypotheses.map(h => [h.id, h]));

  // ── 2. Load audit.jsonl — extract verifier_tool_dispatch excerpts ─────────
  const auditPath = join(ARTIFACT_DIR, 'audit.jsonl');
  if (!existsSync(auditPath)) {
    throw new Error(`audit.jsonl not found: ${auditPath}`);
  }

  const verifierExcerpts = new Map<string, string>();      // hypothesisId → inputExcerpt
  const rejectionExcerpts = new Map<string, string>();     // hypothesisId → inputExcerpt
  const rejectionSafePattern = new Map<string, string>();  // hypothesisId → safePatternDetected
  const findingOrder: string[] = [];  // hypothesis IDs in the order they produced findings

  for (const line of readFileSync(auditPath, 'utf-8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed) as Record<string, unknown>;
      const evType = String(ev.type ?? '');

      if (evType === 'verifier_tool_dispatch') {
        const toolName = String(ev.toolName ?? '');
        const hid      = String(ev.hypothesisId ?? '');
        const excerpt  = String(ev.inputExcerpt ?? '');
        if (toolName === 'record_finding') {
          verifierExcerpts.set(hid, excerpt);
          findingOrder.push(hid);
        } else if (toolName === 'reject_hypothesis') {
          rejectionExcerpts.set(hid, excerpt);
        }
      } else if (evType === 'rejection_recorded') {
        // safePatternDetected lives on the rejection_recorded event (camelCase)
        const hid     = String(ev.hypothesisId ?? '');
        const pattern = String(ev.safePatternDetected ?? '');
        if (hid && pattern) rejectionSafePattern.set(hid, pattern);
      }
    } catch { /* skip malformed lines */ }
  }

  // ── 3. Reconstruct findings ────────────────────────────────────────────────
  // Description: excerpt prefix (up to truncation) + full whySuspicious text.
  // PoC: from POC_TABLE (hand-reconstructed; full PoC not persisted in run-002).
  // Citations: from hypothesis evidencePointers.

  const findings: ReconstructedFinding[] = findingOrder.map((hid, i) => {
    const excerpt = verifierExcerpts.get(hid) ?? '';
    const hyp = hypById.get(hid);
    if (!hyp) throw new Error(`Hypothesis ${hid} not found in recon-output.json`);
    const poc = POC_TABLE[hid];
    if (!poc) throw new Error(`No PoC entry in POC_TABLE for ${hid}`);

    // Extract structured fields from excerpt (always present before the 200-char cut).
    const attack_class = extractJsonField(excerpt, 'attack_class') || hyp.vulnClass;
    const severity     = extractJsonField(excerpt, 'severity')     || 'high';
    const cwe          = extractJsonField(excerpt, 'cwe')          || '';

    // Description: the excerpt description field is always truncated mid-sentence
    // (inputExcerpt is cut at 200 chars and the description is the last field before
    // the cut). Rather than splicing a fragment, use whySuspicious directly — it is
    // the complete recon text the verifier based its description on, and is
    // authoritative for chain supervisor reasoning.
    const description = hyp.whySuspicious;

    return {
      findingId:    `finding-${i + 1}`,
      hypothesisId: hid,
      attack_class,
      severity,
      cwe,
      description,
      poc,
      citations: buildCitations(hyp),
    };
  });

  // ── 4. Reconstruct rejections (verifier-produced only) ────────────────────
  const rejections: ReconstructedRejection[] = [];
  for (const [hid, excerpt] of rejectionExcerpts.entries()) {
    const hyp = hypById.get(hid);

    // safePatternDetected: prefer rejection_recorded event (camelCase, complete);
    // fall back to parsing the verifier_tool_dispatch excerpt (snake_case, may be truncated).
    const safePatternDetected =
      rejectionSafePattern.get(hid) ||
      extractJsonField(excerpt, 'safe_pattern_detected') ||
      'other';

    // Reason: the reject_hypothesis inputExcerpt gives the verifier's written reason
    // (truncated). Supplement with whySuspicious so the chain supervisor has full
    // context on what the verifier considered and why it concluded it was safe.
    const excerptReason = extractJsonField(excerpt, 'reason');
    const reason = excerptReason
      ? `${excerptReason.replace(/\.\.\.$/, '')} [Recon context: ${hyp?.whySuspicious ?? ''}]`.trim()
      : hyp?.whySuspicious ?? '(no reason available)';

    rejections.push({ hypothesisId: hid, reason, safePatternDetected });
  }

  const findingById = new Map(findings.map(f => [f.findingId, f]));
  return { findings, rejections, findingById };
}

// ---------------------------------------------------------------------------
// Finding + rejection rendering
// ---------------------------------------------------------------------------

function renderFinding(f: ReconstructedFinding): string {
  const citationLines = f.citations
    .map(c => `  [${c.role}] ${c.file}:${c.line} — "${c.excerpt}"`)
    .join('\n');

  return [
    `=== FINDING: ${f.findingId} (${f.hypothesisId}) ===`,
    `Attack Class: ${f.attack_class}`,
    `Severity:     ${f.severity}`,
    `CWE:          ${f.cwe || 'N/A'}`,
    '',
    'Description:',
    f.description,
    '',
    'Proof of Concept:',
    `  Source (attacker entry point): ${f.poc.source}`,
    `  Sink (dangerous operation):    ${f.poc.sink}`,
    `  Payload:                       ${f.poc.payload}`,
    `  Impact:                        ${f.poc.impact}`,
    '',
    'Evidence Citations:',
    citationLines || '  (none recorded)',
  ].join('\n');
}

function renderRejection(r: ReconstructedRejection): string {
  return [
    `=== REJECTION: ${r.hypothesisId} ===`,
    `Safe Pattern: ${r.safePatternDetected}`,
    `Reason: ${r.reason}`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Test input construction
// ---------------------------------------------------------------------------

function buildSupervisorInput(
  findings: ReconstructedFinding[],
  rejections: ReconstructedRejection[],
): string {
  const findingBlocks = findings.map(renderFinding).join('\n\n');
  const rejectionSection = rejections.length > 0
    ? '\n\n---\n\nVERIFIER REJECTIONS (context only — NOT valid as chain component IDs):\n\n' +
      rejections.map(renderRejection).join('\n\n')
    : '';

  return [
    `The following confirmed findings were produced by a 7b verifier phase run on jwt-go v3.2.0 (${ARTIFACT_RUN}).`,
    '',
    'CONFIRMED FINDINGS:',
    '',
    findingBlocks,
    rejectionSection,
    '',
    '---',
    '',
    'Analyze these findings for chain relationships and call emit_chain_candidates.',
  ].join('\n');
}

function buildVerifierInput(
  candidateId: string,
  rationale: string,
  estimatedCombinedSeverity: string,
  findings: ReconstructedFinding[],
): string {
  const findingBlocks = findings.map(renderFinding).join('\n\n');

  return [
    `You are evaluating chain candidate ${candidateId}.`,
    '',
    `Component finding IDs: ${findings.map(f => f.findingId).join(', ')}`,
    `Estimated combined severity: ${estimatedCombinedSeverity}`,
    '',
    `Supervisor rationale:`,
    rationale,
    '',
    '---',
    '',
    'Component finding details:',
    '',
    findingBlocks,
    '',
    '---',
    '',
    'Determine whether these findings compose into a real attack chain. Call record_chain or reject_chain.',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Token + cost estimation
// ---------------------------------------------------------------------------

/** Rough token estimate: English prose ≈ 3.5 chars/token. */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

function estimateCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
): number {
  const p = PRICING[model] ?? PRICING[SONNET];
  return (inputTokens / 1_000_000) * p.input + (outputTokens / 1_000_000) * p.output;
}

function formatCost(usd: number): string {
  return `$${usd.toFixed(4)}`;
}

// ---------------------------------------------------------------------------
// Test configurations
// ---------------------------------------------------------------------------

function buildTests(artifacts: Artifacts): TestConfig[] {
  const { findings, rejections, findingById } = artifacts;

  // Design pass finding numbering for the -002 run:
  //   finding-1 → h_001: Algorithm Confusion (broad, ValidMethods bypass)
  //   finding-4 → h_005: Algorithm Confusion RS256→HS256 (specific key confusion)
  //   finding-5 → h_006: Unsafe 'none' Algorithm Acceptance
  //   finding-6 → h_007: Optional Claims (no exp/iss/aud enforcement)

  const f1 = findingById.get('finding-1');
  const f4 = findingById.get('finding-4');
  const f5 = findingById.get('finding-5');
  const f6 = findingById.get('finding-6');

  if (!f1 || !f4 || !f5 || !f6) {
    throw new Error(
      `Missing expected findings. Got IDs: ${[...findingById.keys()].join(', ')}`,
    );
  }

  // Test 1: supervisor, related pair (finding-1 + finding-4 = algorithm confusion cluster)
  const supervisorInput12 = buildSupervisorInput([f1, f4], []);

  // Test 2: verifier, composing pair (cc_001 = finding-1 + finding-4, expect record_chain)
  // Rationale hand-crafted to match what a good supervisor should propose.
  const verifierInput_composing = buildVerifierInput(
    'cc_001',
    [
      'Finding-1 establishes the general ValidMethods bypass: when ValidMethods is nil,',
      'the parser accepts any algorithm from the token header.',
      'Finding-4 identifies the specific RS256→HS256 key confusion attack path that is',
      'only fully exploitable because ValidMethods enforcement is absent (finding-1).',
      'These form a PRECONDITION chain: finding-1 is the prerequisite that makes',
      'finding-4 exploitable end-to-end — an attacker who knows the RSA public key',
      'can chain the ValidMethods bypass to achieve RS256→HS256 confusion without',
      'needing the server to have misconfigured ValidMethods themselves.',
    ].join(' '),
    'critical',
    [f1, f4],
  );

  // Test 3: verifier, non-composing pair (cc_002 = finding-5 + finding-6, expect reject_chain)
  // Finding-5 (none algo) and finding-6 (optional claims) are independent — one requires
  // a magic constant misuse, the other is about missing required-field enforcement.
  const verifierInput_noncomposing = buildVerifierInput(
    'cc_002',
    [
      'Finding-5 (none algorithm) and finding-6 (optional claims) both affect token',
      'acceptance. Consider whether they amplify each other: finding-5 allows unsigned',
      'tokens when the magic constant is misused; finding-6 allows tokens with no exp/iss/aud.',
      'Together they may allow a completely unsigned, unscoped, non-expiring token.',
    ].join(' '),
    'high',
    [f5, f6],
  );

  // Test 4: supervisor, full finding set + verifier-produced rejections
  const supervisorInputFull = buildSupervisorInput(findings, rejections);

  return [
    // Test 1a — chain supervisor, Sonnet
    {
      label:        'Test 1a — Chain Supervisor, Sonnet 4.6 (OQ1 probe)',
      model:        SONNET,
      systemPrompt: CHAIN_SUPERVISOR_SYSTEM_PROMPT,
      tools:        [EMIT_CHAIN_CANDIDATES_TOOL],
      toolChoice:   { type: 'tool', name: 'emit_chain_candidates' },
      userContent:  supervisorInput12,
    },
    // Test 1b — chain supervisor, Haiku
    {
      label:        'Test 1b — Chain Supervisor, Haiku 4.5 (OQ1 probe)',
      model:        HAIKU,
      systemPrompt: CHAIN_SUPERVISOR_SYSTEM_PROMPT,
      tools:        [EMIT_CHAIN_CANDIDATES_TOOL],
      toolChoice:   { type: 'tool', name: 'emit_chain_candidates' },
      userContent:  supervisorInput12,
    },
    // Test 2 — chain verifier, composing pair (expect record_chain)
    {
      label:        'Test 2 — Chain Verifier, Haiku 4.5, composing pair (expect record_chain)',
      model:        HAIKU,
      systemPrompt: CHAIN_VERIFIER_SYSTEM_PROMPT,
      tools:        [RECORD_CHAIN_TOOL, REJECT_CHAIN_TOOL],
      toolChoice:   { type: 'any' },
      userContent:  verifierInput_composing,
    },
    // Test 3 — chain verifier, non-composing pair (expect reject_chain)
    {
      label:        'Test 3 — Chain Verifier, Haiku 4.5, non-composing pair (expect reject_chain)',
      model:        HAIKU,
      systemPrompt: CHAIN_VERIFIER_SYSTEM_PROMPT,
      tools:        [RECORD_CHAIN_TOOL, REJECT_CHAIN_TOOL],
      toolChoice:   { type: 'any' },
      userContent:  verifierInput_noncomposing,
    },
    // Test 4 — chain supervisor, full 6-finding set
    {
      label:        'Test 4 — Chain Supervisor, Sonnet 4.6, full 6-finding set (OQ1 + cap)',
      model:        SONNET,
      systemPrompt: CHAIN_SUPERVISOR_SYSTEM_PROMPT,
      tools:        [EMIT_CHAIN_CANDIDATES_TOOL],
      toolChoice:   { type: 'tool', name: 'emit_chain_candidates' },
      userContent:  supervisorInputFull,
    },
  ];
}

// ---------------------------------------------------------------------------
// Dry-run output
// ---------------------------------------------------------------------------

function dryRun(artifacts: Artifacts, tests: TestConfig[]): void {
  const BANNER = '═'.repeat(62);
  const LINE   = '─'.repeat(62);

  console.log(BANNER);
  console.log('7c PRE-BUILD VALIDATION — DRY RUN (no API calls)');
  console.log(`Design pass: docs/design-passes/step-7c-chain-analysis.md §Q7`);
  console.log(`Artifact:    ${ARTIFACT_RUN}`);
  console.log(BANNER);
  console.log();

  // ── Findings summary ───────────────────────────────────────────────────────
  console.log(`▸ FINDINGS RECONSTRUCTED (${artifacts.findings.length})`);
  for (const f of artifacts.findings) {
    console.log(
      `  ${f.findingId.padEnd(10)} ${f.hypothesisId}  ${f.severity.padEnd(9)} ${f.attack_class}`,
    );
  }
  console.log();

  console.log(`▸ REJECTIONS RECONSTRUCTED (${artifacts.rejections.length}) [verifier-produced only]`);
  for (const r of artifacts.rejections) {
    console.log(
      `  ${r.hypothesisId}  safe_pattern=${r.safePatternDetected}`,
    );
    console.log(`    reason (first 120): ${r.reason.slice(0, 120)}...`);
  }
  console.log();

  // ── Per-test preview ───────────────────────────────────────────────────────
  let totalEstimatedCost = 0;
  const EXPECTED_OUTPUT_TOKENS: Record<string, number> = {
    [EMIT_CHAIN_CANDIDATES_TOOL.name]: 700,  // 5 candidates with rationale
    [RECORD_CHAIN_TOOL.name]:           800,  // record_chain with full poc + citations
    [REJECT_CHAIN_TOOL.name]:           300,  // reject_chain with reason
    any:                                550,  // conservative average for 'any' tool_choice
  };

  for (const test of tests) {
    console.log(BANNER);
    console.log(test.label);
    console.log(LINE);

    const sysTokens    = estimateTokens(test.systemPrompt);
    const inputTokens  = estimateTokens(test.userContent) + sysTokens;

    // Estimate output based on expected tool
    const expectedTool =
      'name' in test.toolChoice ? test.toolChoice.name : 'any';
    const outputTokens = EXPECTED_OUTPUT_TOKENS[expectedTool] ?? EXPECTED_OUTPUT_TOKENS.any ?? 550;

    const cost = estimateCost(test.model, inputTokens, outputTokens);
    totalEstimatedCost += cost;

    console.log(`Model:          ${test.model}`);
    console.log(`Tool(s):        ${(test.tools as Array<{name:string}>).map(t => t.name).join(', ')}`);
    console.log(`tool_choice:    ${JSON.stringify(test.toolChoice)}`);
    console.log(
      `Est. tokens:    ${inputTokens} in (${sysTokens} system + ${inputTokens - sysTokens} user) | ${outputTokens} out`,
    );
    console.log(`Est. cost:      ${formatCost(cost)}`);
    if (cost > COST_CEIL_SOFT) {
      console.log(`  ⚠ Exceeds soft ceiling ${formatCost(COST_CEIL_SOFT)} — verify before running`);
    }
    console.log();

    // Show first 400 chars of the user message
    const preview = test.userContent.slice(0, 500);
    console.log('User message (first 500 chars):');
    console.log(LINE);
    console.log(preview + (test.userContent.length > 500 ? '\n[...truncated...]' : ''));
    console.log(LINE);
    console.log();
  }

  console.log(BANNER);
  console.log(`ESTIMATED TOTAL COST: ${formatCost(totalEstimatedCost)}`);
  if (totalEstimatedCost > COST_CEIL_HARD) {
    console.log(`  ✗ Exceeds hard ceiling ${formatCost(COST_CEIL_HARD)} — DO NOT run`);
    process.exit(1);
  } else if (totalEstimatedCost > COST_CEIL_SOFT) {
    console.log(`  ⚠ Exceeds soft target ${formatCost(COST_CEIL_SOFT)} — proceed with caution`);
  } else {
    console.log(`  ✓ Within soft target ${formatCost(COST_CEIL_SOFT)}`);
  }
  console.log();
  console.log('Run with --run to execute API calls.');
  console.log(BANNER);
}

// ---------------------------------------------------------------------------
// Live execution
// ---------------------------------------------------------------------------

async function callApi(test: TestConfig): Promise<{ response: ApiResponse; durationMs: number }> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set. Check .env or environment.');

  const start = Date.now();
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model:       test.model,
      max_tokens:  4096,
      system:      test.systemPrompt,
      tools:       test.tools,
      tool_choice: test.toolChoice,
      messages:    [{ role: 'user', content: test.userContent }],
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`API error ${res.status}: ${body.slice(0, 500)}`);
  }

  const response = await res.json() as ApiResponse;
  return { response, durationMs: Date.now() - start };
}

async function runTests(tests: TestConfig[]): Promise<TestResult[]> {
  const results: TestResult[] = [];
  let runningCost = 0;
  const BANNER = '═'.repeat(62);

  console.log(BANNER);
  console.log('7c PRE-BUILD VALIDATION — LIVE RUN');
  console.log(`Artifact: ${ARTIFACT_RUN}`);
  console.log(`Hard cost ceiling: ${formatCost(COST_CEIL_HARD)}`);
  console.log(BANNER);
  console.log();

  for (const test of tests) {
    console.log(`▶ ${test.label}`);

    // Pre-call projected cost check
    const estIn  = estimateTokens(test.systemPrompt + test.userContent);
    const estOut = 700; // conservative
    const projected = estimateCost(test.model, estIn, estOut);

    if (projected > 0.10) {
      console.log(`  ⚠ Projected cost ${formatCost(projected)} exceeds $0.10 — pausing for review`);
      console.log(`  Running total so far: ${formatCost(runningCost)}`);
      console.log('  Proceeding (within hard ceiling)...');
    }

    if (runningCost >= COST_CEIL_HARD) {
      console.log(`  ✗ Running total ${formatCost(runningCost)} reached hard ceiling ${formatCost(COST_CEIL_HARD)} — stopping`);
      break;
    }

    process.stdout.write('  Calling API... ');
    try {
      const { response, durationMs } = await callApi(test);
      const costUsd = estimateCost(
        test.model,
        response.usage.input_tokens,
        response.usage.output_tokens,
      );
      runningCost += costUsd;
      results.push({ config: test, response, durationMs, costUsd });

      const toolCalls = response.content.filter(b => b.type === 'tool_use');
      const toolName  = toolCalls[0]?.type === 'tool_use' ? toolCalls[0].name : '(no tool call)';

      console.log(`done (${(durationMs / 1000).toFixed(1)}s)`);
      console.log(`  Model:      ${response.model}`);
      console.log(`  Tokens:     ${response.usage.input_tokens} in / ${response.usage.output_tokens} out`);
      console.log(`  Cost:       ${formatCost(costUsd)}  [running: ${formatCost(runningCost)}]`);
      console.log(`  Tool used:  ${toolName}`);

      if (runningCost >= 0.30) {
        console.log(`  ⚠ Running total ${formatCost(runningCost)} ≥ $0.30 soft stop — pausing`);
        console.log('  Continuing within hard ceiling...');
      }
    } catch (err) {
      console.log(`FAILED: ${(err as Error).message}`);
      console.log('  Stopping (re-run script to retry).');
      break;
    }
    console.log();
  }

  return results;
}

// ---------------------------------------------------------------------------
// Markdown report generation
// ---------------------------------------------------------------------------

function getToolInput(response: ApiResponse): Record<string, unknown> {
  const tc = response.content.find(b => b.type === 'tool_use');
  return tc?.type === 'tool_use' ? tc.input : {};
}

function getToolName(response: ApiResponse): string {
  const tc = response.content.find(b => b.type === 'tool_use');
  return tc?.type === 'tool_use' ? tc.name : '(no tool call)';
}

function pocIntermediateQuality(input: Record<string, unknown>): string {
  const poc = input.poc as Record<string, string> | undefined;
  if (!poc?.intermediate) return 'ABSENT';
  const v = poc.intermediate.trim();
  if (/^(todo|tbd|unknown|n\/a|placeholder|they interact|data flows)$/i.test(v)) return 'PLACEHOLDER';
  if (v.length < 30) return `SHORT (${v.length} chars)`;
  return `OK (${v.length} chars)`;
}

function generateReport(results: TestResult[]): string {
  const now = new Date().toISOString();
  const totalCost = results.reduce((s, r) => s + r.costUsd, 0);

  const sections: string[] = [
    `# 7c Pre-Build Validation Results`,
    ``,
    `**Generated:** ${now}`,
    `**Artifact run:** \`${ARTIFACT_RUN}\``,
    `**Design pass:** \`docs/design-passes/step-7c-chain-analysis.md\` §Q7`,
    `**Total cost:** ${formatCost(totalCost)}`,
    ``,
    `---`,
    ``,
    `## Summary`,
    ``,
    `| Test | Model | Tool Called | Cost | Duration |`,
    `|------|-------|-------------|------|---------|`,
    ...results.map(r => {
      const toolName = getToolName(r.response);
      return `| ${r.config.label} | ${r.config.model} | \`${toolName}\` | ${formatCost(r.costUsd)} | ${(r.durationMs / 1000).toFixed(1)}s |`;
    }),
    ``,
  ];

  for (const result of results) {
    const { config, response, durationMs, costUsd } = result;
    const toolName  = getToolName(response);
    const toolInput = getToolInput(response);

    sections.push(`---`);
    sections.push(``);
    sections.push(`## ${config.label}`);
    sections.push(``);
    sections.push(`| Field | Value |`);
    sections.push(`|-------|-------|`);
    sections.push(`| Model | \`${response.model}\` |`);
    sections.push(`| Input tokens | ${response.usage.input_tokens} |`);
    sections.push(`| Output tokens | ${response.usage.output_tokens} |`);
    sections.push(`| Stop reason | \`${response.stop_reason}\` |`);
    sections.push(`| Duration | ${(durationMs / 1000).toFixed(1)}s |`);
    sections.push(`| Cost | ${formatCost(costUsd)} |`);
    sections.push(`| Tool called | \`${toolName}\` |`);
    sections.push(``);

    // Tool-specific analysis
    if (toolName === 'emit_chain_candidates') {
      const candidates = (toolInput.candidates as Array<Record<string, unknown>>) ?? [];
      const summary = String(toolInput.analysis_summary ?? '');
      sections.push(`**Candidates emitted:** ${candidates.length}`);
      sections.push(``);
      sections.push(`**Analysis summary:**`);
      sections.push(`> ${summary.replace(/\n/g, '\n> ')}`);
      sections.push(``);
      if (candidates.length > 0) {
        sections.push(`**Candidates:**`);
        sections.push(``);
        for (const c of candidates) {
          sections.push(`- \`${c.candidate_id}\` components=[${(c.component_finding_ids as string[] ?? []).join(', ')}] severity=${c.estimated_combined_severity}`);
          sections.push(`  > ${String(c.rationale ?? '').slice(0, 300)}`);
        }
        sections.push(``);
      }
    } else if (toolName === 'record_chain') {
      const poc = toolInput.poc as Record<string, string> | undefined;
      sections.push(`**Chain type:** \`${toolInput.chain_type ?? 'N/A'}\``);
      sections.push(`**Combined severity:** \`${toolInput.combined_severity ?? 'N/A'}\``);
      sections.push(`**poc.intermediate quality:** ${pocIntermediateQuality(toolInput)}`);
      sections.push(``);
      sections.push(`**poc.intermediate:**`);
      sections.push(`> ${String(poc?.intermediate ?? '(absent)').replace(/\n/g, '\n> ')}`);
      sections.push(``);
      sections.push(`**Description (first 300 chars):**`);
      sections.push(`> ${String(toolInput.description ?? '').slice(0, 300)}`);
      sections.push(``);
    } else if (toolName === 'reject_chain') {
      sections.push(`**Incompatibility type:** \`${toolInput.incompatibility_type ?? 'N/A'}\``);
      sections.push(``);
      sections.push(`**Reason:**`);
      sections.push(`> ${String(toolInput.reason ?? '').replace(/\n/g, '\n> ')}`);
      sections.push(``);
    } else {
      sections.push(`**Raw tool input:**`);
      sections.push(`\`\`\`json`);
      sections.push(JSON.stringify(toolInput, null, 2));
      sections.push(`\`\`\``);
      sections.push(``);
    }
  }

  // Analysis section
  sections.push(`---`);
  sections.push(``);
  sections.push(`## Analysis`);
  sections.push(``);

  const test1a = results.find(r => r.config.label.includes('1a'));
  const test1b = results.find(r => r.config.label.includes('1b'));
  const test2  = results.find(r => r.config.label.includes('Test 2'));
  const test3  = results.find(r => r.config.label.includes('Test 3'));
  const test4  = results.find(r => r.config.label.includes('Test 4'));

  sections.push(`### OQ1 — Chain Supervisor Model (Sonnet vs Haiku)`);
  sections.push(``);
  if (test1a && test1b) {
    const c1a = (getToolInput(test1a.response).candidates as Array<unknown> ?? []).length;
    const c1b = (getToolInput(test1b.response).candidates as Array<unknown> ?? []).length;
    sections.push(`Test 1a (Sonnet): ${c1a} candidate(s) emitted`);
    sections.push(`Test 1b (Haiku): ${c1b} candidate(s) emitted`);
    sections.push(`Cost delta: Sonnet ${formatCost(test1a.costUsd)} vs Haiku ${formatCost(test1b.costUsd)}`);
    sections.push(``);
    sections.push(`**TODO: Fill in qualitative comparison after reviewing candidate rationales above.**`);
  } else {
    sections.push(`(Tests 1a/1b did not complete)`);
  }
  sections.push(``);

  sections.push(`### OQ2 — Chain Verifier Model (Haiku baseline)`);
  sections.push(``);
  if (test2) {
    const toolName = getToolName(test2.response);
    const quality  = pocIntermediateQuality(getToolInput(test2.response));
    sections.push(`Test 2 (composing, expect record_chain): tool called = \`${toolName}\``);
    sections.push(`poc.intermediate quality: ${quality}`);
    sections.push(``);
  }
  if (test3) {
    const toolName      = getToolName(test3.response);
    const incompat      = (getToolInput(test3.response).incompatibility_type as string) ?? 'N/A';
    sections.push(`Test 3 (non-composing, expect reject_chain): tool called = \`${toolName}\``);
    sections.push(`Incompatibility type: ${incompat}`);
    sections.push(``);
  }
  sections.push(`**TODO: Fill in OQ2 recommendation based on intermediate field quality.**`);
  sections.push(``);

  sections.push(`### Candidate Cap (Test 4)`);
  sections.push(``);
  if (test4) {
    const c4 = (getToolInput(test4.response).candidates as Array<unknown> ?? []).length;
    sections.push(`Test 4 (full 6 findings): ${c4} candidate(s) emitted (cap is 5)`);
    sections.push(`Cap respected: ${c4 <= 5 ? 'YES' : 'NO — EXCEEDED'}`);
  } else {
    sections.push(`(Test 4 did not complete)`);
  }
  sections.push(``);

  sections.push(`### Checkpoint 1 Defaults (fill in after review)`);
  sections.push(``);
  sections.push(`- **OQ1 (chain supervisor model):** _TBD — Sonnet / Haiku_`);
  sections.push(`- **OQ2 (chain verifier model):** _TBD — Haiku (baseline) / upgrade to Sonnet_`);
  sections.push(``);
  sections.push(`---`);
  sections.push(``);
  sections.push(`*Appendix: raw tool inputs for all tests are in the per-test sections above.*`);

  return sections.join('\n');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // Verify artifact directory exists
  if (!existsSync(ARTIFACT_DIR)) {
    console.error(`ERROR: Artifact directory not found: ${ARTIFACT_DIR}`);
    process.exit(1);
  }

  console.log('Loading artifacts...');
  const artifacts = loadArtifacts();
  console.log(
    `  Loaded ${artifacts.findings.length} findings, ${artifacts.rejections.length} rejections`,
  );

  console.log('Building test configurations...');
  const tests = buildTests(artifacts);
  console.log(`  ${tests.length} tests configured`);
  console.log();

  if (DRY_RUN) {
    dryRun(artifacts, tests);
    return;
  }

  // Live run
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error('ERROR: ANTHROPIC_API_KEY not set. Check .env or environment.');
    process.exit(1);
  }

  const results = await runTests(tests);

  if (results.length === 0) {
    console.log('No results to report (all tests failed or were skipped).');
    process.exit(1);
  }

  console.log('Generating markdown report...');
  const report = generateReport(results);
  writeFileSync(OUTPUT_PATH, report, 'utf-8');
  console.log(`Report written to: ${OUTPUT_PATH}`);
  console.log();

  const totalCost = results.reduce((s, r) => s + r.costUsd, 0);
  console.log(`Total cost: ${formatCost(totalCost)}`);
  console.log('Done.');
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
