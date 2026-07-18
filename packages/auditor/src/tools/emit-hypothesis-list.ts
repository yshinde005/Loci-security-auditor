import type { ToolDefinition } from '@loci/engine';

export const EMIT_HYPOTHESIS_LIST_TOOL: ToolDefinition = {
  name: 'emit_hypothesis_list',
  description:
    'Emit your final hypothesis list and end the recon phase. ' +
    'After calling this tool, you will not be able to do more recon. ' +
    'Include every plausible bug you have evidence for, even ' +
    'low-confidence ones. Empty lists are valid but should be rare.',
  input_schema: {
    type: 'object',
    required: ['hypotheses', 'reconSummary', 'unexplored'],
    properties: {
      hypotheses: {
        type: 'array',
        items: {
          type: 'object',
          required: [
            'subsystem',
            'vulnClass',
            'location',
            'whySuspicious',
            'evidencePointers',
            'confidence',
            'estimatedSeverity',
          ],
          properties: {
            subsystem: { type: 'string' },
            vulnClass: {
              type: 'string',
              description:
                'Natural-language vulnerability class. Free-form; ' +
                'use whatever phrasing best describes the bug.',
            },
            location: {
              type: 'object',
              required: ['file'],
              properties: {
                file: {
                  type: 'string',
                  description:
                    'Path to the source file, relative to the audit scope\'s allowed root. ' +
                    'Include subdirectories (e.g., "router-utils/resolve-routes.ts" when ' +
                    'allowed root is "packages/next/src/server/lib"). ' +
                    'Do NOT include the allowed-root prefix. ' +
                    'Do NOT strip subdirectories. ' +
                    'See system prompt for required format and examples.',
                },
                symbol: {
                  type: 'string',
                  description:
                    'A specific identifier: function name (e.g., "extractBody"), ' +
                    'method in ClassName.methodName form (e.g., "FileSystemCache.set"), ' +
                    'or class name for constructor calls (e.g., "Request"). ' +
                    'NOT a description, file path, list, or class name without a method. ' +
                    'See system prompt for required format and examples.',
                },
                lineHint: { type: 'integer' },
              },
            },
            whySuspicious: { type: 'string' },
            evidencePointers: {
              type: 'array',
              items: {
                type: 'object',
                required: ['reconTurn', 'description'],
                properties: {
                  reconTurn: { type: 'integer', minimum: 1 },
                  description: { type: 'string' },
                },
              },
              minItems: 1,
            },
            confidence: { enum: ['low', 'medium', 'high'] },
            estimatedSeverity: {
              enum: ['info', 'low', 'medium', 'high', 'critical'],
            },
          },
        },
      },
      reconSummary: { type: 'string' },
      unexplored: {
        type: 'array',
        items: {
          type: 'object',
          required: ['subsystem', 'whySkipped'],
          properties: {
            subsystem: { type: 'string' },
            whySkipped: { type: 'string' },
          },
        },
      },
    },
  },
};

// ---------------------------------------------------------------------------
// Input types — used by the router handler
// ---------------------------------------------------------------------------

/** Evidence pointer as supplied by the model (no validation fields). */
export interface EvidencePointerInput {
  reconTurn: number;
  description: string;
}

/**
 * Evidence pointer after handler validation.
 * `valid: false` with a `validationNote` means the cited turn number did not
 * correspond to a real recon turn; the hypothesis is preserved regardless.
 */
export interface EvidencePointer extends EvidencePointerInput {
  valid: boolean;
  validationNote?: string;
}

export interface HypothesisInput {
  subsystem: string;
  vulnClass: string;
  location: { file: string; symbol?: string; lineHint?: number };
  whySuspicious: string;
  evidencePointers: EvidencePointerInput[];
  confidence: 'low' | 'medium' | 'high';
  estimatedSeverity: 'info' | 'low' | 'medium' | 'high' | 'critical';
}

export interface EmitHypothesisListInput {
  hypotheses: HypothesisInput[];
  reconSummary: string;
  unexplored: Array<{ subsystem: string; whySkipped: string }>;
}
