# Loci Security Auditor

Loci is an agentic AI security auditor for open-source software. It
autonomously investigates local clones of source code repositories for security
vulnerabilities, producing structured findings with supporting evidence.

## What it does

Given a target repository (local clone) and an audit configuration, Loci
orchestrates a multi-agent investigation:

1. A **Supervisor** agent (Claude Sonnet) plans the investigation — it
   maps subsystems, forms hypotheses about where vulnerabilities might
   exist, and drives the recon strategy without ever reading raw source
   code itself.
2. An **Executor** agent (Claude Haiku) reads code on behalf of the
   supervisor — answering specific recon questions by fetching files,
   searching the codebase, and inspecting git history.
3. A **Verifier** agent (Claude Haiku) evaluates each hypothesis in
   isolation — given a concrete hypothesis and the relevant pre-fetched
   code, it either records a confirmed finding or rejects the hypothesis.
4. A **Chain Analysis** phase detects relationships between confirmed
   findings — whether multiple findings form an exploit chain or share
   a common root cause.

This architecture separates the "explore broadly" task from the "commit
to a specific verdict" task. The verifier has a forcing function: it must
call either `record_finding` or `reject_hypothesis` — no deferral, no
additional questions.

## Architecture

```
┌─────────────────────────────────────────────────────┐
│  Supervisor Agent (Sonnet)                          │
│  Plans recon. Forms hypotheses. Never reads code.   │
│  Tools: branch, abandon, anchor, ask_executor,      │
│         emit_hypothesis_list, synthesize            │
└──────────────────────┬──────────────────────────────┘
                       │ hypothesis list
                       ▼
┌─────────────────────────────────────────────────────┐
│  Verifier Agent (Haiku — one per hypothesis)        │
│  Confirms or rejects each hypothesis.               │
│  Sees only pre-fetched code; no executor access.    │
│  Tools: record_finding, reject_hypothesis           │
└─────────────────────────────────────────────────────┘
                       ▲
                       │ source code (pre-fetched)
                       │
┌─────────────────────────────────────────────────────┐
│  Loci Engine (TypeScript library)                   │
│  Tree-structured context primitives and stores.     │
│  Provider-agnostic streaming layer.                 │
└──────────────────────┬──────────────────────────────┘
                       │ scoped file context
                       ▼
┌─────────────────────────────────────────────────────┐
│  Executor Agent (Haiku — recon only)                │
│  Reads code for the supervisor's questions.         │
│  Tools: read_file, search_codebase, list_directory, │
│         git_log                                     │
└─────────────────────────────────────────────────────┘
```

**Key design principle:** the supervisor never sees raw source code;
the verifier sees only the code that the supervisor's hypothesis
required — nothing more. The engine is the shared persistence layer
that both agents interact with through a strictly scoped tree context.

### Packages

| Package | Description |
|---|---|
| `packages/engine` | Core context-tree engine, provider streaming, tool schemas |
| `packages/auditor` | Supervisor loop, executor bridge, verifier loop, orchestrator, findings tracker, prompts, chain analysis |
| `packages/cli` | Command-line entry point |
| `packages/providers` | Provider abstraction (Anthropic) |

## Current status

Loci has been validated against local clones of multiple real OSS repositories, including
targets drawn from the HackerOne bug bounty programs for Node.js and Vercel.

**Real finding — Node.js permission model bypass:** During an audit of
the Node.js codebase, Loci identified a bypass of Node's experimental
permission model. The bypass involved `FileHandle`'s async
(promise-based) methods lacking the permission guards that were present
in the equivalent callback-based methods in the same subsystem —
creating a gap in the permission checks applied to that subsystem. This
finding was responsibly disclosed via HackerOne.

**Test coverage:** ~900 unit and integration tests across the monorepo,
validated against planted-bug fixtures and real OSS targets.

**Chain analysis:** The chain-analysis phase has been validated on
multi-finding runs and correctly groups related findings by shared root
cause.

## Setup

### Prerequisites

- Node.js 20+
- pnpm 9+
- An Anthropic API key with access to Claude Haiku and Claude Sonnet

### Install

```bash
pnpm install
pnpm build
```

### Configure

Copy `.env.example` to `.env` and set your Anthropic API key:

```bash
ANTHROPIC_API_KEY=sk-ant-...
```

### Run tests

```bash
pnpm test
```

### Run an audit

```bash
# Point at a local clone of the target repository
pnpm --filter @loci/auditor smoke
```

See `packages/auditor/src/config.ts` for full configuration options
including budget limits, model selection, and scope hints.

### Test repositories

`test-repos/` contains small committed fixtures used by the test suite:

- `jwt-go-v3.2.0` — jwt-go at the version with CVE-2020-26160 (audience
  validation bypass)
- `next-js-server-lib` — Next.js server library snapshot
- `planted-bugs-go` — synthetic Go fixtures with deliberately planted
  vulnerabilities
- `planted-bugs-multifile` — multi-file variant of the planted-bugs fixture
- `undici` — undici snapshot

Large audit targets (Node.js, Nitro) are not committed. Clone them
separately and point the audit config at your local clone; see
`test-repos/README.md` for details.

## Ground truth

`ground-truth/` contains JSON metadata files that describe known
vulnerabilities in each test fixture. These are used by the evaluation
harness to measure detection accuracy (true positive rate, false positive
rate) across runs.

## Docs

- [Architecture](docs/architecture.md) — detailed agent roles and data flow
- [Data model](docs/data-model.md) — finding and hypothesis schemas
- [Tool schemas](docs/tool-schemas.md) — all agent tool definitions
- [Prompts](docs/prompts.md) — prompt design and conventions
- [Design passes](docs/design-passes/) — design decisions and validation results
