# JavaScript-Specific Audit Guidance

**Phase context.** This guide is reference material. During Recon, use it to identify *types* of risks present in this codebase (e.g., "Node.js service with HTTP handlers — SSRF, SQL injection, and command injection are plausible risks"). During Deep, use it to drive specific investigation tactics. Do not search for specific bug patterns during Recon.

## SQL injection

Raw SQL concatenation is dangerous regardless of the ORM. Watch for template literals or `+` concatenation inside query strings passed to `db.query`, `knex.raw`, `sequelize.query`, or `prisma.$queryRaw`.

Search patterns:
- `` `SELECT.*${`` `` (template literal with variable interpolation in SQL)
- `db\.query\(.*\+` or `\.raw\(`
- `prisma\.\$queryRaw\(` with template literals (safe only when using `Prisma.sql` tagged template; raw string interpolation is unsafe)

## Prototype pollution

Object spread (`...obj`), `Object.assign`, and recursive merge utilities (lodash `_.merge`, `deepmerge`) applied to user-controlled input can pollute `Object.prototype`. Look for:
- Deep merge of request body properties onto plain objects
- `req.body` reaching `Object.assign({}, ...)`
- Access to `__proto__`, `constructor`, or `prototype` keys without sanitization

## Server-Side Request Forgery (SSRF)

`fetch(userInput)`, `axios.get(userInput)`, `http.request({ host: userInput })` are SSRF sinks. In Node.js server code, any outbound HTTP call where the URL is derived from request parameters without allowlist validation is a candidate.

## Path traversal

`path.join(baseDir, userInput)` does not prevent traversal if `userInput` is absolute. Verify that `path.resolve(result).startsWith(baseDir)` after joining.

Dangerous patterns:
- `fs.readFile(path.join(uploadDir, req.params.filename))`
- `res.sendFile(req.query.file)` without normalization

## Eval and code injection

`eval()`, `new Function()`, `vm.runInNewContext()`, and `child_process.exec(string)` are dangerous with user input. `child_process.execFile` and `child_process.spawn` with argument arrays are safer alternatives to shell execution.

## Insecure randomness

`Math.random()` must not be used for security-sensitive values. Use `crypto.randomBytes` or `crypto.getRandomValues` for tokens, nonces, and session identifiers.

Search: `Math\.random()` in auth, session, or token-generation files.

## JWT vulnerabilities

Watch for:
- Accepting `alg: none` (library-level setting; check `algorithms` option)
- Not verifying the signature (passing `{ algorithms: [] }` or trusting the header's `alg`)
- Using weak secrets for HS256 (short, guessable, or empty strings)
- Storing sensitive data in JWT payload without encryption

## Timing attacks

`===` comparison for MACs, tokens, or hashes is not timing-safe. Use `crypto.timingSafeEqual` for buffer comparisons and a constant-time compare utility for strings.

## XSS

In React: `dangerouslySetInnerHTML={{ __html: userContent }}` without sanitization. In plain DOM: `element.innerHTML = userContent`. Search for these patterns and trace the source of `userContent`.

## Permission model bypass (Node.js experimental)

When auditing Node.js core or code that uses `--experimental-permission`, verify that `permission.isEnabled()` guards are applied consistently across both callback-based (`fs.*`) and promise-based (`fs/promises.*`, `FileHandle.*`) API surfaces. A fix applied only to the callback API leaves the promise API unguarded.

## Dependency vulnerabilities

Note any `require('eval')`, unusual `__proto__` manipulations, or direct use of `Buffer(userInput)` (deprecated, can cause uninitialized memory reads in older Node.js versions).
