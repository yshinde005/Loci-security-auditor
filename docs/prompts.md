# Prompts

## Principle

Prompts are markdown files loaded at runtime from `prompts/`. Never
hardcoded as string literals in TypeScript. This is non-negotiable —
prompt iteration is the highest-frequency activity during validation.

## File Layout

```
prompts/
├── supervisor/
│   ├── recon.md
│   ├── deep-analysis.md          ← reserved for 7c
│   ├── chain-analysis.md         ← reserved for 7c
│   └── shared/
│       ├── role.md
│       ├── tool-usage.md
│       └── poc-rules.md          ← shared with verifier
├── verifier/                     ← NEW
│   ├── main.md
│   └── shared/
│       └── role.md
├── executor/
│   ├── base.md
│   └── shared/
│       ├── role.md
│       └── citation-rules.md
└── languages/
    ├── go.md
    └── typescript.md
```

## Composition Rules

### Supervisor Prompt for a Phase

Composed at runtime from:
1. `supervisor/shared/role.md`
2. `supervisor/shared/tool-usage.md`
3. `supervisor/shared/poc-rules.md` (only for deep + chain phases)
4. `supervisor/<phase>.md`
5. For each language in audit config: `languages/<lang>.md`

Joined with `\n\n---\n\n` separators.

### Verifier Prompt for a Session

Composed at runtime from:
1. `verifier/shared/role.md`
2. `supervisor/shared/poc-rules.md` (reused — verifier calls
   `record_finding`, same PoC requirement)
3. `verifier/main.md`
4. For each language in audit config: `languages/<lang>.md`

Joined with `\n\n---\n\n`.

Each verifier session gets a fresh composition. The user
message (containing the hypothesis and pre-fetched code) is
built per-session by `buildVerifierUserMessage` in
`packages/auditor/src/orchestrator/prefetch.ts`, not by the
prompt composer.

Falls back to `BUILTIN_VERIFIER_PROMPT` when all parts are
placeholder-only HTML comments. Same pattern as the supervisor
and executor composers.

### Executor Prompt for an Invocation

1. `executor/shared/role.md`
2. `executor/shared/citation-rules.md`
3. `executor/base.md`
4. For each language in audit config: `languages/<lang>.md`

Same join.

The supervisor's `ask_executor` call's `question` and `context_excerpt`
become the user message; the composed prompt is the system message.

## Loading

```typescript
// packages/auditor/src/prompts/loader.ts
function loadPrompt(parts: string[]): string {
  return parts
    .map(p => fs.readFileSync(`prompts/${p}.md`, 'utf-8'))
    .join('\n\n---\n\n');
}
```

No template variables. No mustache, no handlebars. If a prompt needs
dynamic content (e.g., the audit's allowed roots), it's appended as an
appended `<context>` block, not injected into the markdown.

## Versioning

Prompts are versioned via git. When iterating during validation runs:

1. Run hunting on commit A.
2. Modify prompt.
3. Commit with message `prompt(<file>): <change>` so prompt diffs are
   trivially greppable in history.
4. Re-run with same audit config, compare findings.

The audit config snapshot includes git sha, so we can always reproduce
which prompt version produced which findings.

## What Goes In Each File (skeleton)

### `supervisor/shared/role.md`
- "You are Loci's supervisor agent..."
- What you do (decide strategy) and don't do (read code).
- Tools available + when to use each.

### `supervisor/shared/poc-rules.md`
- The four-part PoC requirement.
- Auto-downgrade behavior so the model knows what triggers it.
- Examples of valid vs. invalid PoCs.

### `supervisor/recon.md`
- Phase goal: subsystem map + risk hypotheses.
- When to branch (per subsystem identified).
- When to advance phase (when subsystem coverage is "good enough" — define).
- Output expectations: `recon.json` structure.

### `supervisor/deep-analysis.md`
- Phase goal: data-flow tracing of one module.
- Branching strategy: one branch per attack class per entry point.
- Abandon triggers: sanitizer reached, trust boundary respected, sink unreachable.
- Anchor protocol: after large reads, summarize + anchor.

### `supervisor/chain-analysis.md`
- Phase goal: combine findings into higher-severity chains.
- Verification rule: must specify exact execution path.
- When to use `record_finding` with `chain_of` set.

### `verifier/shared/role.md`
- "You are Loci's verifier agent..."
- Receives: one hypothesis + pre-fetched code, formatted into
  the user message by the orchestrator.
- Produces: exactly one tool call.
- Does not investigate, defer, or request more code.
- Per-hypothesis isolation: the prompt explicitly notes that
  each verifier sees one hypothesis and should not speculate
  about other vulnerabilities in the surrounding code.

### `verifier/main.md`
- The commit-or-reject framing (call exactly one tool, no
  follow-up turn, no preamble).
- When to call `record_finding`: three exploitability conditions
  (input reaches sink, no sanitizer, real security impact)
  plus the four PoC fields.
- When to call `reject_hypothesis`: named safe-pattern
  categories (sanitizer, type_check, trust_boundary,
  unreachable_sink, input_not_attacker_controlled, other) plus
  a citation requirement.
- Ambiguity handling: prefer rejection on genuine ambiguity;
  state the ambiguity explicitly; do not hedge a finding;
  rejections require a specific safety mechanism, not just
  uncertainty.
- Curated CWE list with "omit if no fit" guidance.
- Output format: single tool call, no surrounding text.

### `executor/base.md`
- How to use file tools efficiently.
- When to read a whole file vs. search.
- How to format analysis (file:line citations, bounded excerpts).
- Don't speculate beyond what the code shows.

### `languages/go.md`
- Common Go vuln patterns: goroutine races, interface{} type assertions,
  cgo boundaries, encoding/* gotchas, http handler patterns.
- Std-lib sanitizers and what they do/don't protect against.
- Common Go bug bounty findings to prime pattern matching.

### `languages/typescript.md`
- Common TS/JS vuln patterns: prototype pollution, SSRF in fetch
  wrappers, `eval`/`Function`, JSON.parse on untrusted input,
  middleware bypass via case sensitivity, Next.js-specific patterns
  (server actions, middleware matchers, route handlers).
- Type system limitations relevant to security (any, as casts).

## Anti-Patterns

- ❌ String concatenation building prompts in code.
- ❌ Conditional logic inside markdown (`{{#if phase == 'deep'}}`).
- ❌ One giant prompt file with `=== SECTION ===` separators.
- ❌ Putting tool schemas in markdown — schemas live in TypeScript and
  are passed via the SDK's `tools` parameter.