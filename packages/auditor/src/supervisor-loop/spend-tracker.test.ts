import { describe, it, expect } from 'vitest';
import { SpendTracker } from './spend-tracker.js';

describe('SpendTracker', () => {
  it('starts at zero', () => {
    const t = new SpendTracker();
    expect(t.supervisor).toBe(0);
    expect(t.executorInputTotal).toBe(0);
    expect(t.executorOutputTotal).toBe(0);
    expect(t.totalInputTokens).toBe(0);
  });

  it('accumulates supervisor input', () => {
    const t = new SpendTracker();
    t.addSupervisorInput(1_000);
    t.addSupervisorInput(2_000);
    expect(t.supervisor).toBe(3_000);
    expect(t.totalInputTokens).toBe(3_000);
  });

  it('accumulates executor spend separately', () => {
    const t = new SpendTracker();
    t.addExecutorSpend(5_000, 1_000);
    t.addExecutorSpend(3_000, 500);
    expect(t.executorInputTotal).toBe(8_000);
    expect(t.executorOutputTotal).toBe(1_500);
  });

  it('totalInputTokens is supervisor + executor input (output excluded)', () => {
    const t = new SpendTracker();
    t.addSupervisorInput(10_000);
    t.addExecutorSpend(20_000, 5_000);
    expect(t.totalInputTokens).toBe(30_000); // 10K + 20K; output not counted
    expect(t.supervisor).toBe(10_000);
    expect(t.executorInputTotal).toBe(20_000);
    expect(t.executorOutputTotal).toBe(5_000);
  });

  it('multiple sessions accumulate correctly', () => {
    const t = new SpendTracker();
    t.addSupervisorInput(1_000);
    t.addExecutorSpend(4_000, 800);
    t.addSupervisorInput(1_500);
    t.addExecutorSpend(3_000, 600);
    expect(t.supervisor).toBe(2_500);
    expect(t.executorInputTotal).toBe(7_000);
    expect(t.executorOutputTotal).toBe(1_400);
    expect(t.totalInputTokens).toBe(9_500);
  });

  it('addVerifierSpend accumulates verifier input and output separately', () => {
    const t = new SpendTracker();
    t.addVerifierSpend(8_000, 2_000);
    t.addVerifierSpend(5_000, 1_000);
    expect(t.verifierInputTotal).toBe(13_000);
    expect(t.verifierOutputTotal).toBe(3_000);
  });

  it('totalInputTokens includes verifier input alongside supervisor and executor', () => {
    const t = new SpendTracker();
    t.addSupervisorInput(10_000);
    t.addExecutorSpend(20_000, 5_000);
    t.addVerifierSpend(8_000, 2_000);
    expect(t.totalInputTokens).toBe(38_000); // 10K + 20K + 8K; output not counted
    expect(t.verifierInputTotal).toBe(8_000);
    expect(t.verifierOutputTotal).toBe(2_000);
  });

  it('addChainSpend accumulates chain input and output separately', () => {
    const t = new SpendTracker();
    t.addChainSpend(3_000, 600);
    t.addChainSpend(2_000, 400);
    expect(t.chainInputTotal).toBe(5_000);
    expect(t.chainOutputTotal).toBe(1_000);
  });

  it('totalInputTokens includes chain input alongside supervisor, executor, and verifier', () => {
    const t = new SpendTracker();
    t.addSupervisorInput(10_000);
    t.addExecutorSpend(20_000, 5_000);
    t.addVerifierSpend(8_000, 2_000);
    t.addChainSpend(3_000, 600);
    expect(t.totalInputTokens).toBe(41_000); // 10K + 20K + 8K + 3K; output not counted
    expect(t.chainInputTotal).toBe(3_000);
    expect(t.chainOutputTotal).toBe(600);
  });
});
