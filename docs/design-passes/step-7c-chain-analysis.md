# Design Pass — Step 7c: Chain Analysis

**Status:** Draft v2, 2026-05-22. For review. Build spec when approved.
**Depends on:** 7a (recon, `emit_hypothesis_list`) and 7b (canonical verifier, per-hypothesis sessions).
No dependency on expanded prefetch (step-8) or multi-attempt retry — those are orthogonal.

**Changes from v1:**
- Removed `component_rejection_ids` from candidate schema. Chain components must
  be confirmed findings. Chains involving rejections as components deferred to a
  future design iteration.
- Removed `chain_type` from `emit_chain_candidates` candidate schema. The chain
  verifier classifies at recording time only; supervisor-assigned types risk
  biasing the verifier's analysis.
- Renamed `already_subsumed` → `chain_subsumed_by_component` in
  `reject_chain.incompatibility_type` (precision).
- Added planned response under R3 for citations prefetch if evidence-insufficiency
  rejections exceed 30%.
- Clarified Q8 gate condition: partial verifier phase still produces chain-
  analyzable findings.
- Revised R6 wall-clock estimate: 1-3 minutes for 5 candidates (not 35 seconds).
- Test 1 expanded to run both Sonnet and Haiku, resolving OQ1 empirically.
- OQ4 resolved: candidate store writes on phase completion (not in-memory only).
- OQ1, OQ3, OQ4, OQ6 resolved and removed from open questions.
- Pre-build validation complete (5 API calls, $0.0653, all succeeded). OQ1
  resolved to Sonnet 4.6 for supervisor; OQ2 resolved to Haiku 4.5 for verifier
  with post-build monitoring criteria. See "Pre-build validation outcome" section
  below.
- Post-build validation complete (2026-05-25, run-2026-05-25-jwt-go-v3-2-0-001,
  $0.37, all five goals met). 5 candidates proposed, 4 chains recorded with
  specific intermediates, 1 rejection correctly used
  `chain_subsumed_by_component`. All four OQ2 upgrade triggers cleared; Haiku
  stays as verifier default. See "Post-build validation outcome" section below.

---

## Problem statement

7b's per-hypothesis verifier produces a set of individually-confirmed findings.
Each finding is evaluated in isolation against one hypothesis. That isolation is
the architecture's strength — binary commitment, one model one job — and also
its ceiling.

Two findings confirmed independently:

- Finding A: "Path traversal in cache writer — `path.join(serverDistDir, pathname)`
  lacks a boundary check." Severity: high. Requires the cache key to be
  attacker-controllable to exploit.
- Finding B: "Authentication is not enforced before cache key is derived from
  request path." Severity: medium on its own.

Either finding alone is real but incomplete. Together: "Unauthenticated
attacker controls the cache key, which flows into an unguarded path join.
Remote file write via cache writer without authentication." Combined severity:
critical.

7b verifiers cannot make this connection. Each session sees one hypothesis and
its prefetched code. By design, the verifier doesn't see any other findings.
The connection is invisible to it.

7c is the phase that reads 7b's output and asks: do any pairs (or triples) of
findings compose into an attack with higher impact than either component alone?

This is distinct from the problem 7b solved. 7b's problem was getting a model
to *commit to a single finding*. 7c's problem is getting a model to *identify
which findings interact* — and then commit to whether they actually compose.

---

## Architectural recommendation: per-chain-candidate sessions

The 7b lesson — that binary forced commitment beats unstructured investigation —
applies to 7c. Three candidate architectures and why the recommended one wins:

### A. Single chain-analysis agent (rejected)

One session reads all findings, reasons about chains, outputs a chain list.

Failure mode: same investigation-vs-commitment problem 7b was designed to fix.
A single unconstrained session has the latitude to "explore" chains, note
relationships, and then stop without committing to any specific chain. There's
no architectural forcing function. We've seen this pattern twice (jwt-go-001,
multifile-005) and it reliably produces reasoning without commitment.

### B. Per-finding-pair verifier sessions (rejected for v1)

O(N²) sessions; strong commitment via binary tool surface. For N=8 findings,
that's 28 sessions. For N=20, that's 190.

The commitment mechanism is excellent; the cost isn't the main problem (28
sessions at ~$0.005 each is ~$0.14). The main problem is that most pairs
aren't chains — the verifier will spend 27 out of 28 sessions calling
`reject_chain`. The pair-selection problem is unsolved; exhaustive enumeration
wastes budget on obviously-unrelated pairs.

Viable for v2 if the candidate-selection step (see C) proves unreliable.

### C. Per-chain-candidate sessions (recommended)

**Phase 1 (chain supervisor):** A single-shot agent reads all findings (and
optionally rejections), identifies plausible chain candidates, and emits them
via `emit_chain_candidates`. No executor access. No investigation — just
structured reading and grouping. Analogous to 7a's recon proposing hypotheses
from codebase exploration.

**Phase 2 (chain verifier):** One session per candidate. Binary tool surface:
`record_chain` or `reject_chain`. Same `tool_choice: { type: 'any' }`
forcing function as 7b. Each session sees one candidate plus the full text of
its component findings.

This mirrors 7a + 7b exactly: a proposal step followed by per-candidate
commitment sessions. The proposal step handles the N² bounding problem
implicitly — the supervisor proposes only plausible chains, not all pairs.

---

## Design question resolutions

### Q1 — Input shape: findings + rejections

**Resolved:** The chain supervisor receives the full text of all 7b findings
and all 7b verifier-produced rejections. Synthetic rejections (budget stop,
prefetch failure, no_call) are excluded — they carry no reasoning.

**Why rejections:** Rejection reasoning provides context about what the
verifier considered and ruled out. A rejection saying "input not
attacker-controlled" tells the supervisor the verifier *considered* that
hypothesis, which is useful signal for understanding what gaps exist between
findings. Rejections inform the supervisor's reasoning — they are not chain
components. All chain candidates must reference confirmed findings only.

The hypothesis list (full `recon-output.json`) adds approximately no new
information over the finding+rejection set and doubles or triples input tokens.
Excluded.

Prefetched code from 7b is not re-read. The chain supervisor works from 7b's
written output only. If chain verification needs code context (a specific file),
the chain verifier's code-context window is described in Q4 below.

### Q2 — Agent architecture: per-chain-candidate sessions

Resolved above. Chain supervisor + per-candidate chain verifier sessions.

The chain supervisor is a *single-shot* agent: it reads the input, calls
`emit_chain_candidates` exactly once, and exits. No multi-turn investigation.
This is simpler than 7a's recon (which explored the codebase over multiple
turns) because the chain supervisor has no filesystem to explore — all its
inputs are in-context.

### Q3 — Tool surface

**Chain supervisor:**
- `emit_chain_candidates` — structured candidate list, ends the supervisor session.
  Analogous to `emit_hypothesis_list`. The candidate schema does not include
  `chain_type` — the supervisor identifies *that* components plausibly compose,
  not *how* they compose. Classification happens at recording time.

**Chain verifier (binary):**
- `record_chain` — confirms a chain and records it. Includes `chain_type`; the
  verifier classifies the chain type based on its focused analysis of the
  component findings.
- `reject_chain` — rejects a candidate chain (components don't compose).

Schema details in the "Tool schemas" section.

### Q4 — Forcing function

Same mechanism as 7b: `tool_choice: { type: 'any' }` with exactly two tools
(`record_chain` / `reject_chain`) forces the chain verifier to commit.

The structural guard against invented chains is the **chain PoC discipline**:
`record_chain` requires a `poc.intermediate` field describing the *handoff
between chain components* — the mechanism by which finding A's sink produces
finding B's source. An empty or placeholder `intermediate` triggers the same
auto-downgrade rule as 7b's PoC fields (severity → info,
verification.status → unverified).

This is a real constraint: if the chain verifier cannot describe the
intermediate step concretely, the chain gets downgraded. It cannot invent a
chain without describing *how* the components connect.

A second-pass verifier on recorded chains (verifying the verifier) is out of
scope for v1. The `intermediate` discipline plus the prompt ("prefer
`reject_chain` when the connection is speculative") is the primary guard.

### Q5 — What counts as a chain

Three types, in decreasing specificity:

**Sequential chain:** Finding A's *sink* is finding B's *source*. Data literally
flows from one vulnerability to the next. Tightest definition, highest
confidence, requires the model to identify a specific data handoff.
Example: an info-disclosure finding that leaks a key, feeding a second finding
that uses the key to sign a forged token.

**Precondition chain:** Finding A is a *prerequisite* for exploiting finding B.
Not a data flow, but a capability gate: exploiting A gives the attacker
something they didn't have before that makes B exploitable. Example: an
authentication bypass (finding A) that lets an attacker reach a path traversal
endpoint (finding B) that is otherwise inaccessible without credentials.

**Shared-source amplification:** Findings A and B share the same
attacker-controlled input. Neither is exploitable at critical severity alone;
together they achieve higher impact. Example: two separate injection sinks fed
by the same user input field — an attacker who controls that field can chain
both injections for compounded effect.

All three types are valid for v1. The `record_chain` tool requires a `chain_type`
field selecting among them, so recorded chains are filterable by type in
post-processing.

### Q6 — Cost bounding

**Cap on candidates:** `max_chain_candidates` config field (default 5).
The chain supervisor's prompt instructs it to emit at most this many candidates,
ranked by plausibility. The config field shadows the prompt instruction at the
router level.

**Max chain length:** 3 component findings. Triples are allowed; quadruples are
not. This is enforced in the `emit_chain_candidates` schema via `minItems: 2,
maxItems: 3` on `component_finding_ids`.

**Budget hard stop:** Same 80% of total budget threshold as the verifier phase.
If cumulative spend exceeds 80% before all candidates are evaluated, remaining
candidates receive synthetic rejections.

The chain supervisor itself is single-shot and cheap: a Haiku session reading
~5K tokens of findings + rejections, emitting a structured list. Its budget is
small relative to the verifier sessions.

### Q7 — Validation plan

The jwt-go 2026-05-18 run produced 6 confirmed findings that include a natural
chain cluster: findings 1, 4, and 5 (algorithm confusion variants) are
precondition chains — if you can control the algorithm field, all three attack
paths become reachable. Finding 2 (audience bypass) and finding 3 (type
coercion bypass) are shared-source amplification — they share the claim
validation entry point.

**Pre-build validation (5 API calls, target ~$0.10-0.12):**

Test 1 — chain supervisor, related pair, both models: feed the jwt-go finding-1
and finding-4 text to the chain supervisor with model = Sonnet, then again with
model = Haiku. For each: expect `emit_chain_candidates` with ≥1 candidate.
Compare the rationale quality and any chain identification differences. Cost: 2
sessions, ~$0.01. Resolves OQ1 (chain supervisor model selection).

Test 2 — chain verifier, composing pair: feed the candidate from Test 1 plus
the full text of findings 1 and 4 to a chain verifier. Expect `record_chain`
with a non-placeholder `poc.intermediate` and a `chain_type` classification.

Test 3 — chain verifier, non-composing pair: feed finding-6 (optional
exp/iss/aud) and finding-5 (none algorithm acceptance) as a candidate. These
are independent; the verifier should call `reject_chain`.

Test 4 — chain supervisor, full finding set: feed all 6 jwt-go findings plus
their rejections. Expect the supervisor to identify ≥2 candidate chains and
emit ≤5 (staying within the cap).

These four tests (five API calls) validate the forcing function and chain PoC
discipline before any integration work.

**Status:** Complete (2026-05-22). See "Pre-build validation outcome" section
below for results, anomalies, and resolved model defaults.

**Post-build validation:**

Full end-to-end run against jwt-go v3.2.0 with `phases.chain: true`. Evaluate:
- Do the emitted candidates match the human-observable clusters?
- Do recorded chains have non-placeholder `intermediate` fields?
- Do rejection reasons cite specific incompatibilities, not vague "they don't
  relate"?
- Does running 7c add ≤50% to the run cost (it should be cheaper than 7b)?

A synthetic chain fixture (analogous to `planted-bugs-go`) can be added if
jwt-go doesn't yield enough observable chains. But the jwt-go 6-finding set is
already rich enough to validate the mechanism.

### Q8 — Orchestrator integration

7c runs after the verifier phase completes, before `audit_end`.

**Gate condition:** `config.phases.chain === true && findings.length >= 2`.
The gate evaluates `findings.length` after the verifier phase concludes
regardless of whether all verifier sessions completed cleanly. A partial
verifier phase (some sessions errored, some completed) still produces findings
worth analyzing; chain analysis runs against the findings that exist. The
`chainAnalysisStatus` field reflects the chain phase's own outcome, not the
verifier phase's. If either condition is false, the chain analysis phase is
skipped and the run proceeds directly to `audit_end`.

**Failure handling:** If the chain supervisor or any chain verifier session
throws (after retry exhaustion), the error is logged as
`chain_analysis_error` and the run proceeds to `audit_end` with a
`chain_analysis_status: 'errored'` field. 7b findings are not affected —
they are already persisted in `findingTracker` and `rejectionStore` before
7c starts. Chain analysis failure is graceful degradation, not run failure.

**Synchronous execution:** Chain verifier sessions run sequentially, like 7b
verifier sessions. Parallelism is not added in v1.

**`AuditRunResult` additions:**
- `chains: RecordedChain[]` — recorded chain findings
- `chainCandidates?: ChainCandidateList` — the supervisor's raw candidate
  list, for audit log reconstruction
- `chainAnalysisStatus?: 'completed' | 'skipped' | 'errored'`

**New log events:**
- `chain_analysis_start` — fired before chain supervisor session
- `chain_candidates_emitted` — fired after supervisor emits candidates, with
  `candidateCount` field
- `chain_verifier_session_start` — per candidate, with `candidateId` and
  `componentCount`
- `chain_recorded` — analogous to `finding_recorded`, with `chainId`,
  `severity`, `chainType`, `componentCount`
- `chain_rejected` — analogous to `rejection_recorded`, with `candidateId`,
  `incompatibilityType`
- `chain_analysis_end` — with `chainCount`, `chainRejectionCount`,
  `durationMs`, `chainAnalysisStatus`

### Q9 — Out of scope (v1)

- **Cross-audit chains.** Chains combining findings from different audit runs
  on the same target (e.g., "the finding from Monday plus the finding from
  Tuesday form a chain"). Requires cross-run indexing; out of scope.
- **Chains requiring dynamic analysis.** Chains whose composition can only be
  verified by executing the code (heap layout, thread scheduling, concurrency
  races). The chain verifier reasons from static evidence only.
- **Chains involving runtime state.** Race conditions, heap grooming, or
  other time-of-check-to-time-of-use primitives where the chain requires
  specific runtime state. Partially overlaps with the above.
- **AI-generated exploit code.** The chain PoC describes the attack in prose
  (source, intermediate, sink, payload, impact). Generating runnable exploit
  code is out of scope.
- **N-component chains where N > 3.** Cap at 3; complexity grows fast and
  real chains of length 4 are extremely rare in library-level vulnerabilities.
- **Report generation.** Formatting chains for HackerOne / bug bounty
  submission is a separate concern (same as 7b's position on reports).
- **Retroactive chain analysis.** Running 7c against historical runs that
  predate 7c's existence. The orchestrator runs 7c inline during a run, not
  as a post-hoc batch job.
- **Chains of chains.** A recorded chain cannot be a component of another
  chain. Chains reference only original 7b findings.
- **Chains that include rejected hypotheses as components (the conditional-chain
  pattern).** All chain components must be confirmed findings. The chain
  supervisor sees rejection reasoning as context but cannot propose a candidate
  that references a rejection ID as a component.

---

## Tool schemas

### `emit_chain_candidates`

```typescript
{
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
        maxItems: 5,  // enforced at router level, not prompt level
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
              description: 'Finding IDs from the 7b run. Must reference confirmed findings (phase: verify). Rejection IDs are not valid here.',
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
        description: 'Brief summary of your chain analysis — what patterns you observed, what you considered and discarded.',
      },
    },
  },
}
```

Router-level enforcement (mirroring `emit_hypothesis_list`'s `max_chain_candidates`
cap): if `candidates.length` exceeds the configured cap, the excess is truncated
with a warning in the tool result.

### `record_chain`

Records a confirmed chain finding. Extends the existing `FindingInput` shape
with chain-specific fields. Stored as a `RecordedFinding` with `phase: 'chain'`
and `chainOf` populated — this reuses the existing data model rather than
introducing a new artifact type.

```typescript
{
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
              'The handoff between chain components. Describes how the output of ' +
              'the first finding becomes the input of the second — the mechanism ' +
              'by which the chain composes. Must be specific; "data flows between them" is not sufficient.',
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
}
```

**Auto-downgrade for chains:** The existing `PLACEHOLDER_RE` logic in
`FindingTracker.record` applies to `poc.source`, `poc.sink`, `poc.payload`,
`poc.impact`. For chains, `poc.intermediate` is added to that check.
A placeholder `intermediate` triggers downgrade to `severity: 'info'` and
`verification.status: 'unverified'`, same as an incomplete 7b PoC field.

### `reject_chain`

```typescript
{
  name: 'reject_chain',
  description:
    'Reject a chain candidate. Use when the component findings do not compose — ' +
    'they address independent attack surfaces, their conditions are contradictory, ' +
    'or one component\'s individual severity already covers what the chain would add.',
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
          'components_independent',         // no data flow or precondition relationship
          'conditions_contradictory',        // exploiting A makes B impossible, or vice versa
          'chain_subsumed_by_component',     // one component's individual severity already covers what the chain would add
          'other',
        ],
      },
    },
  },
}
```

---

## Dormant code audit

The architecture already reserves space for 7c. Items to reuse as-is, with
no change required before building:

- `AuditConfig.phases.chain: boolean` — the gate flag. Already in config.ts.
- `AuditConfig.budget.phase_chain_pct` — budget slice for the chain phase.
  Retained; may be unused if chain analysis stays single-shot + cheap sessions.
- `RecordedFinding.phase: 'chain'` — chains stored as findings with this phase.
  The existing `FindingTracker.record` already accepts `phase: 'chain'`.
- `FindingInput.chain_of?: string[]` — already in the interface. Maps to
  `record_chain`'s `component_finding_ids` at the tracker level.
- `LoopRunResult.perPhaseSpend.chain` — already tracked.
- Prompt loader resolves `phase === 'chain'` → `'chain-analysis.md'` — the
  slot exists; `prompts/supervisor/chain-analysis.md` just needs to be written.

Items to **not** reuse from dormant code:

- `SupervisorToolRouter`'s `record_finding` handler allowing `phase === 'chain'`.
  Chain findings come from `ChainVerifierToolRouter` (a new router), not from
  the supervisor. The supervisor router's chain path was preserved as
  "do not remove without confirming 7c intent" — confirmed: it should be removed
  when 7c is built, or at minimum guarded so it's unreachable under `phases.chain`.
- The `advance_phase` → `'chain'` path in the supervisor router. Chain analysis
  runs as a separate orchestrator phase, not as a continuation of the supervisor
  loop. The supervisor never calls `advance_phase` to 'chain' in the canonical
  7b architecture.

---

## Proposed mechanism (narrative)

After the 7b verifier phase completes, if chain analysis is enabled and ≥2
findings were recorded, the orchestrator:

1. **Assembles the chain supervisor input.** Serializes all `RecordedFinding`
   objects with `phase: 'verify'` and all verifier-produced `RecordedRejection`
   objects (excluding synthetic rejections) into a structured text block.

2. **Runs the chain supervisor session.** Single provider call to the chain
   supervisor model (Sonnet recommended for the proposal step — Haiku may be
   insufficient for identifying non-obvious compositional relationships across
   findings; Test 1 resolves this empirically). `tool_choice: { type: 'any' }`
   with `emit_chain_candidates` as the only available tool. Single-shot: one
   round trip, no follow-up turns. The system prompt (`chain-analysis.md`)
   describes the three chain types and the intermediate-field discipline so
   the supervisor understands what chains look like, even though it does not
   classify them in the candidate schema.

3. **Records candidates in `ChainCandidateStore`.** Analogous to `HypothesisStore`.
   In-memory during the chain phase; serialized to `chain-candidates.json` at
   the end of the chain phase (write-on-phase-completion). If the chain phase
   errors before completion, no `chain-candidates.json` is written — this
   matches the candidate-list semantics ("either a complete candidate set or no
   record").

4. **Runs per-candidate chain verifier sessions.** For each candidate, the
   orchestrator builds a context message containing: the candidate's rationale
   and the full text of each component finding (with its PoC and citations).
   No code prefetch — the chain verifier reasons from finding artifacts, not
   raw code. `tool_choice: { type: 'any' }` with `record_chain` and
   `reject_chain`.

5. **Persists results.** Recorded chains → `FindingTracker` with `phase: 'chain'`
   and `chainOf` = `component_finding_ids`. Chain rejections → `ChainRejectionStore`
   (new, analogous to `RejectionStore`, writes to `chain-rejections.jsonl`).

---

## Risks

**R1. Chain supervisor hallucinates connections.**
The supervisor reads finding text and reasons about interactions. It has no
code context and may identify chains based on superficially similar language
("both involve authentication") rather than actual data flow. Mitigation:
the chain verifier is the actual commitment gate; the supervisor is just
proposing candidates. A hallucinated candidate gets rejected by the verifier
when `poc.intermediate` can't be completed without actual evidence. The
downgrade rule catches incomplete intermediates.

**R2. Finding text is too abstract for chain reasoning.**
The 7b findings carry PoC fields (source, sink, payload, impact) and citations
(file, line, excerpt). This is enough for same-attack-class chains. For
cross-attack-class chains (e.g., info disclosure + authentication bypass), the
PoC text describes two different attack surfaces and the connection may not
be readable from finding text alone. Mitigation: the chain supervisor model
should be Sonnet (not Haiku) for the proposal step. If this becomes a
systematic problem, a "chain prefetch" step (loading the code context of
both component findings) is the natural extension — but introduces cost and
is out of scope for v1.

**R3. Chain verifier has no code access.**
Unlike 7b verifiers that receive prefetched code, chain verifiers reason only
from finding artifacts. If the chain connection involves a code path not
described in either finding's citations, the verifier may be unable to verify
the intermediate step. Expected behavior: call `reject_chain` with reason
"intermediate step not supported by provided evidence." This is correct
behavior — forcing a rejection rather than a speculative chain.

**Planned response if this becomes a documented problem:** *citations prefetch*
— loading the cited files from each component finding (using the existing
`citations[].file` field) into the chain verifier's context. Cost-bounded:
each finding has 1-3 citations typically, so a 2-component chain adds 2-6
files to context. Out of v1 scope; track via post-build validation. Threshold:
if >30% of candidates are rejected with reasons citing insufficient evidence
for the intermediate step, add citations prefetch in a follow-up checkpoint.

**R4. Chains of chains (N > 3 creep).**
The max-3 cap prevents arbitrary chain depth, but the model may propose
finding A + finding B + finding C where A→B and B→C are two separate chains.
The `chain_type` field in `record_chain` doesn't prevent this; the
`maxItems: 3` cap on `component_finding_ids` doesn't either (it just allows
triples). If triples produce poor results empirically, v2 can tighten to
length-2 only.

**R5. Chain analysis adds wall-clock time.**
Chain supervisor: ~5-10 seconds. Chain verifier sessions per candidate:
5-60 seconds depending on input size, retries, and API conditions. For 5
candidates, expect ~1-3 minutes additional wall-clock per run, possibly more
if multi-attempt retry fires on stalled streams. Budget stop at 80% prevents
runaway. Acceptable.

---

## Out of scope (v1)

See Q9. Restated as a flat list for the build checklist:

- Cross-audit chains
- Runtime state and concurrency chains
- Code execution required to verify
- AI-generated exploit code
- Chains of length > 3
- Report generation
- Retroactive chain analysis of historical runs
- Parallel chain verifier sessions
- Chains that include rejected hypotheses as components (conditional-chain pattern)

---

## Build estimate

**New files:**

| File | Description |
|------|-------------|
| `src/tools/record-chain.ts` | `record_chain` and `reject_chain` tool definitions + types |
| `src/tools/emit-chain-candidates.ts` | `emit_chain_candidates` tool definition + types |
| `src/chain-candidate-store.ts` | In-memory store for emitted chain candidates |
| `src/findings/chain-rejection-store.ts` | Disk-backed store for chain rejections |
| `src/tool-router/chain-verifier.ts` | `ChainVerifierToolRouter` (mirrors `VerifierToolRouter`) |
| `src/chain-supervisor/session.ts` | Single-shot chain supervisor session runner |
| `prompts/supervisor/chain-analysis.md` | Chain supervisor system prompt |
| `src/orchestrator/chain-phase.ts` | Chain phase orchestration (extracted function) |
| `*.test.ts` | Tests alongside each new file |

**Modified files:**

| File | Change |
|------|--------|
| `src/findings/tracker.ts` | Add `intermediate` to PoC auto-downgrade check |
| `src/orchestrator.ts` | Wire chain phase after verifier phase |
| `src/config.ts` | Add `chain` model field (default Sonnet for supervisor, Haiku for verifier) |
| `docs/data-model.md` | Document `RecordedChain` and chain-rejection schemas |

**Estimated new tests:** ~40-60 (comparable to 7b's verifier router + loop tests).

**Estimated cost for pre-build validation:** ~$0.10-0.12 for 5 API calls against
jwt-go findings artifacts (no full audit run needed). Actual: $0.0653 — inputs
were leaner than estimated because finding payloads were reconstructed from
recon-output.json prose rather than full persisted findings.

---

## Pre-build validation outcome (2026-05-22)

The four-test validation plan from Q7 ran against jwt-go v3.2.0 finding
artifacts (run `run-2026-05-18-jwt-go-v3-2-0-002`). Total cost: $0.0653 across
5 API calls. All calls completed cleanly.

### Test results

**Test 1 — supervisor on 2-finding subset (Sonnet vs Haiku).**
Both models emitted 1 candidate combining the two findings (critical severity).
Difference was reasoning quality:

- Sonnet correctly identified the chain as `precondition_chain` and used
  design-pass-aligned vocabulary (parser layer precondition → HMAC sink
  exploitation).
- Haiku correctly identified the chain mechanically but mislabelled the
  relationship as `shared_source`. Since the supervisor's `rationale` field is
  passed to the verifier as context, a wrong chain-type label in the rationale
  could anchor the verifier toward the wrong `chain_type` classification.

**Test 2 — verifier on composing pair (Haiku).** Called `record_chain`
correctly. The `poc.intermediate` field (490 chars) cited both callsites by name
(`parser.go:30`, `hmac.go:49`) and described the exact handoff mechanism ("nil
ValidMethods → HS256 accepted → HMAC.Verify receives RSA public key bytes →
signature verified"). Specific and non-placeholder; would pass the auto-downgrade
check cleanly.

**Test 3 — verifier on "non-composing" pair (Haiku).**
*The design pass's characterization of finding-5 (`SigningMethodNone.Verify`
acceptance) and finding-6 (optional claims validation) as "non-composing" was
empirically wrong.* Walking the code path: an unsigned token that passes
finding-5's signature bypass flows directly to finding-6's claims validation,
where absent claims also pass. Both checks fire on the same token and both pass.
That is a genuine sequential chain.

The verifier called `record_chain` with `chain_type: shared_source` (the chain
type is debatable but the record decision was correct). This test therefore
validates commit behavior on an unexpected-but-genuine chain, not rejection
behavior. Rejection behavior remains *unvalidated* by the pre-build tests and
must be observed during post-build validation.

**Test 4 — supervisor on full 6-finding set (Sonnet).** 5 candidates emitted,
hitting exactly the candidate cap. All candidates reference confirmed finding IDs
only. The output included:

- Algorithm confusion cluster captured as two pairs ([finding-1, finding-4] and
  [finding-1, finding-5]) rather than a triple — better decomposition since
  finding-1 is the precondition hub for two distinct attack paths.
- Claims cluster captured as two pairs ([finding-3, finding-6] and [finding-2,
  finding-6]) — finding-6 framed as the amplifier (library default behavior).
- One cross-cluster triple ([finding-1, finding-3, finding-6]) combining
  algorithm bypass with two layers of claim validation failure. This pattern
  wasn't predictable from pair-only reasoning; it emerged from full-set context.
- No speculative pairs. Finding-2 (audience bypass) was not paired with
  finding-4 (algorithm confusion) despite both involving "bypass" semantics —
  correctly identified they target different validation surfaces.

### Resolutions

| Question | Resolution | Basis |
|---|---|---|
| OQ1: chain supervisor model | **Sonnet 4.6** | Correct chain-type classification; cross-domain triple discovery (cc_003) on full set; ~$0.02 cost delta per run is acceptable |
| OQ2: chain verifier model | **Haiku 4.5** (with monitoring) | `poc.intermediate` quality adequate on composing case (Test 2); rejection behavior unvalidated by pre-build tests; upgrade triggers defined below |

### Haiku verifier upgrade triggers (post-build monitoring)

Upgrade to Sonnet 4.6 for the verifier if ≥2 of the following are observed
across post-build smoke runs:

1. Recorded chain has vague `poc.intermediate` not caught by `PLACEHOLDER_RE`
   (intermediate appears specific but actually contains hand-wavy language about
   data flow without naming concrete handoff mechanisms).
2. Recorded chain conditioned on unstated application-level preconditions
   (verifier should have rejected with
   `incompatibility_type: components_independent` citing application context
   requirements; instead recorded).
3. Verifier rejects clearly-composed pairs that match Test 2's pattern (commits
   when commit was correct; the opposite of Test 3's edge case).
4. Verifier records chains with wrong `chain_type` field (calling sequential
   chains "precondition" or vice versa), suggesting chain-reasoning capacity is
   insufficient.

If any 2 of (1)–(4) are observed in production smoke runs, upgrade verifier to
Sonnet 4.6 and document the trigger that fired.

### What pre-build validation did NOT cover

- **Rejection behavior empirically.** Test 3 turned out to be a commit case, not
  a rejection case. The reject path's correctness must be observed during
  post-build validation against targets where genuinely non-composing finding
  pairs exist.
- **Multi-attempt retry / stream stability under chain workload.** The chain
  phase adds 6–8 sequential API calls per run (1 supervisor + 5–7 verifiers).
  Stream reliability in this regime is untested.
- **Budget stop behavior.** No run exercised the 80% budget stop during chain
  phase; behavior is enforced by code paths but unverified empirically.

These items move to the post-build validation list.

---

## Post-build validation outcome (2026-05-25)

Checkpoint 4 (end-to-end smoke validation) ran against jwt-go-v3.2.0 with
`phases.chain: true` enabled. Run ID: `run-2026-05-25-jwt-go-v3-2-0-001`.
Total cost: $0.37 (vs $0.97 budget). Run completed cleanly with no retries,
stalls, or synthetic rejections.

### Run summary

| Phase | Tokens (in) | Tokens (out) | Cost |
|---|---|---|---|
| Recon (Sonnet supervisor + Haiku executor) | 135,428 | 11,801 | $0.30 |
| Verify (Haiku, 8 sessions) | 47,515 | 6,127 | $0.06 |
| Chain (Sonnet supervisor + Haiku verifier × 5) | ~14,000 | ~3,500 | ~$0.06 |
| **Total** | **~197,000** | **~21,500** | **$0.37** |

Wall clock: ~5–6 minutes. No infrastructure delays observed.

### Per-goal assessment

| Goal | Status | Evidence |
|---|---|---|
| 1. End-to-end execution | met | Run completed via `recon_complete_canonical` → verify (8 sessions) → chain (5 sessions) → `chain_phase_complete` |
| 2. Real-model behavior | met | Supervisor produced 5 candidates clustering on jwt-go's natural patterns; 4 chains recorded with specific intermediates citing exact callsites; 1 rejection with real reasoning |
| 3. Telemetry | met | All chain phase events fired correctly; `chainSessions[]` populated with per-candidate verdicts |
| 4. Disk persistence | met | `chain-candidates.json` written with full candidate list; `chain-rejections.jsonl` has 1 entry; `findings.jsonl` has 4 chain findings with `phase: 'chain'` and populated `chain_of` |
| 5. Infrastructure | met | No retries, no stalls, no synthetic rejections; multi-attempt retry didn't need to fire |

### Chain phase output

The chain supervisor proposed 5 candidates against jwt-go's 7 confirmed
findings. The verifier recorded 4 chains and rejected 1.

**Recorded chains (all critical severity):**

- **cc_001 → finding-8.** Algorithm confusion + default Parser (findings 1 + 6).
  Sequential/precondition chain — finding-6's missing ValidMethods enforcement
  removes the gate that would block finding-1's RSA-to-HMAC confusion attack.
  Verifier classified as `precondition_chain`. Intermediate cites
  `parser.go:30–43`, `signing_method.go:23`, and `parser.go:69–72`.

- **cc_002 → finding-9.** None algorithm + default Parser (findings 6 + 5).
  Precondition chain — same nil ValidMethods gate enables `alg='none'` to reach
  `signingMethodNone.Verify()`. Verifier classified as `precondition_chain`.
  Intermediate cites `parser.go:169` and `none.go:5–28`.

- **cc_003 → finding-10.** Forged JWT with perpetual validity (findings 1 + 2).
  Shared-source chain — forged token bypassing signature validation also bypasses
  expiration validation because `exp` is omitted, creating a persistent forged
  credential. Verifier classified as `shared_source`. Intermediate cites
  `parser.go:127–138`, `signing_method.go:23`, `parser.go:69–72`, and
  `map_claims.go:70`.

- **cc_004 → finding-11.** Signature + audience bypass (findings 1 + 4).
  Shared-source chain — forged token also bypasses audience validation via JSON
  array type confusion. Verifier classified as `shared_source`. Intermediate
  cites `map_claims.go:15–16` and `parser.go:70`.

**Rejection:**

- **cc_005 → chain-rejection-001** (findings 3 + 7). Incompatibility type:
  `chain_subsumed_by_component`. The verifier's reasoning: finding-7 already
  describes the library-wide expiration bypass affecting both StandardClaims and
  any claims type that results in `ExpiresAt=0`; finding-3 is a specific instance
  of how MapClaims can reach the same outcome. The chain doesn't add severity
  beyond what finding-7 alone establishes. This is exactly the use case the
  `chain_subsumed_by_component` enum value was introduced for.

### Verifier quality assessment (OQ2 monitoring)

All four post-build monitoring criteria from the OQ2 resolution were cleared:

1. **No vague intermediates.** Each of the four recorded chains has a
   `poc.intermediate` that cites specific callsites and describes the mechanism
   by which one finding's impact becomes another's precondition. None would
   trigger `PLACEHOLDER_RE`; more importantly, none contained the hand-wavy
   language ("data flows", "they interact") that the prompt's specificity
   discipline targets.

2. **No chains conditioned on unstated application preconditions.** The "default
   Parser" precondition cited in cc_001 and cc_002 is a documented library
   behavior (`Parse()` and `ParseWithClaims()` use a default Parser with nil
   `ValidMethods`). The verifier correctly treats this as an in-scope
   precondition, not an application-level assumption.

3. **No clearly-composed pairs rejected as not-composing.** The one rejection
   (cc_005) used `chain_subsumed_by_component`, not `components_independent`.
   The verifier correctly recognized that findings 3 and 7 do compose
   mechanically but that the chain's value is subsumed by finding-7 alone.

4. **No chain_type misclassification.** cc_001 and cc_002 are
   `precondition_chain` (one finding gates access to another's attack path);
   cc_003 and cc_004 are `shared_source` (both findings operate on the same
   attacker-controlled JWT). Classifications match the chain structures.

**Result:** Haiku 4.5 remains the verifier default. Upgrade to Sonnet not
warranted on this evidence.

### Notes

**CVE-2020-26160 status unchanged.** The recon-and-screen architecture did not
target this CVE in either the 2026-05-18 baseline run or this 2026-05-25 run.
CVE-2020-26160 is a specific audience comparison bug (CWE-863); the architecture
finds adjacent CWE-347 algorithm-confusion issues but does not reliably surface
the documented CVE. This is a known limitation from the original validation
appendix and is unchanged by chain analysis.

**No infrastructure failures.** The multi-attempt retry mechanism built
2026-05-22 didn't need to fire — streams opened and delivered events cleanly.
This is one observation under cooperative API conditions; the mechanism remains
valuable for adverse conditions (as documented in the multi-attempt retry
validation section).

### Status

The 7c chain analysis mechanism is **production-ready**. All four checkpoints
(foundation, runtime, integration, validation) shipped successfully. The
architecture works end-to-end under real API conditions and produces meaningful
chain analysis output on a real-world target.

---

## Open questions

**OQ5. What happens if the chain supervisor calls `emit_chain_candidates` with
an empty candidates list?**
Empty hypothesis lists from recon are valid but rare. Empty chain candidate
lists should also be valid — the supervisor may look at 6 findings and conclude
none compose. The chain phase exits cleanly with `chainCount: 0` and
`chainAnalysisStatus: 'completed'`.

**Current status:** The behavior is fully specified in the orchestrator and
unit-tested (Checkpoint 1 includes an empty-candidates path test that confirms
`chain_phase_complete` fires with `chainCount: 0`). What remains unobserved is
empirical validation under live model conditions — no smoke run has yet produced
a real supervisor that called `emit_chain_candidates` with an empty list. The
jwt-go post-build run produced 5 candidates; its finding set is rich enough that
the supervisor had clear pairs to propose. Empirical validation of the
empty-candidates path requires either a target whose findings cluster into no
natural chains, or a fixture constructed specifically for that case.
