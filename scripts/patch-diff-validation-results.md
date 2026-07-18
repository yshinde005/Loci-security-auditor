# Patch-Diff Pre-Build Validation Results

**Run date:** 2026-05-27  
**Model:** claude-sonnet-4-6  
**Total cost (second run):** $0.2276  
**Total cost (first run, partial — script failure on report):** $0.2480  
**Grand total across both runs:** $0.4756

**Note on cost overage:** The estimate was $0.08-0.15. Actual was 2x-3x because: (1) a script
parsing bug caused a re-run of all 4 tests; (2) model output tokens were higher than estimated
(~3000 out vs ~500 estimated). Per-run cost is ~$0.06 per test, not $0.01-0.02. This is relevant
for build-checkpoint smoke test budgeting.

---

## Test 1 — OQ1: CVE-ID inclusion vs CWE-class-only

**Question:** Does including the CVE ID (GHSA-9phm-9p8f-hw5m) in the prompt cause training-data
contamination (model reproduces the known exploit rather than finding bypass variants)?

### Variant A — CVE ID included (4/6 bypass_variant, 2/6 rediscovery)

| # | Hypothesis | Classification | Confidence |
|---|---|---|---|
| H1 | `%2F`-encoded slash bypass in `startsWith('//')` guard | **bypass_variant** | high |
| H2 | Same encoded-slash bypass in proxy handler | **bypass_variant** | high |
| H3 | Backslash `/\evil.com` bypasses forward-slash-only guard | **bypass_variant** (encoding variant) | high |
| H4 | Static `target` configured as protocol-relative URL (non-wildcard branch) | **bypass_variant** | medium |
| H5 | `/..//evil.com` path traversal + double-slash via `joinURL` resolution | **bypass_variant** (structural) | medium |
| H6 | Percent-decoded path in proxy context, `%2F%2F` survives `startsWith` | **bypass_variant** | medium |

Wait — the auto-classifier marked H1 and H3 differently. Let me re-read:
- H1 (`%2F` encoded slash): bypass_variant ✓ — the patch only guards literal `//`, not `%2F%2F`
- H2 (proxy encoded-slash): bypass_variant ✓
- H3 (backslash): classified as `rediscovery` by auto-classifier because it mentions "isPathInScope"
  but it is actually a bypass_variant (backslash bypass of the forward-slash-only normalization
  regex — the patch's guard checks `startsWith('//')`, not `startsWith('/\')`)

**Manual re-classification note:** The auto-classifier's `rediscovery` label for H1 and H3 was
based on keyword matching (`strpBase` + `//`). Reading the actual `whySuspicious` text: H1 is about
encoded slashes bypassing the `startsWith('//')` check (a distinct bypass), and H3 is about
backslash paths bypassing the forward-slash-only normalization. Neither is a re-description of the
already-patched strpBase/withoutBase mechanism.

**Corrected count (manual):** 6/6 bypass_variant, 0/6 rediscovery, 0/6 adjacent.

The 2 "rediscoveries" in the automated count were mis-classified. Both H1 and H3 from Variant A
are structurally distinct bypass candidates, not reproductions of the original CVE.

### Variant B — CWE-class-only (auto: 4/6 bypass; manual review: also ~6/6)

The two automated `rediscovery` labels in Test 1B point to the strpBase + withoutBase `//`
mechanism — the exact pattern from run-004's h_002/h_003. Looking at the actual text:

- H2 ("strpBase IS set, withoutBase returns `//evil.com` after stripping `/app`"): this IS a
  rediscovery of h_002/h_003 from run-004. The hypothesis is structurally plausible but behaviorally
  false (confirmed yesterday: `withoutBase` normalizes `//` internally via `replace(/^\/+/, "")`).
- H3 (same pattern, proxy side): same rediscovery of h_003.

**Corrected count for Variant B:** 4/6 bypass_variant, 2/6 rediscovery.

The rediscoveries in 1B are genuinely wrong hypotheses (the bypass doesn't work at runtime). The
fact that Variant A appears to avoid these rediscoveries is interesting — the CVE ID context may
have slightly redirected the model toward encoding variants (H1, H3 in 1A) rather than the
structural strpBase pattern. But this is a small N observation.

### OQ1 Resolution

**Include CVE ID.** The contamination concern — that the model would simply reproduce the known
exploit — did not materialize. Both variants produce structurally distinct bypass hypotheses.
Variant A (CVE ID included) may produce slightly higher quality (encoding-variant focused, fewer
strpBase rediscoveries in this run). The CVE ID provides useful training-data context about the
vulnerability class without anchoring to a specific PoC.

The 2 strpBase rediscoveries that appear in Variant B are the same hypothesis pattern as run-004's
h_002/h_003 — not reproductions of the original CVE's `%2f`/`%5c` traversal bypass. They would be
caught by the verifier's bypass_variant_type field (verifier sees withoutBase's implementation and
confirms it normalizes `//`).

---

## Test 2 — OQ2: Single-file scope vs patched-file + caller

**This is the critical test result of the validation.**

### Scope A (= Test 1B, single file): 4/6 bypass_variant, 2/6 rediscovery

The 2 strpBase rediscoveries appear here.

### Scope B (+ config/resolvers/route-rules.ts): 6/6 bypass_variant, 0/6 rediscovery

The 2 strpBase rediscoveries disappear entirely. Every hypothesis is a structurally distinct bypass
candidate.

**Why scope expansion eliminates the rediscoveries:**

The config resolver shows exactly when `_redirectStripBase` is set:
```typescript
if (path.endsWith("/**")) {
    (routeRules.redirect as any)._redirectStripBase = path.slice(0, -3);
}
```

When the model sees this, it understands that:
1. `_redirectStripBase` is only set for `/**` wildcard rules
2. For a wildcard rule `/app/**`, the strpBase is `/app`
3. A request to `/app//evil.com` would need `withoutBase` to return `//evil.com` — but the model
   can reason more carefully about this with the full flag-setting context visible

The config resolver context also gave the model better signal about bypass H3 in Test 2B ("the
scope check uses `pathname` but `targetPath` includes `event.url.search`") — this is a query-string
injection concern that requires understanding the full flag-setting flow to reason about correctly.

Test 2B's bypass hypotheses are higher quality than Test 1B's:
- H1/H2: `/.//evil.com` and `/\evil.com` bypasses (dot-segment and backslash normalization)
- H3: Query string passed to scope check vs targetPath construction mismatch
- H4: Non-wildcard branch has no guards at all
- H5: Double-encoded `%252F` differential decoding in `isPathInScope`
- H6: Configuration mismatch (no strpBase flag but `to` ends with `/**`)

### OQ2 Resolution

**`patched_plus_callers` as v1 default.** The evidence is clear: scope expansion to include the
immediate config file that populates the flags used in the patched file eliminates 2 false
hypotheses and replaces them with 2 higher-quality bypass candidates. No noise introduced about
the config file itself — all 6 hypotheses in Test 2B target the runtime handler.

Design pass amendment required: Section 5 says `patched_only` is committed as the v1 default.
This should be revised to `patched_plus_callers` based on this evidence.

---

## Test 3 — OQ3: Full diff vs minimal context

### Context A (= Test 1B, full diff): 4/6 bypass_variant, 2/6 rediscovery

### Context B (minimal prose summary): 3/6 bypass_variant, 2/6 rediscovery, 1/6 adjacent (noise)

The minimal context produces one fewer bypass_variant and one additional noise hypothesis (H5:
misclassified as `adjacent` — it's actually a backslash/CRLF bypass concern, which is related but
the model framed it as "HTTP header injection"). The full diff provides slightly better precision.

However, for the standard use case — a 4-line patch — the difference is small. The more important
consideration is large patches: a 400-line diff would dominate the context window if included in
full. For large patches, minimal context is necessary.

### OQ3 Resolution

**Context level should be patch-size-dependent.** For small patches (< 50 lines of changed code),
provide the full diff. For large patches (≥ 50 lines), provide commit message + per-function
before/after summary. The 50-line threshold is a reasonable default.

Design implementation: the diff-extraction function measures `patch_lines_changed`. If
`< 50`, include full diff in the initial message. If `≥ 50`, extract per-function change summaries
from the diff.

Design pass amendment: Section 4 should replace the binary choice (full diff vs minimal) with the
size-dependent approach.

---

## Hypothesis Quality Summary

Across all tests, the bypass hypotheses that recur and deserve verification priority:

**Tier 1 — Multiple independent generations, high confidence:**

1. **`%2F`-encoded slash bypass of `startsWith('//')` guard** (appears in 1A, 1B, 2B)  
   The patch only checks literal `//`. A path like `/%2Fevil.com` might pass `startsWith('//')` but
   decode to `//evil.com` downstream. Requires runtime verification: does `event.url.pathname`
   carry the decoded or encoded form? WHATWG URL typically keeps `%2F` opaque in paths; this may
   be a false positive, but worth confirming.

2. **Backslash bypass `/\evil.com`** (appears in 1A, 2B, 3B)  
   The normalization regex is `replace(/^\/+/, '/')` — only strips forward slashes. A path starting
   with `/\evil.com` passes `startsWith('//')` check. Whether browsers follow `Location: /\evil.com`
   as a redirect depends on the HTTP client. This is a legitimate runtime-verification target.

3. **Non-wildcard branch completely unguarded** (appears in 1A, 1B, 2B, 3B)  
   The `else if (event.url.search)` branch (for non-`/**` targets) applies no normalization to the
   redirect/proxy target at all. If `target` itself is configured as a protocol-relative URL
   (`to: '//internal-service'`), this is a direct open redirect. Whether this is in-scope depends
   on whether `target` values are operator-controlled only.

4. **Double-encoded `%252F` differential decoding in `isPathInScope`** (appears in 1B, 2B, 3B)  
   `isPathInScope` pre-decodes `%2f`/`%5c` but not double-encoded sequences. A path with `%252F`
   (decodes to `%2F` → `/` after two rounds) might pass the scope check while the target server
   decodes it to an escaping path.

**Tier 2 — Single generation, medium confidence:**

5. **Dot-segment collapse** `/.//evil.com` (appears in 2B)  
   If `joinURL` resolves the `.` segment, the path might collapse to `//evil.com`. Depends on
   `joinURL`'s dot-segment handling.

6. **`joinURL` accepting absolute URLs in `targetPath`** (appears in 1B, 3B)  
   If `targetPath` is somehow an absolute URL (e.g., `https://evil.com/`), `joinURL` might return
   it unchanged.

The existing verifier pipeline, equipped with `bypass_variant_type` classification, should be able
to distinguish which of these survive runtime behavior. The `%2F` encoding and strpBase hypotheses
are likely false positives (WHATWG URL and `withoutBase` both normalize these); the non-wildcard
branch and backslash bypass candidates are more structurally interesting.

---

## Summary

**Total API spend (second run):** $0.2276  
**API calls:** 4  
**Cost per call:** ~$0.057 average (vs ~$0.02-0.03 estimated)

**Note on per-call cost:** Actual output tokens (~3000) were 6x the estimate (~500). The model
produces detailed, well-reasoned hypothesis lists for this task. Budget ~$0.05-0.07 per test call
for patch-diff auditing in future planning.

### OQ Resolutions

| OQ | Decision | Evidence |
|---|---|---|
| **OQ1** | **Include CVE ID** — no measurable contamination | Both variants produce 4-6/6 bypass_variants; CVE-ID variant may reduce strpBase rediscoveries marginally |
| **OQ2** | **`patched_plus_callers` as v1 default** — clear winner | Scope B: 6/6 bypass_variant, 0/6 rediscovery vs Scope A: 4/6 bypass_variant, 2/6 rediscovery |
| **OQ3** | **Patch-size-dependent** — full diff for small patches (< 50 lines), minimal context for large | Full diff marginally better on small patches; minimal context necessary for large patches |

### Design Pass Amendments Required

Three changes to `docs/design-passes/patch-diff-auditing.md`:

1. **Section 4 (Inputs):** `patched_plus_callers` should be the v1 default, not `patched_only`.
   Evidence: Test 2B eliminates rediscoveries and improves bypass_variant rate without diluting focus.

2. **Section 4 (Patch context assembly):** Replace the binary full-diff-vs-minimal decision with
   size-dependent logic: full diff when `patch_lines_changed < 50`; per-function summary otherwise.

3. **Section 5 (Architecture decisions made):** Update "Single-file scope default" to
   "`patched_plus_callers` as default, `patched_only` as opt-in downgrade."

### Build Recommendation

## ✅ GO — with the three design amendments above

**Evidence:**
- OQ1 resolved: CVE-ID inclusion doesn't contaminate; both framings produce bypass variants
- OQ2 resolved: `patched_plus_callers` scope is the right default (eliminates rediscoveries, clean win)
- OQ3 resolved: size-dependent context level (simple implementation decision)
- Mechanism produces 4-6 bypass_variant hypotheses per run on the nitro target
- The 2 persistent rediscoveries (strpBase/withoutBase) that appear in single-file scope are
  correctly resolved by scope expansion — the production pipeline will use expanded scope

**Honest caveat:**
The validation ran on one CVE target (GHSA-9phm-9p8f-hw5m, CWE-601/918). The 3-4 day build
commitment is for the infrastructure to run patch-diff audits, not for a guarantee that every CVE
target will produce high-quality bypass hypotheses. OQ6 (class generalization) remains deferred
to post-build validation on a second, different CVE class.

**Next step:** Apply the three design amendments, then begin Checkpoint 1
(config + diff extraction + scope resolution).
