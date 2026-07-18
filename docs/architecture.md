# Architecture

## System Overview

Loci is four components:

```
┌─────────────────────────────────────────────────────┐
│  Supervisor Agent (Sonnet)                          │
│  Decides recon strategy. Emits hypothesis list.     │
│  Never reads code.                                  │
│  Tools: branch, abandon, anchor, synthesize,        │
│         ask_executor, emit_hypothesis_list          │
└──────────────────────┬──────────────────────────────┘
                       │ hypothesis list
                       ▼
┌─────────────────────────────────────────────────────┐
│  Verifier Agent (Haiku, one per hypothesis)         │
│  Confirms or rejects each hypothesis.               │
│  Sees only pre-fetched code; no executor access.    │
│  Tools: record_finding, reject_hypothesis           │
└─────────────────────────────────────────────────────┘
                       ▲
                       │ source code (pre-fetched)
                       │
┌─────────────────────────────────────────────────────┐
│  Loci Engine (TypeScript library)                   │
│  Tree primitives + stores. No agent logic.          │
└──────────────────────┬──────────────────────────────┘
                       │ scoped file context
                       ▼
┌─────────────────────────────────────────────────────┐
│  Executor Agent (Haiku, recon only)                 │
│  Reads code for the supervisor's recon questions.   │
│  Tools: read_file, search_codebase, list_directory, │
│         git_log                                     │
└─────────────────────────────────────────────────────┘
```

The supervisor never sees raw source. The verifier sees only pre-fetched
code, not the full tree. The executor reads files during recon and never
runs during verification. The engine is the shared persistence layer.

## Agent Roles

### Supervisor
- **Job:** plan recon. Identify subsystems, hypothesize about
  vulnerabilities, produce a structured hypothesis list for
  the verifier to judge.
- **Inputs:** assembled context from the current tree path
  during recon.
- **Outputs:** tool calls (branch / abandon / anchor /
  synthesize / ask_executor / emit_hypothesis_list).
- **Models:** Sonnet for production runs.
- **Forbidden:** reading files (delegates to executor),
  recording findings (delegates to verifier),
  cross-hypothesis chaining (delegates to chain agent — 7c).
- **Phase scope:** runs during recon only when
  `use_canonical_verifier` is set; the supervisor's deep and
  chain phase code is preserved but unreachable in this
  config.

### Verifier
- **Job:** confirm or reject one specific hypothesis from
  recon.
- **Inputs:** one hypothesis + pre-fetched code (formatted as
  the user message by the orchestrator).
- **Outputs:** exactly one tool call —
  `record_finding` if the code exhibits the vulnerability,
  `reject_hypothesis` if the code is safe.
- **Model:** Haiku. Bounded judgment task; doesn't need
  Sonnet's depth.
- **Forbidden:** reading additional code, asking questions,
  deferring, calling any tool other than the two listed.
- **Per-hypothesis isolation:** each hypothesis gets a fresh
  verifier session with a new router instance. Verdicts don't
  bleed across hypotheses.
- **Forcing function:** `tool_choice: { type: 'any' }` on the
  single provider call ensures the model commits to one of
  the two tools. Validated empirically (see
  `verifier-agent-design.md` validation section).

### Executor
- **Job:** answer a specific code-reading question from the
  supervisor during recon.
- **Inputs:** a question + scope (repo path prefix) + context
  excerpt.
- **Outputs:** plain-text analysis with file:line citations.
- **Tools:** `read_file`, `search_codebase`, `list_directory`,
  `git_log`.
- **Forbidden:** writing, editing, executing, network calls
  outside scope.
- **Phase scope:** recon only. The verifier does not use the
  executor; it reads code directly via the orchestrator's
  `fs.readFile`-based prefetch.

### Engine
- See `docs/data-model.md` for node schema.
- Pure library. No agents, no LLMs. Existing engine ported from prior project.

## The Three Audit Phases

### Phase 1: Reconnaissance
Broad codebase mapping. Supervisor branches per subsystem.

**Goal:** identify high-risk modules and produce a structured handoff for
Phase 2.

**Output artifact** (`findings/run-<id>/recon.json`):
```json
{
  "subsystems": [
    {
      "name": "auth",
      "path": "src/auth/",
      "entry_points": ["src/auth/handlers.ts:login"],
      "trust_boundaries": ["HTTP request → session lookup"],
      "risk_hypothesis": "session fixation possible if cookie not rotated",
      "suggested_attack_classes": ["auth-bypass", "session-mgmt"]
    }
  ]
}
```

Human picks which subsystems advance to Phase 2.

**Recon termination:** the supervisor exits recon by calling
`emit_hypothesis_list`. When `use_canonical_verifier` is set,
this is the only way out of recon — `advance_phase` to deep
returns an error.

### Phase 2: Verifier Sessions

Per-hypothesis judgment with forced commitment.

**Goal:** convert each hypothesis from recon into either a
real finding (with complete PoC) or a documented rejection
(with specific safety mechanism cited).

**Architecture:** the orchestrator iterates the hypothesis
list. For each hypothesis it pre-fetches the relevant code
via direct file reads (no executor agent), constructs a
verifier session with the prefetched code in the user
message, and runs the session with
`tool_choice: { type: 'any' }` plus exactly two tools
(`record_finding`, `reject_hypothesis`).

**Forcing function:** the binary tool surface plus
`tool_choice: 'any'` makes the model commit. Validated
empirically via a $0.05 four-call test on 2026-05-12, then
again in the full canonical smoke run on 2026-05-18.

**No deep-phase supervisor:** the supervisor's deep-phase
code exists but is unreachable when
`AuditConfig.phases.use_canonical_verifier === true`. The
supervisor exits after emitting the hypothesis list.
Per-hypothesis verifier sessions replace what the deep phase
used to do.

**Sequential execution:** sessions run one at a time. They
are trivially parallelizable (independent state, separate
router instances) but not parallelized yet — sequential
keeps the budget hard-stop straightforward and avoids
concurrency on the spend tracker. See deferred items in
`verifier-agent-design.md`.

**Output:** findings land in
`findings/<runId>/finding-NNN.json`; rejections land in
`findings/<runId>/rejections.jsonl`. The orchestrator
returns a `VerifierSessionRecord[]` summary on the
`AuditRunResult`.

### Phase 3: Chain Analysis

Reserved for future work (7c). The supervisor's chain-phase
code is preserved for this purpose. The phase concept is
unchanged from the original design; what changes is the
input — chain analysis will consume findings produced by the
verifier phase, not findings produced by a supervisor deep
phase.

When `use_canonical_verifier` is set, the supervisor never
reaches chain. The orchestrator returns the
`AuditRunResult` after verifier sessions complete; chain
analysis (when implemented) will be invoked as a separate
post-verifier step, not as a continuation of the supervisor
loop.

## Tree Primitives

The supervisor's only way to act on the tree:

| Tool | Effect |
|------|--------|
| `branch(from_node, hypothesis)` | Create parallel investigation path. |
| `abandon(node, reason)` | Mark branch dead. Excluded from synthesis. |
| `anchor(node)` | Set context window start. Children inherit. |
| `synthesize(nodes[], summary)` | Create summary node combining branches. |
| `record_finding(node, finding)` | Persist finding to `findings/`. |

`assembleContext(node)` walks parent chain to nearest anchor, includes
that ancestry, and applies branch framing + synthesis role translation.
This is the engine's job, not the supervisor's.

## Budget

Per-run budgets enforced in the supervisor loop:

| Cap | Default | Action on hit |
|-----|---------|---------------|
| Total input tokens | 500,000 | Halt, write partial report. |
| Phase 1 tokens | 30% of total | Force-advance to Phase 2 prompt. |
| Verifier session pool | (total - recon spend, until 80% hard stop) | Stop dispatching new sessions; remaining hypotheses get budget_hard_stop synthetic rejections. |
| Phase 3 tokens (chain) | Reserved for future 7c work. Not consumed under canonical flow today. | (n/a until 7c lands) |
| Per-node executor calls | 5 | Supervisor must branch or abandon. |
| Per-verifier-session tool calls | 1 (forced) | Each verifier session produces exactly one tool call via `tool_choice: 'any'`. |

Token spend logged per-node so post-mortems can identify expensive paths.

Defaults are configurable via `audit.config.json` per run.

## File Size Threshold (Anchoring Trigger)

Executor file reads exceeding **8000 tokens** of returned content trigger
the anchoring protocol:

1. Supervisor receives the executor's analysis (not the raw file).
2. Supervisor creates a summary node capturing the key findings.
3. Supervisor calls `anchor()` on the summary node.
4. Subsequent context assembly starts from the anchor, not the raw read.

This keeps the working context window bounded as the tree grows.

## Scope Enforcement

Two layers:

1. **Path prefix check** at the file tool boundary. The audit config
   declares `allowed_roots: string[]`. Any path not prefixed by an allowed
   root → tool returns `{ error: "out_of_scope" }`. No LLM judgment involved.
2. **Default ignore list:** `.git`, `node_modules`, `vendor`, `dist`,
   `build`, `*.min.js`, `testdata/`, `__fixtures__/`. Overridable per-audit
   via `audit.config.json`.

The executor cannot bypass these. The supervisor cannot override them
mid-run; changes require a new audit config.