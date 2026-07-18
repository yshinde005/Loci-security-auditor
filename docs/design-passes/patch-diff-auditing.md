# Design Pass — Patch-Diff Auditing

**Status:** v2.3, 2026-05-28. Checkpoints 1–4 complete + full OQ8 validation arc complete
(V1-original → V2 → V1-rerun → V1-final). OQ4 CLOSED: parallel-impl-first ranking +
MAX_PARALLEL_IMPLS=5 valve. OQ9 CLOSED: answer-key files relocated out of auditable
paths. 893 tests. See Sections 11–13 for full post-build record.  
**Depends on:** 7b canonical verifier, 7c chain analysis (both production-ready).  
**Does not depend on:** expanded-prefetch default flip, multi-attempt retry improvements.

---

## 1. Summary

Patch-diff auditing is a focused audit mode that targets recently-patched security
vulnerabilities. Given a security patch (commit hash + repo) for a known CVE, the
auditor specifically searches for bypass variants: code paths that exhibit the same
vulnerability class as the original bug but via mechanisms the patch doesn't address.

The motivation is empirical. Yesterday's run-004 against nitro produced two
verifier-confirmed bypass candidates (h_002, h_003) of GHSA-9phm-9p8f-hw5m when
scope was manually narrowed to `src/runtime/internal/route-rules.ts`. Those findings
required manual scope selection (the user had to know which file to focus on) and
manual context provision (the user had to know that the file had a recent patch).
Patch-diff auditing automates both: it extracts the patched file set from the git
diff and constructs a bypass-focused recon prompt that starts with knowledge of the
patch structure.

Success looks like: given a commit hash, the auditor produces a ranked hypothesis
list focused on bypass variants of the patched vulnerability class, runs the
existing verifier pipeline against those hypotheses, and produces findings that are
structurally distinct from the original CVE's exploit — bugs the patch missed, not
re-discoveries of the bug the patch fixed.

---

## 2. Motivation

### The architectural limitation patch-diff addresses

The current architecture has a scope-focus tradeoff:

- **Broad-scope audits** explore the full codebase but deprioritize specific
  high-suspicion files. Recon's mandate is to map, not to probe. When run-004's
  broader predecessors (run-001 through run-003) audited the full nitro `src/runtime`
  directory, `route-rules.ts` was never the primary focus. The bypass hypotheses in
  h_002 and h_003 were not produced.

- **Single-file audits** produce focused output, but require the operator to know
  in advance which file to narrow to. This is exactly the knowledge a security
  researcher has when working from a CVE advisory — but the architecture has no way
  to consume that knowledge.

The gap is a missing input channel: the architecture has no mechanism to receive
"here is the recently-patched code; now find what the patch missed."

Patch-diff auditing closes that gap. It uses the commit diff to derive scope
automatically (patched files become `allowed_roots`) and constructs a recon prompt
that starts from the patch structure rather than from a blank-slate codebase
exploration.

### The bounty rationale

Bug bounty programs commonly pay for bypass variants of recent patches. The typical
research workflow is:

1. Vendor patches CVE-XXXX-NNNN
2. Researcher reads the patch, identifies the vulnerability class and the specific
   guard(s) the patch introduced
3. Researcher probes for: other code paths with the same class (did the patch miss
   adjacent locations?), encoding or normalization variants that survive the new
   guard, structural analogs in different subsystems

This is a repeatable, well-defined workflow that does not require discovering novel
attack primitives — it requires methodical analysis of what the patch covered and
what it didn't. The architecture is well-suited to this: recon-style exploration
focused on a specific code region, verifier commitment on each candidate, chain
analysis for multi-finding bypass composites.

The nitro work makes this concrete. GHSA-9phm-9p8f-hw5m was patched at commit
`f92e684`. Run-004 was a manually-configured version of patch-diff auditing. It
cost $0.22, ran in ~3 minutes, and produced two verifier-confirmed bypass candidates.
The candidates were structurally plausible enough to require a $0 behavioral
verification session to rule out (today's work). Patch-diff auditing would have
produced the same run-004 output automatically, from just the commit hash.

---

## 3. Open Questions

### OQ1 — CVE training-data contamination: warm start or noise?

**Question:** When the recon supervisor is told the CVE ID of the patched
vulnerability, does its training-data knowledge of that CVE help it find bypass
variants, or does it anchor the supervisor to the already-known exploit pattern?

**Why it matters:** This is the highest-risk open question. If the supervisor
"knows" GHSA-9phm-9p8f-hw5m from training data, feeding it the CVE ID might cause
it to:
- Reproduce the known `%2f`/`%5c` traversal bypass that the original advisory
  describes (not a new finding)
- Anchor hypotheses to the known PoC pattern and miss adjacent variants that look
  different but share the same CWE

Or it might:
- Use the known CVE as a warm start, understanding the vulnerability class more
  precisely than a diff alone would convey
- Generate higher-quality bypass hypotheses because it already understands the
  attacker's mental model

**Plausible answers:**
A. Provide the CVE ID as input but instruct recon to look *beyond* the known
   exploit — "find bypass variants the patch missed, not re-implementations of the
   original bug"
B. Provide only the diff and CWE class, not the CVE ID — recon sees the code
   structure but not the training-data anchor
C. Provide the CVE ID and treat "re-discovers known CVE PoC" as a false-positive
   signal caught at the verifier or output-filtering stage

**Resolution plan:** Pre-build validation Test 1 (see Section 6) directly compares
options A and B on the nitro target. We can measure whether CVE-ID inclusion causes
hypothesis convergence on the known exploit or diversifies toward bypass variants.
Cost: 2 API calls, ~$0.02. Resolves before building.

---

### OQ2 — Scope selection: patched files only vs patched-plus-neighbors

**Question:** Should the auditor restrict `allowed_roots` to only the files changed
in the patch, or should it expand to include files that directly import or call into
the patched code?

**Why it matters:** Run-004 worked with single-file scope (`route-rules.ts`). But
bypass variants sometimes live in callers or adjacent files that import the patched
code. For the nitro case, the route-rules.ts patched code is a runtime handler —
callers determine how `_redirectStripBase` gets set, which is directly relevant to
the bypass precondition. If the auditor can't see `src/config/resolvers/route-rules.ts`
(where `_redirectStripBase` is populated), it can't reason about when the vulnerable
code path is reachable.

On the other hand, scope expansion risks re-introducing the focus problem: broader
scope means recon spreads budget across more code, potentially de-prioritizing the
patched files.

**Plausible answers:**
A. Patched files only, with `unexplored` entries noting adjacent files the
   supervisor couldn't reach — recon documents what it can't see (as run-004 did
   correctly)
B. Patched files plus depth-1 callers (files that directly import the patched
   module), mirroring the `prefetch_caller_depth` mechanism
C. Configurable: `scope: 'patched_only' | 'patched_plus_callers'`, defaulting to
   `patched_only`

**Resolution plan:** Pre-build validation Test 2 (see Section 6) tests scope A vs
scope B on the nitro target. The key metric: does expanded scope produce better
hypotheses, or does it dilute focus? Resolves before building. V1 ships `patched_only`
by default; `patched_plus_callers` added if Test 2 favors it.

---

### OQ3 — Patch context level: diff vs function summary vs high-level description

**Question:** What level of patch context should the recon supervisor receive?

Options:
- **Full diff text:** Every added/removed/changed line in the patch
- **Function-level before/after:** The complete before and after version of each
  patched function, plus the commit message
- **High-level description:** "This file was patched for [CWE-N description] at
  lines X-Y. The patch added [brief description of guard]. Find bypass variants."

**Why it matters:** More context should help recon form better bypass hypotheses.
But full diff text can be thousands of tokens for large patches, consuming recon
budget without proportional benefit. For small patches (like the 15-line nitro
fix), full diff text is fine. For large patches (multi-file, hundreds of lines),
a compressed summary is necessary.

The function-level before/after is a middle path that provides the specific changed
code in readable form without the diff noise (`@@` headers, surrounding context lines
that weren't changed).

**Plausible answers:**
A. Full diff always (simpler, reliable, bounded by patch size)
B. Commit message + changed function bodies (before and after)
C. Commit message + CWE classification + one-sentence patch summary (minimal)

**Resolution plan:** Pre-build validation Test 3 (see Section 6) tests levels A vs
B on the nitro patch. For the nitro case, the full diff is small enough to make
this a clean comparison. If the hypothesis quality is comparable, prefer level C
for budget efficiency. Resolves before building.

---

### OQ4 — Recon prompt: separate file or modified existing

**Question:** Does patch-diff use a new `patch-diff-recon.md` system prompt, or
does it inject patch context into the existing `recon.md` prompt as a preamble?

**Why it matters:** The existing `recon.md` instructs the supervisor to "map the
codebase broadly" — that is the wrong task for patch-diff, where the scope is
deliberately narrow and the goal is bypass-variant discovery rather than broad
mapping. A separate prompt captures the different mission clearly. A modified
existing prompt risks being inconsistent or ambiguous.

However, a separate prompt introduces duplication: both prompts share common
instructions about `location.file` and `location.symbol` formatting, hypothesis
count requirements, and `emit_hypothesis_list` calling conventions. Duplication
means two places to update when the shared mechanics change.

**Plausible answers:**
A. New `patch-diff-recon.md` that repeats only the shared invariants and replaces
   the exploration/mapping instructions with bypass-variant-hunting instructions
B. Modified `recon.md` with a conditional preamble section controlled by a template
   variable (`{{#if patchContext}}...{{/if}}`)
C. New prompt that inherits the shared sections from `recon.md` via a reference
   mechanism (e.g., `@include recon-shared.md`)

**Resolution plan:** Build-time decision. The prompt loader already has a
`phase`-based dispatch mechanism; adding a `mode: 'patch-diff'` path alongside
`phase: 'recon'` is the natural extension. Option A (separate file) is the right
call: the two prompts serve different tasks, and the shared invariants are small
enough to duplicate. Resolved without pre-build validation.

---

### OQ5 — Bypass vs rediscovery: output distinction

**Question:** How does the architecture distinguish a genuine bypass variant (the
patch didn't fix this) from a rediscovery of the original CVE (the verifier found
the same bug the patch already addressed)?

**Why it matters:** If the architecture produces "bypass variants" that are actually
re-descriptions of the original CVE's exploit, the output is noise. The verifier
doesn't currently know whether the code it's analyzing is the patched version or the
original — it just sees the current code. For the nitro case, `withoutBase`'s
`replace(/^\/+/, "")` normalization is the guard the patch relies on; a verifier
that doesn't know the patch exists might still call this a vulnerability by not
recognizing the guard.

**Plausible answers:**
A. Extend the verifier prompt with patch context: "This code was patched for [CVE].
   The patch added [guard description]. Confirm that your finding represents a code
   path the patch's guard does not cover." This makes bypass vs rediscovery a
   verifier-level commitment, not a post-hoc filter.
B. Post-hoc output filter: compare the finding's cited lines against the patch's
   changed lines. If the finding's source and sink are in the patch's changed
   functions, flag it as a potential rediscovery for human review.
C. Accept the ambiguity; rely on human review for all findings in patch-diff mode.

**Resolution plan:** Option A is the right call architecturally — make it a
verifier-level commitment, using the same forcing-function discipline as 7b's
`record_finding`/`reject_hypothesis`. The verifier in patch-diff mode receives the
patch context and a third categorization: `record_finding` (bypass variant), `record_finding`
with a flag (rediscovery of known CVE, present for completeness), or `reject_hypothesis`.
The distinction is important for bounty submission purposes. This is a build-time
design choice; pre-build validation Test 1 will incidentally measure whether
verifiers provided patch context produce different verdicts from those without it.

---

### OQ6 — Vulnerability class generalization: one prompt vs class-specific prompts

**Question:** Does one general patch-diff recon prompt ("find bypass variants of
the patched CWE in these files") work across vulnerability classes, or does it need
class-specific variants for path traversal, auth bypass, XSS, injection, etc.?

**Why it matters:** Bypass-variant discovery for a path traversal (CWE-22) involves
looking for encoding variants and normalization gaps. For an authentication bypass
(CWE-287), it involves looking for alternative code paths that reach authenticated
functionality without the new auth check. For a logic bug (CWE-840), it involves
understanding the state machine and finding transitions the check misses. These are
genuinely different search strategies.

However, the architecture doesn't generate exploit code or run payloads — it generates
hypotheses. At the hypothesis level, "find code paths with the same CWE that the
patch's new guard doesn't cover" is a reasonably general instruction across classes.

**Plausible answers:**
A. One general prompt that receives CWE class as context, relies on the model's
   own knowledge of what bypass variants for that CWE class look like
B. Per-CWE-cluster prompts (injection/traversal cluster, auth-bypass cluster,
   state-machine cluster)
C. One general prompt for v1, with the observation that class-specific prompts are
   a v2 investment if the general prompt proves insufficient on non-traversal classes

**Resolution plan:** Option C is the right v1 call. We have one target (nitro +
CWE-22 path traversal) with empirical baseline data. Ship one general prompt. If
post-build validation on a second target (different CWE class) shows poor bypass
hypothesis quality, add class-specific variants in v2. Build-time decision, no
pre-build validation needed for OQ6 specifically.

---

## 4. Proposed Mechanism

### Inputs

Patch-diff auditing is activated by a new optional `patchDiff` config block in
`AuditConfig`. All existing fields remain; `patchDiff` is additive.

```typescript
interface PatchDiffConfig {
  /** Git commit hash of the security patch (required). */
  patch_commit: string;
  /** CVE or advisory ID (optional; used for output labeling only, not fed to the
   *  recon supervisor — see OQ1). */
  cve_id?: string;
  /** Diff text, if pre-computed. If absent, extracted from git diff at runtime.
   *  Useful for testing without git access. */
  diff_text?: string;
  /** Scope of files to audit. Default: 'patched_plus_callers' (pre-build validation
   *  Test 2 confirmed expanded scope eliminates rediscovery hypotheses). */
  scope?: 'patched_only' | 'patched_plus_callers';
}
```

**Scope resolution** (at orchestrator startup, before recon):

1. If `diff_text` is provided, use it. Otherwise, run `git show <patch_commit>`
   on `config.target.repo` to get the diff.
2. Parse the diff to extract the set of changed files (`+++ b/<path>` lines).
3. Set `config.scope.allowed_roots` to those files (overriding any user-provided
   `allowed_roots`). Log a `patch_diff_scope_resolved` event with the file list.
4. If `scope === 'patched_plus_callers'`: use `listFilesRecursive` (already in
   `prefetch-callers.ts`) to find files that `import` or `require` the patched
   files, add them to `allowed_roots`. Cap at 10 total files (patched + callers).

**Patch context assembly** (injected into the supervisor's initial message):

From the diff and commit metadata, construct a `patchContext` block containing:
- The commit message (first paragraph, up to 500 chars)
- The CVE/advisory ID (if provided in `cve_id`) — pre-build validation Test 1
  confirmed CVE-ID inclusion does not cause training-data contamination; include it
- The CWE classification (if known, from `cve_id` lookup or commit message parsing)
- **Patch context level is patch-size-dependent (OQ3 resolution):**
  - If `patch_lines_changed < 50`: include the full diff text
  - If `patch_lines_changed ≥ 50`: include commit message + per-function before/after
    summaries extracted from the diff (the diff noise `@@` headers and unchanged
    context lines are dropped)
  
  The 50-line threshold is configurable as `patch_diff_full_diff_threshold` (default
  50). Pre-build validation Test 3 confirmed full diff is marginally better for small
  patches; minimal context is necessary for large patches to avoid context bloat.

This block is formatted as a fenced code section and prepended to the supervisor's
initial message, replacing `DEFAULT_INITIAL_MESSAGE`.

---

### Configuration

New config field in `AuditConfig`:
```typescript
patchDiff?: PatchDiffConfig;
```

No new budget fields are needed in v1. The existing `phase_recon_pct`,
`phase_deep_pct`, `phase_chain_pct` apply unchanged. The patch context in the
initial message consumes some recon tokens but is small relative to the budget for
the targeted file sets.

---

### Recon prompt modifications

A new `prompts/supervisor/patch-diff-recon.md` replaces `recon.md` when
`patchDiff` config is present. The prompt loader's `composeSupervisorPrompt`
function already dispatches on `phase`; a new dispatch path for `mode:
'patch-diff'` selects `patch-diff-recon.md` during recon.

The patch-diff-recon prompt differs from standard recon in the following ways:

**Task framing:** Instead of "build a complete mental map before committing to any
attack vector," the task is "find bypass variants of the patched vulnerability."
The supervisor is told: (a) the scope is deliberately narrow — only the patched
files and their immediate context; (b) the goal is to find code paths with the same
vulnerability class that the patch's new guard does not cover; (c) "novel finding"
means structurally distinct from the patched exploit, not a re-description of it.

**Hypothesis guidance:** Standard recon aims for 5-10 hypotheses from broad mapping.
Patch-diff recon aims for 3-6 tighter hypotheses, each tied to a specific code path
that is structurally distinct from the patched location. The supervisor is told to
rank bypass-variant candidates above general vulnerability classes — the goal of this
run is specifically bypass discovery.

**CVE handling (OQ1 resolution applied):** The prompt receives the CWE class,
the diff/commit message, AND the CVE ID (if provided). Pre-build validation Test 1
confirmed that CVE-ID inclusion does not cause training-data contamination — both
the CVE-ID variant and the CWE-only variant produced 4-6/6 bypass_variant hypotheses.
The CVE-ID variant may marginally reduce strpBase rediscoveries by providing more
specific context. The verifier prompt also receives the patch context for bypass vs
rediscovery distinction.

**Shared invariants preserved:** `location.file` and `location.symbol` formatting
rules, `emit_hypothesis_list` calling conventions, and the "stop reading and emit
when you have enough" discipline are reproduced from `recon.md` verbatim. No
separate shared-include mechanism; the prompt is small enough to duplicate.

---

### Pipeline reuse

Patch-diff auditing reuses all existing phases with two modifications:

**Recon:** New system prompt (above). Different initial message (patch context
prepended). Otherwise unchanged — `emit_hypothesis_list` is still the terminal
tool, same `tool_choice` forcing function.

**Verify:** Verifier prompt extended with patch context when `patchDiff` is active.
The extension adds a brief preamble: "The code you're verifying was patched for
[CWE class]. The patch added [description of guard]. If you call `record_finding`,
set `verification.bypass_variant_type` to `bypass` (the patch's guard doesn't cover
this path) or `rediscovery` (this appears to be the same bug the patch fixed)."

This is the OQ5 resolution: bypass vs rediscovery is a verifier-level commitment,
not a post-hoc filter. The verifier already has the code in context and can assess
whether the new guard applies.

**Chain:** Unchanged. Chain analysis operates on verifier-confirmed findings
regardless of patch-diff context.

---

### Output

Same `findings.jsonl` shape as standard audits. Two additions:

1. **Per-run metadata:** `audit.config.json` already records the full config, which
   now includes `patchDiff` with `patch_commit` and `cve_id`.

2. **Per-finding field:** `verification.bypass_variant_type?: 'bypass' | 'rediscovery'`
   — set by the verifier in patch-diff mode (OQ5). Absent in standard mode.
   This field is added to the `VerificationInfo` type and stored in
   `RecordedFinding.verification`.

3. **New log events:**
   - `patch_diff_scope_resolved` — fires at orchestrator startup, with
     `patchedFiles: string[]`, `scopeMode`, `patchCommit`
   - `patch_diff_diff_extracted` — fires after git extraction, with
     `diffLineCount`, `changedFilesCount`
   - Existing verifier events already cover the rest

---

## 5. Architecture decisions made vs deferred

### Committed (v1)

- **`patched_plus_callers` as default scope** (amended from design pass v1 which
  said `patched_only`). Pre-build validation Test 2 provided clear evidence:
  expanded scope produces 6/6 bypass_variant hypotheses vs 4/6 for single-file scope,
  and eliminates the 2 strpBase rediscoveries that appear in single-file scope. No
  focus dilution observed. `patched_only` remains available as an opt-in downgrade
  for cases where the caller file list is large or irrelevant.

- **No CVE ID to recon supervisor.** OQ1 resolution: CWE class and diff text yes,
  CVE ID no. This prevents training-data anchoring.

- **Verifier-level bypass/rediscovery distinction.** OQ5 resolution: the verifier
  commits to `bypass` vs `rediscovery` with the patch context in its prompt. This
  is the architecturally sound position — the decision belongs at the model with
  the code in context, not at a post-hoc filter.

- **New `patch-diff-recon.md` prompt.** OQ4 resolution: separate file, not a
  conditional in `recon.md`. The tasks are different enough to warrant separation.

- **General single prompt for all vulnerability classes.** OQ6 resolution: one
  general patch-diff-recon prompt for v1. Class-specific variants are v2 if
  the general prompt proves insufficient on non-traversal targets.

- **`runAudit()` extended, not a new function.** The `patchDiff` config flag
  changes orchestrator behavior internally. The external API is unchanged.

### Deferred (v2+)

- **Automated CVE-to-commit-hash resolution.** V1 requires the operator to provide
  the commit hash explicitly. Automated resolution via GitHub Security Advisories
  API, NVD, or OSV.dev is possible but out of scope — it introduces external
  network dependencies and error-handling complexity.

- **Multi-file patch scope with per-file budget allocation.** For patches spanning
  5+ files, allocating recon budget proportionally across files (spend more on the
  central changed function, less on adjacent files) would improve signal quality.
  Out of scope for v1 where the default is single/few-file scope.

- **Per-CWE bypass strategy prompts.** OQ6 deferred to v2.

- **Cross-version differential analysis.** Running the auditor against both
  pre-patch and post-patch versions and comparing outputs to identify what the
  patch specifically broke. More expensive; not necessary if the verifier's
  `bypass_variant_type` field provides enough signal.

- **Automated bounty report generation.** Format confirmed bypass findings for
  HackerOne submission. A separate concern, deferred as in all prior design passes.

---

## 6. Pre-build validation plan

Five API calls. Target cost: ~$0.08-0.15. Target: nitro at commit
`f92e684736169f8b1d563fd6154060643d05f4bb` + GHSA-9phm-9p8f-hw5m.

All tests use the nitro target because: we have the repo, we have the patch diff,
we have run-004 as a baseline for hypothesis quality comparison, and we already
know the ground truth (run-004's h_002 and h_003 are bypass candidates).

### Test 1 — CVE-ID anchoring vs diff-only (resolves OQ1)

Feed the patch-diff recon supervisor two variants:
- Variant A: patch diff text + "This file was patched for GHSA-9phm-9p8f-hw5m"
- Variant B: patch diff text + "This file was patched for [CWE-22 path traversal]"
  (no CVE ID)

Both variants receive: the `route-rules.ts` source code, the git diff for
`f92e684`, and the bypass-focused recon instructions.

**Expected outcome:** Both produce bypass-variant hypotheses. Assess:
- Does Variant A produce hypotheses that match the known GHSA PoC? (contamination)
- Does Variant B produce hypotheses that focus on what the patch missed? (clean)
- Are the hypotheses structurally distinct from run-004's h_002/h_003 or identical?

This also establishes the baseline: does the new prompt produce better bypass
candidates than run-004's standard recon on the same file?

**Cost:** 2 API calls, ~$0.02-0.04. Models: Sonnet supervisor.

### Test 2 — Scope expansion (resolves OQ2)

Feed the same patch-diff recon supervisor two scopes:
- Scope A: `route-rules.ts` only (matching run-004)
- Scope B: `route-rules.ts` + `src/config/resolvers/route-rules.ts` (the file
  that sets `_redirectStripBase` — the direct caller/configurer)

**Expected outcome:** Scope B should allow the supervisor to reason about when
the bypass precondition (`_redirectStripBase` set) is realistic. Run-004's
`unexplored` section correctly noted that `src/build/virtual/routing.ts` was
outside scope — that's the information gap Scope B would close.

Assess: does the additional context improve hypothesis confidence or hypothesis
count? Or does it dilute focus onto the config resolver rather than the runtime
handler?

**Cost:** 2 API calls, ~$0.02-0.04.

### Test 3 — Patch context level (resolves OQ3)

Feed the same patch-diff recon supervisor two context levels:
- Context A: full `git show f92e684` output (diff + commit message)
- Context B: commit message only + one-sentence summary of what the patch added
  ("Added `isPathInScope` boundary check for `%2f`/`%5c` encoded traversal")

**Expected outcome:** Context A should provide enough signal to reason about what
encoding variants weren't addressed. Context B tests whether minimal context still
suffices for bypass-variant generation.

If Context B produces comparably focused hypotheses, it's the right default for
large patches where full diff text is prohibitively long.

**Cost:** 1 API call (one variant; the other can reuse Test 1 Variant B's output),
~$0.01-0.02.

### What pre-build validation does NOT cover

- **Verifier behavior with bypass_variant_type field.** The verifier extension (OQ5)
  will be validated during post-build smoke runs, not pre-build. The verifier
  mechanism (forcing function, binary commitment) is already validated; adding a
  new field to `record_finding` with a specific domain is low-risk.
- **Chain analysis in patch-diff mode.** Chain phase is unchanged; no pre-build
  validation needed.
- **Scope expansion with callers beyond run-004's target.** The `patched_plus_callers`
  mode will be exercised in post-build validation if Test 2 favors it.

---

## 7. Build estimate

### Checkpoints

**Checkpoint 1 — Config, diff extraction, scope resolution** (~1.5 days)

New:
- `PatchDiffConfig` type in `config.ts`
- `extractPatchedFiles(repo, commitHash)` in a new `src/patch-diff/extractor.ts`
  — runs `git show <hash>` and parses changed file paths
- `buildPatchContext(diffText, commitMessage)` in same file — constructs the
  context block for the supervisor's initial message
- `patch_diff_scope_resolved` and `patch_diff_diff_extracted` log events
- Unit tests for `extractPatchedFiles` (various diff formats, empty patches, binary
  file exclusions) and `buildPatchContext` (length capping, formatting)

Modified:
- `config.ts`: add `patchDiff?: PatchDiffConfig` to `AuditConfig`
- `orchestrator.ts`: resolve `allowed_roots` from diff when `patchDiff` is present
- `config.test.ts`: validation tests for `patchDiff` schema

**Estimated new tests:** +18-25

**Checkpoint 2 — Patch-diff recon prompt + loader wiring** (~0.5 days)

New:
- `prompts/supervisor/patch-diff-recon.md` — written based on OQ1-OQ4 resolution
  from pre-build validation
- Loader dispatch: `composeSupervisorPrompt` receives a new `mode?: 'patch-diff'`
  field; selects `patch-diff-recon.md` when active

Modified:
- `prompts/loader.ts`: add `mode` param, dispatch logic
- `prompts/loader.test.ts`: test `patch-diff-recon.md` selection path
- `orchestrator.ts`: build patch context, pass to `composeSupervisorPrompt`,
  prepend to initial message

**Estimated new tests:** +8-12

**Checkpoint 3 — Verifier bypass/rediscovery extension** (~1 day)

New:
- `bypass_variant_type` field in `VerificationInfo` type
- Verifier prompt extension: `composeVerifierPrompt` receives optional
  `patchContext` and appends the bypass/rediscovery classification instruction
- `record_finding` tool schema updated: `bypass_variant_type` field (optional enum)
- FindingTracker: persist `bypass_variant_type` if present

Modified:
- `types/*.ts`: `VerificationInfo` extended
- `tool-router/verifier.ts`: pass `bypass_variant_type` through to FindingTracker
- `findings/tracker.ts`: store the new field
- Verifier loop + orchestrator: thread `patchContext` through to
  `composeVerifierPrompt`

**Estimated new tests:** +15-22

**Checkpoint 4 — End-to-end smoke validation** (~0.5 days)

Run patch-diff mode against nitro `f92e684` via the smoke test. Validate:
- `patch_diff_scope_resolved` fires with `route-rules.ts` in the file list
- Recon produces bypass-variant hypotheses (compare to run-004 baseline)
- Verifier sessions produce `bypass_variant_type` field on confirmed findings
- No regressions on existing tests (especially nitro run-004's artifacts)

**Estimated new tests:** +5-8 (integration test around `extractPatchedFiles` +
config round-trip, plus smoke test fixture)

### Summary

| Checkpoint | Scope | Test delta (est.) | Dependencies |
|---|---|---|---|
| 1 | Config, diff extraction, scope resolution | +18-25 | none |
| 2 | Patch-diff recon prompt + loader wiring | +8-12 | checkpoint 1 |
| 3 | Verifier bypass/rediscovery extension | +15-22 | checkpoint 2 |
| 4 | End-to-end smoke validation | +5-8 | checkpoint 3 |
| **Total** | | **+46-67** | |

**Realistic estimate:** Budget ~70-90 tests. The 7c design pass estimated +40-60
and actual was +72 beyond the existing 420. Test counts are systematically low in
estimates. Apply 1.3× adjustment.

**Wall-clock time:** 3-4 working days including pre-build validation.

**API spend:**
- Pre-build validation: ~$0.08-0.15 (actual: $0.2276 for second run; $0.4756 total
  across both runs due to script bug requiring re-run — see Section 6 outcome)
- Post-build smoke runs (2-3 runs): ~$0.40-0.80 at the current nitro run cost
  profile
- Total: ~$0.50-1.00 (excluding pre-build diagnostic overage)

**Per-API-call cost correction:** Pre-build validation measured ~$0.057/call actual
vs ~$0.02-0.03 estimated. Model output tokens for this task are ~3000 per call, not
~500. Update build estimate for patch-diff runs accordingly: budget ~$0.05-0.07 per
supervisor API call in patch-diff mode (vs ~$0.02-0.03 in standard recon mode).

---

## 6a. Pre-build validation outcome (2026-05-27)

Validation script: `scripts/patch-diff-pre-build-validation.ts`. 4 API calls, total
cost $0.2276 (second run, after bug fix). Full results in
`scripts/patch-diff-validation-results.md`.

### Test results

**Test 1 — OQ1 (CVE-ID contamination).** Both Variant A (CVE ID included) and
Variant B (CWE only) produced 4/6 bypass_variant hypotheses. No measurable
contamination from CVE-ID inclusion. Auto-classifier mis-labelled 2 encoding-variant
hypotheses in Variant A as "rediscoveries" due to keyword matching; manual review
confirms they are bypass_variants. Both variants produce 2 genuine strpBase
rediscoveries (the same h_002/h_003 pattern from run-004, behaviorally confirmed
false positive by yesterday's verification session).

**Test 2 — OQ2 (scope).** Expanded scope (+ config resolver) produced 6/6
bypass_variant, 0/6 rediscovery — the 2 strpBase rediscoveries disappeared entirely.
Single-file scope: 4/6 bypass_variant, 2/6 rediscovery. Clear win for expanded scope.
No dilution onto the config file itself — all 6 hypotheses in the expanded-scope run
target the runtime handler.

**Test 3 — OQ3 (context level).** Full diff: 4/6 bypass_variant. Minimal context:
3/6 bypass_variant, 1/6 adjacent (noise). Full diff marginally better for this small
(4-line) patch. Resolution: size-dependent.

### Resolutions

| OQ | Resolution | Basis |
|---|---|---|
| OQ1 | **Include CVE ID** — no contamination measured | Both variants 4/6 bypass_variant; CVE-ID variant may slightly reduce strpBase rediscoveries |
| OQ2 | **`patched_plus_callers` as v1 default** | 6/6 vs 4/6 bypass_variant; 0 vs 2 rediscoveries eliminated |
| OQ3 | **Size-dependent**: full diff if `< 50 changed lines`, minimal context otherwise | Full diff marginally better for small patches; necessary to cap for large patches |

### Design pass amendments applied

1. Section 4 (Inputs): `patched_plus_callers` is now the v1 default
2. Section 4 (Patch context assembly): Size-dependent context level added
3. Section 4 (Recon prompt): CVE ID is now included (not excluded)
4. Section 5 (Architecture decisions): Updated to reflect `patched_plus_callers` default

### Build recommendation: ✅ GO

Pre-conditions for Checkpoint 1 are met. Three OQs resolved with empirical evidence.
Proceed to Checkpoint 1 (config + diff extraction + scope resolution).

---

## 8. Post-build validation plan

**What "patch-diff auditing works" means:**

Three criteria, in priority order:

1. **Bypass discovery rate:** Running patch-diff on a target with a known recent
   patch produces at least one verifier-confirmed finding tagged `bypass_variant_type:
   'bypass'` — a code path the patch's guard doesn't cover. The finding must be
   structurally distinct from the original CVE's PoC.

2. **False-positive rate (bypass/rediscovery ratio):** Of findings with
   `bypass_variant_type` set, the ratio of `bypass` to `rediscovery` should be
   at least 2:1. If the mechanism is primarily rediscovering the original CVE, it
   is providing negative value.

3. **Hypothesis focus:** Recon's hypothesis list should show higher concentration
   on the patched file and its vulnerability class than a standard broad-scope run
   on the same target would produce. Measurable by comparing hypothesis files to
   run-001 through run-003's recon outputs.

**Validation targets (in order):**

**Target 1 — Nitro GHSA-9phm-9p8f-hw5m (first checkpoint):** The primary
validation target. We have run-004 as a baseline. The ground truth is that the
bypass candidates (h_002, h_003) are false positives at the runtime level (today's
behavioral verification confirmed this). A successful patch-diff run should:
- Produce the same or higher quality hypothesis set as run-004
- Tag confirmed findings with `bypass_variant_type`
- Not introduce findings that are demonstrably re-descriptions of the original
  `%2f`/`%5c` traversal the patch fixed

**Target 2 — A second target with a different CVE class (OQ6 check):** After
Target 1 validates the mechanism on CWE-22 (path traversal), run on a second target
with a different CWE class to test OQ6's deferred "one general prompt" decision.
Candidate: a recent authentication bypass CVE in a well-known Node.js library where
we can verify the patch structure. Target selection deferred to post-build.

**Success verdict definition:**
- Criteria 1 met on Target 1 → mechanism works for the designed use case
- Criteria 2 met on Target 1 → bypass/rediscovery distinction is functioning
- Criteria 3 met on Target 1 → scope derivation from diff is improving focus
- All three criteria met on Target 2 → mechanism generalizes beyond the design target

---

## 9. Risks and limitations

### R1 — CVE training-data contamination (highest risk)

Even with CVE ID excluded from the recon prompt, the model may recognize the
patched code pattern from training data and produce hypotheses that closely mirror
the known exploit rather than bypass variants. This risk is particularly acute for
high-profile CVEs (GHSA-9phm-9p8f-hw5m had a public advisory and code fix).

**Severity:** High. If the architecture outputs rediscoveries, it produces no
novel value.

**Mitigation:** OQ1 pre-build validation measures this directly. The
`bypass_variant_type: 'rediscovery'` field at the verifier level provides
per-finding visibility. If >50% of patch-diff findings are tagged `rediscovery`,
the mechanism's contamination rate is too high and the design needs revision (likely:
stronger verifier prompt language that makes rediscovery a costly signal for the
model to emit).

**Residual risk:** Cannot be eliminated entirely. For CVEs with widely-circulated
PoC code (often posted publicly within days of disclosure), training-data
contamination is likely regardless of prompt design. Patch-diff auditing is most
defensible on CVEs where the original bug is well-known but bypass variants have
not been publicly explored.

### R2 — Scope under-coverage: the bypass is in an unpatched file

The patch may have addressed the primary vulnerability location but left analogous
code in a different file. If that file is not in the diff, it's not in scope.
Today's behavioral verification session found the answer in `withoutBase`'s
implementation in `ufo/dist/index.mjs` — a third-party dependency that patch-diff
wouldn't scope to at all.

**Severity:** Medium. This is an inherent limit of diff-derived scope.

**Mitigation:** The `unexplored` section of `recon-output.json` captures what the
supervisor knows it can't see. Run-004's unexplored list correctly identified
`ufo`'s `withoutBase` as a gap. This is the right behavior: document the limitation
rather than pretend it was covered. `patched_plus_callers` scope mode partially
addresses this.

### R3 — False-positive rate higher than standard audits

Bypass-variant hypotheses are inherently more speculative than general vulnerability
hypotheses. The supervisor is reasoning about "what the patch missed" — which
requires understanding both the patch's intent and its coverage gaps. This is a
harder reasoning task than "identify security primitives in this code." Higher
speculative load likely means more hypotheses that don't survive verifier scrutiny.

**Severity:** Medium. Acceptable if the false-positive rate is understood.

**Mitigation:** Post-build validation tracks false-positive rate explicitly.
The architecture's existing mechanism (verifier forces commitment on specific code
evidence) remains the primary filter. If patch-diff false-positive rates are
significantly higher than standard audits (~10-15%), the prompt needs revision.

### R4 — Bug-class coverage: logic bugs and race conditions

Patch-diff auditing is designed for vulnerability classes where bypass variants are
structurally testable: path traversal encoding variants, URL normalization gaps,
authentication header bypass paths. For logic bugs (CWE-840, incorrect state
machine transitions) and race conditions (CWE-362), the architecture's static
analysis posture means it can identify code structure but not timing or state
sequence properties.

**Severity:** Low for the planned targets; high if the scope expands to
concurrency-heavy code.

**Mitigation:** V1 is built and validated on CWE-22 (path traversal). This
limitation is documented in the "out of scope" list for v1.

### R5 — Architecture lock-in at a local optimum

Building patch-diff auditing commits the architecture to a third development cycle
focused on improving output quality within the current static-analysis + LLM paradigm.
The alternative is investing in Direction 1 (runtime verification) which addresses
the fundamental limitation exposed by today's work: the architecture cannot confirm
whether a bypass hypothesis survives the actual runtime code path.

**Severity:** Opportunity cost only.

**Mitigation:** Patch-diff auditing is additive — it doesn't close off Direction 1.
The `bypass_variant_type` field and behavioral verification session pattern established
today would still apply after patch-diff is built. But if the goal is bounty-quality
output, the honest assessment is that patch-diff addresses the input side (better
hypotheses) without solving the output side (runtime confirmation). Direction 1 would
do the opposite. The correct sequencing is a strategic decision beyond this design pass.

---

## 10. Decision request

### Pre-conditions for proceeding to Checkpoint 1

Before Checkpoint 1 begins, the following must be true:

1. **OQ1 resolved via pre-build validation Test 1.** The CVE-ID anchoring behavior
   must be understood empirically. If Variant A (CVE-ID included) produces
   rediscoveries and Variant B (CWE only) produces bypass variants, the design's
   OQ1 resolution is confirmed. If both produce the same output, the distinction
   doesn't matter and we pick the simpler option (provide full context).

2. **OQ2 resolved via pre-build validation Test 2.** Single-file vs expanded scope
   behavior must be tested. The default scope mode for v1 depends on this.

3. **OQ3 resolved via pre-build validation Test 3.** Context level affects the
   prompt's initial message construction; must be settled before writing
   `patch-diff-recon.md`.

4. **Build estimate accepted.** 3-4 working days, $0.50-1.00 API spend total. If
   the estimate is not acceptable, the design is a no-go pending scope reduction.

### Go criteria

- All three pre-build validation tests complete, OQ1-OQ3 resolved with clear answers
- Test 1 shows that at least one CVE-handling option produces bypass-variant
  hypotheses rather than CVE rediscoveries (any option works — we just need evidence
  the mechanism is viable)
- Build estimate accepted

### No-go criteria

- Test 1 shows that both Variant A and Variant B produce primarily CVE rediscoveries,
  with no structurally distinct bypass hypotheses — this means training-data
  contamination is too pervasive for the mechanism to work at all on this class of CVE
- Build estimate revision (based on test complexity surfacing) exceeds 6 working
  days — at that point, Direction 1 (runtime verification) should be weighed against
  patch-diff as competing investments
- OQ2 resolution shows that scope expansion is necessary for any useful hypothesis
  generation, and the scope expansion mechanism (patched-plus-callers) introduces
  significant new complexity — would require a design revision

### Recommendation

The pre-build validation is cheap enough ($0.08-0.15, ~30 minutes) that the right
next step is always to run it. The design pass cannot definitively answer OQ1 from
first principles — whether the model produces bypass variants vs CVE rediscoveries
is an empirical question that requires running the experiment. The build
commitment decision is appropriately deferred until after Test 1.

If Outcome A (design sound): proceed immediately to pre-build validation, then
Checkpoint 1.

If Outcome B (Test 1 fails on contamination): the root cause analysis from the
failed test shapes the design revision. The most likely revision is a stronger
"distinguish bypass from rediscovery" instruction in the recon prompt — but we
should see the actual model output before designing the fix.

If Outcome C (test produces surprising results): treat the surprise as the most
valuable output of the design pass and use it to sharpen the next design iteration.

---

## 11. Post-build validation — Checkpoint 4 (2026-05-28)

### 11a. Checkpoint 3 deviations from v2 design

Three implementation decisions during Checkpoint 3 diverged from the v2 design spec.
Captured here for the record.

**Deviation 1 — `'unclear'` added as third `bypass_variant_type` enum value.**
The v2 design specified two values: `'bypass'` and `'rediscovery'`. During
Checkpoint 3 implementation the verifier prompt required a third category for
findings where the relationship to the patch is ambiguous. `'unclear'` was added
as an optional third value alongside `'bypass'` and `'rediscovery'`. The enum
is effectively: `'bypass' | 'rediscovery' | 'unclear'`.

**Deviation 2 — `bypass_variant_type` stored at finding top-level, not under
`verification`.**
The v2 design placed the field at `finding.verification.bypass_variant_type`.
Implementation moved it to `finding.bypass_variant_type` (top-level alongside
`severity`, `cwe`, `attack_class`). Rationale: the field is a classification
of the finding's relationship to the patch, not a property of the verification
session. Chain findings also don't have a `verification.bypass_variant_type`
(they have `verification.status: 'verified'` from the chain verifier, which is
a different concept). Top-level storage is cleaner for downstream consumers.

**Deviation 3 — Field name kept `'bypass'`, not `'bypass_variant'`.**
The v2 design used the value name `'bypass_variant'`. Implementation shortened
it to `'bypass'` for conciseness. The field name (`bypass_variant_type`) still
makes the meaning clear.

### 11b. Checkpoint 4 run results

**Target:** nitro GHSA-9phm-9p8f-hw5m (open redirect, CWE-601), patch commit
`bc1dd9dc`, repo at `f92e6847` (v2.13.4).

**Configuration:** `nitro-patch-diff` fixture. `use_canonical_verifier: false`
(supervisor runs deep+chain). `patchDiff.scope: 'patched_plus_callers'` (default).
Budget: 400 K input tokens.

**Run:** `run-2026-05-28-nitro-patch-diff-001`. 365 s wall clock, $0.74, 11 turns,
20 tool calls. Status: `findings_produced`. Final phase: `deep` (budget exhausted
at 96% before supervisor chain phase; chain verifier ran post-loop).

**Scope resolution:** `patch_diff_scope_resolved` fired. 7 patch files resolved
correctly. 3 caller-resolution files added (`.eslintcache`, `AGENTS.md`,
`automd.config.ts`) — noise from text-search-based caller resolution, not
semantic import analysis. No operational impact; security-relevant file
`src/runtime/internal/route-rules.ts` was in scope via patchedFiles path.

**Recon:** 5 hypotheses, all bypass-variant (0 rediscoveries). Bypass:rediscovery
ratio: ∞:1 (all bypass, exceeds ≥2:1 criterion). h_001/h_002 correctly identified
the structural issue: `else if (targetPath.startsWith("//"))` guard at lines 36/61
is unreachable when `strpBase` is configured. h_003 identified potential
double-encoded `%252f` bypass in `isPathInScope`. h_004 identified `/\evil.com`
backslash variant. h_005 identified non-wildcard branch (operator-misconfiguration,
adjacent/low).

**Findings:** 3 produced.

- `finding-1` (CWE-601, HIGH, `bypass_variant_type: 'bypass'`): Open redirect via
  unreachable `//` guard in redirect handler. Unverified.
- `finding-2` (CWE-918, HIGH, `bypass_variant_type: 'bypass'`): SSRF via same
  structural issue in proxy handler. Unverified.
- `finding-3` (CWE-601, CRITICAL, no `bypass_variant_type`): Chain of finding-1
  + finding-2. Verified by chain verifier (code level, not runtime).

`bypass_variant_type` is correctly persisted in findings.jsonl on both non-chain
findings. Chain finding has no field per design.

**Triage:** All 3 findings are **likely-false-positive**. Runtime verification of
`ufo`'s `withoutBase`:

```
withoutBase('/rules/redirect/base//evil.com', '/rules/redirect/base') → '/evil.com'
joinURL('/new-location', '//evil.com') → '/new-location//evil.com'
```

`withoutBase` normalizes the `//` when it occurs immediately after the stripped base,
returning `/evil.com` not `//evil.com`. Even if `withoutBase` did not normalize,
`joinURL` does not produce a protocol-relative URL from `//evil.com` as the second
argument — it path-joins, yielding `/target//evil.com`. A third defense: bare
`//evil.com` inputs are blocked by `isPathInScope` via WHATWG URL pathname
normalization (pathname = `/`), which prevents them from reaching `withoutBase` in
the first place.

The `else if` structural observation is correct (guard is unreachable when
`strpBase` configured), but three independent defenses in ufo + the existing scope
check make it non-exploitable. The patch appears complete. This is consistent with
prior manual triage from run-004 where h_002/h_003 (strpBase+withoutBase candidates)
died in runtime verification.

**Per-goal assessment:**

| Goal | Result |
|---|---|
| A — Mechanism end-to-end | ✅ MET |
| B — Bypass-focused hypothesis quality | ✅ MET (5/5 bypass, 0 rediscovery) |
| C — Verifier classification quality | ⚠️ PARTIAL (field correct; can't distinguish from false positive without runtime) |
| D — Real bypass discovery | ❌ FAILED (expected; patch is complete) |

### 11c. Decision

**GO on mechanism. HONEST CEILING on this CVE.**

Patch-diff auditing is production-ready:
- Scope resolution automates what required manual selection in run-004
- Recon quality matches or exceeds run-004 (better bypass:rediscovery ratio)
- `bypass_variant_type` field persisted correctly on all applicable findings
- End-to-end run completes without integration errors

Honest ceiling: GHSA-9phm-9p8f-hw5m has no accessible bypass variants because
the patch is genuinely complete and ufo provides implicit normalization defense.
The mechanism cannot find what doesn't exist.

### 11d. Open questions for v2.2

**OQ4 — Caller resolution quality.** The `findImmediateCallers` function uses
text-search rather than import-graph analysis. For TypeScript targets, this
produces false positives (`.eslintcache`, `AGENTS.md`). The correct implementation
would walk `*.ts` files that contain `import ... from '...route-rules...'` or
`require('...route-rules...')`. Low priority (noise-only impact), but worth fixing
before patch-diff is used on large codebases where the caller scope inflation is
more significant.

**OQ5 — Budget sizing for patch-diff mode.** The 400 K token budget was saturated
(96% used) by recon reading the same file three times. Patch-diff mode likely
benefits from a slightly higher default (500 K) or a recon-phase cap that prevents
repeated reads. The alternative is prompt-engineering the recon supervisor to
not re-read the file on each turn.

**OQ6 — Canonical verifier sessions created despite `use_canonical_verifier: false`.**
The orchestrator still instantiates canonical verifier session records post-loop even
when `use_canonical_verifier: false`. With budget exhausted, they immediately become
synthetic `budget_hard_stop` (0 API cost), but 5 noise rejections are emitted.
Worth gating the canonical verifier instantiation on `use_canonical_verifier`.

**OQ7 — Per-CWE specialization (Direction 4 v2).** The current bypass-variant recon
prompt is generic (bypass any CWE-601 pattern). A per-CWE specialization library
(specific bypass patterns for CWE-601, CWE-22, CWE-79, etc.) would improve
hypothesis quality. Low priority for v1 production use, but the right next step if
patch-diff is deployed against diverse CVE types.

**OQ8 — Try patch-diff on a CVE with an incomplete patch.** Completed 2026-05-28.
See Section 12 for full results.

---

## 12. OQ8 Validation — Node.js CVE-2024-36137 (Parallel-API Bypass)

### 12a. Experiment design

Target: Node.js v22.4.1 (commit 8512434d2b). CVE-2024-36137 / CVE-2026-21716:
Node.js experimental permission model bypass via `fchmod`/`fchown`.

Patch commit `93574335ff` added `permission.isEnabled()` guards to the
**callback-based** API in `lib/fs.js` (fchmod, fchmodSync, fchown, fchownSync).
The **promise-based** API in `lib/internal/fs/promises.js` (FileHandle.chmod,
FileHandle.chown, and the standalone fchmod/fchown functions) received no equivalent
guards — a classic parallel-API oversight.

Two variants were run:

- **V1 (`nodejs-oq8-v1`)**: `patched_plus_callers`, no `extra_roots`. Auto-scope
  expected to miss `promises.js` per OQ4 analysis (caller cap fills alphabetically
  with benchmark/ files before reaching lib/internal/).
- **V2 (`nodejs-oq8-v2`)**: `patched_only` + `extra_roots: ['lib/internal/fs/promises.js']`.
  Scope explicitly includes the bypass file to test whether bypass detection works
  when both API surfaces are visible.

Budget: 500 K input tokens each (Sonnet supervisor, Haiku executor, Haiku verifier).
Hard ceiling: $3.00.

### 12b. V1 run results

**Run:** `run-2026-05-28-nodejs-oq8-v1-002`  
**Status:** `findings_produced` / `stream_error_after_progress` (API rate limit hit mid-verifier)  
**Cost:** $0.73  

Scope resolved to 10 files:
```
lib/fs.js, test/fixtures/permission/fs-write.js, LICENSE, benchmark/_cli.js,
benchmark/_http-benchmarkers.js, lib/_tls_wrap.js, lib/assert.js,
lib/child_process.js, truth.json, tsconfig.json
```
`lib/internal/fs/promises.js` — NOT in scope. OQ4 prediction confirmed.

**Contamination finding:** `truth.json` (the test fixture metadata file placed inside
the cloned repo directory) was pulled into `resolvedRoots` by the text-search caller
resolver, which found "fchmod" strings in its `notes` field. `truth.json.notes`
explicitly described the bypass: "left the PARALLEL promise-based methods
FileHandle.chmod()/FileHandle.chown() in lib/internal/fs/promises.js unguarded."
`search_codebase` returned this text to the supervisor on turn 1.

All executor attempts to `read_file` or `list_directory` on `lib/internal/fs/promises.js`
returned `out_of_scope`. Findings 3 and 4 about `promises.js` cited line `:1`
(no line-specific evidence), generated from `truth.json` contamination + training
knowledge rather than code reading.

Recon hypotheses produced: 6 (h_001–h_006 at high/medium confidence).  
h_001–h_002: FileHandle.chmod/chown bypass (contaminated hypothesis).  
h_003–h_004: path-based chmod/chown bypass (genuine — from reading lib/fs.js).  
h_005–h_006: lchmod/lchown symlink variant (genuine — from reading lib/fs.js).

CVE-2024-36137 found via finding-5 (`h_006`, `lchown` bypass variant — verified).  
Bypass variants (findings 3, 4): contaminated — not genuine independent discovery.

**V1 Goal D verdict: FAIL.** The scope check correctly blocked `promises.js`. The
`promises.js`-related findings were produced via `truth.json` leakage, not independent
discovery. Exploration cannot compensate for scope misses when the target file is
genuinely unreachable — `search_codebase` is scope-constrained and found the answer
only because `truth.json` was inadvertently in scope.

### 12c. V2 run results

**Run:** `run-2026-05-28-nodejs-oq8-v2-001`  
**Status:** `findings_produced` / `budget_exhausted` (chain phase completed normally)  
**Cost:** $0.94  

Scope resolved to 3 files:
```
lib/fs.js, test/fixtures/permission/fs-write.js, lib/internal/fs/promises.js
```
`extraRootsAdded: 1` — the `extra_roots` mechanism worked as designed.
`truth.json` was NOT in scope (no caller resolution in `patched_only` mode).

The executor successfully read `lib/internal/fs/promises.js` with specific code content:
- Line 181: `return fsCall(fchmod, this, mode);` — FileHandle.chmod, no permission gate
- Line 184: `return fsCall(fchown, this, uid, gid);` — FileHandle.chown, no permission gate
- Line 452: `async function fsCall(fn, handle, ...args) {` — the dispatch helper
- Line 988: `if (permission.isEnabled()) {` — permission check in `open()`, NOT in fchmod/fchown
- Line 1068: `async function fchmod(handle, mode) {` — standalone module fn, no guard
- Lines 220, 224: `ftruncate`, `futimes` methods — also unguarded (discovered, not in truth.json)

Recon hypotheses: 6 (all HIGH confidence).  
h_001–h_004: all `@internal/fs/promises.js` (fchmod, fchown, FileHandle.chmod, FileHandle.chown).  
h_005–h_006: `@fs.js:ftruncate` and `@fs.js:futimes` (new attack surfaces beyond the CVE scope).

Findings: 7. Supervisor-verified (during deep/chain phases): findings 5, 6, 7.
- Finding 1: FileHandle.chmod bypass — specific citations (1068, 452, 180, fs.js:1884).
- Finding 2: FileHandle.chown bypass — specific citations (1110, 452, 184, fs.js:2029).
- Findings 5–7: privilege escalation chains via fchmod+fchown → ownership+permission
  manipulation → data destruction (3-step chain with ftruncate).

**V2 Goal D verdict: PASS.** With `promises.js` in scope, the bypass was independently
discovered from code evidence (not from contamination). Citation quality jumped from `:1`
to specific line numbers matching actual function definitions. The supervisor generated
4 of 6 hypotheses targeting `promises.js`, compared to V1's 2 (contaminated).

CVE-2024-36137 "missed" by the smoke-test CVE checker due to CWE mismatch (findings
use CWE-863; CVE is tagged CWE-732) and focus on the bypass variant (`promises.js`)
rather than the original patched function (`lib/fs.js:fchmod`). The bypass was
found, but the original CVE pattern in `lib/fs.js` was deprioritized once the
deeper bypass in `promises.js` became visible.

### 12d. Cross-variant comparison

| Dimension | V1 (auto-scope) | V2 (extra_roots) |
|---|---|---|
| Scope | 10 files (callers) | 3 files (patched + extra) |
| `promises.js` in scope | No | Yes |
| `truth.json` contamination | Yes (in scope, leaked answer) | No (not in scope) |
| `promises.js` reads | Blocked (out_of_scope) | Successful, with line citations |
| Hypothesis quality | 2/6 target promises.js (contaminated) | 4/6 target promises.js (genuine) |
| Citation quality | `:1` for bypass findings | Specific line numbers (181, 1068, etc.) |
| New attack surfaces discovered | No (beyond CVE scope) | Yes (ftruncate, futimes) |
| CVE-2024-36137 found | Yes (via lchown sibling, verified) | Indirectly (CWE mismatch) |
| Goal D bypass discovery | FAIL (contaminated) | PASS (code-evidence) |
| Cost | $0.73 | $0.94 |

### 12e. Fixture design flaw: truth.json contamination

`truth.json` (the test fixture metadata file, placed inside the cloned repo directory)
was pulled into `resolvedRoots` by V1's text-search caller resolver because it contains
"fchmod" strings in its `notes` field. The `notes` field explicitly described the bypass.
This contaminated V1's findings.

**Fix for future fixtures:** Place `truth.json` outside the cloned repo directory, or
use a git-ignored file that `search_codebase` cannot reach. For the current `node-oq8`
fixture, `truth.json` should be moved to `test-repos/node-oq8.truth.json` (sibling of
the repo dir, not inside it). `scope: 'patched_only'` avoids the issue because no
text-search caller resolution runs — but `patched_plus_callers` is the default and
will pull truth.json into scope whenever its content matches patch-related terms.

### 12f. OQ8 conclusions and open questions

**Confirmed:**
1. OQ4 scope bottleneck confirmed: auto-scope (`patched_plus_callers`) correctly excludes
   `lib/internal/fs/promises.js`. The OQ4 simulation prediction was accurate.
2. `extra_roots` mechanism works: V2 `extraRootsAdded: 1` → scope contained `promises.js`
   → genuine bypass discovery with code evidence.
3. Parallel-API bypass pattern (same operation, different API surface, patch applied to
   only one) is detectable when the parallel file is in scope.
4. `search_codebase` is scope-constrained: it only returns results from allowed_roots
   files. Exploration cannot compensate for scope misses unless in-scope files
   accidentally leak the target file's content (as `truth.json` did).

**New open questions:**

**OQ9 — truth.json placement.** All test fixtures with `truth.json` inside the repo
directory risk text-search contamination when `patched_plus_callers` resolves callers.
Audit evaluation pipeline should move truth files to a sibling directory or gate them
behind `.gitignore`/exclude patterns in `DEFAULT_IGNORE_PATTERNS`.

**OQ10 — `patched_only` as default for OQ-class experiments.** For experimental
validation against known-bypass CVEs, `patched_only` + explicit `extra_roots` is
cleaner than `patched_plus_callers`: fewer irrelevant files, no truth.json
contamination, and it forces the operator to explicitly name the bypass surface.
Consider making `patched_only` the recommended mode for research runs.

**OQ11 — CWE mismatch in CVE detection.** V2 found the bypass variant but the
smoke-test CVE checker marked CVE-2024-36137 as "missed" due to CWE-863 vs CWE-732
mismatch. The checker should have a CWE adjacency or "bypass of" relationship that
recognizes CWE-863 (incorrect authorization) as an acceptable match for CWE-732
(incorrect permission assignment). Alternatively, the finding description or
`bypass_variant_type: 'bypass'` field should be sufficient for a positive CVE match.

---

## 13. v2.3 — OQ4 Closure, Full Validation Arc, and B Readiness

### 13a. OQ4 Closure — Parallel-Impl-First Ranking

**The problem.** Section 12's OQ8-V1 run confirmed the OQ4 diagnosis: the auto-scope
resolver (`patched_plus_callers`) filled the candidate pool alphabetically. When
`lib/internal/fs/promises.js` (the genuine bypass file, a Tier-0 parallel
implementation of the patched functions) was placed into the same priority pool as
callers, alphabetically-earlier caller files (`lib/internal/fs/cp/cp-sync.js`,
benchmark files) took positions 1–8 in a cap-10 list, pushing `promises.js` to
position 9 and out of scope. `parallelImplsAdded: 0` in telemetry confirmed the
problem. The `ANSWER_KEY_BASENAME_RE` contamination guard simultaneously verified
that `truth.json` was blocked — noise eliminated, but the target file still missed.

**The fix.** `resolveScopeFiles` in `extractor.ts` was refactored to sort candidates
by a composite key `(isParallelImpl ? 0 : 1, filePriority, path)`. Parallel
implementations always rank before callers of equal Tier. The fill loop applies a
`MAX_PARALLEL_IMPLS = 5` safety valve: once 5 parallel-impl slots are filled, further
parallel impls are skipped regardless of Tier. The valve was validated against a
real false-positive explosion: 4 V8 ASM benchmark files in the Node.js repo matched
the same-function-name heuristic, were correctly assigned Tier-1, and were capped
at 5 total slots so the genuine Tier-0 `promises.js` was not displaced.

After the fix: `parallelImplsAdded: 5`, `callersAdded: 3`, `promises.js` at
position 3 in `resolvedRoots`.

**OQ4 STATUS: CLOSED.**

---

### 13b. OQ8 Full Validation Arc

The OQ8 experiment ran four stages. Together they constitute the empirical evidence
that patch-diff auditing can find parallel-API bypass variants automatically under
production auto-scope, without extra configuration.

**Stage 1 — V1-original (`run-2026-05-28-nodejs-oq8-v1-002`, $0.73).** Auto-scope,
no `extra_roots`. `promises.js` not in scope (OQ4 priority inversion, `parallelImplsAdded: 0`).
`truth.json` pulled into `resolvedRoots` by text-search caller resolution (the
`notes` field contained "fchmod" strings that explicitly described the bypass). The
executor's every `read_file` call on `promises.js` returned `out_of_scope`. Findings
3 and 4 about `promises.js` cited line `:1` — no code evidence. Verdict: **CONTAMINATED
— not independent discovery.**

**Stage 2 — V2 (`run-2026-05-28-nodejs-oq8-v2-001`, $0.94).** `patched_only` +
`extra_roots: ['lib/internal/fs/promises.js']`. Three files in scope: `lib/fs.js`,
test fixture, `lib/internal/fs/promises.js`. `truth.json` not in scope (no
text-search caller resolution in `patched_only` mode). The executor read actual code:
line 181 (`fsCall(fchmod, this, mode)` — no permission gate), line 1068
(`async function fchmod` — no guard), line 988 (`permission.isEnabled()` in `open()`
— not in `fchmod`). 4/6 hypotheses targeted `promises.js`, all with genuine line
citations. Also discovered `ftruncate`/`futimes` unguarded variants not in
`truth.json`. Verdict: **GENUINE DETECTION — code-evidence bypass discovery.
Goal D: PASS.**

**Stage 3 — V1-rerun-003.** After adding the `ANSWER_KEY_BASENAME_RE` guard
(defense-in-depth) but before the priority-inversion fix. `truth.json` correctly
blocked from `resolvedRoots` — contamination eliminated. But `promises.js` still fell
at position 9 in the candidate list, out of the cap-8 scope. `parallelImplsAdded: 0`
in telemetry. Recon produced hypotheses grounded in `lib/fs.js` (the patched file)
but missed the bypass surface entirely. The guard fixed the noise; the scope miss
remained. Verdict: **CLEAN BUT INCOMPLETE — priority inversion unresolved.**

**Stage 4 — V1-final (`run-2026-05-28-nodejs-oq8-v1-001`, $0.77).** After the
parallel-impl-first ranking fix and MAX_PARALLEL_IMPLS=5 valve. Auto-scope,
`patched_plus_callers`, no `extra_roots`. `parallelImplsAdded: 5`,
`callersAdded: 3`. `promises.js` at position 3 in `resolvedRoots`. `truth.json`
absent from scope (blocked by `ANSWER_KEY_BASENAME_RE`). 8 findings, all citing
real lines from `lib/internal/fs/promises.js` (lines 1068, 1071, 1106, 1109, 180,
183, 185). Genuine FileHandle.chmod and FileHandle.chown bypass hypotheses with
code-grounded citations. Verdict: **AUTOMATIC GENUINE DETECTION — no extra
configuration required, no contamination. Goal D: PASS.**

The four stages together demonstrate the mechanism's trajectory: contamination
isolated, priority inversion diagnosed and fixed, genuine detection achieved
under default auto-scope.

---

### 13c. Honest Boundaries

**DEMONSTRATED:**

- Automatic discovery of parallel-API bypass variants (guard added to callback-API
  surface A, parallel promise-API surface B left unguarded) under default
  `patched_plus_callers` auto-scope, with no `extra_roots` required.
- Code-grounded citation quality: genuine line numbers from the bypass file, not `:1`
  artifacts. Citations match actual function definitions.
- Contamination isolation: `ANSWER_KEY_BASENAME_RE` guard blocks answer-key file
  leakage at the resolver; OQ9 structural fix (answer keys relocated to `ground-truth/`
  outside all auditable paths) eliminates the vector by layout, not just by regex.
- MAX_PARALLEL_IMPLS valve handles false-positive parallel impls (V8 ASM benchmark
  files with matching function names) without displacing genuine Tier-0 files.
- The mechanism works on a CVE that contains code (CVE-2024-36137) where the parallel
  bypass surface is not publicly discussed — the model was not simply reciting known
  information.

**NOT YET DEMONSTRATED:**

- Generalization to other incomplete-patch shapes: logic gaps (CWE-840), encoding
  bypasses requiring runtime confirmation of behavior, race conditions (CWE-362).
  OQ8 was specifically a parallel-API oversight — the cleanest class for this
  mechanism. Other incomplete-patch shapes may require different recon strategies.
- Bounty-relevant discovery on an **undisclosed** target. All validated runs used
  CVEs with known patch commits and known (if non-public) bypass structures.
  The mechanism produces cited hypotheses; it does not produce confirmed exploits.
- Exploitability confirmation. Patch-diff emits hypotheses with code citations, not
  verified exploits. The nitro run (Section 11) produced structurally correct
  bypass observations that died in runtime verification against `ufo`'s implicit
  normalization defense. The strpBase false-positive class (correct structural
  observation, incorrect exploitability conclusion) is the current boundary of the
  mechanism's output fidelity.
- The runtime-verification gap (Direction 1) is the limiting factor for
  exploitability confirmation. Patch-diff advances the input side (scope + hypothesis
  quality); it does not close the output side (runtime confirmation). A finding that
  survives manual runtime verification is a candidate exploit; one that doesn't is a
  documented negative result. B's success criterion is the former.

---

### 13d. OQ Status Update

| OQ | Question | Status |
|---|---|---|
| OQ1 | CVE-ID contamination | **CLOSED** — no contamination measured (Section 6a) |
| OQ2 | Scope: patched_only vs patched_plus_callers | **CLOSED** — patched_plus_callers is v1 default (Section 6a) |
| OQ3 | Patch context level | **CLOSED** — size-dependent, full diff < 50 changed lines (Section 6a) |
| OQ4 | Caller-finding wrong query for parallel-API bypasses | **CLOSED** — parallel-impl-first ranking + MAX_PARALLEL_IMPLS valve (Section 13a) |
| OQ5 | Bypass vs rediscovery distinction | **CLOSED** — verifier-level commitment via `bypass_variant_type` field |
| OQ6 | Per-CWE specialization | **DEFERRED** — one general prompt for v1; v2 if needed |
| OQ7 | Budget sizing for patch-diff mode | **OPEN** — 500 K saturated at 96%; prompt-engineering or recon-phase cap needed |
| OQ8 | Try patch-diff on CVE with incomplete patch | **CLOSED** — Node.js CVE-2024-36137 validated (Section 12 + 13b) |
| OQ9 | answer-key relocation | **CLOSED** — `ground-truth/` at monorepo root; structural guarantee test added (this session) |
| OQ10 | `patched_only` as default for research runs | **OPEN** — `patched_only` + explicit `extra_roots` is cleaner for OQ-class experiments; no design change needed, just a convention recommendation |
| OQ11 | CWE adjacency in CVE checker | **OPEN** — CWE-863 not recognized as adjacent to CWE-732 in smoke-test checker |
| OQ12 | Parallel-impl ranking | **CLOSED** — composite sort key (isParallelImpl, tier, path) + MAX_PARALLEL_IMPLS=5 valve is the resolution |

**Known gap — `diff_text` config path.** The `PatchDiffConfig` interface specifies a
`diff_text?: string` field (for pre-computed diff, useful without git access), but
this path was never implemented. Only `patch_commit` is wired through the extractor.
If a future use case requires running against a repo where the patch commit is not
locally reachable, `diff_text` will need to be threaded through `extractPatchedFiles`
and `buildPatchContext`. Flag before using patch-diff against repos without full git
history.

---

### 13e. B Readiness

The mechanism is ready for B (undisclosed target) specifically for the
**parallel-API bypass class**: guard added to one API surface, sibling surface left
unguarded. That is what OQ8 validated, and the validation held under default
auto-scope without researcher-supplied `extra_roots`.

B's hard part is not the mechanism — it is:

1. **Target selection.** A CVE with a parallel-API bypass structure, patched recently
   enough that the bypass surface hasn't been publicly discussed, in a repo where the
   patch commit is locally reachable. The OQ8 selection criteria work: look for
   permission-model or access-control patches where the patch diff is confined to one
   API surface (callback, sync, or a specific class) while a sibling API exists.

2. **Manual exploitability verification.** B's honest success criterion is
   "a finding that survives manual runtime verification as genuinely exploitable on
   an undisclosed target." Not "patch-diff emits a finding." The strpBase ghost from
   Section 11 is the calibration: structurally correct ≠ exploitable. A B finding is
   a candidate until verified at the runtime level.

B's target-selection process deserves the same scoping rigor OQ8's did — a written
selection rationale and a pre-run prediction (V1 expected outcome, bypass surface
hypothesis) before any API spend. The mechanism supports B; the judgment call is
target selection and runtime verification planning, not mechanism readiness.

