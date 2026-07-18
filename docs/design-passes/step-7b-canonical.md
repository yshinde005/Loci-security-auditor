**Status:** Implemented 2026-05-16, validated 2026-05-18 with the
Step 7 corrective applied. See `verifier-agent-design.md`
addendum and validation section for the full history.

# Design Pass — Step 7b (Canonical): Per-Hypothesis Verifier Sessions

## Goal

Replace the (now-reverted) triage architecture with the canonical
per-hypothesis verifier design from
`docs/design-passes/verifier-agent-design.md`. The recon agent
produces a hypothesis list. The orchestrator iterates that list,
launching one verifier session per hypothesis. Each verifier session
is its own isolated conversation: it sees one hypothesis, the
relevant code pre-fetched by the orchestrator, and must call exactly
one of `record_finding` or `reject_hypothesis`. No executor access,
no investigation tools, no deep phase.

This architecture was validated empirically on 2026-05-12 with four
real API calls costing $0.05 total, confirming that
`tool_choice: 'any'` plus the binary tool surface reliably forces
commitment in both Sonnet and Haiku.

## Scope

**In scope for 7b:**
- Verifier agent loop (its own file, peer to supervisor loop)
- `record_finding` schema — adapt the existing supervisor's
  schema; the canonical design says "kept, but with stricter
  required fields"
- `reject_hypothesis` tool definition (new)
- Per-hypothesis context construction: orchestrator pre-fetches
  code via the executor before launching each verifier session
- Orchestrator wiring: recon → for each hypothesis → verifier →
  collect findings
- Verifier prompt (markdown file in `prompts/verifier/`)
- Haiku as default verifier model; configurable
- Cost/timing instrumentation per verifier session
- Tests

**Out of scope for 7b:**
- Chain agent (7c)
- Updated final report generation that includes rejection rationales
- A/B flag for old-vs-new architecture (the old architecture is
  being deleted, not preserved)
- Phase-budget restructuring beyond what's needed for verifier
  cost accounting

## Files

### `packages/auditor/src/tools/reject-hypothesis.ts` (new)

**Purpose:** Tool definition for the verifier's "this isn't a bug"
verdict.

**Exports:**
- `REJECT_HYPOTHESIS_TOOL: ToolDefinition`
- `RejectHypothesisInput: interface`
- `SafePatternKind: 'sanitizer' | 'trust_boundary' | 'type_check' | 'unreachable_sink' | 'input_not_attacker_controlled' | 'other'`

**Schema:**
```typescript
{
  name: 'reject_hypothesis',
  description: 'Reject a hypothesis. Use when the code does not exhibit the suspected vulnerability — a sanitizer is present, the sink is unreachable, a type check prevents the attack, etc. Provide a specific reason citing the code that makes the attack impossible.',
  input_schema: {
    type: 'object',
    properties: {
      hypothesis_id: { type: 'string', pattern: HYPOTHESIS_ID_PATTERN },
      reason: { type: 'string', minLength: 50 },
      safe_pattern_detected: {
        type: 'string',
        enum: ['sanitizer', 'trust_boundary', 'type_check', 'unreachable_sink', 'input_not_attacker_controlled', 'other'],
        description: 'Optional categorization of why the code is safe.'
      },
      safe_pattern_citation: {
        type: 'object',
        properties: {
          file: { type: 'string' },
          line: { type: 'integer', minimum: 1 },
          excerpt: { type: 'string', minLength: 1 }
        },
        required: ['file', 'line', 'excerpt'],
        description: 'Required when safe_pattern_detected is set. Cites the specific code making the attack impossible.'
      }
    },
    required: ['hypothesis_id', 'reason']
  }
}
```

**Key decisions:**
- `reason` minLength 50 forces substance, not "looks fine."
- `safe_pattern_detected` is optional but if set must include
  `safe_pattern_citation` — handler-enforced, not schema-enforced
  (conditional requirement).
- `hypothesis_id` ties the rejection back to the recon-emitted
  hypothesis for audit-log reconstruction.

### `packages/auditor/src/tools/record-finding.ts` (modify, not new)

The existing `record_finding` schema in
`packages/auditor/src/tools/record-finding.ts` (or wherever it
currently lives — investigate during the assessment step of the
build prompt) is preserved. The canonical design says the
verifier's `record_finding` has "stricter required fields"
relative to the original supervisor's. Specifically:

- Add `hypothesis_id` as a required field (matching
  `HYPOTHESIS_ID_PATTERN`). Ties the finding to the originating
  hypothesis.
- All four PoC fields (`source`, `sink`, `payload`, `impact`)
  remain required and non-trivial per the existing
  auto-downgrade rules in `findings.json` finding tracker.

If the existing supervisor flow also uses `record_finding`,
adding a required `hypothesis_id` is a breaking change. Two
options to resolve:
- **Option A**: make `hypothesis_id` required for verifier
  sessions, leave it optional in the schema, validate at the
  router level when the call comes from the verifier router
- **Option B**: split into `record_finding` (recon/general) and
  `record_finding_for_hypothesis` (verifier-specific)

**Recommendation: Option A.** The schema stays one tool. The
verifier's router rejects calls without `hypothesis_id`. Cleaner
than a tool split.

### `packages/auditor/src/tool-router/verifier.ts` (new)

**Purpose:** Tool dispatch for verifier sessions. Two tools only.

**Exports:**
- `VerifierToolRouter` class
- `VerifierToolRouterDeps` interface

**Shape:**
```typescript
interface VerifierToolRouterDeps {
  hypothesisId: string;        // the hypothesis being verified
  findingTracker: FindingTracker;
  runId: string;
  logger?: AuditLogger;
}

class VerifierToolRouter {
  constructor(deps: VerifierToolRouterDeps);
  getActiveTools(): ToolDefinition[];   // returns [RECORD_FINDING, REJECT_HYPOTHESIS]
  dispatch(call: ToolCall): Promise<ToolResult>;
  get verdictReached(): boolean;        // true after either tool succeeded
  get verdict(): 'finding' | 'rejection' | null;
}
```

**Key decisions:**
- The router is constructed fresh per hypothesis. State is
  per-session.
- After the first successful tool call (either `record_finding`
  or `reject_hypothesis`), `verdictReached` becomes `true` and
  subsequent calls return an error. This is a soft constraint —
  `tool_choice: 'any'` plus the prompt should mean the model
  calls one tool and stops, but defensive enforcement is cheap.
- The router has no executor reference. Verifier cannot read
  code via tool calls. The executor pre-fetch happens
  orchestrator-side, before the verifier session starts.

### `packages/auditor/src/verifier-loop/loop.ts` (new)

**Purpose:** Drive a single verifier conversation. Send one
provider call, dispatch the resulting tool call, return the
verdict.

**Exports:**
- `VerifierLoop` class
- `VerifierLoopDeps` interface
- `VerifierRunResult` interface

**Shape:**
```typescript
interface VerifierLoopDeps {
  provider: Provider;
  model: string;                    // default 'claude-haiku-4-5-20251001'
  systemPrompt: string;             // loaded from prompts/verifier/main.md
  userMessage: string;              // hypothesis + pre-fetched code
  router: VerifierToolRouter;
  maxTokens: number;                // small — verifier output is one tool call
  logger?: AuditLogger;
}

interface VerifierRunResult {
  verdict: 'finding' | 'rejection' | 'no_call';
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  hypothesisId: string;
}
```

**Loop logic:**
- One provider call with `tool_choice: { type: 'any' }` (forces
  one of the tools, model picks which). NOT
  `tool_choice: 'auto'`.
- If response has zero tool calls (model ignored the
  instruction): return `verdict: 'no_call'`. Per the canonical
  design (line 169-172): "If the verifier produces no tool call
  (shouldn't happen given the prompt, but model can ignore
  instructions), the orchestrator treats this as
  `reject_hypothesis(reason="verifier did not respond")` and
  moves on."
- If response has multiple tool calls: dispatch only the first,
  log a warning, return that verdict. Multiple calls shouldn't
  happen with `tool_choice: 'any'` (it returns exactly one tool
  call), but defensive.
- One round-trip only. No loop. No follow-up turns. The verifier
  is a single-shot agent.

**Key decisions:**
- Default model is Haiku. Configurable via
  `AuditConfig.models.verifier`.
- `maxTokens` should be small — tool call output is bounded.
  Suggest 4096 ceiling.
- `durationMs` captured for the cost/timing instrumentation
  the canonical design calls out.

### `packages/auditor/src/orchestrator.ts` (modify)

**Purpose:** Replace the recon → verify → deep flow with recon →
per-hypothesis verifier loop.

**New shape (sketch):**
```typescript
async function runAudit(config: AuditConfig): Promise<AuditRunResult> {
  // --- Recon phase (unchanged) ---
  const reconLoop = new SupervisorLoop({ ...deps, phaseScope: ['recon'] });
  const reconResult = await reconLoop.run();
  const hypothesisList = hypothesisStore.get();
  if (!hypothesisList) throw new Error('Recon produced no hypothesis list');

  // --- Verifier phase: per-hypothesis sessions ---
  const verifierResults: VerifierRunResult[] = [];
  for (const hypothesis of hypothesisList.hypotheses) {
    if (budgetExceededHardStop()) break;

    const codeContext = await prefetchCodeForHypothesis(hypothesis, executor);
    const userMessage = buildVerifierUserMessage(hypothesis, codeContext);
    const router = new VerifierToolRouter({
      hypothesisId: hypothesis.id,
      findingTracker,
      runId,
      logger,
    });
    const verifier = new VerifierLoop({
      provider,
      model: config.models.verifier ?? 'claude-haiku-4-5-20251001',
      systemPrompt: loadPrompt('verifier/main.md'),
      userMessage,
      router,
      maxTokens: 4096,
      logger,
    });
    const result = await verifier.run();
    verifierResults.push(result);
  }

  // --- 7c (chain analysis) not in this step ---

  return {
    hypothesisList,
    verifierResults,
    findings: findingTracker.getAll(),
    spend: spend.summary(),
  };
}
```

### `packages/auditor/src/orchestrator/prefetch.ts` (new)

**Purpose:** Given a hypothesis, fetch the relevant code via the
executor and format it for the verifier's user message.

**Exports:**
- `prefetchCodeForHypothesis(hypothesis: Hypothesis, executor: ExecutorBridge): Promise<CodeContext>`
- `buildVerifierUserMessage(hypothesis: Hypothesis, code: CodeContext): string`

**Logic (per canonical design lines 146-160):**
- Identify suspected files: `hypothesis.location.file` plus any
  files mentioned in `hypothesis.whySuspicious` or
  `hypothesis.evidencePointers[].description`.
- For each file under 500 lines, fetch in full.
- For files over 500 lines, fetch just the function bodies named
  in the hypothesis (use `hypothesis.location.symbol` plus any
  symbols mentioned in evidence pointers).
- Format as the user message per canonical design lines 122-136.

**Key decision:** the pre-fetch uses the existing executor bridge
with `read_file` and `search_codebase`. No new tools. The
verifier itself has no executor; the orchestrator does the
read on its behalf.

### `packages/auditor/prompts/verifier/main.md` (new)

**Purpose:** Verifier system prompt. Short, commit-or-reject
framing per canonical design line 64-73.

**Structure:**
- Role: "You are Loci's verifier agent. You determine whether
  one specific hypothesis is a real vulnerability."
- Constraint: "You will call exactly one of two tools:
  `record_finding` if the hypothesis is a real vulnerability,
  `reject_hypothesis` if the code is safe."
- "You may NOT ask questions, request more code, or defer.
  You have all the code you need."
- "If you genuinely cannot tell, prefer `reject_hypothesis`
  with a reason explaining the ambiguity. False positives are
  worse than missed bugs."
- The PoC requirement (compose with `supervisor/shared/poc-rules.md`
  per existing prompt loading conventions in
  `docs/prompts.md`).
- Brief CWE classification guidance per canonical design lines
  455-460: a curated CWE reference list and the instruction to
  use the closest match.

Per `docs/prompts.md` rules, this is a markdown file, not a
TypeScript string. Composed at runtime from shared/role.md plus
shared/poc-rules.md plus this main.md.

### `packages/auditor/prompts/verifier/shared/role.md` (new)

Short role intro reusable across verifier and (future) chain
agents.

### `packages/auditor/src/config.ts` (modify)

Add `verifier` to `AuditConfig.models`:
```typescript
models: {
  supervisor: string;
  executor: string;
  verifier?: string;     // default 'claude-haiku-4-5-20251001'
}
```

### Tests

Per `docs/conventions.md`: `<file>.test.ts` next to the file,
not in `__tests__/`.

- `tools/reject-hypothesis.test.ts` — schema validation tests
- `tool-router/verifier.test.ts` — router dispatch, verdict
  state machine, defensive multi-call rejection
- `verifier-loop/loop.test.ts` — mocked provider tests covering
  finding-verdict, rejection-verdict, no-call-verdict, multi-call
  defensive behavior
- `orchestrator/prefetch.test.ts` — pre-fetch file selection,
  large-file fallback to symbol-only, formatting
- Integration test in `orchestrator.test.ts` (or wherever
  orchestrator tests live) — full recon → per-hypothesis loop →
  findings collection, mocked providers

## Open Questions

**Q1. Where does `record_finding` currently live, and does it
already exist as a tool for the supervisor?** Need to confirm
during build whether the canonical record_finding is a new tool
to add or an existing one to modify. The canonical design says
"kept, but with stricter required fields" — implying it exists.

**Q2. Should the orchestrator skip verification of hypotheses
where the recon `confidence` is `low` and the evidence pointers
are all `valid: false`?** Likely no — the canonical design says
verify everything recon emits. But worth flagging because some
hypotheses are obviously weaker than others and the cost of
verifying them is real (~$0.005 each, but 30 hypotheses = $0.15).

**Q3. How do we surface rejection rationales in the final report?**
Out of scope for 7b proper (report generation is a separate
concern), but the rejection rationale data needs to be persisted
somewhere so the future report generation step can consume it.
Proposal: persist to `findings/<runId>/rejections.jsonl`, one
entry per `reject_hypothesis` call, with timestamp, hypothesis
ID, reason, and safe-pattern data.

**Q4. Pre-fetch budget caps?** A hypothesis might mention a
1500-line file. Fetching all of it is fine for one hypothesis
but expensive across 30. Hard cap per hypothesis pre-fetch:
maybe 50K tokens? Or 5 files max? Need a sensible default.

**Q5. What happens to the `phaseDeep` and `phaseChain` budget
slices?** The canonical design has no deep phase. Chain is 7c,
not 7b. For 7b, propose: recon stays at 30%, the remaining 70%
becomes a verifier+chain pool that the orchestrator draws from
per-hypothesis. Or simpler: drop the phase-budget concept
entirely for the verifier portion and just track total spend
against the run cap. Verifier sessions are individually cheap;
phase budget enforcement is over-engineered for this shape.

**Q6. Hard stop on verifier cost?** Per canonical design lines
301-305: "orchestrator stops dispatching new verifiers when
`spend.totalInputTokens > 0.8 × budget.totalInputTokens`. The
remaining hypotheses go into the report as 'not verified due to
budget.'" Confirm this is the rule.

## Test Plan

For each new component:

**`reject_hypothesis` schema:**
- Valid input passes
- Missing `hypothesis_id` rejected
- `reason` shorter than 50 chars rejected
- `safe_pattern_detected` not in enum rejected
- `hypothesis_id` not matching pattern rejected

**`VerifierToolRouter`:**
- `record_finding` dispatch sets `verdict = 'finding'` and
  `verdictReached = true`
- `reject_hypothesis` dispatch sets `verdict = 'rejection'`
- Second tool call after verdict reached returns error
- `record_finding` call without `hypothesis_id` returns error
  (per Option A)
- `record_finding` call with wrong `hypothesis_id` (not matching
  router's constructor arg) returns error
- `getActiveTools()` returns exactly the two verifier tools

**`VerifierLoop`:**
- Mocked provider returns `record_finding`: verdict is
  `'finding'`, tokens and duration captured
- Mocked provider returns `reject_hypothesis`: verdict is
  `'rejection'`
- Mocked provider returns no tool calls: verdict is `'no_call'`,
  default rejection is NOT auto-emitted (orchestrator handles
  that policy decision)
- Mocked provider returns two tool calls: only first is
  dispatched, warning logged
- `tool_choice: { type: 'any' }` passed to provider correctly

**`prefetchCodeForHypothesis`:**
- Single small file in `hypothesis.location.file`: fetched in
  full
- Large file (>500 lines): symbol-only fetch using
  `hypothesis.location.symbol`
- Files mentioned in evidence pointers: included in fetch
- Pre-fetch budget cap respected (per Q4 resolution)
- Format matches canonical design lines 122-136

**Orchestrator integration:**
- Recon produces 3 hypotheses, all verified
- One hypothesis triggers `record_finding`, two trigger
  `reject_hypothesis`: final result has 1 finding, 2
  rejections
- Budget hard stop fires after 2 hypotheses: third hypothesis
  goes into "not verified" list
- Verifier `no_call` outcome: orchestrator records synthetic
  rejection with reason "verifier did not respond"

## Risks

**R1. The pre-fetch might miss the relevant code.**
Per canonical design Risk 2 (line 326-330): cross-file flows
where the relevant trust boundary lives in a file not mentioned
in the hypothesis. Mitigation: Q4's pre-fetch budget allows
multiple files; if the verifier rejects with reason like "I
need to see file X to confirm," we could log this as a metric
and use it to tune the pre-fetch heuristic. But the verifier
prompt forbids asking for more code, so we'd be inferring this
from the rejection rationale. Worth instrumenting.

**R2. Recon may not produce good hypotheses.**
Canonical Risk 3. Beyond 7b's scope to address structurally,
but the per-hypothesis architecture makes recon quality
measurable in a way the triage architecture obscured. If many
hypotheses get rejected as "not actually a vulnerability," that's
recon producing too many false positives, and recon prompt
tuning is the response.

**R3. Per-hypothesis cost adds up on long lists.**
$0.005 per Haiku session times 30 hypotheses = $0.15. Times 100
runs across iteration = $15. Reasonable but worth monitoring.
The hard-stop at 80% of total budget (canonical design line 304)
protects against runaway cost.

**R4. CWE classification quality.**
Canonical Risk 5 (line 428-434). All four validation tests
mis-classified CWE. The verifier prompt includes a curated CWE
list, but four-for-four miss rate suggests this is harder than
prompt language alone. Acceptable for 7b; revisit if it becomes
a downstream pain point.

**R5. The orchestrator's per-hypothesis loop is synchronous.**
30 hypotheses × ~8s per Haiku session = ~4 minutes wall clock.
Tolerable for current scale. If this becomes a UX problem, the
sessions are trivially parallelizable — they're independent.
Don't pre-optimize; flag for later.

**R6. Pre-fetch reuses the recon executor.**
Pre-fetch happens between recon ending and verifier starting,
using the same executor bridge. If the executor is somehow
stateful (it shouldn't be, but verify), pre-fetch reads could
pollute. Verify the executor is stateless before relying on
shared usage. If stateful, instantiate a fresh executor for
each pre-fetch.
