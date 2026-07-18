// TODO(step ~7): move to packages/auditor/src/tools.ts when auditor package exists.
import type { ToolDefinition } from './types.js';

// Standalone export — referenced by SUPERVISOR_TOOLS and the verifier router.
export const RECORD_FINDING_TOOL: ToolDefinition = {
  name: 'record_finding',
  description:
    'Record a security finding. Must include source, sink, payload, and impact. Citations must reference real file paths and line numbers.',
  input_schema: {
    type: 'object',
    properties: {
      attack_class: { type: 'string' },
      severity: {
        type: 'string',
        enum: ['info', 'low', 'medium', 'high', 'critical'],
      },
      cwe: { type: 'string' },
      description: { type: 'string', minLength: 50 },
      poc: {
        type: 'object',
        properties: {
          source: { type: 'string', minLength: 1 },
          sink: { type: 'string', minLength: 1 },
          payload: { type: 'string', minLength: 1 },
          impact: { type: 'string', minLength: 1 },
        },
        required: ['source', 'sink', 'payload', 'impact'],
      },
      citations: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          properties: {
            file: { type: 'string' },
            line: { type: 'integer', minimum: 1 },
            excerpt: { type: 'string' },
            role: {
              type: 'string',
              enum: ['source', 'sink', 'flow', 'sanitizer-bypass'],
            },
          },
          required: ['file', 'line', 'excerpt', 'role'],
        },
      },
      chain_of: {
        type: 'array',
        items: { type: 'string' },
        description: 'For chain findings only: list of finding ids being chained.',
      },
      execution_path: {
        type: 'array',
        description: 'For chain findings: verified path through code.',
        items: {
          type: 'object',
          properties: {
            file: { type: 'string' },
            line: { type: 'integer' },
            note: { type: 'string' },
          },
          required: ['file', 'line', 'note'],
        },
      },
      hypothesis_id: {
        type: 'string',
        // Pattern duplicated from packages/auditor/src/types/hypothesis-id.ts; engine cannot depend on auditor.
        pattern: '^h_\\d{3}$',
        description:
          'Required when called by the verifier agent. Links this finding to the originating hypothesis from recon.',
      },
      bypass_variant_type: {
        type: 'string',
        enum: ['bypass', 'rediscovery', 'unclear'],
        description:
          'Patch-diff mode only. Classify the finding relative to the patched vulnerability. ' +
          '"bypass" = exploits code paths the patch\'s guards do not cover. ' +
          '"rediscovery" = exploits the same code paths the patch already addressed. ' +
          '"unclear" = cannot confidently classify from the available evidence. ' +
          'Omit this field in standard (non-patch-diff) audit mode.',
      },
    },
    required: ['attack_class', 'severity', 'description', 'poc', 'citations'],
  },
};

export const SUPERVISOR_TOOLS: ToolDefinition[] = [
  {
    name: 'branch',
    description:
      'Spawn a new investigation branch with a stated hypothesis. Branches from the current node by default. Use when you want to explore a possibility without abandoning the current path.',
    input_schema: {
      type: 'object',
      properties: {
        hypothesis: { type: 'string', minLength: 20 },
        subsystem: { type: 'string' },
        from_node_id: {
          type: 'string',
          description: 'OPTIONAL. Branch from a specific ancestor node. Defaults to current node.',
        },
      },
      required: ['hypothesis'],
    },
  },
  {
    name: 'abandon',
    description:
      'Abandon the current branch. Operates on the current node by default. Use when the trace hits a sanitizer, trust boundary, or unreachable sink. Excluded from synthesis.',
    input_schema: {
      type: 'object',
      properties: {
        reason: { type: 'string', minLength: 20 },
        node_id: {
          type: 'string',
          description: 'OPTIONAL. Abandon a specific node. Defaults to current node.',
        },
      },
      required: ['reason'],
    },
  },
  {
    name: 'anchor',
    description:
      'Anchor context to the current node by default. Subsequent context assembly starts here, dropping ancestor content above the anchor. Use after summarizing large file reads.',
    input_schema: {
      type: 'object',
      properties: {
        node_id: {
          type: 'string',
          description: 'OPTIONAL. Anchor a specific node. Defaults to current node.',
        },
      },
      required: [],
    },
  },
  {
    name: 'synthesize',
    description:
      'Create a summary node combining findings from recent branches. By default combines the last 3 sibling branches. Used at phase boundaries and during chain analysis.',
    input_schema: {
      type: 'object',
      properties: {
        summary: { type: 'string', minLength: 50 },
        source_node_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'OPTIONAL. Explicit list of node IDs to synthesize. Defaults to recent siblings.',
        },
        recent_count: {
          type: 'integer',
          minimum: 1,
          description: 'OPTIONAL. How many recent siblings to combine when source_node_ids is absent. Defaults to 3.',
        },
      },
      required: ['summary'],
    },
  },
  {
    name: 'ask_executor',
    description:
      'Ask the executor to investigate a specific code-reading question. Provide a focused question and the relevant scope hint (file path or directory). The executor will use file tools to answer.',
    input_schema: {
      type: 'object',
      properties: {
        question: { type: 'string', minLength: 20 },
        scope_hint: { type: 'string' },
        context_excerpt: { type: 'string' },
      },
      required: ['question'],
    },
  },
  RECORD_FINDING_TOOL,
  {
    name: 'advance_phase',
    description:
      'Advance from current phase to the next. Recon → Deep requires the recon.json artifact. Deep → Chain requires at least 2 findings.',
    input_schema: {
      type: 'object',
      properties: {
        to_phase: {
          type: 'string',
          enum: ['deep', 'chain', 'complete'],
        },
        rationale: { type: 'string', minLength: 50 },
      },
      required: ['to_phase', 'rationale'],
    },
  },
];

// Standalone export — NOT part of SUPERVISOR_TOOLS. Used by the verifier router only.
export const REJECT_HYPOTHESIS_TOOL: ToolDefinition = {
  name: 'reject_hypothesis',
  description:
    'Reject a hypothesis. Use when the code does not exhibit the suspected vulnerability — ' +
    'a sanitizer is present, the sink is unreachable, a type check prevents the attack, or the ' +
    'input is not attacker-controlled. Provide a specific reason citing the code that makes the ' +
    'attack impossible.',
  input_schema: {
    type: 'object',
    properties: {
      hypothesis_id: {
        type: 'string',
        // Pattern duplicated from packages/auditor/src/types/hypothesis-id.ts; engine cannot depend on auditor.
        pattern: '^h_\\d{3}$',
      },
      reason: {
        type: 'string',
        minLength: 50,
      },
      safe_pattern_detected: {
        type: 'string',
        enum: [
          'sanitizer',
          'trust_boundary',
          'type_check',
          'unreachable_sink',
          'input_not_attacker_controlled',
          'other',
        ],
        description: 'Optional categorization of why the code is safe.',
      },
      safe_pattern_citation: {
        type: 'object',
        properties: {
          file: { type: 'string' },
          line: { type: 'integer', minimum: 1 },
          excerpt: { type: 'string', minLength: 1 },
        },
        required: ['file', 'line', 'excerpt'],
        description:
          'Cites the specific code making the attack impossible. Required when safe_pattern_detected is set (enforced by handler).',
      },
    },
    required: ['hypothesis_id', 'reason'],
  },
};

export const EXECUTOR_TOOLS: ToolDefinition[] = [
  {
    name: 'read_file',
    description:
      'Read a file from the audit scope. Returns content with line numbers. Files exceeding the size threshold trigger the anchoring protocol.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        start_line: { type: 'integer', minimum: 1 },
        end_line: { type: 'integer' },
      },
      required: ['path'],
    },
  },
  {
    name: 'search_codebase',
    description:
      'Ripgrep-style search across the audit scope. Returns matches with file:line and surrounding context. Default 3 lines context, max 10.',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        path_filter: { type: 'string' },
        context_lines: { type: 'integer', minimum: 0, maximum: 10 },
        max_results: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'list_directory',
    description:
      'List files and subdirectories at the given path. Respects the audit ignore list. Returns up to 200 entries.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        recursive: { type: 'boolean', default: false },
      },
      required: ['path'],
    },
  },
  {
    name: 'git_log',
    description:
      'Read git history for a file or path. Useful for finding when a vulnerability was introduced or a sanitizer was added/removed.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        max_commits: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
      },
      required: ['path'],
    },
  },
];
