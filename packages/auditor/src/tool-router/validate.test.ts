import { describe, it, expect, beforeEach } from 'vitest';
import { validateToolInput, _validatorCache } from './validate.js';
import type { InputSchema } from './validate.js';

const schema: InputSchema = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    count: { type: 'integer', minimum: 1 },
    mode: { type: 'string', enum: ['alpha', 'beta'] },
    label: { type: 'string', minLength: 5 },
  },
  required: ['name'],
};

describe('validateToolInput', () => {
  // Each test uses a unique toolName so cache entries don't collide.
  // Cache is module-level and persists across tests; clearing it in beforeEach
  // gives clean state for the caching test.
  beforeEach(() => {
    _validatorCache.clear();
  });

  it('valid input passes and value is returned', () => {
    const result = validateToolInput<{ name: string }>('vt-valid', schema, { name: 'hello' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({ name: 'hello' });
    }
  });

  it('missing required field fails with a clear error message', () => {
    const result = validateToolInput('vt-missing', schema, {});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toMatch(/required/i);
      expect(result.errors[0]).toMatch(/name/i);
    }
  });

  it('wrong type fails with a clear type error', () => {
    const result = validateToolInput('vt-type', schema, { name: 42 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toMatch(/string/i);
    }
  });

  it('minLength constraint violation fails', () => {
    const result = validateToolInput('vt-minlength', schema, { name: 'ok', label: 'hi' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toHaveLength(1);
      // ajv formats this as "must NOT have fewer than N characters" or similar
      expect(result.errors[0]).toMatch(/fewer|length|minLength/i);
    }
  });

  it('enum violation fails with an error referencing allowed values', () => {
    const result = validateToolInput('vt-enum', schema, { name: 'ok', mode: 'gamma' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toMatch(/equal to one of|enum/i);
    }
  });

  it('multiple violations are all reported when allErrors is set', () => {
    // name wrong type + label too short → 2 errors
    const result = validateToolInput('vt-multi', schema, { name: 99, label: 'hi' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.length).toBeGreaterThanOrEqual(2);
    }
  });

  it('compiled validator is cached: same toolName does not re-compile', () => {
    // First call populates cache
    validateToolInput('vt-cached', schema, { name: 'a' });
    expect(_validatorCache.has('vt-cached')).toBe(true);
    const cachedValidator = _validatorCache.get('vt-cached');

    // Second call with same toolName should reuse the cached entry
    validateToolInput('vt-cached', schema, { name: 'b' });
    expect(_validatorCache.size).toBe(1);
    expect(_validatorCache.get('vt-cached')).toBe(cachedValidator);
  });

  it('different toolNames each get their own cache entry', () => {
    validateToolInput('vt-tool-a', schema, { name: 'x' });
    validateToolInput('vt-tool-b', schema, { name: 'y' });
    expect(_validatorCache.size).toBe(2);
    expect(_validatorCache.has('vt-tool-a')).toBe(true);
    expect(_validatorCache.has('vt-tool-b')).toBe(true);
  });
});
