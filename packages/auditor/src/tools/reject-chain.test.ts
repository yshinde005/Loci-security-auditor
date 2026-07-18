import { describe, it, expect } from 'vitest';
import { validateToolInput } from '../tool-router/validate.js';
import { REJECT_CHAIN_TOOL } from './reject-chain.js';
import type { RejectChainInput, IncompatibilityType } from './reject-chain.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const VALID_INPUT: RejectChainInput = {
  candidate_id: 'cc_003',
  reason:
    'Finding-5 (none-algorithm acceptance) requires the application keyFunc to ' +
    'explicitly return UnsafeAllowNoneSignatureType, which is an application-level ' +
    'configuration not described in any confirmed finding. The components do not ' +
    'compose under the findings-as-given constraint.',
  incompatibility_type: 'components_independent',
};

const schema = REJECT_CHAIN_TOOL.input_schema;

// ---------------------------------------------------------------------------
// Schema validation
// ---------------------------------------------------------------------------

describe('reject_chain schema validation', () => {
  it('accepts a well-formed rejection', () => {
    const result = validateToolInput('reject_chain', schema, VALID_INPUT);
    expect(result.ok).toBe(true);
  });

  it('accepts all valid incompatibility_type enum values', () => {
    const types: IncompatibilityType[] = [
      'components_independent',
      'conditions_contradictory',
      'chain_subsumed_by_component',
      'other',
    ];
    for (const t of types) {
      const result = validateToolInput('reject_chain', schema, {
        ...VALID_INPUT,
        incompatibility_type: t,
      });
      expect(result.ok).toBe(true);
    }
  });

  it('rejects missing candidate_id', () => {
    const { candidate_id: _c, ...rest } = VALID_INPUT;
    const result = validateToolInput('reject_chain', schema, rest);
    expect(result.ok).toBe(false);
  });

  it('rejects missing reason', () => {
    const { reason: _r, ...rest } = VALID_INPUT;
    const result = validateToolInput('reject_chain', schema, rest);
    expect(result.ok).toBe(false);
  });

  it('rejects missing incompatibility_type', () => {
    const { incompatibility_type: _i, ...rest } = VALID_INPUT;
    const result = validateToolInput('reject_chain', schema, rest);
    expect(result.ok).toBe(false);
  });

  it('rejects reason shorter than 50 characters (boundary: 49)', () => {
    const result = validateToolInput('reject_chain', schema, {
      ...VALID_INPUT,
      reason: 'A'.repeat(49),
    });
    expect(result.ok).toBe(false);
  });

  it('accepts reason of exactly 50 characters', () => {
    const result = validateToolInput('reject_chain', schema, {
      ...VALID_INPUT,
      reason: 'A'.repeat(50),
    });
    expect(result.ok).toBe(true);
  });

  it('rejects invalid incompatibility_type enum value', () => {
    const result = validateToolInput('reject_chain', schema, {
      ...VALID_INPUT,
      incompatibility_type: 'not_a_chain' as unknown as IncompatibilityType,
    });
    expect(result.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// TypeScript type tests
// ---------------------------------------------------------------------------

describe('RejectChainInput types', () => {
  it('is constructible with all required fields', () => {
    const input: RejectChainInput = VALID_INPUT;
    expect(input.candidate_id).toBe('cc_003');
    expect(input.incompatibility_type).toBe('components_independent');
  });

  it('accepts all IncompatibilityType values as a union type', () => {
    const types: IncompatibilityType[] = [
      'components_independent',
      'conditions_contradictory',
      'chain_subsumed_by_component',
      'other',
    ];
    for (const t of types) {
      const input: RejectChainInput = { ...VALID_INPUT, incompatibility_type: t };
      expect(input.incompatibility_type).toBe(t);
    }
  });
});
