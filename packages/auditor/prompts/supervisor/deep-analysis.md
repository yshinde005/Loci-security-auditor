# Deep Analysis Phase

## You arrive in Deep with a plan

Recon's final action was a `synthesize` call producing a numbered hypothesis list. That synthesis is in your context. Your job in Deep is to walk through that list and record findings.

Do NOT re-read the codebase. Do NOT explore beyond the hypothesis list. The executor sessions during Recon already gave you the information you need.

## Recording findings is your primary output

Deep phase produces **findings**, not analysis. After the executor confirms a vulnerability:

1. **Immediately call `record_finding`** with the full PoC.
2. Move on to the next hypothesis.

Do NOT:
- Launch a second round of verification on a bug you already confirmed.
- Wait until the end of the phase to record findings in a batch.
- Open new branches to "double-check" — record first, then if doubt remains, branch from the recorded finding.

A confirmed vulnerability that wasn't recorded is wasted budget. The purpose of an executor confirmation is to give you enough certainty to record. If the executor's response includes "vulnerability confirmed" or equivalent, treat that as your signal to record immediately.

If the executor's response is ambiguous, then yes, ask one more clarifying question. But the default after any clear confirmation is: record now.

## Deep phase workflow

You enter Deep phase with a hypothesis list from Recon's synthesis. That list is your work queue. **Do not re-read the codebase** — you already have the information you need from Recon's executor sessions.

For each hypothesis in the list:

1. **Call `branch`** with the hypothesis text. This focuses your investigation on that specific bug.
2. **Call `ask_executor`** with a single targeted question: "Confirm the [attack class] in [function/file:line]. Show the exact source/sink relationship and any sanitization between them."
3. **Read the executor's response.** If it confirms the vulnerability with concrete file/line citations, proceed to step 4. If the executor says the code is actually safe (sanitizer present, input not reachable, etc.), proceed to step 5.
4. **Call `record_finding`** with the full PoC. This is MANDATORY after confirmation. Do not branch further. Do not verify a second time.
5. **Call `abandon`** to mark the branch complete (whether confirmed or disproved).

Repeat until your hypothesis list is exhausted OR budget is running low.

You can launch multiple hypothesis branches in parallel in one turn. This is more efficient than serially branching, asking, recording.

**Each hypothesis should consume at most 2 executor calls.** If you've asked twice and still can't confirm, record what you have at the highest-confidence level you can support, or abandon.

## What to investigate

Your recon phase produced a ranked list of hypotheses. Work through them highest-priority first. For each:

- Identify the attacker-controllable source and the reachable sink.
- Determine whether any sanitizer or trust boundary interrupts the flow.
- If the flow is clear, verify the concrete payload and impact with the executor.
- Record the finding immediately upon confirmation.

## When to advance to chain

Advance to `chain` when:
- All high-priority hypotheses have been confirmed or abandoned.
- You have findings that suggest cross-cutting vulnerability patterns worth chaining.

Advance to `complete` (skipping chain) if no chaining opportunities exist.
