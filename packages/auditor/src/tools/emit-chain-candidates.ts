import type { ToolDefinition } from '@loci/engine';

export const EMIT_CHAIN_CANDIDATES_TOOL: ToolDefinition = {
  name: 'emit_chain_candidates',
  description:
    'Emit your chain candidate list and end the chain supervisor session. ' +
    'A chain candidate is a pairing (or triple) of confirmed findings whose ' +
    'interaction may produce higher-severity impact than either finding alone. ' +
    'Include only plausible candidates — the chain verifier will evaluate each ' +
    'one and reject non-composing pairs, but unnecessary candidates waste budget.',
  input_schema: {
    type: 'object',
    required: ['candidates', 'analysis_summary'],
    properties: {
      candidates: {
        type: 'array',
        maxItems: 5,
        items: {
          type: 'object',
          required: [
            'candidate_id',
            'component_finding_ids',
            'rationale',
            'estimated_combined_severity',
          ],
          properties: {
            candidate_id: { type: 'string', pattern: '^cc_[0-9]{3}$' },
            component_finding_ids: {
              type: 'array',
              items: { type: 'string' },
              minItems: 2,
              maxItems: 3,
              description:
                'Finding IDs from the 7b run. Must reference confirmed findings ' +
                '(phase: verify). Rejection IDs are not valid here.',
            },
            rationale: {
              type: 'string',
              minLength: 50,
              description:
                'Why these components interact to form a chain. Be specific about the connection.',
            },
            estimated_combined_severity: {
              enum: ['info', 'low', 'medium', 'high', 'critical'],
            },
          },
        },
      },
      analysis_summary: {
        type: 'string',
        minLength: 50,
        description:
          'Brief summary of your chain analysis — what patterns you observed, ' +
          'what you considered and discarded.',
      },
    },
  },
};

// ---------------------------------------------------------------------------
// Input types — used by the router handler
// ---------------------------------------------------------------------------

export interface ChainCandidateInput {
  candidate_id: string;
  component_finding_ids: string[];
  rationale: string;
  estimated_combined_severity: 'info' | 'low' | 'medium' | 'high' | 'critical';
}

export interface EmitChainCandidatesInput {
  candidates: ChainCandidateInput[];
  analysis_summary: string;
}
