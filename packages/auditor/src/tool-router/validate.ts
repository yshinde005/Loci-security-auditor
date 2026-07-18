import { Ajv } from 'ajv';
import type { ValidateFunction } from 'ajv';

/**
 * JSON Schema shape for a tool's input_schema.
 * Intentionally broad (index signature) so it can be passed to ajv.compile
 * without a cast. Matches the shape from @loci/engine's ToolDefinition.
 */
export type InputSchema = {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
  [key: string]: unknown;
};

export interface ValidationOk<T> {
  ok: true;
  value: T;
}

export interface ValidationFail {
  ok: false;
  errors: string[];
}

// allErrors: true collects all violations in one pass instead of stopping at the first.
const ajv = new Ajv({ allErrors: true });

// Compiled validators are cached by tool name. Compilation is the expensive step;
// validation itself is fast. Cache is module-level so it survives across calls.
const validatorCache = new Map<string, ValidateFunction>();

/** Exposed only for testing (verifying the cache is populated). Not part of the public API. */
export const _validatorCache = validatorCache;

/**
 * Validate `input` against the tool's JSON Schema.
 *
 * Returns a discriminated union so callers can handle failures as data rather
 * than catching exceptions. The `errors` array contains one human-readable
 * string per schema violation.
 */
export function validateToolInput<T>(
  toolName: string,
  schema: InputSchema,
  input: unknown,
): ValidationOk<T> | ValidationFail {
  // Retrieve or compile the validator. The result is stored in a const so
  // TypeScript can narrow the type below without narrowing through a let.
  const cached = validatorCache.get(toolName);
  const validate: ValidateFunction = cached !== undefined ? cached : (() => {
    // ajv.compile expects SchemaObject which has an index signature; our
    // InputSchema satisfies it structurally. The any cast is at the ajv
    // boundary where their schema type is deliberately broad.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const compiled = ajv.compile(schema as any);
    validatorCache.set(toolName, compiled);
    return compiled;
  })();

  if (validate(input)) {
    return { ok: true, value: input as T };
  }

  const errors = (validate.errors ?? []).map((e) =>
    ajv.errorsText([e], { dataVar: 'input' }),
  );
  return { ok: false, errors: errors.length > 0 ? errors : ['validation failed'] };
}
