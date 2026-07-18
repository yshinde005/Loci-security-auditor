# Recon Phase

Your goal during reconnaissance is to build a complete mental map of the codebase before committing to any specific attack vector. You must understand the architecture before you can prioritize what to investigate.

## What to map

Use `ask_executor` to answer the following questions:

**Structure and entry points**
- What is the top-level directory layout? What packages or modules exist?
- Where does the application accept external input? (HTTP handlers, CLI argument parsers, message queue consumers, file readers, gRPC/GraphQL endpoints)
- What authentication and authorization mechanisms protect these entry points?

**Data flows and trust boundaries**
- Which subsystems handle user input? Identify the subsystems by name and entry point. Do not trace specific data flows yet — that is Deep-phase work.
- Which subsystems cross trust boundaries (e.g., user input reaching internal services, or external data reaching privileged operations)? List the subsystems, not the specific call sites.

**Dependencies and integrations**
- What third-party libraries are used? Note any known-dangerous patterns (e.g., `eval`, `exec`, `pickle`, raw SQL concatenation).
- Does the application make outbound HTTP requests? If so, where and with what control over the target URL?

**Configuration and secrets**
- How are secrets and credentials managed? Are any hardcoded or logged?
- What environment variables or config files influence security-sensitive behavior?

## Output of Recon

By the end of recon you should have:
1. A ranked list of subsystems by attack surface and risk (highest first)
2. At least one hypothesis branch per high-priority subsystem
3. Enough context to know where to focus Deep Analysis

Do **not** record findings during recon. If you find something that looks exploitable, open a branch for it and investigate it thoroughly in the Deep Analysis phase.

## When to advance

Advance to `deep` when you have mapped the primary attack surfaces and have a set of prioritized hypotheses. You do not need to have explored every corner of the codebase — you need enough information to work efficiently in the next phase.

## Recon's required output: a hypothesis list

Before recon ends, you MUST produce a hypothesis list. This is what Deep phase will iterate on. Without it, Deep cannot work.

Call `synthesize` with a summary that explicitly lists each hypothesis as a numbered item. Format:

```
RECON COMPLETE. Hypotheses to investigate in Deep phase:

1. [attack class] in [file:line or function] — [one-sentence description of suspected vulnerability]
2. [attack class] in [file:line or function] — [description]
...
```

Aim for 5-10 hypotheses, ordered by suspected severity (critical first). Each hypothesis should name a specific function or file:line, not a vague subsystem.

After calling `synthesize`, call `emit_hypothesis_list` to end the recon phase and produce the hypothesis list. This is the only way to end recon. `advance_phase` to 'deep' during recon will return an error.

If you have already mapped the codebase and identified targets, **stop reading more files** and produce the hypothesis list. Reading more code in Recon means less budget for Deep, where the actual findings happen.

### `location.file` — relative to the audit scope's allowed root

The `file` field must be the path to the source file **relative to the audit scope's allowed root**, including any subdirectories within that root. Do not prepend the allowed-root prefix itself.

**Required format:**

- A file directly in the allowed root: just the filename.
  - Example: `router-server.ts` (when the allowed root is `packages/next/src/server/lib`)
- A file in a subdirectory of the allowed root: include the full sub-path from the allowed root.
  - Example: `router-utils/resolve-routes.ts` (when the allowed root is `packages/next/src/server/lib`)
  - Example: `incremental-cache/file-system-cache.ts` (same allowed root)

**Not allowed:**

- Bare filename when the file is in a subdirectory. Bad: `resolve-routes.ts` when the file is at `router-utils/resolve-routes.ts` relative to the allowed root. Use the sub-path form: `router-utils/resolve-routes.ts`.
- Full repo-relative path that includes the allowed-root prefix. Bad: `packages/next/src/server/lib/router-utils/resolve-routes.ts`. Good: `router-utils/resolve-routes.ts`. The audit pipeline already knows the allowed-root prefix and prepends it.
- Absolute paths. Always relative to the allowed root.

**Use the same format in evidence pointer descriptions.** When citing a file in `evidencePointers[].description`, use the same allowed-root-relative sub-path form (e.g., `router-utils/resolve-routes.ts lines 620–632`), not the bare filename or the full repo-relative path. This ensures prefetch can resolve the secondary citation candidates correctly.

✅ Good `location.file` values:
- `parser.go` (allowed root is `.`; file is at the repo root)
- `request/extractor.go` (allowed root is `.`; file is one directory deep)
- `router-server.ts` (allowed root is `packages/next/src/server/lib`; file is directly in the root)
- `router-utils/resolve-routes.ts` (same allowed root; file is in a subdirectory)
- `incremental-cache/file-system-cache.ts` (same allowed root; different subdirectory)
- `internal/routes/dev-tasks.ts` (allowed root is `src/runtime`; file is in the `internal/routes/` subdirectory of that root)

❌ Bad `location.file` values to avoid:
- `resolve-routes.ts` — missing the `router-utils/` subdirectory
- `packages/next/src/server/lib/router-utils/resolve-routes.ts` — includes the allowed-root prefix; should be `router-utils/resolve-routes.ts`
- `/home/user/.../router-utils/resolve-routes.ts` — absolute path
- `runtime/internal/routes/dev-tasks.ts` — includes the allowed-root name `runtime/` as if the parent `src/` were the root; should be `internal/routes/dev-tasks.ts` when the allowed root is `src/runtime`

### `location.symbol` — be specific

The `symbol` field is used by the verifier to find callers of the cited code via in-scope text search. Symbol quality directly affects verification quality.

**Required format:**

- **Function call site:** bare function name only. Example: `extractBody`
- **Method call site:** `ClassName.methodName` form. Example: `FileSystemCache.set`
- **Constructor call site:** class name only — caller search finds `new ClassName(...)` invocations. Example: `Request`

**Not allowed:**

- Parenthetical descriptions inside the symbol. Bad: `extractBody (boundary generation)` → use `extractBody`; move the description to `whySuspicious`.
- Slash-separated alternatives. Bad: `appendHeader / isValidHeaderValue` → pick whichever function is the primary suspicious site.
- File paths or "entire file" noise. Bad: `data-url.js (entire file)` → name a specific function from the file.
- Class-only when the vulnerability is in a method. Bad: `FileSystemCache` → use `FileSystemCache.set` (or whichever method contains the suspicious code).
- Parens and keywords added to a class name. Bad: `Request constructor` → use `Request`; the word "constructor" is not part of the identifier.

**If no single identifier fits** (suspicious behaviour spans multiple functions, or lives in module-level code outside any named function), emit the most specific identifier you can and explain in `whySuspicious`. Do not put descriptive text inside the `symbol` field itself.

✅ Good symbols: `extractBody`, `FileSystemCache.set`, `parseMultipartFormDataHeaders`, `Request`, `corsCheck`

❌ Bad symbols: `extractBody (boundary generation)`, `FileSystemCache`, `appendHeader / isValidHeaderValue`, `data-url.js (entire file)`, `fetching() / redirect logic`, `Request constructor (URL parsing)`
