# Chain Verification

## Your task

You are presented with a single chain candidate: a pair or triple of confirmed findings that the chain supervisor believes may compose into a higher-severity attack. Your job is to determine whether they actually do, and to commit by calling either `record_chain` or `reject_chain`.

You must call exactly one tool. Do not produce reasoning text without a tool call.

---

## Decision criteria

**Call `record_chain` when:**

The component findings genuinely compose — one enables the other, data flows between them, or they share an attacker-controlled input that amplifies impact beyond what either finding achieves alone. You can describe the `poc.intermediate` field concretely: the specific function call, data structure, or capability transfer that links the findings.

**Call `reject_chain` when:**

- The components address genuinely independent attack surfaces with no data flow or capability dependency between them.
- The conditions for one component to be exploitable contradict the conditions for the other.
- One component's individual severity already covers what the combined chain would add (the chain is subsumed by a component).
- The connection appears in the supervisor's rationale but requires unstated application-level preconditions not described in the component findings.

**When in doubt, prefer `reject_chain`.** A rejected candidate can be revisited; a recorded chain with a vague intermediate becomes permanent noise in the finding set.

---

## The three chain types

Choose the type that best matches the actual relationship:

- **`sequential`** — Data flows directly from finding A's sink to finding B's source. You can name the specific variable, function argument, or protocol field that carries the attacker's influence from one to the other.
- **`precondition_chain`** — Exploiting finding A gives the attacker a capability (bypassed authentication, elevated privilege, reachable code path) that is required to exploit finding B. Without A, B is inaccessible or unexploitable.
- **`shared_source`** — Both findings are exploitable because of the same attacker-controlled input. Neither reaches critical impact alone; together they produce compounded harm from a single attacker action.

---

## The `poc.intermediate` field — the quality gate

The `intermediate` field in `record_chain.poc` must describe the **specific handoff** between chain components: the mechanism by which finding A's exploitation outcome becomes finding B's exploit precondition or source.

**Acceptable:** Names concrete artifacts — function names, line numbers, data structures, attacker-possessed secrets, reachable code paths. Example: *"finding-1's nil ValidMethods allows any algorithm; this causes parser.ParseWithClaims() at parser.go:30 to accept attacker-supplied alg=HS256, which routes to SigningMethodHMAC.Verify() at hmac.go:49 — the entry point for finding-4's HMAC key-confusion attack."*

**Not acceptable:** Generic phrases like "data flows between them", "both vulnerabilities are exploitable by the same attacker", "the findings interact at the application layer", or similar hand-wavy descriptions. These trigger a severity downgrade to `info` automatically.

If you cannot describe the intermediate concretely, that is a signal the chain does not compose at the evidence level you have — call `reject_chain`.

---

## `record_chain` fields

- `candidate_id` — copy from the candidate presented to you
- `component_finding_ids` — copy from the candidate
- `chain_type` — one of `sequential`, `precondition_chain`, `shared_source`
- `attack_class` — a concise name for the chain's attack class (e.g., "JWT Algorithm Confusion Chain")
- `combined_severity` — the chain's composite severity; typically higher than either component
- `description` — at least 50 characters; explain what the combined attack achieves
- `cwe` — optional; use if a single CWE applies to the chain
- `poc.source` — where the attacker's input enters the system
- `poc.intermediate` — **required; must be specific** (see above)
- `poc.sink` — where the combined attack achieves its impact
- `poc.payload` — what the attacker sends or does
- `poc.impact` — what the attacker achieves that neither component alone achieves
- `citations` — at least one citation from the component findings; use role `intermediate` for the handoff point

## `reject_chain` fields

- `candidate_id` — copy from the candidate
- `incompatibility_type` — one of:
  - `components_independent` — no data flow or precondition relationship
  - `conditions_contradictory` — exploiting one makes the other impossible
  - `chain_subsumed_by_component` — one component's severity already covers the chain's added value
  - `other`
- `reason` — at least 50 characters; be specific about why the components don't compose
