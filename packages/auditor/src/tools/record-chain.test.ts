import { describe, it, expect } from 'vitest';
import { validateToolInput } from '../tool-router/validate.js';
import { RECORD_CHAIN_TOOL } from './record-chain.js';
import type {
  RecordChainInput,
  ChainType,
  ChainPocInput,
  ChainCitationInput,
} from './record-chain.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const VALID_POC: ChainPocInput = {
  source: 'Attacker-crafted JWT header with alg=HS256',
  intermediate:
    'parser.ParseWithClaims() at parser.go:30 does not enforce algorithm ' +
    'whitelist (ValidMethods is nil), accepting the attacker-supplied HS256. ' +
    'SigningMethodHMAC.Verify() at hmac.go:49 then receives the RSA public key ' +
    'bytes as the HMAC secret.',
  sink: 'SigningMethodHMAC.Verify() accepts the forged HS256 signature',
  payload: 'JWT signed with HMAC-SHA256 using the server RSA public key bytes',
  impact: 'Complete JWT forgery — attacker impersonates any user without the private key',
};

const VALID_CITATION: ChainCitationInput = {
  file: 'parser.go',
  line: 30,
  excerpt: 'vErr.Inner = ErrSignatureInvalid',
  role: 'intermediate',
};

const VALID_INPUT: RecordChainInput = {
  candidate_id: 'cc_001',
  component_finding_ids: ['run-test-finding-1', 'run-test-finding-4'],
  chain_type: 'precondition_chain',
  attack_class: 'JWT Algorithm Confusion',
  combined_severity: 'critical',
  description:
    'When ValidMethods is not set (finding-1), the JWT parser accepts any ' +
    'attacker-supplied algorithm. An attacker exploits this by forging a token ' +
    'with alg=HS256 signed with the RSA public key bytes (finding-4). ' +
    'Combined impact: full JWT forgery without the private key.',
  cwe: 'CWE-347',
  poc: VALID_POC,
  citations: [VALID_CITATION],
};

const schema = RECORD_CHAIN_TOOL.input_schema;

// ---------------------------------------------------------------------------
// Schema validation
// ---------------------------------------------------------------------------

describe('record_chain schema validation', () => {
  it('accepts a well-formed chain input', () => {
    const result = validateToolInput('record_chain', schema, VALID_INPUT);
    expect(result.ok).toBe(true);
  });

  it('accepts input without optional cwe field', () => {
    const { cwe: _c, ...rest } = VALID_INPUT;
    const result = validateToolInput('record_chain', schema, rest);
    expect(result.ok).toBe(true);
  });

  it('accepts a triple-component chain', () => {
    const result = validateToolInput('record_chain', schema, {
      ...VALID_INPUT,
      component_finding_ids: ['finding-1', 'finding-3', 'finding-6'],
    });
    expect(result.ok).toBe(true);
  });

  it('rejects component_finding_ids with only one item (minItems: 2)', () => {
    const result = validateToolInput('record_chain', schema, {
      ...VALID_INPUT,
      component_finding_ids: ['finding-1'],
    });
    expect(result.ok).toBe(false);
  });

  it('rejects component_finding_ids with four items (maxItems: 3)', () => {
    const result = validateToolInput('record_chain', schema, {
      ...VALID_INPUT,
      component_finding_ids: ['f-1', 'f-2', 'f-3', 'f-4'],
    });
    expect(result.ok).toBe(false);
  });

  it('rejects invalid chain_type enum value', () => {
    const result = validateToolInput('record_chain', schema, {
      ...VALID_INPUT,
      chain_type: 'parallel' as unknown as ChainType,
    });
    expect(result.ok).toBe(false);
  });

  it('accepts all three valid chain_type values', () => {
    const types: ChainType[] = ['sequential', 'precondition_chain', 'shared_source'];
    for (const t of types) {
      const result = validateToolInput('record_chain', schema, { ...VALID_INPUT, chain_type: t });
      expect(result.ok).toBe(true);
    }
  });

  it('rejects description shorter than 50 characters', () => {
    const result = validateToolInput('record_chain', schema, {
      ...VALID_INPUT,
      description: 'A'.repeat(49),
    });
    expect(result.ok).toBe(false);
  });

  it('rejects attack_class shorter than 3 characters', () => {
    const result = validateToolInput('record_chain', schema, {
      ...VALID_INPUT,
      attack_class: 'XS',
    });
    expect(result.ok).toBe(false);
  });

  it('rejects invalid combined_severity enum value', () => {
    const result = validateToolInput('record_chain', schema, {
      ...VALID_INPUT,
      combined_severity: 'extreme' as unknown as 'critical',
    });
    expect(result.ok).toBe(false);
  });

  it('rejects cwe that does not match ^CWE-[0-9]+$', () => {
    for (const bad of ['CWE-', 'cwe-347', 'CWE347', 'CWE-347a']) {
      const result = validateToolInput('record_chain', schema, { ...VALID_INPUT, cwe: bad });
      expect(result.ok).toBe(false);
    }
  });

  it('accepts valid cwe patterns', () => {
    for (const good of ['CWE-347', 'CWE-1', 'CWE-9999']) {
      const result = validateToolInput('record_chain', schema, { ...VALID_INPUT, cwe: good });
      expect(result.ok).toBe(true);
    }
  });

  it('rejects empty poc.intermediate (minLength: 1)', () => {
    const result = validateToolInput('record_chain', schema, {
      ...VALID_INPUT,
      poc: { ...VALID_POC, intermediate: '' },
    });
    expect(result.ok).toBe(false);
  });

  it('rejects empty poc.source', () => {
    const result = validateToolInput('record_chain', schema, {
      ...VALID_INPUT,
      poc: { ...VALID_POC, source: '' },
    });
    expect(result.ok).toBe(false);
  });

  it('rejects missing poc.intermediate', () => {
    const { intermediate: _i, ...pocWithout } = VALID_POC;
    const result = validateToolInput('record_chain', schema, {
      ...VALID_INPUT,
      poc: pocWithout,
    });
    expect(result.ok).toBe(false);
  });

  it('rejects citations with line: 0 (minimum: 1)', () => {
    const result = validateToolInput('record_chain', schema, {
      ...VALID_INPUT,
      citations: [{ ...VALID_CITATION, line: 0 }],
    });
    expect(result.ok).toBe(false);
  });

  it('rejects empty citations array (minItems: 1)', () => {
    const result = validateToolInput('record_chain', schema, {
      ...VALID_INPUT,
      citations: [],
    });
    expect(result.ok).toBe(false);
  });

  it('accepts all valid citation role values', () => {
    const roles: ChainCitationInput['role'][] = [
      'source',
      'intermediate',
      'sink',
      'flow',
      'sanitizer-bypass',
    ];
    for (const role of roles) {
      const result = validateToolInput('record_chain', schema, {
        ...VALID_INPUT,
        citations: [{ ...VALID_CITATION, role }],
      });
      expect(result.ok).toBe(true);
    }
  });

  it('rejects invalid citation role enum value', () => {
    const result = validateToolInput('record_chain', schema, {
      ...VALID_INPUT,
      citations: [{ ...VALID_CITATION, role: 'precondition' as unknown as 'flow' }],
    });
    expect(result.ok).toBe(false);
  });

  it('rejects missing required top-level fields', () => {
    const requiredFields = [
      'candidate_id',
      'component_finding_ids',
      'chain_type',
      'attack_class',
      'combined_severity',
      'description',
      'poc',
      'citations',
    ] as const;

    for (const field of requiredFields) {
      const { [field]: _removed, ...rest } = VALID_INPUT as unknown as Record<string, unknown>;
      const result = validateToolInput('record_chain', schema, rest);
      expect(result.ok).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// TypeScript type tests
// ---------------------------------------------------------------------------

describe('RecordChainInput types', () => {
  it('cwe field is optional', () => {
    const input: RecordChainInput = {
      candidate_id: 'cc_001',
      component_finding_ids: ['f-1', 'f-2'],
      chain_type: 'sequential',
      attack_class: 'JWT',
      combined_severity: 'high',
      description: 'A'.repeat(50),
      poc: VALID_POC,
      citations: [VALID_CITATION],
      // no cwe — should compile fine
    };
    expect(input.cwe).toBeUndefined();
  });
});
