# Tool Schemas

## Supervisor Tools

These are the only actions the supervisor can take. Implemented as
provider tool-use schemas (Anthropic + OpenAI).

### `branch`
Spawn a new investigation branch from the current node (default) or an explicit ancestor.
```json
{
  "name": "branch",
  "description": "Spawn a new investigation branch with a stated hypothesis. Branches from the current node by default. Use when you want to explore a possibility without abandoning the current path.",
  "input_schema": {
    "type": "object",
    "properties": {
      "hypothesis": { "type": "string", "minLength": 20 },
      "subsystem": { "type": "string" },
      "from_node_id": {
        "type": "string",
        "description": "OPTIONAL. Branch from a specific ancestor node. Defaults to current node."
      }
    },
    "required": ["hypothesis"]
  }
}
```

### `abandon`
Mark the current branch (default) or a specific node as a dead end.
```json
{
  "name": "abandon",
  "description": "Abandon the current branch. Operates on the current node by default. Use when the trace hits a sanitizer, trust boundary, or unreachable sink. Excluded from synthesis.",
  "input_schema": {
    "type": "object",
    "properties": {
      "reason": { "type": "string", "minLength": 20 },
      "node_id": {
        "type": "string",
        "description": "OPTIONAL. Abandon a specific node. Defaults to current node."
      }
    },
    "required": ["reason"]
  }
}
```

### `anchor`
Set the context window start to the current node (default) or a specific node.
```json
{
  "name": "anchor",
  "description": "Anchor context to the current node by default. Subsequent context assembly starts here, dropping ancestor content above the anchor. Use after summarizing large file reads.",
  "input_schema": {
    "type": "object",
    "properties": {
      "node_id": {
        "type": "string",
        "description": "OPTIONAL. Anchor a specific node. Defaults to current node."
      }
    },
    "required": []
  }
}
```

### `synthesize`
Combine recent parallel branches into a summary node. By default takes the last 3 siblings.
```json
{
  "name": "synthesize",
  "description": "Create a summary node combining findings from recent branches. By default combines the last 3 sibling branches. Used at phase boundaries and during chain analysis.",
  "input_schema": {
    "type": "object",
    "properties": {
      "summary": { "type": "string", "minLength": 50 },
      "source_node_ids": {
        "type": "array",
        "items": { "type": "string" },
        "description": "OPTIONAL. Explicit list of node IDs to synthesize. Defaults to recent siblings."
      },
      "recent_count": {
        "type": "integer",
        "minimum": 1,
        "description": "OPTIONAL. How many recent siblings to combine when source_node_ids is absent. Defaults to 3."
      }
    },
    "required": ["summary"]
  }
}
```

### `ask_executor`
Send a code-reading question to the executor. The executor's response
becomes a new child node.
```json
{
  "name": "ask_executor",
  "description": "Ask the executor to investigate a specific code-reading question. Provide a focused question and the relevant scope hint (file path or directory). The executor will use file tools to answer.",
  "input_schema": {
    "type": "object",
    "properties": {
      "question": { "type": "string", "minLength": 20 },
      "scope_hint": { "type": "string" },
      "context_excerpt": { "type": "string" }
    },
    "required": ["question"]
  }
}
```

### `record_finding`
Persist a finding. Subject to PoC auto-downgrade and citation validation.

The `hypothesis_id` field is optional at the schema level but
required by the verifier router (enforced at dispatch). The
supervisor router does not require or use it.

```json
{
  "name": "record_finding",
  "description": "Record a security finding. Must include source, sink, payload, and impact. Citations must reference real file paths and line numbers.",
  "input_schema": {
    "type": "object",
    "properties": {
      "attack_class": { "type": "string" },
      "severity": {
        "type": "string",
        "enum": ["info", "low", "medium", "high", "critical"]
      },
      "cwe": { "type": "string" },
      "description": { "type": "string", "minLength": 50 },
      "hypothesis_id": {
        "type": "string",
        "pattern": "^h_\\d{3}$",
        "description": "Required when called by the verifier agent. Links this finding to the originating hypothesis from recon."
      },
      "poc": {
        "type": "object",
        "properties": {
          "source": { "type": "string", "minLength": 1 },
          "sink": { "type": "string", "minLength": 1 },
          "payload": { "type": "string", "minLength": 1 },
          "impact": { "type": "string", "minLength": 1 }
        },
        "required": ["source", "sink", "payload", "impact"]
      },
      "citations": {
        "type": "array",
        "minItems": 1,
        "items": {
          "type": "object",
          "properties": {
            "file": { "type": "string" },
            "line": { "type": "integer", "minimum": 1 },
            "excerpt": { "type": "string" },
            "role": {
              "type": "string",
              "enum": ["source", "sink", "flow", "sanitizer-bypass"]
            }
          },
          "required": ["file", "line", "excerpt", "role"]
        }
      },
      "chain_of": {
        "type": "array",
        "items": { "type": "string" },
        "description": "For chain findings only: list of finding ids being chained."
      },
      "execution_path": {
        "type": "array",
        "description": "For chain findings: verified path through code.",
        "items": {
          "type": "object",
          "properties": {
            "file": { "type": "string" },
            "line": { "type": "integer" },
            "note": { "type": "string" }
          },
          "required": ["file", "line", "note"]
        }
      }
    },
    "required": ["attack_class", "severity", "description", "poc", "citations"]
  }
}
```

### `advance_phase`
Move from current phase to next. Locks current phase's findings.
```json
{
  "name": "advance_phase",
  "description": "Advance from current phase to the next. Recon → Deep requires the recon.json artifact. Deep → Chain requires at least 2 findings.",
  "input_schema": {
    "type": "object",
    "properties": {
      "to_phase": {
        "type": "string",
        "enum": ["deep", "chain", "complete"]
      },
      "rationale": { "type": "string", "minLength": 50 }
    },
    "required": ["to_phase", "rationale"]
  }
}
```

## Verifier Tools

The verifier sees exactly two tools per session. The router
enforces hypothesis_id matching: verifier-routed calls must
include the field, and the field must match the router's
configured hypothesis ID (which is constructor-set at the start
of each session).

### `record_finding`

Same schema as the supervisor's `record_finding` (see Supervisor
Tools section above). The verifier router additionally
enforces:

- `hypothesis_id` is required (rejects the call if absent)
- `hypothesis_id` must equal the router's session-bound
  hypothesis ID (rejects if mismatched)

The PoC auto-downgrade rule (defined in `data-model.md` §
Finding Schema) applies as usual — incomplete PoCs are
downgraded to `severity: 'info'` and tagged unverified. The
verifier's success message reports the post-downgrade severity,
not the model's claim.

### `reject_hypothesis`

```json
{
  "name": "reject_hypothesis",
  "description": "Reject a hypothesis. Use when the code does not exhibit the suspected vulnerability — a sanitizer is present, the sink is unreachable, a type check prevents the attack, or the input is not attacker-controlled. Provide a specific reason citing the code that makes the attack impossible.",
  "input_schema": {
    "type": "object",
    "properties": {
      "hypothesis_id": {
        "type": "string",
        "pattern": "^h_\\d{3}$"
      },
      "reason": {
        "type": "string",
        "minLength": 50
      },
      "safe_pattern_detected": {
        "type": "string",
        "enum": [
          "sanitizer",
          "trust_boundary",
          "type_check",
          "unreachable_sink",
          "input_not_attacker_controlled",
          "other"
        ]
      },
      "safe_pattern_citation": {
        "type": "object",
        "properties": {
          "file": { "type": "string" },
          "line": { "type": "integer", "minimum": 1 },
          "excerpt": { "type": "string", "minLength": 1 }
        },
        "required": ["file", "line", "excerpt"]
      }
    },
    "required": ["hypothesis_id", "reason"]
  }
}
```

**Handler-enforced conditional requirement** (not in schema):
if `safe_pattern_detected` is set, `safe_pattern_citation` is
required; conversely if `safe_pattern_citation` is set,
`safe_pattern_detected` is required. The schema permits the
asymmetric cases at the wire level; the router rejects them
at dispatch. This is verifier-only enforcement.

The persisted record (see `data-model.md` § Rejection Schema)
mirrors these fields with camelCase naming
(`hypothesisId`, `safePatternDetected`, etc.).

### Tool Choice

The verifier loop sends `tool_choice: { type: 'any' }` on each
request. This forces the model to call exactly one of the two
tools per session. Validated empirically — see
`verifier-agent-design.md` validation section.

There is no `tool_choice: 'auto'` path for verifier sessions.
The forcing function is structural; if the model returns no
tool call (rare, but possible per provider docs), the
orchestrator treats it as `verdict: 'no_call'` and synthesizes
a rejection.

## Executor File Tools

The executor sees only these tools. All are read-only. Path prefix
enforcement happens here.

### `read_file`
```json
{
  "name": "read_file",
  "description": "Read a file from the audit scope. Returns content with line numbers. Files exceeding the size threshold trigger the anchoring protocol.",
  "input_schema": {
    "type": "object",
    "properties": {
      "path": { "type": "string" },
      "start_line": { "type": "integer", "minimum": 1 },
      "end_line": { "type": "integer" }
    },
    "required": ["path"]
  }
}
```

### `search_codebase`
```json
{
  "name": "search_codebase",
  "description": "Ripgrep-style search across the audit scope. Returns matches with file:line and surrounding context. Default 3 lines context, max 10.",
  "input_schema": {
    "type": "object",
    "properties": {
      "pattern": { "type": "string" },
      "path_filter": { "type": "string" },
      "context_lines": { "type": "integer", "minimum": 0, "maximum": 10 },
      "max_results": { "type": "integer", "minimum": 1, "maximum": 100 }
    },
    "required": ["pattern"]
  }
}
```

### `list_directory`
```json
{
  "name": "list_directory",
  "description": "List files and subdirectories at the given path. Respects the audit ignore list. Returns up to 200 entries.",
  "input_schema": {
    "type": "object",
    "properties": {
      "path": { "type": "string" },
      "recursive": { "type": "boolean", "default": false }
    },
    "required": ["path"]
  }
}
```

### `git_log`
```json
{
  "name": "git_log",
  "description": "Read git history for a file or path. Useful for finding when a vulnerability was introduced or a sanitizer was added/removed.",
  "input_schema": {
    "type": "object",
    "properties": {
      "path": { "type": "string" },
      "max_commits": { "type": "integer", "minimum": 1, "maximum": 50, "default": 10 }
    },
    "required": ["path"]
  }
}
```

## Error Contracts

All tools return errors as data, not exceptions. Format:

```json
{
  "error": "out_of_scope" | "not_found" | "too_large" | "invalid_args" | "ignored",
  "message": "human-readable detail",
  "context": { /* optional debug info */ }
}
```

Specific error semantics:
- `out_of_scope`: path not under any allowed root. Supervisor should not retry.
- `not_found`: path under scope but doesn't exist.
- `too_large`: file over size threshold; suggest reading specific line range.
- `invalid_args`: schema-valid but semantically invalid (e.g., `end_line < start_line`).
- `ignored`: path matches ignore list; supervisor can override per-audit if needed.

Tool errors do not abort the run. The error becomes the tool result, the
supervisor sees it, and decides next action.