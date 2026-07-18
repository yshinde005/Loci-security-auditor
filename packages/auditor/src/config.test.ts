import { describe, it, expect } from 'vitest';
import { resolveToolConfig, DEFAULT_TOOL_CONFIG, resolveExecutorConfig, DEFAULT_EXECUTOR_CONFIG } from './config.js';
import type { AuditConfig, PatchDiffConfig } from './config.js';

function makeConfig(tools?: AuditConfig['tools']): AuditConfig {
  return {
    target: { repo: '/tmp/repo', name: 'test', commit: 'abc' },
    scope: { allowed_roots: ['src'] },
    models: { supervisor: 'test', executor: 'test' },
    budget: {},
    phases: { recon: true, deep: true, chain: true },
    languages: [],
    tools,
  };
}

describe('resolveToolConfig', () => {
  it('returns defaults when no tools config is provided', () => {
    const resolved = resolveToolConfig(makeConfig());
    expect(resolved).toEqual(DEFAULT_TOOL_CONFIG);
  });

  it('merges a single override without affecting other fields', () => {
    const resolved = resolveToolConfig(makeConfig({ readFile: { maxBytes: 50_000 } }));
    expect(resolved.readFile.maxBytes).toBe(50_000);
    expect(resolved.searchCodebase).toEqual(DEFAULT_TOOL_CONFIG.searchCodebase);
    expect(resolved.listDirectory).toEqual(DEFAULT_TOOL_CONFIG.listDirectory);
    expect(resolved.gitLog).toEqual(DEFAULT_TOOL_CONFIG.gitLog);
  });

  it('preserves explicit 0 as a valid override (nullish coalescing)', () => {
    const resolved = resolveToolConfig(makeConfig({ readFile: { maxBytes: 0 } }));
    expect(resolved.readFile.maxBytes).toBe(0);
  });

  it('overrides all tool configs simultaneously', () => {
    const resolved = resolveToolConfig(makeConfig({
      readFile: { maxBytes: 1 },
      searchCodebase: { timeoutMs: 1, maxResults: 1 },
      listDirectory: { recursiveCap: 1 },
      gitLog: { timeoutMs: 1, bodyTruncate: 1, subjectTruncate: 1 },
    }));
    expect(resolved.readFile.maxBytes).toBe(1);
    expect(resolved.searchCodebase.timeoutMs).toBe(1);
    expect(resolved.searchCodebase.maxResults).toBe(1);
    expect(resolved.listDirectory.recursiveCap).toBe(1);
    expect(resolved.gitLog.timeoutMs).toBe(1);
    expect(resolved.gitLog.bodyTruncate).toBe(1);
    expect(resolved.gitLog.subjectTruncate).toBe(1);
  });

  it('DEFAULT_TOOL_CONFIG matches Step 4 hard-coded values', () => {
    expect(DEFAULT_TOOL_CONFIG.readFile.maxBytes).toBe(100_000);
    expect(DEFAULT_TOOL_CONFIG.searchCodebase.timeoutMs).toBe(30_000);
    expect(DEFAULT_TOOL_CONFIG.searchCodebase.maxResults).toBe(100);
    expect(DEFAULT_TOOL_CONFIG.listDirectory.recursiveCap).toBe(200);
    expect(DEFAULT_TOOL_CONFIG.gitLog.timeoutMs).toBe(10_000);
    expect(DEFAULT_TOOL_CONFIG.gitLog.bodyTruncate).toBe(500);
    expect(DEFAULT_TOOL_CONFIG.gitLog.subjectTruncate).toBe(200);
  });
});

describe('BudgetConfig — stream_retry fields', () => {
  it('stream_retry_max_attempts is undefined when not provided', () => {
    const config = makeConfig();
    expect(config.budget.stream_retry_max_attempts).toBeUndefined();
  });

  it('stream_retry_base_delay_ms is undefined when not provided', () => {
    const config = makeConfig();
    expect(config.budget.stream_retry_base_delay_ms).toBeUndefined();
  });

  it('both retry fields can be set to specific values', () => {
    const config: AuditConfig = {
      ...makeConfig(),
      budget: { stream_retry_max_attempts: 1, stream_retry_base_delay_ms: 0 },
    };
    expect(config.budget.stream_retry_max_attempts).toBe(1);
    expect(config.budget.stream_retry_base_delay_ms).toBe(0);
  });
});

describe('resolveExecutorConfig', () => {
  it('returns defaults when no executor config is provided', () => {
    const resolved = resolveExecutorConfig(makeConfig());
    expect(resolved.maxTokens).toBe(DEFAULT_EXECUTOR_CONFIG.maxTokens);
    expect(resolved.maxToolCalls).toBe(DEFAULT_EXECUTOR_CONFIG.maxToolCalls);
    expect(resolved.systemPrompt).toBeUndefined();
  });

  it('overrides maxTokens without affecting other fields', () => {
    const resolved = resolveExecutorConfig({ ...makeConfig(), executor: { maxTokens: 10_000 } });
    expect(resolved.maxTokens).toBe(10_000);
    expect(resolved.maxToolCalls).toBe(DEFAULT_EXECUTOR_CONFIG.maxToolCalls);
    expect(resolved.systemPrompt).toBeUndefined();
  });

  it('overrides maxToolCalls without affecting other fields', () => {
    const resolved = resolveExecutorConfig({ ...makeConfig(), executor: { maxToolCalls: 5 } });
    expect(resolved.maxToolCalls).toBe(5);
    expect(resolved.maxTokens).toBe(DEFAULT_EXECUTOR_CONFIG.maxTokens);
  });

  it('overrides systemPrompt', () => {
    const resolved = resolveExecutorConfig({ ...makeConfig(), executor: { systemPrompt: 'custom' } });
    expect(resolved.systemPrompt).toBe('custom');
  });

  it('overrides all executor config fields simultaneously', () => {
    const resolved = resolveExecutorConfig({
      ...makeConfig(),
      executor: { maxTokens: 1_000, maxToolCalls: 3, systemPrompt: 'test' },
    });
    expect(resolved.maxTokens).toBe(1_000);
    expect(resolved.maxToolCalls).toBe(3);
    expect(resolved.systemPrompt).toBe('test');
  });

  it('DEFAULT_EXECUTOR_CONFIG has correct budget values', () => {
    expect(DEFAULT_EXECUTOR_CONFIG.maxTokens).toBe(50_000);
    expect(DEFAULT_EXECUTOR_CONFIG.maxToolCalls).toBe(15);
    expect(DEFAULT_EXECUTOR_CONFIG.systemPrompt).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// PatchDiffConfig
// ---------------------------------------------------------------------------

describe('PatchDiffConfig', () => {
  it('patchDiff is absent from AuditConfig when not provided', () => {
    const config = makeConfig();
    expect(config.patchDiff).toBeUndefined();
  });

  it('patchDiff with only patch_commit is valid (all other fields optional)', () => {
    const pd: PatchDiffConfig = {
      patch_commit: 'bc1dd9dcd76ec08cbc029024edb2622d256da1dc',
    };
    const config: AuditConfig = { ...makeConfig(), patchDiff: pd };
    expect(config.patchDiff?.patch_commit).toBe('bc1dd9dcd76ec08cbc029024edb2622d256da1dc');
    expect(config.patchDiff?.cve_id).toBeUndefined();
    expect(config.patchDiff?.scope).toBeUndefined();
  });

  it('patchDiff accepts all optional fields together', () => {
    const pd: PatchDiffConfig = {
      patch_commit: 'bc1dd9dcd76ec08cbc029024edb2622d256da1dc',
      cve_id: 'GHSA-9phm-9p8f-hw5m',
      scope: 'patched_plus_callers',
    };
    const config: AuditConfig = { ...makeConfig(), patchDiff: pd };
    expect(config.patchDiff?.cve_id).toBe('GHSA-9phm-9p8f-hw5m');
    expect(config.patchDiff?.scope).toBe('patched_plus_callers');
  });

  it('patchDiff.scope accepts patched_only', () => {
    const pd: PatchDiffConfig = {
      patch_commit: 'abc123',
      scope: 'patched_only',
    };
    const config: AuditConfig = { ...makeConfig(), patchDiff: pd };
    expect(config.patchDiff?.scope).toBe('patched_only');
  });
});
