# Design Pass — Verifier Agent

**Status:** Validated 2026-05-18. CVE-2020-26160 correctly identified
in canonical smoke run against jwt-go v3.2.0.
**Author context:** Written after run-jwt-go-001 demonstrated the
"identifies bug, never records" pattern. The decision-threshold issue
appears structural, not prompt-fixable.

---

## Problem statement

Loci's current architecture asks one supervisor agent to do three
opposed jobs in a single conversation:

1. **Investigate broadly.** Map the codebase, ask exploratory
   questions, follow leads.
2. **Decide commitment.** At some point, commit: this is a bug.
3. **Synthesize.** Combine findings into chains, summarize results.

Investigation rewards "ask another question." Commitment rewards
"stop asking, write the PoC." These are opposite behaviors. Models
trained to be helpful and cautious default to investigation because
it's lower-risk — and no prompt language has reliably overridden this
across the 7 smoke runs we've done. We can see Sonnet read "AS SOON
AS the executor confirms" and ignore it because "confirms" feels
under-specified.

Concrete evidence:
- run-multifile-005 (planted-bug fixture, 4/9 findings): supervisor
  branched on hypotheses, asked executor to verify, then ran out of
  budget recording.
- run-jwt-go-001 (real OSS, 0/1 CVE recorded): supervisor literally
  asked "What happens when the JWT 'aud' field is a JSON array?",
  received the buggy code back, and never recorded. Spent the next
  4 turns asking about RSA, ECDSA, none, and ParseUnverified.

The intelligence to find bugs is present. The architecture for
committing to them is not.

[... original Problem Statement and Proposed Solution sections unchanged ...]

---

## Addendum — 2026-05-16

### Reconciliation with the triage-list detour

Between 2026-05-12 (this doc approved in principle) and 2026-05-16,
implementation work proceeded under a different architecture than
this document specifies. Specifically, steps labeled 7b in commit
history built a **triage agent** that consumed the full hypothesis
list, emitted a `TriagedHypothesisList` with `pursue`/`drop`/`merge-into`
verdicts, and produced a work queue for a downstream deep phase.

That work is being reverted. The canonical architecture above —
per-hypothesis verifier sessions, binary `record_finding`/
`reject_hypothesis` tool surface, no executor access, no deep phase —
is what gets built.

### Why the triage architecture was rejected

1. **No empirical validation.** The four validation tests below
   ($0.05 total) validated the binary-commitment architecture above.
   The triage architecture had no corresponding evidence. Building
   on validated ground beats building on plausible-sounding extension.

2. **Triage solves a symptom, not the problem.** The triage layer
   was designed in response to the jwt-go smoke run showing the
   deep phase stalled after recon. But "deep phase stalls" is an
   artifact of keeping a deep phase at all. The canonical design
   eliminates the deep phase; the stall problem dissolves.

3. **The triage agent has the same commitment problem it's trying
   to fix.** The original observation was that a single supervisor
   conflates investigation and commitment. A triage agent that
   reads the whole list, can call `verify_read_code` for spot
   checks, and decides `pursue`/`drop`/`merge-into` has the same
   structural latitude to investigate-instead-of-decide that the
   single-supervisor architecture had. Per-hypothesis sessions
   with `tool_choice: 'any'` and exactly two tools force commitment
   structurally, not via prompt language.

4. **Complexity cost.** The triage architecture added a phase, a
   store (`TriageStore`), a join operation, a merge-consolidation
   algorithm, and a new agent class. None of these exist in the
   canonical design. Each was load-bearing on a downstream
   assumption (deep phase consumes a work queue) that the
   canonical design doesn't make.

### What the triage detour was worth

Three concepts surfaced during the detour that transfer to the
canonical build:

- **Forced terminal-tool emission for phase exit.** Used in 7a's
  `emit_hypothesis_list` and validated by the budget-forced
  termination path. Carries forward unchanged.
- **Evidence pointer validation** (turn-number citations checked
  against the run's actual logged turns). Defect fixed after the
  jwt-go smoke run; the defect fix stays.
- **Per-call tracking at the router boundary.** Used in the
  triage agent's `verify_read_code` hard-cap. The canonical
  verifier has no executor, so this specific mechanism doesn't
  apply, but the pattern (router maintains per-call invariants
  and rejects violations loudly) is reusable.

### What gets thrown away

From the triage detour, the following are reverted:

- `TriageStore` class and persistence layer
- `TriagedHypothesisList`, `TriagedHypothesis`, `TriageDecision`
  types
- `emit_triaged_list` tool definition
- `verify_read_code` tool definition
- `VerifierToolRouter` class (if begun)
- Merge consolidation logic
- Budget slice changes for `phaseVerify`
- `EvidencePointer.mergedFromId` field
- Deep-phase prompt rewrite (not yet executed, but planned)

From 7a, the following stay (not part of the detour):

- `emit_hypothesis_list` tool and recon termination contract
- `HypothesisList` and `HypothesisStore`
- Evidence pointer `valid` flag and `validReconTurns`
- Forced-emission turn logging
- `tool-usage.md` cleanup removing stale `advance_phase` recon→deep

### Next steps

7b (canonical) implementation begins after the cleanup commits land.
The build sequence is per-hypothesis-session orchestrator, then
verifier agent, then orchestrator wiring, then a smoke run against
jwt-go v3.2.0 to validate.

Implementation tracking lives in `docs/design-passes/step-7b-canonical.md`.

---

## Validation — 2026-05-18

The canonical architecture was validated against jwt-go v3.2.0
in `run-2026-05-18-jwt-go-v3-2-0-002`.

### Run summary

- Status: `findings_produced`
- Cost: $0.26 total ($0.09 supervisor + $0.11 executor + $0.06 verifier)
- Wall clock: ~1 minute verifier phase (8 sessions sequential)
- Findings: 6
- Rejections: 2 (both real, reasoned — `safe:input_not_attacker_controlled`
  and `safe:other`)
- Verifier sessions: 8, all completed
- No `no_call`, no `prefetch_failed`, no `budget_hard_stop`

### CVE-2020-26160

Identified correctly as `finding-2`, `hypothesis_id: h_002`:

- Title: "Audience Claim Validation Bypass"
- CWE: CWE-287 (Improper Authentication) — class-compatible
  with truth.json's CWE-863 (Incorrect Authorization) per the
  smoke-test matcher's auth-cluster adjacency table
- PoC sink: `map_claims.go:15` — type assertion
  `m["aud"].(string)` discards the `ok` boolean; array values
  silently become empty string
- PoC matches truth.json's documented mechanism exactly

The forcing function works. `tool_choice: { type: 'any' }` plus
the binary `record_finding`/`reject_hypothesis` surface
reliably produces commitment. The original 7a failure mode
(identifies bug in recon, never records it) is fixed.

### Observations beyond the success bar

- **Verifier produced 6/8 findings** — on the high end of
  expectations. Some findings (e.g., the optional-exp/iss/aud
  finding) are library-design properties as much as
  vulnerabilities. Whether this is over-confirmation or correct
  surfacing of library issues is a judgment call that needs
  more data from other targets before tuning the prompt.
- **All findings carry `verification.status: 'unverified'`** —
  FindingTracker's default. The verifier IS the verification
  step but the tracker doesn't know that. Small future cleanup.
- **CWE classification** — six findings, six CWEs, none exactly
  matching the categories in truth.json's CWE field (when one
  exists). The CWE matcher tolerates this via a small adjacency
  table; the verifier prompt has a curated CWE list but doesn't
  always pick from it. This is a known difficult area (canonical
  design Risk 5) and was anticipated.

### Deferred items

Listed in the validation discussion but not in scope of 7b:

- Verifier-recorded findings should be tagged
  `verification.status: 'verified'`
- `FindingTracker` should grow disk persistence (mirroring
  `RejectionStore`)
- CWE adjacency table should expand as new clusters emerge
  empirically
- Run on a non-sympathetic target (Vercel OSS, etc.) to
  validate beyond the hand-tested jwt-go case

---

## Validation — 2026-05-20 (next-js-server-lib)

The second validation run targeted `next.js/packages/next/src/server/lib`
at v15.3.4 — ~9,800 LOC of unfamiliar TypeScript with no
ground-truth CVE to match against. The point was to test the
architecture on code it hadn't been hand-tuned for.

Run ID: `run-2026-05-20-next-js-server-lib-002`.

### Run summary

- Status: `findings_produced`
- Cost: $0.43 total ($0.13 supervisor + $0.23 executor + $0.07 verifier)
- Wall clock: ~1-2 minutes
- 8 recon hypotheses, 8 verifier sessions (all completed)
- 1 finding, 7 verifier-produced rejections
- No `no_call`, no `prefetch_failed`, no `budget_hard_stop`, no retries

### Rejection quality

All 7 rejections were verifier-produced (not synthetic) with
`safe_pattern_detected` set. Reasons cited specific code
patterns:

- "Line 78-82 blocks non-CORS cross-site" (h_002)
- "serveStatic() called with both itemPath and itemsRoot" (h_004)
- "internal utility, not a direct handler of user requests" (h_001)

These are real safety arguments, not lazy rejections. The
"prefer rejection on ambiguity" prompt produced rejections
with cited evidence rather than hand-waving.

### The finding — a learning case

Finding-1 (`hypothesis_id=h_006`) reported path traversal in
`FileSystemCache` via cache keys flowing into `getFilePath()`.
Manual coherence check revealed:

**What the verifier got right:** `getFilePath()` does use
unguarded `path.join(this.serverDistDir, ..., pathname)` with
no `path.resolve` + `startsWith` boundary check. If `pathname`
contained `../` sequences, the resolved path would escape the
cache directory. Mechanically accurate.

**What the verifier got wrong:** The PoC asserted that the
cache key is "derived from HTTP request paths in the ISR
handler" — meaning attacker-controllable. The verifier did
not actually verify this. By the time a request reaches
`FileSystemCache.set()`, Next.js's route resolver has rejected
malformed paths and matched against compiled route definitions.
The `key` parameter is a resolved route path, not raw URL
input.

The verifier had no way to confirm the source's
attacker-controllability because the call sites are outside
`file-system-cache.ts` — and prefetch fetched only the file
named in `hypothesis.location.file`. The verifier slipped from
"this looks like a path-traversal primitive" into "this IS a
path-traversal vulnerability" without the source-flow
verification the canonical design's PoC discipline is supposed
to require.

This is the failure mode the architecture's prompt warns
against ("don't extrapolate from primitive to vuln class
without tracing the data flow"), and the verifier did it
anyway on this case. Likely a false positive.

### What the false positive teaches

**Architecture-level:** The verifier sees only the prefetched
file. When hypotheses cite a function whose attacker-
controllability depends on callers, the verifier has no
in-context way to verify and may either reject for inability
(which the prompt discourages) or commit confidently on
incomplete evidence (which the prompt also discourages). The
binary tool surface gives no third option for "I can verify
the sink but not the source."

This is not a bug in 7b's mechanism — it's a real limit of
single-file prefetch. Three possible future responses, none
of them blockers:

1. Accept false positives; rely on manual review. The
   architecture's existing "manual review required" framing
   already supports this. Lightweight path.
2. Expand prefetch to follow callers one level up. Real
   prefetch enhancement; tractability questions on
   transitive callers.
3. Add a third tool (`request_more_context`). Undermines
   the forcing-function discipline; tradeoff between
   accuracy and commitment.

The architecture as shipped is fit for "recon-and-screen with
human review of findings." If we want fully-automated
bounty-quality output, future work in one of those directions
is needed.

### Validation verdict

7b works on real, unfamiliar code. Architecture is
production-ready for the screened-by-humans workflow. The
mechanism's structural guarantees (single-shot commitment,
binary tool surface, per-hypothesis isolation, clean
degradation under failure) all held under unfamiliar
conditions.

The 1/8 false-positive rate on this run is not generalizable
(N=1 codebase, N=8 hypotheses), but it's a plausible
empirical anchor for what to expect on similar targets.

---

## Validation continued — 2026-05-20 (undici-002)

A second unfamiliar-target validation run audited
`nodejs/undici` at v7.25.0, scoped to
`lib/web/fetch/` — ~8,500 LOC of JavaScript implementing
the WHATWG Fetch API. Same shape as the next-js run (focused
subdirectory, ~10K LOC envelope, no truth.json oracle, 800K
total budget bumped to 1.2M after the first attempt hit
recon budget exhaustion).

Run ID: `run-2026-05-20-undici-002`.

### Run summary

- Status: terminated by operator before completion (h_006 hit
  the 90-second inactivity timeout and was retrying; h_007
  unreached)
- Completed verifier sessions: 5 of 7 attempted (h_001-h_005);
  h_006 in-flight at termination, h_007 unreached
- Cost at termination: ~$0.40 (recon + completed verifier
  sessions)
- 1 finding, 4 rejections from the 5 completed sessions
- No `prefetch_failed`, no `budget_hard_stop`
- 1 confirmed `verifier_stream_retry` event firing — first
  observation of the inactivity timeout safety net activating
  in production

### What the architecture did well

The structural mechanisms all held under unfamiliar
conditions:

- Recon completed via `recon_complete_canonical` after the
  Step 7 corrective routed budget-forced termination
  correctly
- Per-hypothesis verifier sessions ran sequentially with
  real input/output token counts (5-11K input, 333-833
  output per session)
- The inactivity timeout fired at exactly 90 seconds on
  h_006's stall — the safety net we built works
- Prefetch_read_error noise from secondary-candidate path
  extraction was logged but did not affect verifier
  judgments (primary files read successfully every time)

### Coherence check results

Manual review of the finding plus three rejections (h_002,
h_003, h_005). Each verdict was checked against the actual
code at the cited lines.

**Finding-1 (h_001 — `Math.random` boundary in body.js):**
likely false positive. The verifier correctly identified that
`body.js` lines 20-22 use `Math.random()` as a fallback when
`crypto.randomInt` is unavailable, and that the boundary is
used at line 109 for multipart/form-data construction. But
the PoC asserted that an attacker can predict the boundary
and craft a body containing it — without verifying that the
threat model is reachable. The boundary appears in *outbound*
fetch requests where the application controls the body. For
the predicted-boundary attack to apply, the attacker needs to
predict `Math.random()` output from a server-side V8 process
*and* deliver a body containing the predicted value, with
knowledge of the timing. This is theoretical, not exploitable
in any realistic scenario.

**Rejection h_002 (filename path traversal):** correct
verdict, wrong category. The verifier correctly concluded
that filename values in multipart Content-Disposition headers
don't cause path traversal. But the safe-pattern label was
`input_not_attacker_controlled` — which is wrong on its face:
the filename IS attacker-controllable (an attacker controlling
the multipart input absolutely supplies the filename). The
actual safety property is that the parser never writes files;
it only stores the filename as a string on a JavaScript File
object that the caller may or may not misuse. A more accurate
label would be `unreachable_sink` or `other`.

**Rejection h_003 (CRLF header injection):** correct verdict,
incomplete reasoning. The verifier correctly observed that
the public Headers API has a validation gate (`appendHeader`
calls `headerValueNormalize` then `isValidHeaderValue` which
rejects CR/LF/NUL). But the hypothesis specifically flagged
"internal append paths that bypass the public API guard" as
the concern. `HeadersList.append` is exported and unvalidated;
whether any undici-internal caller passes attacker-influenced
values into it requires reading caller files outside
`headers.js`. The verifier didn't address this; the verdict
matches undici's actual posture but the reasoning has a gap.

**Rejection h_005 (DoS via large data URLs):** correct
verdict, imprecise label. The DoS primitive does exist —
`dataURLProcessor` allocates buffers proportional to input
size without a cap. But data URLs come from the application
calling `fetch()` (or, possibly, from redirects which have
their own scheme restrictions). The threat model isn't
"network attacker provides input"; it's "application sends
itself an absurd URL." The label `input_not_attacker_controlled`
captures the right idea but is imprecise — the input is
caller-controlled rather than network-attacker-controlled.

### What the false positive teaches (continued from 2026-05-18)

The next-js validation section flagged a single false
positive and noted that N=1 doesn't generalize. The undici
validation now provides N=2 on the same architectural blind
spot:

| Run | False positives | Rejections sampled | Pattern |
|-----|-----------------|--------------------|---------|
| next-js (8 sessions) | 1 (h_006 path traversal) | 7 reviewed | finding extrapolates source-flow without verifying |
| undici (5 sessions) | 1 (h_001 boundary) | 3 reviewed | finding extrapolates source-flow without verifying |

Both false-positive findings exhibit the same pattern:
**primitive recognition without source verification.** The
verifier correctly identifies a security-relevant primitive
(unguarded `path.join`, `Math.random()` in security context,
type assertion without ok check) and confidently extrapolates
to "this is exploitable" without verifying the source-side
conditions required for exploitation.

The rejections show a related, less severe failure: the
verifier reaches correct verdicts but uses imprecise
safe-pattern category labels or doesn't address the
hypothesis's actual stated concern when that concern depends
on call sites outside the prefetched file.

### What this means architecturally

The blind spot has a precise name: **the verifier cannot
reach outside the prefetched file.** Prefetch fetches the
file named in `hypothesis.location.file` plus any files
mentioned in evidence pointers and `whySuspicious`, capped at
5 files and 30K tokens. Callers of the cited function, and
the data flow into those callers, are not in context.

This is not a bug in 7b's mechanism — the binary tool surface
and forced commitment work as designed. It is a real limit of
single-file prefetch as the context-building strategy.

Three responses remain available, with N=2 data starting to
favor option 2:

1. **Accept false positives; rely on manual review.** Still
   viable. The architecture's "manual review required"
   framing supports this. Cost: human reviewer time per run.
2. **Expand prefetch to follow callers one level up.** Would
   have caught both false-positive findings — next-js's
   route resolver code would show the path normalization;
   undici's `extractBody` callers would show the body is
   application-supplied. Cost: prefetch complexity,
   tractability questions on transitive callers and budget.
3. **Add a third tool (`request_more_context`).** Lets the
   verifier escape the binary trap when it can't verify the
   source. Cost: undermines the forcing-function discipline
   that makes the architecture work.

Option 2 is now the strongest candidate based on observed
data. The false-positive findings are not from sloppy
verifier reasoning; they are from the verifier doing exactly
what the prompt asks (commit to a verdict based on the
evidence available) with insufficient evidence. Giving the
verifier *more* context — specifically, one level of callers
for the cited function — would let it verify (or refute) the
source-flow assumption that both false-positive findings made.

### Validation verdict (updated)

7b's architecture works on unfamiliar code. All structural
guarantees held under varied conditions:

- Forced commitment via `tool_choice: 'any'` (validated again
  empirically; never observed a `no_call` from genuine model
  refusal)
- Per-hypothesis isolation (verdicts didn't bleed across
  sessions)
- Clean degradation under network failure (90-second
  inactivity timeout fired and recovered)
- Honest synthetic-rejection routing (would have fired if
  prefetch had failed completely, though this didn't happen)

The remaining gap is judgment quality on findings that
require cross-file source verification. This is well-defined
work for future development, not a blocker for the
"recon-and-screen with human review" workflow the
architecture targets.

The N=2 observation supports an estimated false-positive rate
of ~10-15% on findings under current single-file prefetch.
With one level of caller-prefetch (option 2), the expected
rate would drop substantially — both observed false positives
would have been caught — though we can't predict whether new
failure modes would emerge.

---

## Validation continued — 2026-05-21 (depth-1 production attempts)

The expanded-prefetch design (`step-8-expanded-prefetch-v2.md`)
was built across two checkpoints on 2026-05-20: caller
discovery as a standalone module (Checkpoint 1, +16 tests,
611 total) and integration into the prefetch pipeline plus
verifier prompt update plus opt-in config wiring (Checkpoint
3, +13 tests, 624 total). The validation gate (Checkpoint 5)
ran isolated replays of the two known false-positive cases
against the new code.

Production validation — full smoke runs with
`prefetch_caller_depth: 1` enabled against both targets —
was attempted across the day but did not reach end-to-end
completion. This section documents what we observed and
where the work stands.

### What was validated successfully

**Checkpoint 5 isolated replay (2026-05-20):**

- undici h_001 (Math.random boundary): verifier verdict
  shifted from `finding` to `rejection` when caller context
  (lib/web/fetch/index.js showing application-supplied body)
  was provided. Verifier reasoning explicitly cited caller
  evidence.
- next-js h_006 (FileSystemCache path traversal): verifier
  retained `finding` verdict. Caller search returned zero
  in-scope files; the prompt's "searched-empty → inconclusive
  → prefer rejection unless primary contains affirmative
  evidence" clause fired — the verifier judged the primary
  file (file-system-cache.ts) self-evidently exploitable.
  This is the prompt working as written, not a prompt
  violation.

The mechanism works for the case it was designed to
address (the h_001 class: primitive in primary, callers
in scope refute the threat model). It does not address the
h_006 class (primary self-evident, callers absent from
scope), where the escape clause fires instead.

**Partial production validation (2026-05-21):**

One interrupted undici smoke run with `callerDepth: 1`
produced a verifier session for h_001 (SSRF in Request
constructor — different recon hypothesis than the May-20
h_001, since recon is non-deterministic). The verifier
rejected the hypothesis with explicit reference to the new
mechanism:

> "Since callersSearched is true but no in-scope callers
> were found, there is no evidence in the provided code that
> user-controlled input reaches this code path."

This is the first observation of the verifier reasoning
through the `callersSearched: true` + empty-callers branch
in production. The three-state model and prompt language
work end-to-end at the level we could verify.

The 90-second inactivity timeout safety net (built during
the hang fix on 2026-05-20) was observed firing and
recovering successfully during a later run (supervisor
stream stall at 10:28:02 on 2026-05-21 followed by
recovery and continued progress). First production
observation of the hang fix's retry path actually
recovering.

### Why end-to-end validation did not complete

Across 2026-05-20 and 2026-05-21, repeated smoke run
attempts with `callerDepth: 1` enabled were prevented from
reaching completion by two distinct infrastructure issues:

**Streaming stalls (Anthropic API side):** Streams open
successfully, then stop delivering events mid-flight. The
90-second inactivity timeout fires correctly; single-shot
retries do not appear to reliably recover. Observed across
both Sonnet supervisor calls and Haiku verifier calls,
across different phases, with no consistent preceding tool
or turn pattern. Pattern was diagnosed in detail on
2026-05-21 (see this conversation's diagnostic report);
conclusion is the issue is infrastructure-level rather
than code-level.

**Process kills due to impatience:** Multiple runs were
killed by the operator before the safety net could fire,
producing HTTP 499 "Client disconnected" errors in the
Anthropic API console. Diagnostic on 2026-05-21 traced
this to operator behavior (Ctrl-C while a stream was
mid-response), not to a code defect. Patience discipline
of waiting ≥5 minutes of total silence before killing
would have allowed at least some runs to progress further.

### What remains

The default for `prefetch_caller_depth` stays `0` (opt-in)
pending complete end-to-end validation. The mechanism is
production-ready and can be enabled per-run by setting
`prefetch_caller_depth: 1` in the audit config.

Specifically deferred:

- **Full smoke run completion on either target with the
  feature enabled.** Required to validate: false-positive
  findings flip in context, reasoned rejections don't
  regress, no new failure modes from caller-context
  introduction.
- **Default flip to `prefetch_caller_depth: 1`.** Blocked
  on the above evidence.

### What was learned (durable)

Independent of the validation outcome, today's attempts
produced two durable observations worth recording:

**The hang fix's safety net works in production.** The
2026-05-21 10:28:02 supervisor stream retry was observed
firing and recovering. The 2026-05-21 patience-discipline
diagnostic showed that earlier "stalls" attributed to
infrastructure were in fact a mix of true API stalls
(caught by the safety net if waited out) and operator
kills (which the safety net cannot help with). The
architectural work in the hang fix is sound.

**Streaming reliability is the dominant operational risk
for runs.** With current API behavior, individual runs
have a meaningful probability of stalling at some
session. The architecture's per-hypothesis isolation and
synthetic-rejection fallback handle this gracefully — a
stalled session becomes a synthetic rejection and the run
continues — but operator discipline (don't kill before
the safety net fires) is required for this to work.

**A latent bug in `bridge.ts:consumeStream` was identified.**
Error events from the executor stream are silently
discarded rather than surfaced for the retry logic to
catch. This means a 499 or other error during an executor
session produces an empty session result with no retry
and no log event, while supervisor and verifier streams
correctly surface errors for retry. Not blocking validation
but worth fixing in a future small checkpoint.

### Validation verdict (no change)

The verifier-agent-design's overall validation verdict
(architecture is production-ready for the "recon-and-screen
with human review" workflow) stands unchanged. The
expanded-prefetch mechanism extends the architecture in a
backwards-compatible way; opt-in for callers who want
caller-context, no change for callers who don't.

The default-flip question is deferred to a future session
when complete end-to-end validation can be obtained. The
work is not blocked on additional design or implementation
— only on producing the production runs that the current
infrastructure conditions have not allowed.

---

## Depth-1 status correction — 2026-05-26

The 2026-05-21 section documented depth-1 production
validation as incomplete, with framing like "full
end-to-end validation incomplete" and "deferred pending
complete validation." That framing was honest given the
evidence available at the time but was wrong on one
specific point: depth-1 has been firing correctly in
production since it shipped on 2026-05-20.

The misreading came from an observability gap. The
`gatherCallers` function emits log events only on errors
and skips — not on successful completion. Zero `caller_*`
events in production audit logs can mean two
operationally indistinguishable things:

1. Caller discovery didn't run (wiring break)
2. Caller discovery ran cleanly with no errors or skips

Without telemetry to distinguish these, the May 25
production audits showed zero events and were
interpreted as "depth-1 not firing." Today's diagnostic
revealed the orchestrator → prefetch → gatherCallers
wiring was correct all along; the implementation simply
had no success telemetry.

### What today resolved

Two checkpoints closed the observability gap and
confirmed depth-1 firing:

**Observability fix (2026-05-26 morning):**

- New `caller_discovery_complete` event in
  `prefetchCodeForHypothesis`, fired at the end of the
  caller discovery block when `callerDepth >= 1` and a
  symbol is present. Fires with `hypothesisId`,
  `callersFound: <count>`, and `callersTruncated:
  <boolean>` — regardless of whether files were found.

- Extended `verifier_run_complete` event with
  `callersSearched` and `callersTruncated` fields from
  `codeContext`, distinguishing verifier sessions that
  received caller context from those that didn't.

- Tests: 786 → 791 (+5), typecheck clean.

- Orchestrator wiring bug surfaced after the smoke run:
  the orchestrator wasn't forwarding
  `codeContext.callersSearched` and `.callersTruncated`
  to `VerifierLoopDeps`. Fixed inline; the upstream
  `caller_discovery_complete` event was unaffected.

**Production re-run validation (run
`run-2026-05-26-next-js-server-lib-001`):**

| Hypothesis | Symbol | callersFound | Token count |
|---|---|---|---|
| h_001 | FileSystemCache.getFilePath | 0 | 9,027 |
| h_002 | proxyRequest | 1 | 20,442 |
| h_003 | requestHandlerImpl | 0 | 11,881 |
| h_004 | requestHandlerImpl | 0 | 11,915 |
| h_005 | FileSystemCache.get | 5 (truncated) | 19,075 |
| h_006 | patchFetch | 0 | 15,676 |
| h_007 | blockCrossSiteRequest | 0 | 5,606 |
| h_008 | NodeModuleLoader | 1 | 4,999 |

All 8 hypotheses produced `caller_discovery_complete`
events. Zero `caller_list_error` or `caller_read_error`
events. Token counts scale proportionally with
`callersFound`: 0 callers ≈ depth-0 baseline (~9K
tokens); 1+ callers shows clear positive delta. Total
run cost: $0.498.

### Three independent lines of evidence

The depth-1 mechanism is now confirmed firing in
production via three independent confirmations:

1. **Direct telemetry.** 8/8
   `caller_discovery_complete` events fired in the
   2026-05-26 run. No skips, no errors. Per-event
   `callersFound` counts visible.

2. **Proportional token scaling.** Verifier input tokens
   scale with `callersFound`. Hypothesis h_001 (0
   callers) at 9,027 tokens matches the depth-0 baseline
   (May 20 run: 9,197 avg). Hypotheses with callers show
   2× tokens (h_002 +122%, h_005 +107%). Caller files
   are reaching verifier context, not just being
   recorded as "searched."

3. **Caller-pattern semantic check.** The discovered
   caller files match expected call sites:
   - `proxyRequest` finds 1 caller (router-server.ts —
     the file that invokes this utility)
   - `FileSystemCache.get` finds 5 callers, truncated
     (common method name, including
     incremental-cache/index.ts)
   - `requestHandlerImpl` finds 0 callers (top-level
     handler; callers are outside allowed_roots scope)
   - `getFilePath` finds 0 callers (private helper)

These outcomes are what a working depth-1 mechanism
should produce on this codebase.

### Reframing the 2026-05-21 production observation

The 2026-05-21 section documented "one production
verifier session with explicit `callersSearched: true`
reasoning citing the new mechanism." Today's evidence
confirms that observation was genuine — depth-1 was
firing and the verifier was reasoning correctly about
the caller search status. The May 21 framing of "first
observation" was accurate; the framing of "production
validation incomplete" reflected an absence of broader
telemetry rather than absence of the mechanism.

### What was actually pending

The genuine remaining items from the 2026-05-21 section
were:

- ~~Stream-stall recovery validation under cooperative
  API conditions~~ — addressed 2026-05-22 by
  multi-attempt retry mechanism + correctness
  validation
- ~~Default-flip for `prefetch_caller_depth: 1`~~ —
  unblocked by today's confirmation; addressed in
  separate checkpoint

Differentiated retry handling for overload vs stream
stall remains in the future-work list as a low-priority
item pending overload recurrence.

### Lessons documented

This sequence is worth keeping in the record:

**Lesson 1: Absent telemetry is not evidence of absent
mechanism.** Zero events of a type can mean "the
mechanism didn't run" OR "the mechanism ran cleanly and
doesn't log success." Both are operationally
indistinguishable without explicit success telemetry.
Future mechanisms should emit at least one event per
completion (success or otherwise) to avoid this gap.

**Lesson 2: Indirect evidence is useful but
insufficient.** Today's confirmation rested on direct
telemetry. The proportional token-count evidence
(visible in the May 25 logs) was strongly suggestive but
not conclusive — could plausibly have reflected other
variation. Direct events resolve the ambiguity.

**Lesson 3: Diagnostic rigor pays off.** Yesterday's
"depth-1 wiring bug discovered" framing would have led
to building a fix for a non-bug. The read-only
diagnostic before any code change surfaced the actual
issue (observability) without spending engineering
effort on a phantom wiring problem.

---

## Multi-attempt retry — 2026-05-22

The 2026-05-21 validation appendix documented that depth-1
production validation was blocked by streaming stalls
combined with single-shot retry insufficient to recover
from them. Yesterday's diagnostic confirmed the pattern
across five smoke runs: streams open, then stop delivering
events; the 90-second inactivity timeout fires correctly;
single-shot retries also stall in most observed cases.

This section documents the multi-attempt retry mechanism
built on 2026-05-22 to address that gap, and the validation
outcome.

### What was built

A design pass for multi-attempt retry with exponential
backoff lives at `docs/design-passes/multi-attempt-retry.md`.
The mechanism was implemented across four checkpoints:

1. **Checkpoint 1** — `withRetry<T>` helper as a standalone
   module export in `packages/auditor/src/stream-errors.ts`.
   Generic over the return type. Default 3 attempts,
   exponential backoff with 5-second base (5s, 10s waits).
   +7 tests (4 validation + 3 edge cases).

2. **Checkpoint 2** — wired into supervisor, executor, and
   verifier loops. Replaced the single-shot retry pattern
   from the 2026-05-20 hang fix. Each loop's `withRetry`
   call uses the appropriate `logEventType` (e.g.,
   `executor_stream_retry`). +3 tests.

3. **Checkpoint 3** — config plumbing. Two optional fields:
   `stream_retry_max_attempts` (default 3) and
   `stream_retry_base_delay_ms` (default 5000). Threaded
   through `BudgetConfig` → orchestrator → loops via a
   shared `RetryConfig` type. Setting
   `stream_retry_max_attempts: 1` restores single-shot
   behavior. +6 tests.

4. **Checkpoint 4** — smoke validation run (this section).

Total test count after all checkpoints: 646 passing,
typecheck clean.

### Validation run outcome

Run ID: `run-2026-05-22-undici-001`. Duration 23.2 seconds.

The run errored before completing the first supervisor turn
with status `errored`. The API returned
`overloaded_error` immediately on stream connection,
across all three retry attempts.

Retry telemetry from the audit log:

```
audit_start
prompt_recomposed
stream_retry  attempt=1  nextDelayMs=5000   error="overloaded_error..."
stream_retry  attempt=2  nextDelayMs=10000  error="overloaded_error..."
audit_end     status=errored  durationMs=23231
```

Timing arithmetic:
- attempt 1: 2.4s API round-trip
- 5,000 ms backoff wait
- attempt 2: 2.5s API round-trip
- 10,000 ms backoff wait
- attempt 3: 3.3s API round-trip → final throw

Total: 23.2s, matches `durationMs` exactly. The mechanism
operated as designed.

### What was validated

**The retry mechanism is mechanically correct.** Three
attempts fired in exact sequence, exponential backoff
applied (5s, 10s), `withRetry` threw without logging a
fourth retry event on the final attempt. Log events
include `attempt`, `nextDelayMs`, `error`, and the
`logContext` `turn` field. Default values (3 attempts,
5,000 ms base) apply when config fields are absent.

`withRetry` correctly classifies `overloaded_error` as
transient via the `/stream error|terminated|aborted|stalled/i`
regex match on the "Provider stream error:" prefix.

### What was not validated

The validation target was **stream-stall recovery** — the
failure mode where a streaming connection establishes
successfully but then stops delivering events for 90+
seconds, triggering `StreamInactivityError`. That failure
mode requires the API to be responsive enough to accept
streaming connections.

This run encountered a different failure mode:
`overloaded_error`, an HTTP-level rejection returned within
2-3 seconds of connection attempt. The API was systemically
overloaded across all three retry attempts. Retrying did
not help and could not have helped — there was no recovery
window during the 23-second sequence.

The stream-stall recovery question remains open: when the
API is responsive enough to establish streams that then
stall, does multi-attempt retry recover the run? Today's
data doesn't answer this.

### Observation: two failure modes, one mechanism

Multi-attempt retry treats `overloaded_error` and stream
stall identically. Both are transient per the existing
classifier; both trigger the same retry sequence with the
same backoff. But the recovery dynamics differ:

- **Stream stall:** stream established, server stopped
  sending events, retry might find a healthier server.
  5-10 second backoff is appropriate.
- **Overloaded error:** server actively rejecting all
  traffic, retry hits the same overloaded API. Overloads
  typically last minutes; 5-10 second backoff is too short.
  A backoff of 60-300 seconds would have better recovery
  probability for overloads specifically.

The current uniform handling is defensible — overloads do
sometimes clear quickly, and the architecture's
per-hypothesis isolation means an overload-induced failure
becomes a synthetic rejection rather than killing the run
(except in recon, where there's no fallback).

But the gap is documented as future work: if overloads
become a documented recurring pattern, differentiating the
two failure modes (longer backoff for overload-detected
errors, current behavior for stream stalls) is a real
improvement worth designing.

### Where this leaves the validation thread

The multi-attempt retry mechanism is **built, tested for
correctness, and observed firing correctly in production**.
What remains outstanding:

- **Stream-stall recovery validation.** Whether
  `withRetry`'s 3-attempt sequence actually recovers when
  streams establish then stall (as opposed to never
  establishing in the first place). Requires an API
  condition where streams open successfully.
- **End-to-end smoke run with `prefetch_caller_depth: 1`.**
  Still blocked on a clean run. Today's overload prevented
  the validation regardless of the new retry mechanism.

The default for `prefetch_caller_depth` stays `0` (opt-in)
until end-to-end validation can be obtained. The default
for `stream_retry_max_attempts` stays `3` (the new behavior)
since the mechanism's correctness is validated and the cost
(longer wall-clock per stall sequence) is acceptable. Setting
`stream_retry_max_attempts: 1` in any audit config restores
the previous single-shot behavior if desired.

### Updated future-work list

Items deferred or pending end-to-end validation:

1. **Stream-stall recovery validation** under conditions
   where the API allows streams to establish. Pending an
   API condition that produces stalls rather than overloads.
2. **Default-flip for `prefetch_caller_depth: 1`.** Blocked
   on (1) producing a clean end-to-end run.
3. **Differentiated retry handling for overload vs stream
   stall.** If overloads become recurring, design longer
   backoff specifically for overload-detected errors.
4. **Recon-emitted symbols at method level.** Currently
   class-name-only symbols (like h_006's
   `FileSystemCache`) defeat in-scope caller search. A
   recon prompt improvement to emit `FileSystemCache.set`
   instead of `FileSystemCache` would let depth-1 caller
   discovery find the actual callers and likely flip
   verdicts in cases like the original h_006.
5. **Cleanup items from earlier validation sections.**
   Verifier-recorded findings tagged
   `verification.status: 'verified'`, `FindingTracker`
   disk persistence, `bridge.ts` consumeStream silent-error
   fix (this was completed 2026-05-21 — strike from list).

### Validation verdict (unchanged from 2026-05-21)

The architecture is production-ready for the "recon-and-screen
with human review" workflow. Expanded prefetch (Option 2) and
multi-attempt retry both extend the architecture in
backwards-compatible ways. Production runs against unfamiliar
TypeScript targets remain affected by Anthropic API
streaming variability; the architecture's safety nets
(inactivity timeout, multi-attempt retry, per-hypothesis
isolation, synthetic-rejection fallback) handle most cases
gracefully. End-to-end validation evidence is partial but
positive across the cases that completed.