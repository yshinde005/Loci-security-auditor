import { describe, it, expect } from 'vitest';
import { RECORD_FINDING_TOOL } from '@loci/engine';
import { validateToolInput } from '../tool-router/validate.js';
import type { InputSchema } from '../tool-router/validate.js';

const schema = RECORD_FINDING_TOOL.input_schema as InputSchema;

// Use unique tool names per test to avoid AJV's validator cache returning stale
// compiled validators across tests (each name gets its own cached validator).
const VALID_BASE = {
  hypothesis_id: 'h_001',
  attack_class: 'path-traversal',
  severity: 'high',
  description:
    'The route-rules handler does not apply the isPathInScope guard on alternate ' +
    'encoding variants, allowing open-redirect via encoded path separators.',
  poc: {
    source: 'event.url.pathname',
    sink: 'proxyRequest(targetPath)',
    payload: '/%2Fevil.com',
    impact: 'Open redirect to arbitrary external host via percent-encoded path separator.',
  },
  citations: [
    {
      file: 'src/runtime/internal/route-rules.ts',
      line: 44,
      excerpt: 'proxyRequest(targetPath)',
      role: 'sink',
    },
  ],
};

describe('RECORD_FINDING_TOOL — bypass_variant_type schema', () => {
  it('accepts "bypass" as bypass_variant_type', () => {
    const result = validateToolInput<unknown>('rf_bvt_bypass', schema, {
      ...VALID_BASE,
      bypass_variant_type: 'bypass',
    });
    expect(result.ok).toBe(true);
  });

  it('accepts "rediscovery" as bypass_variant_type', () => {
    const result = validateToolInput<unknown>('rf_bvt_rediscovery', schema, {
      ...VALID_BASE,
      bypass_variant_type: 'rediscovery',
    });
    expect(result.ok).toBe(true);
  });

  it('accepts "unclear" as bypass_variant_type', () => {
    const result = validateToolInput<unknown>('rf_bvt_unclear', schema, {
      ...VALID_BASE,
      bypass_variant_type: 'unclear',
    });
    expect(result.ok).toBe(true);
  });

  it('rejects "bypass_variant" — the rejected build-spec spelling is not valid', () => {
    const result = validateToolInput<unknown>('rf_bvt_invalid', schema, {
      ...VALID_BASE,
      bypass_variant_type: 'bypass_variant',
    });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.errors.some((e) => /bypass_variant_type/i.test(e))).toBe(true);
  });

  it('accepts record_finding without bypass_variant_type — field is optional (backward-compat)', () => {
    const result = validateToolInput<unknown>('rf_bvt_absent', schema, VALID_BASE);
    expect(result.ok).toBe(true);
  });
});
