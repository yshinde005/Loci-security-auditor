# Go-Specific Audit Guidance

**Phase context.** This guide is reference material. During Recon, use it to identify *types* of risks present in this codebase (e.g., "Go service with HTTP handlers — SSRF, SQL injection, and command injection are plausible risks"). During Deep, use it to drive specific investigation tactics. Do not search for specific bug patterns during Recon.

## SQL injection

Go's `database/sql` package is safe when using parameterized queries (`db.Query(query, args...)` or `db.Exec(query, args...)`). Danger arises when query strings are built with `fmt.Sprintf`, `strings.Builder`, or string concatenation before being passed to `db.Query`/`db.Exec`/`db.Raw` (GORM).

Search patterns:
- `fmt\.Sprintf.*(?:SELECT|INSERT|UPDATE|DELETE)`
- `\+.*(?:WHERE|FROM|INTO)` near database calls
- `\.Raw\(` in GORM-based repos

## Path traversal

`filepath.Join` does **not** sanitize `..` components if the user-supplied segment is absolute. Use `filepath.Clean` and then verify the cleaned path starts with the expected root.

Dangerous patterns:
- `filepath.Join(baseDir, userInput)` without a prefix check
- `os.Open(userInput)` or `ioutil.ReadFile(userInput)` where `userInput` is from a request

## Server-Side Request Forgery (SSRF)

`http.Get`, `http.Post`, and `http.NewRequest` with a URL derived from user input are SSRF sinks. Look for handler functions that accept a URL parameter and make outbound requests without validating the scheme and host.

Search: `http\.Get\(|http\.NewRequest\(` in handler files, then trace the URL argument back to its source.

## Command injection

`exec.Command` is safe when the command name and each argument are separate strings. It is dangerous when the command string is built dynamically with user input and passed to a shell (e.g., `exec.Command("sh", "-c", userInput)`).

## Insecure randomness

`math/rand` is a pseudo-random number generator seeded deterministically. It must never be used for security-sensitive values (session tokens, CSRF tokens, password reset codes, nonces). Only `crypto/rand` is suitable for cryptographic randomness.

Search: `math/rand` imports in authentication, session, or token-generation files.

## Timing attacks

String comparison with `==` is not timing-safe. Use `subtle.ConstantTimeCompare` (from `crypto/subtle`) for comparing MAC values, tokens, or passwords.

Search: `== ` or `!=` near HMAC, token, or password comparisons.

## Deserialization

`encoding/gob` and `encoding/xml` can be unsafe when deserializing attacker-controlled data into interface types. `encoding/json` is generally safe but watch for unmarshaling into `interface{}` followed by type assertions that skip error checking.

## Error handling

Go's explicit error returns mean security-relevant errors are sometimes silently discarded. Search for `_, err :=` or `_ =` patterns near authentication, authorization, or cryptographic operations.
