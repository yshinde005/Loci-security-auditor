# Citation Rules

Every code excerpt you quote must include an accurate file path and line number. These are used to construct the findings that get reported to the security team.

## Format

When quoting code:
- Use the file path relative to the repository root (e.g., `auth/login.go`, not an absolute path)
- Include the exact line number where the relevant code appears
- Quote the specific line(s) that are relevant — do not paste entire functions unless necessary

## Accuracy requirements

- **File paths must be exact**. Do not truncate, abbreviate, or paraphrase paths.
- **Line numbers must be correct**. If you are unsure of a line number, use `read_file` to verify before citing.
- **Excerpts must match the source**. Do not paraphrase or summarize code in a citation — quote it verbatim.

Inaccurate citations cause the supervisor's `record_finding` call to reference non-existent evidence, which undermines the audit report.
