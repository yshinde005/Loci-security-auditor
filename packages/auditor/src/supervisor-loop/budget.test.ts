import { describe, it, expect, vi, afterEach } from 'vitest';
import { resolveBudget } from './budget.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('resolveBudget', () => {
  it('empty config uses all defaults', () => {
    const result = resolveBudget({});
    expect(result.totalInputTokens).toBe(500_000);
    expect(result.phaseRecon).toBe(150_000);   // 500_000 × 0.30
    expect(result.phaseDeep).toBe(250_000);    // 500_000 × 0.50
    expect(result.phaseChain).toBe(100_000);   // 500_000 × 0.20
    expect(result.perNodeExecutorCalls).toBe(5);
    expect(result.perFindingVerifications).toBe(3);
  });

  it('custom total scales phase caps', () => {
    const result = resolveBudget({ total_input_tokens: 200_000 });
    expect(result.totalInputTokens).toBe(200_000);
    expect(result.phaseRecon).toBe(60_000);    // 200_000 × 0.30
    expect(result.phaseDeep).toBe(100_000);    // 200_000 × 0.50
    expect(result.phaseChain).toBe(40_000);    // 200_000 × 0.20
  });

  it('custom percentages applied correctly', () => {
    const result = resolveBudget({
      total_input_tokens: 100_000,
      phase_recon_pct: 0.1,
      phase_deep_pct: 0.6,
      phase_chain_pct: 0.3,
    });
    expect(result.phaseRecon).toBe(10_000);
    expect(result.phaseDeep).toBe(60_000);
    expect(result.phaseChain).toBe(30_000);
  });

  it('uses Math.floor so phase caps never exceed total', () => {
    const result = resolveBudget({
      total_input_tokens: 1_000_001,
      phase_recon_pct: 0.3,
    });
    // 1_000_001 × 0.3 = 300_000.3 → floors to 300_000
    expect(result.phaseRecon).toBe(300_000);
  });

  it('custom per_node_executor_calls and per_finding_verifications', () => {
    const result = resolveBudget({
      per_node_executor_calls: 10,
      per_finding_verifications: 2,
    });
    expect(result.perNodeExecutorCalls).toBe(10);
    expect(result.perFindingVerifications).toBe(2);
  });

  it('warns when phase percentages sum to > 1.0', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    resolveBudget({
      phase_recon_pct: 0.5,
      phase_deep_pct: 0.5,
      phase_chain_pct: 0.5,
    });
    expect(warnSpy).toHaveBeenCalledOnce();
    expect(warnSpy.mock.calls[0]![0]).toContain('exceed');
  });

  it('does NOT warn when phase percentages sum to exactly 1.0', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    resolveBudget({
      phase_recon_pct: 0.30,
      phase_deep_pct: 0.50,
      phase_chain_pct: 0.20,
    });
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
