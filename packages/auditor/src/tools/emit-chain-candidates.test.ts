import { describe, it, expect } from 'vitest';
import { validateToolInput } from '../tool-router/validate.js';
import { EMIT_CHAIN_CANDIDATES_TOOL } from './emit-chain-candidates.js';
import type { EmitChainCandidatesInput, ChainCandidateInput } from './emit-chain-candidates.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const VALID_CANDIDATE: ChainCandidateInput = {
  candidate_id: 'cc_001',
  component_finding_ids: ['run-test-finding-1', 'run-test-finding-4'],
  rationale:
    'Finding-1 establishes nil ValidMethods as the precondition that enables ' +
    "finding-4's RS256→HS256 key-confusion exploit at the HMAC verification layer.",
  estimated_combined_severity: 'critical',
};

const VALID_INPUT: EmitChainCandidatesInput = {
  candidates: [VALID_CANDIDATE],
  analysis_summary:
    'Two findings from the algorithm confusion family compose into a ' +
    'precondition chain. No other plausible pairings exist given the finding set.',
};

const schema = EMIT_CHAIN_CANDIDATES_TOOL.input_schema;

// ---------------------------------------------------------------------------
// Schema validation
// ---------------------------------------------------------------------------

describe('emit_chain_candidates schema validation', () => {
  it('accepts a well-formed candidate list', () => {
    const result = validateToolInput('emit_chain_candidates', schema, VALID_INPUT);
    expect(result.ok).toBe(true);
  });

  it('accepts an empty candidates array', () => {
    const result = validateToolInput('emit_chain_candidates', schema, {
      ...VALID_INPUT,
      candidates: [],
    });
    expect(result.ok).toBe(true);
  });

  it('accepts a triple-component candidate (maxItems: 3)', () => {
    const result = validateToolInput('emit_chain_candidates', schema, {
      ...VALID_INPUT,
      candidates: [
        {
          ...VALID_CANDIDATE,
          component_finding_ids: ['finding-1', 'finding-3', 'finding-6'],
        },
      ],
    });
    expect(result.ok).toBe(true);
  });

  it('rejects more than 5 candidates (maxItems: 5)', () => {
    const candidates = Array.from({ length: 6 }, (_, i) => ({
      candidate_id: `cc_00${i + 1}`,
      component_finding_ids: ['finding-1', 'finding-2'],
      rationale: 'A'.repeat(50),
      estimated_combined_severity: 'high' as const,
    }));
    const result = validateToolInput('emit_chain_candidates', schema, {
      ...VALID_INPUT,
      candidates,
    });
    expect(result.ok).toBe(false);
  });

  it('rejects candidate with only 1 component_finding_id (minItems: 2)', () => {
    const result = validateToolInput('emit_chain_candidates', schema, {
      ...VALID_INPUT,
      candidates: [
        { ...VALID_CANDIDATE, component_finding_ids: ['finding-1'] },
      ],
    });
    expect(result.ok).toBe(false);
  });

  it('rejects candidate with 4 component_finding_ids (maxItems: 3)', () => {
    const result = validateToolInput('emit_chain_candidates', schema, {
      ...VALID_INPUT,
      candidates: [
        {
          ...VALID_CANDIDATE,
          component_finding_ids: ['f-1', 'f-2', 'f-3', 'f-4'],
        },
      ],
    });
    expect(result.ok).toBe(false);
  });

  it('rejects candidate_id not matching ^cc_[0-9]{3}$', () => {
    const badIds = ['cc_01', 'cc_0001', 'CC_001', 'cc001', 'cc_00a'];
    for (const bad of badIds) {
      const result = validateToolInput('emit_chain_candidates', schema, {
        ...VALID_INPUT,
        candidates: [{ ...VALID_CANDIDATE, candidate_id: bad }],
      });
      expect(result.ok).toBe(false);
    }
  });

  it('rejects rationale shorter than 50 characters (boundary: 49)', () => {
    const result = validateToolInput('emit_chain_candidates', schema, {
      ...VALID_INPUT,
      candidates: [
        { ...VALID_CANDIDATE, rationale: 'A'.repeat(49) },
      ],
    });
    expect(result.ok).toBe(false);
  });

  it('accepts rationale of exactly 50 characters', () => {
    const result = validateToolInput('emit_chain_candidates', schema, {
      ...VALID_INPUT,
      candidates: [
        { ...VALID_CANDIDATE, rationale: 'A'.repeat(50) },
      ],
    });
    expect(result.ok).toBe(true);
  });

  it('rejects invalid estimated_combined_severity enum value', () => {
    const result = validateToolInput('emit_chain_candidates', schema, {
      ...VALID_INPUT,
      candidates: [
        {
          ...VALID_CANDIDATE,
          estimated_combined_severity: 'extreme' as unknown as 'high',
        },
      ],
    });
    expect(result.ok).toBe(false);
  });

  it('rejects analysis_summary shorter than 50 characters', () => {
    const result = validateToolInput('emit_chain_candidates', schema, {
      ...VALID_INPUT,
      analysis_summary: 'A'.repeat(49),
    });
    expect(result.ok).toBe(false);
  });

  it('accepts analysis_summary of exactly 50 characters', () => {
    const result = validateToolInput('emit_chain_candidates', schema, {
      ...VALID_INPUT,
      analysis_summary: 'A'.repeat(50),
    });
    expect(result.ok).toBe(true);
  });

  it('rejects missing candidates field', () => {
    const { candidates: _c, ...rest } = VALID_INPUT;
    const result = validateToolInput('emit_chain_candidates', schema, rest);
    expect(result.ok).toBe(false);
  });

  it('rejects missing analysis_summary field', () => {
    const { analysis_summary: _a, ...rest } = VALID_INPUT;
    const result = validateToolInput('emit_chain_candidates', schema, rest);
    expect(result.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// TypeScript type tests
// ---------------------------------------------------------------------------

describe('EmitChainCandidatesInput types', () => {
  it('accepts all severity enum values', () => {
    const severities: ChainCandidateInput['estimated_combined_severity'][] = [
      'info',
      'low',
      'medium',
      'high',
      'critical',
    ];
    for (const sev of severities) {
      const candidate: ChainCandidateInput = { ...VALID_CANDIDATE, estimated_combined_severity: sev };
      expect(candidate.estimated_combined_severity).toBe(sev);
    }
  });

  it('is constructible with two component ids', () => {
    const input: EmitChainCandidatesInput = VALID_INPUT;
    expect(input.candidates[0]?.component_finding_ids).toHaveLength(2);
  });
});
