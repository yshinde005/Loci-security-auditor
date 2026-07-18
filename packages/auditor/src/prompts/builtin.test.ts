import { describe, it, expect } from 'vitest';
import { BUILTIN_SUPERVISOR_RECON_PROMPT, BUILTIN_EXECUTOR_PROMPT } from './builtin.js';

describe('builtin prompts', () => {
  it('BUILTIN_SUPERVISOR_RECON_PROMPT is a non-empty string', () => {
    expect(typeof BUILTIN_SUPERVISOR_RECON_PROMPT).toBe('string');
    expect(BUILTIN_SUPERVISOR_RECON_PROMPT.length).toBeGreaterThan(0);
  });

  it('BUILTIN_SUPERVISOR_RECON_PROMPT mentions key role concepts', () => {
    expect(BUILTIN_SUPERVISOR_RECON_PROMPT).toContain('supervisor');
    expect(BUILTIN_SUPERVISOR_RECON_PROMPT).toContain('advance_phase');
    expect(BUILTIN_SUPERVISOR_RECON_PROMPT).toContain('ask_executor');
  });

  it('BUILTIN_EXECUTOR_PROMPT is a non-empty string', () => {
    expect(typeof BUILTIN_EXECUTOR_PROMPT).toBe('string');
    expect(BUILTIN_EXECUTOR_PROMPT.length).toBeGreaterThan(0);
  });

  it('BUILTIN_EXECUTOR_PROMPT mentions file tools', () => {
    expect(BUILTIN_EXECUTOR_PROMPT).toContain('executor');
    expect(BUILTIN_EXECUTOR_PROMPT).toContain('read_file');
  });
});
