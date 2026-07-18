# Data Model

## Node Schema (Engine — SQLite)

```typescript
interface Node {
  id: string;                    // uuid
  conversationId: string;        // run id
  parentId: string | null;       // null for root
  role: 'user' | 'assistant' | 'system' | 'synthesis';
  content: string;               // message body
  toolCalls?: ToolCall[];        // supervisor tool invocations
  toolResults?: ToolResult[];    // executor responses
  
  // Tree metadata
  isAnchor: boolean;             // context window starts here
  status: 'active' | 'abandoned' | 'synthesized';
  abandonReason?: string;        // when status = 'abandoned'
  branchHypothesis?: string;     // why this branch was created
  
  // Audit metadata
  phase: 'recon' | 'deep' | 'chain';
  subsystem?: string;            // tagged subsystem for recon nodes
  tokenSpend: number;            // tokens consumed by this node
  
  createdAt: number;             // unix ms
}
```

Inherited from existing engine (do not change without a migration):
`id`, `conversationId`, `parentId`, `role`, `content`, `toolCalls`,
`toolResults`, `isAnchor`, `createdAt`.

New fields (this project): `status`, `abandonReason`, `branchHypothesis`,
`phase`, `subsystem`, `tokenSpend`.

`role: 'synthesis'` is a new role for nodes created by the `synthesize`
tool. The engine's existing role translation logic in `assembleContext`
needs an extension to map `synthesis` → `assistant` when assembling for
LLM input.

## Finding Schema (JSON files)

Path: `findings/run-<id>/finding-<n>.json`

```typescript
interface Finding {
  id: string;                    // run-<id>-finding-<n>
  runId: string;
  nodeId: string;                // engine node that recorded it
  phase: 'verify' | 'deep' | 'chain';  // 'verify' for verifier-recorded findings (canonical 7b)
  
  // Required for "PoC or GTFO" — all four MUST be non-empty
  poc: {
    source: string;              // attacker-controllable input
    sink: string;                // dangerous operation reached
    payload: string;             // concrete example value/string
    impact: string;              // expected outcome
  };
  
  // Code references — file:line, must be real and reachable
  citations: Array<{
    file: string;                // repo-relative path
    line: number;
    excerpt: string;             // 1-3 lines of code
    role: 'source' | 'sink' | 'flow' | 'sanitizer-bypass';
  }>;
  
  // Classification
  attackClass: string;           // 'sqli', 'ssrf', 'auth-bypass', etc.
  severity: 'info' | 'low' | 'medium' | 'high' | 'critical';
  cwe?: string;                  // 'CWE-89' if applicable
  
  // Verification status
  verification: {
    status: 'unverified' | 'theoretical' | 'verified';
    notes?: string;
  };
  
  // Chain metadata (only for phase = 'chain')
  chainOf?: string[];            // finding ids combined into this chain
  executionPath?: Array<{        // verified path through code
    file: string;
    line: number;
    note: string;
  }>;
  
  // Free-form
  description: string;
  notes?: string;
  createdAt: number;
}
```

### PoC Auto-Downgrade Rule

When `record_finding` is called:

1. Validate `poc.source`, `poc.sink`, `poc.payload`, `poc.impact` are all
   non-empty strings.
2. If any are empty or trivially placeholder (`"TODO"`, `"unknown"`, etc.):
   - Set `severity = 'info'` regardless of supervisor's claim.
   - Set `verification.status = 'unverified'`.
   - Append `notes`: `"auto-downgraded: incomplete PoC (<which fields>)"`.
3. Validate every citation's `file` exists in the audit's allowed roots
   and `line` is within file bounds. Invalid citations → reject the
   `record_finding` call entirely with an error the supervisor sees.

This is enforced at the finding tracker level, not in the prompt. The
supervisor cannot talk its way past it.

## Rejection Schema (JSON Lines)

Path: `findings/run-<id>/rejections.jsonl`. Append-only, one
JSON object per line. Each line is a `RecordedRejection`:

```typescript
interface RecordedRejection {
  id: string;                     // 'rejection-<n>' counter-based
  runId: string;
  hypothesisId: string;
  nodeId: string;
  reason: string;                 // verifier-provided rationale
  safePatternDetected?: SafePatternKind;
  safePatternCitation?: {
    file: string;
    line: number;
    excerpt: string;
  };
  rejectedAt: number;             // unix ms
}

type SafePatternKind =
  | 'sanitizer'
  | 'trust_boundary'
  | 'type_check'
  | 'unreachable_sink'
  | 'input_not_attacker_controlled'
  | 'other';
```

### Synthetic Rejections

Orchestrator-produced rejections (when the verifier returns
`no_call`, prefetch fails, or the 80% budget hard stop fires)
have `reason` text beginning with a recognizable pattern, e.g.:

- `"Budget hard stop reached during verifier phase..."`
- `"Verifier session produced no tool call..."`
- `"Prefetch failed: <reason>..."`

Post-hoc analysis can distinguish synthetic rejections from
verifier-produced ones by these prefixes. The
`safePatternDetected` field is never set on synthetic
rejections.

### Conditional Requirement

The verifier router enforces: if `safePatternDetected` is set,
`safePatternCitation` must also be set, and vice versa. The
schema (in `packages/engine/src/providers/tools.ts`) permits the
asymmetric cases at the wire level; the router rejects them at
dispatch. This is verifier-only enforcement; no equivalent for
synthetic rejections (which never have either field).

## Verifier Session Record (In-Memory)

Per-hypothesis telemetry returned on `AuditRunResult`. Not
persisted to its own file — the underlying data (findings,
rejections) is persisted; the session record is summary
state for the run as a whole.

```typescript
interface VerifierSessionRecord {
  hypothesisId: string;
  verdict:
    | 'finding'            // verifier called record_finding
    | 'rejection'          // verifier called reject_hypothesis
    | 'no_call'            // verifier produced no tool call
    | 'prefetch_failed'    // prefetch couldn't assemble code
    | 'budget_hard_stop';  // orchestrator stopped dispatch
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  prefetchFailureReason?: 'budget_exceeded' | 'no_readable_files';
  syntheticRejectionReason?: string;
}
```

The `verdict` union is wider than the verifier loop's own
output union (`'finding' | 'rejection' | 'no_call'`). The
orchestrator widens with two values it owns: `'prefetch_failed'`
(prefetch returned `status: 'error'` so the verifier was never
called) and `'budget_hard_stop'` (orchestrator stopped
dispatching new sessions when total spend crossed 80% of the
budget cap).

`durationMs`, `inputTokens`, `outputTokens` are zero for
synthetic verdicts (`prefetch_failed`, `budget_hard_stop`) —
no verifier session ran.

`prefetchFailureReason` is set only when
`verdict === 'prefetch_failed'`. `syntheticRejectionReason` is
set for any synthetic verdict and carries the human-readable
description that landed in the corresponding entry in
`rejections.jsonl`.

## Storage Layout

```
findings/
└── run-2026-05-18-jwt-go-v3-2-0-002/
    ├── audit.config.json       ← snapshot of config used
    ├── recon-output.json       ← phase 1 (recon) output
    ├── rejections.jsonl        ← verifier rejections, append-only
    ├── tree.json               ← serialized engine state
    ├── token-spend.csv         ← per-node spend log
    ├── finding-001.json
    ├── finding-002.json
    └── ...

reports/
└── run-2026-05-18-jwt-go-v3-2-0-002/
    ├── report.md               ← HackerOne-format submission draft
    └── tree.txt                ← human-readable tree dump
```

**Append-only semantics.** `rejections.jsonl` is written one
line at a time as the verifier runs. The orchestrator does not
modify or remove entries during a run. `finding-NNN.json`
files are similarly write-once. If a run crashes mid-execution,
partial artifacts remain on disk — they reflect what completed,
not the intended final state.

## Run ID Format

`run-YYYY-MM-DD-<target-slug>-<seq>`

- Date is the run start date.
- Target slug is `<org>-<repo>` lowercased.
- Seq is a 3-digit zero-padded counter for runs against the same target
  on the same day.

## Audit Config Schema

`audit.config.json`:

```typescript
interface AuditConfig {
  target: {
    repo: string;                // local path to cloned repo
    name: string;                // human-readable
    commit: string;              // exact sha being audited
  };
  scope: {
    allowed_roots: string[];     // path prefixes (relative to repo)
    ignore: string[];            // overrides default ignore list if set
  };
  models: {
    supervisor: string;          // 'claude-sonnet-4-20250514' etc.
    executor: string;
    verifier?: string;           // default 'claude-haiku-4-5-20251001' applied at use site
  };
  budget: {
    total_input_tokens?: number; // default 500000
    phase_recon_pct?: number;    // default 0.30
    per_node_executor_calls?: number; // default 5
    per_finding_verifications?: number; // default 3
  };
  phases: {
    recon: boolean;              // default true
    deep: boolean;               // default true (requires recon output)
    chain: boolean;              // default true (requires deep findings)
    use_canonical_verifier?: boolean;  // default false; when true, supervisor exits after recon and orchestrator runs per-hypothesis verifier sessions
  };
  languages: string[];           // ['typescript', 'go'] — loads prompt modules
}
```