import { describe, it, expect } from 'vitest';
import { SUPERVISOR_TOOLS, EXECUTOR_TOOLS } from './tools.js';

// ---------------------------------------------------------------------------
// 1. Tool set membership
// ---------------------------------------------------------------------------

describe('SUPERVISOR_TOOLS', () => {
  it('contains exactly 7 tools with the correct names', () => {
    const names = SUPERVISOR_TOOLS.map((t) => t.name);
    expect(names).toEqual([
      'branch',
      'abandon',
      'anchor',
      'synthesize',
      'ask_executor',
      'record_finding',
      'advance_phase',
    ]);
  });

  it('snapshot: full structure matches spec (regression catcher)', () => {
    expect(SUPERVISOR_TOOLS).toMatchSnapshot();
  });
});

describe('EXECUTOR_TOOLS', () => {
  it('contains exactly 4 tools with the correct names', () => {
    const names = EXECUTOR_TOOLS.map((t) => t.name);
    expect(names).toEqual(['read_file', 'search_codebase', 'list_directory', 'git_log']);
  });

  it('snapshot: full structure matches spec (regression catcher)', () => {
    expect(EXECUTOR_TOOLS).toMatchSnapshot();
  });
});

// ---------------------------------------------------------------------------
// 2. Constraint spot-checks (load-bearing for PoC-or-GTFO enforcement)
// ---------------------------------------------------------------------------

describe('SUPERVISOR_TOOLS — constraint spot-checks', () => {
  it('branch: hypothesis has minLength 20', () => {
    const branch = SUPERVISOR_TOOLS.find((t) => t.name === 'branch')!;
    expect(
      (branch.input_schema.properties.hypothesis as { minLength?: number }).minLength,
    ).toBe(20);
  });

  it('abandon: reason has minLength 20', () => {
    const abandon = SUPERVISOR_TOOLS.find((t) => t.name === 'abandon')!;
    expect(
      (abandon.input_schema.properties.reason as { minLength?: number }).minLength,
    ).toBe(20);
  });

  it('record_finding: severity has the correct enum values', () => {
    const rf = SUPERVISOR_TOOLS.find((t) => t.name === 'record_finding')!;
    const severity = rf.input_schema.properties.severity as { enum?: string[] };
    expect(severity.enum).toEqual(['info', 'low', 'medium', 'high', 'critical']);
  });

  it('synthesize: only summary is required (source_node_ids is optional)', () => {
    const synthesize = SUPERVISOR_TOOLS.find((t) => t.name === 'synthesize')!;
    expect(synthesize.input_schema.required).toContain('summary');
    expect(synthesize.input_schema.required).not.toContain('source_node_ids');
  });

  it('branch: only hypothesis is required (from_node_id is optional)', () => {
    const branch = SUPERVISOR_TOOLS.find((t) => t.name === 'branch')!;
    expect(branch.input_schema.required).toContain('hypothesis');
    expect(branch.input_schema.required).not.toContain('from_node_id');
  });
});
