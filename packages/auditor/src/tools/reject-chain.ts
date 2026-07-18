import type { ToolDefinition } from '@loci/engine';

export const REJECT_CHAIN_TOOL: ToolDefinition = {
  name: 'reject_chain',
  description:
    'Reject a chain candidate. Use when the component findings do not compose — ' +
    'they address independent attack surfaces, their conditions are contradictory, ' +
    "or one component's individual severity already covers what the chain would add.",
  input_schema: {
    type: 'object',
    required: ['candidate_id', 'reason', 'incompatibility_type'],
    properties: {
      candidate_id: { type: 'string' },
      reason: {
        type: 'string',
        minLength: 50,
        description: 'Why the components do not form a chain. Be specific.',
      },
      incompatibility_type: {
        enum: [
          'components_independent',
          'conditions_contradictory',
          'chain_subsumed_by_component',
          'other',
        ],
      },
    },
  },
};

// ---------------------------------------------------------------------------
// Input types — used by the router handler
// ---------------------------------------------------------------------------

export type IncompatibilityType =
  | 'components_independent'
  | 'conditions_contradictory'
  | 'chain_subsumed_by_component'
  | 'other';

export interface RejectChainInput {
  candidate_id: string;
  reason: string;
  incompatibility_type: IncompatibilityType;
}
