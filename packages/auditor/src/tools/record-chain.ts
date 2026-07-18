import type { ToolDefinition } from '@loci/engine';

export const RECORD_CHAIN_TOOL: ToolDefinition = {
  name: 'record_chain',
  description:
    'Record a confirmed attack chain. Call this when you have verified that ' +
    'the component findings compose into a higher-severity chain — that data ' +
    'flows between them, that one enables the other, or that they share ' +
    'attacker-controlled input for compounded impact. ' +
    'The poc.intermediate field must describe the specific handoff between ' +
    'component findings concretely. Placeholder values ("TODO", "unknown") ' +
    'will trigger severity downgrade to info.',
  input_schema: {
    type: 'object',
    required: [
      'candidate_id',
      'component_finding_ids',
      'chain_type',
      'attack_class',
      'combined_severity',
      'description',
      'poc',
      'citations',
    ],
    properties: {
      candidate_id: { type: 'string' },
      component_finding_ids: {
        type: 'array',
        items: { type: 'string' },
        minItems: 2,
        maxItems: 3,
      },
      chain_type: { enum: ['sequential', 'precondition_chain', 'shared_source'] },
      attack_class: { type: 'string', minLength: 3 },
      combined_severity: { enum: ['info', 'low', 'medium', 'high', 'critical'] },
      description: { type: 'string', minLength: 50 },
      cwe: { type: 'string', pattern: '^CWE-[0-9]+$' },
      poc: {
        type: 'object',
        required: ['source', 'intermediate', 'sink', 'payload', 'impact'],
        properties: {
          source: { type: 'string', minLength: 1 },
          intermediate: {
            type: 'string',
            minLength: 1,
            description:
              'The handoff between chain components. Describes how the output of ' +
              'the first finding becomes the input of the second — the mechanism ' +
              'by which the chain composes. Must be specific; ' +
              '"data flows between them" is not sufficient.',
          },
          sink: { type: 'string', minLength: 1 },
          payload: { type: 'string', minLength: 1 },
          impact: { type: 'string', minLength: 1 },
        },
      },
      citations: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          required: ['file', 'line', 'excerpt', 'role'],
          properties: {
            file: { type: 'string' },
            line: { type: 'integer', minimum: 1 },
            excerpt: { type: 'string', minLength: 1 },
            role: {
              enum: ['source', 'intermediate', 'sink', 'flow', 'sanitizer-bypass'],
            },
          },
        },
      },
    },
  },
};

// ---------------------------------------------------------------------------
// Input types — used by the router handler
// ---------------------------------------------------------------------------

export type ChainType = 'sequential' | 'precondition_chain' | 'shared_source';

export interface ChainPocInput {
  source: string;
  intermediate: string;
  sink: string;
  payload: string;
  impact: string;
}

export interface ChainCitationInput {
  file: string;
  line: number;
  excerpt: string;
  role: 'source' | 'intermediate' | 'sink' | 'flow' | 'sanitizer-bypass';
}

export interface RecordChainInput {
  candidate_id: string;
  component_finding_ids: string[];
  chain_type: ChainType;
  attack_class: string;
  combined_severity: 'info' | 'low' | 'medium' | 'high' | 'critical';
  description: string;
  cwe?: string;
  poc: ChainPocInput;
  citations: ChainCitationInput[];
}
