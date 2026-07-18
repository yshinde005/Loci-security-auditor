import { describe, it, expect } from 'vitest';
import { validateToolInput } from '../tool-router/validate.js';
import { REJECT_HYPOTHESIS_TOOL } from '@loci/engine';
import type { RejectHypothesisInput, SafePatternKind } from './reject-hypothesis.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const VALID_FULL: RejectHypothesisInput = {
  hypothesis_id: 'h_001',
  reason: 'The input passes through html.EscapeString before reaching the template renderer, neutralising any injected markup.',
  safe_pattern_detected: 'sanitizer',
  safe_pattern_citation: {
    file: 'pkg/render/render.go',
    line: 42,
    excerpt: 'html.EscapeString(userInput)',
  },
};

const VALID_MINIMAL: RejectHypothesisInput = {
  hypothesis_id: 'h_002',
  reason: 'The sink is behind an admin-only middleware that validates a signed session token before reaching this code path.',
};

const schema = REJECT_HYPOTHESIS_TOOL.input_schema;

// ---------------------------------------------------------------------------
// Part B — TypeScript type tests
// ---------------------------------------------------------------------------

describe('RejectHypothesisInput types', () => {
  it('is constructible with required fields only', () => {
    const input: RejectHypothesisInput = VALID_MINIMAL;
    expect(input.hypothesis_id).toBe('h_002');
    expect(input.safe_pattern_detected).toBeUndefined();
    expect(input.safe_pattern_citation).toBeUndefined();
  });

  it('accepts all SafePatternKind values', () => {
    const kinds: SafePatternKind[] = [
      'sanitizer',
      'trust_boundary',
      'type_check',
      'unreachable_sink',
      'input_not_attacker_controlled',
      'other',
    ];
    for (const k of kinds) {
      const input: RejectHypothesisInput = { ...VALID_MINIMAL, safe_pattern_detected: k };
      expect(input.safe_pattern_detected).toBe(k);
    }
  });

  it('optional fields are genuinely optional (no TS error without them)', () => {
    const input: RejectHypothesisInput = {
      hypothesis_id: 'h_003',
      reason: 'Enough characters to satisfy the fifty character minimum requirement.',
    };
    // If TypeScript compiles this, the fields are optional. Runtime check:
    expect('safe_pattern_detected' in input).toBe(false);
    expect('safe_pattern_citation' in input).toBe(false);
  });

  it('represents a full input with citation', () => {
    const input: RejectHypothesisInput = VALID_FULL;
    expect(input.safe_pattern_citation?.file).toBe('pkg/render/render.go');
    expect(input.safe_pattern_citation?.line).toBe(42);
    expect(input.safe_pattern_citation?.excerpt).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Part C — Schema validation via validateToolInput
// ---------------------------------------------------------------------------

describe('reject_hypothesis schema validation', () => {
  it('accepts a valid full input', () => {
    const result = validateToolInput('reject_hypothesis', schema, VALID_FULL);
    expect(result.ok).toBe(true);
  });

  it('accepts a valid minimal input (required fields only)', () => {
    const result = validateToolInput('reject_hypothesis', schema, VALID_MINIMAL);
    expect(result.ok).toBe(true);
  });

  it('rejects missing hypothesis_id', () => {
    const { hypothesis_id: _h, ...rest } = VALID_MINIMAL;
    const result = validateToolInput('reject_hypothesis', schema, rest);
    expect(result.ok).toBe(false);
    expect((result as { ok: false; errors: string[] }).errors.join(' ')).toContain('hypothesis_id');
  });

  it('rejects missing reason', () => {
    const { reason: _r, ...rest } = VALID_MINIMAL;
    const result = validateToolInput('reject_hypothesis', schema, rest);
    expect(result.ok).toBe(false);
    expect((result as { ok: false; errors: string[] }).errors.join(' ')).toContain('reason');
  });

  it('rejects reason shorter than 50 characters (boundary: 49 chars)', () => {
    const result = validateToolInput('reject_hypothesis', schema, {
      ...VALID_MINIMAL,
      reason: 'A'.repeat(49),
    });
    expect(result.ok).toBe(false);
    expect((result as { ok: false; errors: string[] }).errors.join(' ')).toContain('reason');
  });

  it('rejects hypothesis_id that does not match ^h_\\d{3}$', () => {
    for (const bad of ['h_1', 'h_0001', 'H_001', 'h001', 'x_001']) {
      const result = validateToolInput('reject_hypothesis', schema, {
        ...VALID_MINIMAL,
        hypothesis_id: bad,
      });
      expect(result.ok).toBe(false);
    }
  });

  it('rejects safe_pattern_detected value not in enum', () => {
    const result = validateToolInput('reject_hypothesis', schema, {
      ...VALID_MINIMAL,
      safe_pattern_detected: 'custom_check',
    });
    expect(result.ok).toBe(false);
  });

  it('rejects safe_pattern_citation with line: 0 (minimum is 1)', () => {
    const result = validateToolInput('reject_hypothesis', schema, {
      ...VALID_FULL,
      safe_pattern_citation: { ...VALID_FULL.safe_pattern_citation, line: 0 },
    });
    expect(result.ok).toBe(false);
    expect((result as { ok: false; errors: string[] }).errors.join(' ')).toContain('line');
  });

  it('passes when safe_pattern_detected is set without safe_pattern_citation (handler enforces correlation)', () => {
    const result = validateToolInput('reject_hypothesis', schema, {
      ...VALID_MINIMAL,
      safe_pattern_detected: 'sanitizer',
      // no safe_pattern_citation — schema allows it; handler rejects it
    });
    expect(result.ok).toBe(true);
  });
});
