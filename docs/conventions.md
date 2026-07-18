# Conventions

## Code Style

- TypeScript strict mode. No `any` except at provider SDK boundaries
  (and only when the SDK's own types are inadequate — flag in comment).
- No default exports. Named exports only.
- Files under 400 lines. If you're going past, split before finishing.
- One concept per file. Don't co-locate unrelated functions.
- Public functions get JSDoc; internal ones don't unless non-obvious.
- Errors as values where it makes sense (tool returns, finding validation).
  Throw only for programmer errors (assertion failures, invalid construction).

## Naming

- Files: kebab-case. `assemble-context.ts`, not `assembleContext.ts`.
- Types: PascalCase. `interface Node`, `type Finding`.
- Functions/vars: camelCase.
- Constants: SCREAMING_SNAKE only for true constants (config defaults).
- Tests: `<file>.test.ts` next to the file, not in a separate `__tests__` dir.

## Testing

- vitest for everything.
- Every public function in the engine and auditor packages has tests.
- Provider tests use recorded fixtures (no live API in CI). Manual
  smoke tests for live API are a separate `pnpm test:live` script.
- Coverage isn't a target; behavior coverage is. A 100% line-covered
  function with no edge case tests is worse than 60% with the right ones.
- Test names describe behavior: `it('abandons branch when sanitizer is reached')`,
  not `it('works')`.

## Design Pass Format

Before writing code in a Claude Code session, output a markdown design
pass with this structure:

```markdown
# Design Pass — <step name>

## Goal
One paragraph: what this step delivers and why.

## Scope
- In scope: ...
- Out of scope: ...

## Files
For each file you'll create or modify:

### `path/to/file.ts` (new | modify)
**Purpose:** ...
**Exports:** ...
**Key decisions:**
- ...

## Open Questions
Anything you'd guess on but want confirmed before implementing.

## Test Plan
What tests you'll write, what behaviors they cover.

## Risks
Anything that might bite us later or affect other steps.
```

Wait for explicit approval before implementing. "Looks good, go" is
approval. Anything ambiguous → ask.

## Commit Hygiene

- One logical change per commit.
- Conventional Commits prefix: `feat:`, `fix:`, `refactor:`, `test:`,
  `prompt:`, `docs:`, `chore:`.
- Body explains *why*, not *what*. The diff shows what.
- Never commit `findings/` or `reports/` for real runs unless they're
  test fixtures. Add a `.gitignore` entry per real run.

## When to Ask vs. Decide

**Ask** when:
- The spec is silent on a behavior that affects the public API.
- A choice locks in a tradeoff that's hard to reverse (storage format,
  schema migration, dependency choice).
- You discover the spec contradicts itself or what you're being told.

**Decide and document** when:
- It's an implementation detail with no API impact.
- The choice is reversible in <30 minutes of work.
- There's clearly only one reasonable answer given the rest of the spec.

When you decide, note it in the commit body or in the file's header
comment so it's discoverable.

## Dependencies

Adding a new dependency requires:
1. A line in the design pass justifying it.
2. Approval before `pnpm add`.

Default to standard library + already-installed deps. The current set
is the budget; assume any addition is suspect.

## Pre-Done Checklist

Before declaring a step complete:

- [ ] `pnpm typecheck` passes
- [ ] `pnpm test` passes
- [ ] `pnpm lint` passes (if configured)
- [ ] No TODO comments left without an issue/note
- [ ] No `console.log` left in code (use the project logger)
- [ ] CHANGELOG entry if user-facing
- [ ] Design pass document committed alongside the implementation