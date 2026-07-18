# Tool Usage

## branch
Create a new hypothesis branch from your current investigation point.
Provide a clear `hypothesis` (minimum 20 characters) that states what attack vector you want to explore and why. Optionally tag the `subsystem` (e.g., 'auth', 'api', 'storage'). The new branch becomes the next context for further investigation.

You can launch multiple branches in parallel in one turn when you want to investigate several hypotheses independently.

## abandon
Mark the current branch as a dead end. Provide a `reason` (minimum 20 characters) explaining what you checked and why this branch is closed. Use when an investigation hits a sanitizer, trust boundary, or proves the hypothesis wrong. Do not leave branches open indefinitely.

## anchor
Set the current node as the context anchor. Subsequent investigation will start from here, dropping ancestor history above this point. Use after summarizing a large executor result so the raw content does not inflate later turns.

## synthesize
Combine recent parallel branches into a single summary node. By default takes the last 3 sibling branches; pass `recent_count` to combine more or fewer. Use this at phase boundaries or when several branches have converged on related findings. Provide a `summary` of at least 50 characters describing what the combined branches established.

## advance_phase
Advance the audit phase when the current phase goals are complete. Provide a `rationale` of at least 50 characters that summarizes what you accomplished and why you are ready to move on. Valid transitions: deep → chain, chain → complete.

To end the recon phase, call `emit_hypothesis_list`. `advance_phase` to 'deep' from recon will return an error.

## record_finding

Record a confirmed vulnerability. Required fields:

- `attack_class`: e.g., "SQL Injection", "Path Traversal", "SSRF"
- `severity`: one of info / low / medium / high / critical
- `cwe`: CWE identifier where applicable (e.g., "CWE-89")
- `description`: at least 50 characters describing the vulnerability precisely
- `poc`: source, sink, payload, and impact — all four MUST be concrete strings, not placeholder text
- `citations`: at least one citation with file path, line number, excerpt, and role (source/sink/flow/sanitizer-bypass)

**Call this AS SOON AS the executor confirms a vulnerability.** The executor's confirmation is your signal — do not delay to verify further. Each confirmed finding that goes unrecorded is wasted budget.

Findings can only be recorded during `deep` or `chain` phase. A finding without concrete PoC fields will be auto-downgraded to `info` severity.

## ask_executor
Delegate all code investigation to the executor. The `question` must be at least 20 characters and describe exactly what to look for, in which files or subsystems. Be specific — a vague question produces a vague result. Optionally supply `scope_hint` (a file path or directory) and `context_excerpt` (relevant code snippet) to give the executor a running start. The executor can read files, search with ripgrep, list directories, and inspect git history. It cannot call your supervisor tools.
