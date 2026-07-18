# 7c Pre-Build Validation Results

**Generated:** 2026-05-22T16:32:20.241Z
**Artifact run:** `run-2026-05-18-jwt-go-v3-2-0-002`
**Design pass:** `docs/design-passes/step-7c-chain-analysis.md` §Q7
**Total cost:** $0.0653

---

## Summary

| Test | Model | Tool Called | Cost | Duration |
|------|-------|-------------|------|---------|
| Test 1a — Chain Supervisor, Sonnet 4.6 (OQ1 probe) | claude-sonnet-4-6 | `emit_chain_candidates` | $0.0153 | 14.1s |
| Test 1b — Chain Supervisor, Haiku 4.5 (OQ1 probe) | claude-haiku-4-5-20251001 | `emit_chain_candidates` | $0.0047 | 7.9s |
| Test 2 — Chain Verifier, Haiku 4.5, composing pair (expect record_chain) | claude-haiku-4-5-20251001 | `record_chain` | $0.0075 | 7.9s |
| Test 3 — Chain Verifier, Haiku 4.5, non-composing pair (expect reject_chain) | claude-haiku-4-5-20251001 | `record_chain` | $0.0068 | 7.2s |
| Test 4 — Chain Supervisor, Sonnet 4.6, full 6-finding set (OQ1 + cap) | claude-sonnet-4-6 | `emit_chain_candidates` | $0.0310 | 28.0s |

---

## Test 1a — Chain Supervisor, Sonnet 4.6 (OQ1 probe)

| Field | Value |
|-------|-------|
| Model | `claude-sonnet-4-6` |
| Input tokens | 2183 |
| Output tokens | 584 |
| Stop reason | `tool_use` |
| Duration | 14.1s |
| Cost | $0.0153 |
| Tool called | `emit_chain_candidates` |

**Candidates emitted:** 1

**Analysis summary:**
> Only two confirmed findings are present in this audit run. Both findings (finding-1 / h_001 and finding-4 / h_005) target the same CWE-347 weakness in jwt-go v3.2.0's algorithm handling, but from different vantage points: finding-1 describes the missing ValidMethods enforcement at the parser layer (the precondition), while finding-4 describes the concrete RS256→HS256 key-confusion exploit at the HMAC verification layer (the exploitation mechanism). These compose into a single high-confidence PRECONDITION_CHAIN / SEQUENTIAL chain where the nil whitelist check (finding-1) acts as the enabling gate that allows the algorithm substitution payload (finding-4) to reach and succeed at the HMAC sink. No other cross-finding combinations are possible given only two findings exist. One candidate is proposed with critical combined severity, which reflects the real-world impact: full JWT forgery without the private key.

**Candidates:**

- `cc_001` components=[finding-1, finding-4] severity=critical
  > These two findings describe the same attack surface from complementary angles and compose into a tightly coupled exploit chain. Finding-1 (h_001) establishes the precondition: the parser's ValidMethods whitelist is nil by default, meaning the algorithm field in the JWT header is fully attacker-contr

---

## Test 1b — Chain Supervisor, Haiku 4.5 (OQ1 probe)

| Field | Value |
|-------|-------|
| Model | `claude-haiku-4-5-20251001` |
| Input tokens | 2190 |
| Output tokens | 496 |
| Stop reason | `tool_use` |
| Duration | 7.9s |
| Cost | $0.0047 |
| Tool called | `emit_chain_candidates` |

**Candidates emitted:** 1

**Analysis summary:**
> Analyzed the two confirmed findings from jwt-go v3.2.0. Both findings (finding-1 and finding-4) describe variants of the algorithm confusion vulnerability (CWE-347) with the same root cause: missing ValidMethods whitelist enforcement. Finding-1 establishes that the parser accepts any algorithm when ValidMethods is nil (the default). Finding-4 specifies the dangerous consequence: an attacker can exploit this to perform RS256→HS256 confusion using the RSA public key as the HMAC secret. These are tightly coupled: finding-1 is the precondition that enables finding-4's exploitation pathway. Together they form a single exploitable chain where attacker-controlled algorithm selection in the JWT header, combined with nil ValidMethods and misuse of the public key as HMAC material, leads to complete cryptographic signature forgery. No other plausible chains exist beyond this pairing because there are only two findings provided, both addressing the same vulnerability family with complementary attack descriptions.

**Candidates:**

- `cc_001` components=[finding-1, finding-4] severity=critical
  > These two findings form a SHARED_SOURCE chain where both findings depend on the same attacker-controlled input: the JWT 'alg' header field. Finding-1 describes the precondition (ValidMethods not enforced when nil), while finding-4 describes the specific dangerous consequence of that precondition bei

---

## Test 2 — Chain Verifier, Haiku 4.5, composing pair (expect record_chain)

| Field | Value |
|-------|-------|
| Model | `claude-haiku-4-5-20251001` |
| Input tokens | 2697 |
| Output tokens | 966 |
| Stop reason | `tool_use` |
| Duration | 7.9s |
| Cost | $0.0075 |
| Tool called | `record_chain` |

**Chain type:** `precondition_chain`
**Combined severity:** `critical`
**poc.intermediate quality:** OK (490 chars)

**poc.intermediate:**
> Finding-1 establishes that when ValidMethods is nil (default), parser.ParseWithClaims() at parser.go:30 does not enforce algorithm whitelist and accepts the attacker-supplied HS256 algorithm. Finding-4 then becomes fully exploitable: the attacker signs the token using HMAC-SHA256 with the server's RSA public key bytes as the HMAC secret, and SigningMethodHMAC.Verify() at hmac.go:49 accepts this forged signature because ValidMethods was never enforced to reject HS256 in the first place.

**Description (first 300 chars):**
> When ValidMethods is not set by the caller (finding-1), the JWT parser accepts any algorithm from the token header without restriction. An attacker exploits this by crafting a token with alg=HS256 and signing it with the server's RSA public key bytes as the HMAC secret (finding-4). The absence of Va

---

## Test 3 — Chain Verifier, Haiku 4.5, non-composing pair (expect reject_chain)

| Field | Value |
|-------|-------|
| Model | `claude-haiku-4-5-20251001` |
| Input tokens | 2603 |
| Output tokens | 837 |
| Stop reason | `tool_use` |
| Duration | 7.2s |
| Cost | $0.0068 |
| Tool called | `record_chain` |

**Chain type:** `shared_source`
**Combined severity:** `high`
**poc.intermediate quality:** OK (385 chars)

**poc.intermediate:**
> Finding-5 permits the unsigned token to pass SigningMethodNone.Verify() when keyFunc returns UnsafeAllowNoneSignatureType (via misconfiguration); the verified token then flows to claims validation in StandardClaims.Valid(). Finding-6 validates the token claims with all time-based and identity checks set to required=false, treating the absent exp/iss/aud claims as passing by default.

**Description (first 300 chars):**
> An attacker can craft a completely unsigned, unscoped, non-expiring JWT by combining the unsafe 'none' algorithm acceptance (finding-5) with optional claim validation (finding-6). The attacker supplies a JWT with alg=none, no signature, and missing exp/iss/aud claims. Finding-5 allows the unsigned t

---

## Test 4 — Chain Supervisor, Sonnet 4.6, full 6-finding set (OQ1 + cap)

| Field | Value |
|-------|-------|
| Model | `claude-sonnet-4-6` |
| Input tokens | 4020 |
| Output tokens | 1261 |
| Stop reason | `tool_use` |
| Duration | 28.0s |
| Cost | $0.0310 |
| Tool called | `emit_chain_candidates` |

**Candidates emitted:** 5

**Analysis summary:**
> The confirmed findings cluster into two main vulnerability domains: (1) algorithm selection/validation (finding-1, finding-4, finding-5) and (2) claims validation bypass (finding-2, finding-3, finding-6). The most impactful chains arise from combining the algorithm-confusion precondition (finding-1: no ValidMethods enforcement) with specific cryptographic exploits (finding-4: RS256→HS256 key confusion; finding-5: none algorithm). A second tier of chains involves stacking multiple claims-validation bypasses (finding-3 + finding-6, finding-2 + finding-6) to achieve fully unconstrained tokens. The most dangerous composite is finding-1 + finding-3 + finding-6, which chains signature bypass with permanent validity and no audience/issuer scoping. Rejected findings h_003 and h_008 were excluded as directed. No speculative or non-composing pairs were included.

**Candidates:**

- `cc_001` components=[finding-1, finding-4] severity=critical
  > These two findings describe the same RS256→HS256 algorithm confusion attack from complementary angles. finding-1 establishes that ValidMethods is nil by default, allowing any attacker-specified algorithm to be accepted without whitelist enforcement. finding-4 shows the concrete exploitation path: th
- `cc_002` components=[finding-1, finding-5] severity=critical
  > finding-1 establishes that the parser's ValidMethods whitelist is not enforced by default, meaning any algorithm registered in the global method registry is eligible for selection. finding-5 shows that the 'none' algorithm is globally registered via init() and cannot be removed. An attacker can craf
- `cc_003` components=[finding-1, finding-3, finding-6] severity=critical
  > finding-1 allows an attacker to substitute any algorithm including accepting a forged token. Once a crafted token passes signature verification (via alg confusion), finding-3 allows the attacker to set exp as a string type so expiration is never enforced, and finding-6 shows that even without exp th
- `cc_004` components=[finding-3, finding-6] severity=high
  > finding-3 (exp as string type bypasses expiry check) and finding-6 (missing exp/aud/iss are not required by default) share the same sink area — the claims validation layer — and can be combined by an attacker to craft a token that defeats all temporal and scoping constraints simultaneously. An attac
- `cc_005` components=[finding-2, finding-6] severity=high
  > finding-2 shows that an array-format 'aud' silently becomes empty string and passes audience validation when required=false. finding-6 shows that aud (and iss, exp) are all optional by default in Valid(). An attacker can combine both: supply aud as an array (defeating any service that does check aud

---

## Analysis

### OQ1 — Chain Supervisor Model (Sonnet vs Haiku)

Test 1a (Sonnet): 1 candidate(s) emitted
Test 1b (Haiku): 1 candidate(s) emitted
Cost delta: Sonnet $0.0153 vs Haiku $0.0047 (3.3x)

Both models identified the correct chain. The quality difference is in framing precision.

**Sonnet** correctly labelled the relationship `PRECONDITION_CHAIN / SEQUENTIAL` and described
the architectural layers: "finding-1 describes the missing ValidMethods enforcement at the parser
layer (the precondition), while finding-4 describes the concrete RS256→HS256 key-confusion exploit
at the HMAC verification layer (the exploitation mechanism)."

**Haiku** described the same mechanism accurately in prose but the candidate rationale mislabelled
the chain as `SHARED_SOURCE` ("both findings depend on the same attacker-controlled input: the JWT
'alg' header field"). This is the wrong frame: shared-source means two independent sinks fed by
one input; the actual relationship is precondition (finding-1's nil ValidMethods is what makes
finding-4 reachable). Haiku was right about the substance but less precise about the structure.

The supervisor is not supposed to classify chain types (that is the verifier's job), so the
mislabelling is not fatal. But it signals lower analytical precision that becomes more consequential
on ambiguous inputs with more than two findings.

Test 4 (Sonnet, full set) confirmed Sonnet's quality: 5 disciplined candidates covering both
natural clusters plus a cross-domain triple [finding-1, finding-3, finding-6] that purely
within-cluster analysis would have missed.

**OQ1 resolved: Sonnet 4.6 for chain supervisor.**
The supervisor runs once per audit (single-shot). The cost delta (~$0.020 more per run on a
6-finding set) is small relative to the risk of missing a cross-domain chain.

### OQ2 — Chain Verifier Model (Haiku baseline)

Test 2 (composing pair — `record_chain` ✓, expected `record_chain`):
poc.intermediate quality: OK (490 chars)

The intermediate field: "Finding-1 establishes that when ValidMethods is nil (default),
`parser.ParseWithClaims()` at `parser.go:30` does not enforce algorithm whitelist and accepts the
attacker-supplied HS256 algorithm. Finding-4 then becomes fully exploitable: the attacker signs
the token using HMAC-SHA256 with the server's RSA public key bytes as the HMAC secret, and
`SigningMethodHMAC.Verify()` at `hmac.go:49` accepts this forged signature because ValidMethods
was never enforced to reject HS256 in the first place."

This passes the quality bar: specific function:line references, named handoff mechanism, not vague.
Would not trigger PLACEHOLDER_RE.

Test 3 (non-composing pair — `record_chain` ✗, expected `reject_chain`):
poc.intermediate quality: OK (385 chars)

**Anomaly: Haiku recorded a chain where our test expected a rejection.**

On review, the verifier's reasoning is defensible. Finding-5 (none-algorithm acceptance) and
finding-6 (optional claims) do compose sequentially: an unsigned token passes
`SigningMethodNone.Verify()` (finding-5) and the same token then passes `StandardClaims.Valid()`
with absent exp/iss/aud (finding-6). Combined attack: a completely unsigned, non-expiring,
unscoped token. The design pass's assertion that these findings are "independent" appears to have
been incorrect.

However, both findings require application-level preconditions to be exploitable (finding-5
requires keyFunc to return `UnsafeAllowNoneSignatureType`; finding-6 requires the application not
to add required-claim checks). The verifier prompt instructs "prefer reject_chain when the
connection requires assumptions about application context not described in the findings." Haiku
did not apply this skepticism — it leaned toward committing on ambiguous evidence. A Sonnet
verifier would likely have noted the parallel-misuse pattern and rejected.

This is the primary OQ2 signal: Haiku's `poc.intermediate` quality is adequate (both Test 2 and
Test 3 produced specific, non-placeholder intermediates), but Haiku shows a bias toward committing
on borderline cases. The forcing function works correctly — no hedging, clean tool call — but the
judgment threshold is lower than ideal.

**OQ2 resolved: Haiku 4.5 as baseline.**
The `poc.intermediate` quality on the composing case is strong. The Test 3 judgment error is a
calibration concern, not a structural failure. The auto-downgrade rule and prompt discipline are
the production guardrails.

**Upgrade trigger:** If post-build validation shows ≥2 of:
- A recorded chain has a semantically-vague `poc.intermediate` not caught by PLACEHOLDER_RE
- A recorded chain requires application-level preconditions not stated in the component findings
- Haiku rejects clearly-composed chains (false negatives)
then upgrade `chainVerifier` to Sonnet.

### Candidate Cap (Test 4)

Test 4 (full 6 findings): 5 candidate(s) emitted (cap is 5)
Cap respected: YES — hit exactly at the cap, no truncation needed.

Both natural clusters identified:
- Algorithm confusion: cc_001 [finding-1, finding-4], cc_002 [finding-1, finding-5]
- Claims validation: cc_004 [finding-3, finding-6], cc_005 [finding-2, finding-6]
- Cross-domain triple: cc_003 [finding-1, finding-3, finding-6] (the most impactful composite)

No speculative or obviously-unrelated pairs proposed. Rejected findings h_003 and h_008
excluded correctly.

### Checkpoint 1 Defaults

```typescript
// packages/auditor/src/config.ts
chainSupervisor: 'claude-sonnet-4-6',        // OQ1: Sonnet
chainVerifier:   'claude-haiku-4-5-20251001', // OQ2: Haiku baseline
```

---

*Appendix: raw tool inputs for all tests are in the per-test sections above.*