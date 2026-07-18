import { describe, it, expect, vi, afterEach } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { createEngine } from '@loci/engine';
import { SupervisorLoop } from './loop.js';
import { FakeProvider } from '../test-utils/fake-provider.js';
import { SupervisorToolRouter } from '../tool-router/supervisor.js';
import { FindingTracker } from '../findings/tracker.js';
import { HypothesisStore } from '../hypothesis-store.js';
import { SpendTracker } from './spend-tracker.js';
import type { ResolvedBudget } from './budget.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const BUDGET: ResolvedBudget = {
  totalInputTokens: 100_000,
  phaseRecon: 30_000,
  phaseDeep: 50_000,
  phaseChain: 20_000,
  perNodeExecutorCalls: 5,
  perFindingVerifications: 3,
  terminationReserveTokens: 8_000,
};

/** Emit-hypothesis-list call used to transition recon → deep in tests. */
const EMIT_CALL = {
  id: 'tc-emit-loop',
  name: 'emit_hypothesis_list',
  input: {
    hypotheses: [],
    reconSummary: 'Loop test recon summary — no real findings, just transitioning for test.',
    unexplored: [],
  },
};

function makeEngine() {
  return createEngine(':memory:');
}

function makeRouter(engine: ReturnType<typeof makeEngine>, conversationId: string) {
  const runId = 'run-test';
  const tmpDir = mkdtempSync(join(tmpdir(), 'loci-loop-test-'));
  const hypothesisStore = new HypothesisStore(tmpDir);
  const findings = new FindingTracker({ runId });
  return new SupervisorToolRouter({ engine, conversationId, findings, hypothesisStore, runId });
}

function makeLoop(
  engine: ReturnType<typeof makeEngine>,
  provider: FakeProvider,
  initialNodeId: string,
  conversationId: string,
  budget = BUDGET,
  opts: { useCanonicalVerifier?: boolean } = {},
) {
  const runId = 'run-test';
  const tmpDir = mkdtempSync(join(tmpdir(), 'loci-loop-test-'));
  const hypothesisStore = new HypothesisStore(tmpDir);
  const findings = new FindingTracker({ runId });
  const router = new SupervisorToolRouter({ engine, conversationId, findings, hypothesisStore, runId });
  return {
    loop: new SupervisorLoop({
      engine,
      provider,
      initialNodeId,
      router,
      composePrompt: () => 'system',
      budget,
      models: { supervisor: 'claude-test' },
      hypothesisStore,
      runId,
      useCanonicalVerifier: opts.useCanonicalVerifier,
    }),
    router,
  };
}

// Advance-phase tool call
function advanceCall(toPhase: 'deep' | 'chain' | 'complete') {
  return {
    id: `tc-advance-${toPhase}`,
    name: 'advance_phase',
    input: { to_phase: toPhase, rationale: 'Budget/coverage test — advancing phase programmatically for testing.' },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SupervisorLoop', () => {
  // Restore real timers after every test so fake-timer state never leaks.
  afterEach(() => vi.useRealTimers());

  it('no-tool-call first turn → no_progress in recon', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    const provider = new FakeProvider([
      { text: 'I have mapped the codebase.', toolCalls: [], inputTokens: 100 },
    ]);
    const { loop } = makeLoop(engine, provider, conv.rootId, conv.id);

    const result = await loop.run('start');

    expect(result.endReason).toBe('no_progress');
    expect(result.finalPhase).toBe('recon');
    expect(result.turnCount).toBe(1);
    expect(result.toolCallCount).toBe(0);
    expect(result.tokenSpend).toBe(100);
  });

  it('emit_hypothesis_list then no tools → no_progress with finalPhase deep', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    const provider = new FakeProvider([
      { text: 'Emitting.', toolCalls: [EMIT_CALL], inputTokens: 200 },
      { text: 'Done in deep.', toolCalls: [], inputTokens: 150 },
    ]);
    const { loop } = makeLoop(engine, provider, conv.rootId, conv.id);

    const result = await loop.run('start');

    expect(result.endReason).toBe('no_progress');
    expect(result.finalPhase).toBe('deep');
    expect(result.turnCount).toBe(2);
    expect(result.toolCallCount).toBe(1);
  });

  it('advance_phase(complete) then no tools → phase_complete', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    const provider = new FakeProvider([
      { text: 'All done.', toolCalls: [advanceCall('complete')], inputTokens: 100 },
      { text: 'Final summary.', toolCalls: [], inputTokens: 50 },
    ]);
    const { loop } = makeLoop(engine, provider, conv.rootId, conv.id);

    const result = await loop.run('start');

    expect(result.endReason).toBe('phase_complete');
    expect(result.finalPhase).toBe('complete');
  });

  it('total budget exhausted → budget_exhausted before next turn', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    // INITIAL_TURN_ESTIMATE (5_000) > totalInputTokens (50) → bails before first turn
    const provider = new FakeProvider([
      { text: 'Turn 1.', toolCalls: [], inputTokens: 60 },
    ]);
    const budget: ResolvedBudget = { ...BUDGET, totalInputTokens: 50 };
    const router = makeRouter(engine, conv.id);
    const loop = new SupervisorLoop({
      engine,
      provider,
      initialNodeId: conv.rootId,
      router,
      composePrompt: () => 'sys',
      budget,
      models: { supervisor: 'x' },
    });

    const result = await loop.run('start');

    // Predictive check fires immediately: estimate=5_000 >= 50 → budget_exhausted
    expect(result.endReason).toBe('budget_exhausted');
    expect(result.tokenSpend).toBe(0);
    expect(result.turnCount).toBe(0);
  });

  it('total budget check fires at turn start when already over budget', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    // INITIAL_TURN_ESTIMATE (5_000) > totalInputTokens (150) → bails before first turn
    const provider = new FakeProvider([
      { text: 'Turn 1.', toolCalls: [advanceCall('deep')], inputTokens: 200 },
      { text: 'Turn 2.', toolCalls: [], inputTokens: 100 },
    ]);
    const budget: ResolvedBudget = { ...BUDGET, totalInputTokens: 150 };
    const router = makeRouter(engine, conv.id);
    const loop = new SupervisorLoop({
      engine,
      provider,
      initialNodeId: conv.rootId,
      router,
      composePrompt: () => 'sys',
      budget,
      models: { supervisor: 'x' },
    });

    const result = await loop.run('start');

    // Predictive check fires immediately: estimate=5_000 >= 150 → budget_exhausted
    expect(result.endReason).toBe('budget_exhausted');
    expect(result.tokenSpend).toBe(0);
    expect(result.turnCount).toBe(0);
  });

  it('per-phase budget exhausted → forces phase advance via emit_hypothesis_list and continues', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    // phaseRecon=50, reserve=20. Turn 1 spends 40 → remaining=10 < 20 → forced term fires.
    // Forced term: provider returns emit_hypothesis_list → phase='deep'.
    // Deep turn: no tools → no_progress.
    const branchInput = { hypothesis: 'Checking auth module entry point for injection vulnerabilities during recon.' };
    const provider = new FakeProvider([
      { text: 'Recon turn.', toolCalls: [{ id: 'br-1', name: 'branch', input: branchInput }], inputTokens: 40 },
      { text: '', toolCalls: [EMIT_CALL], inputTokens: 5 },
      { text: 'Deep turn done.', toolCalls: [], inputTokens: 20 },
    ]);
    const budget: ResolvedBudget = {
      ...BUDGET,
      totalInputTokens: 100_000,
      phaseRecon: 50,
      terminationReserveTokens: 20,
    };
    const runId = 'run-phase-budget-test';
    const tmpDir = mkdtempSync(join(tmpdir(), 'loci-loop-test-'));
    const hypothesisStore = new HypothesisStore(tmpDir);
    const findings = new FindingTracker({ runId });
    const router = new SupervisorToolRouter({ engine, conversationId: conv.id, findings, hypothesisStore, runId });
    const loop = new SupervisorLoop({
      engine, provider, initialNodeId: conv.rootId, router,
      composePrompt: () => 'sys', budget, models: { supervisor: 'x' },
      hypothesisStore, runId,
    });

    const result = await loop.run('start');

    expect(result.endReason).toBe('no_progress');
    expect(result.finalPhase).toBe('deep');
  });

  it('per-phase budget force-advance fires when model did NOT advance phase voluntarily', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    // phaseRecon=50, reserve=20. Turn 1: branch (60 tokens), remaining=-10 < 20 → forced term.
    // Forced turn: emit_hypothesis_list → phase='deep'.
    // Deep turn: no tools → no_progress.
    const provider = new FakeProvider([
      {
        text: 'Exploring.',
        toolCalls: [
          {
            id: 'tc-branch',
            name: 'branch',
            input: { hypothesis: 'Testing the branch tool to keep loop alive during budget test.' },
          },
        ],
        inputTokens: 60,
      },
      { text: '', toolCalls: [EMIT_CALL], inputTokens: 5 },
      { text: 'Deep.', toolCalls: [], inputTokens: 10 },
    ]);
    const budget: ResolvedBudget = {
      ...BUDGET,
      totalInputTokens: 100_000,
      phaseRecon: 50,
      terminationReserveTokens: 20,
    };
    const runId = 'run-force-advance-test';
    const tmpDir = mkdtempSync(join(tmpdir(), 'loci-loop-test-'));
    const hypothesisStore = new HypothesisStore(tmpDir);
    const findings = new FindingTracker({ runId });
    const router = new SupervisorToolRouter({ engine, conversationId: conv.id, findings, hypothesisStore, runId });
    const loop = new SupervisorLoop({
      engine, provider, initialNodeId: conv.rootId, router,
      composePrompt: () => 'sys', budget, models: { supervisor: 'x' },
      hypothesisStore, runId,
    });

    const result = await loop.run('start');

    expect(result.endReason).toBe('no_progress');
    expect(result.finalPhase).toBe('deep');
  });

  it('tool dispatch called with correct currentNodeId, result fed back next turn', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');

    const branchCall = {
      id: 'tc-branch',
      name: 'branch',
      input: {
        from_node_id: conv.rootId,
        hypothesis: 'Testing tool dispatch routing and result passing in the supervisor loop.',
      },
    };

    const provider = new FakeProvider([
      { text: 'Branching.', toolCalls: [branchCall], inputTokens: 100 },
      { text: 'Done.', toolCalls: [], inputTokens: 50 },
    ]);

    const router = makeRouter(engine, conv.id);
    const dispatchSpy = vi.spyOn(router, 'dispatch');

    const loop = new SupervisorLoop({
      engine,
      provider,
      initialNodeId: conv.rootId,
      router,
      composePrompt: () => 'sys',
      budget: BUDGET,
      models: { supervisor: 'x' },
    });

    await loop.run('start');

    expect(dispatchSpy).toHaveBeenCalledOnce();
    // The node passed to dispatch should be the assistant node created for turn 1,
    // not the root node (which is the initial node).
    const [call, nodeIdArg] = dispatchSpy.mock.calls[0]!;
    expect(call.name).toBe('branch');
    expect(nodeIdArg).not.toBe(conv.rootId); // it's the turn-1 assistant node
  });

  it('engine persistence: assistant node created for each supervisor turn', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    const provider = new FakeProvider([
      { text: 'Turn 1 text.', toolCalls: [], inputTokens: 50 },
    ]);
    const { loop } = makeLoop(engine, provider, conv.rootId, conv.id);
    await loop.run('start');

    const children = engine.getChildren(conv.rootId);
    expect(children).toHaveLength(1);
    expect(children[0]!.role).toBe('assistant');
    expect(children[0]!.content).toBe('Turn 1 text.');
  });

  it('engine persistence: tool calls stored on assistant node', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    const branchCall = {
      id: 'tc-1',
      name: 'branch',
      input: {
        from_node_id: conv.rootId,
        hypothesis: 'Hypothesis long enough to pass validation — checking tool call persistence on node.',
      },
    };
    const provider = new FakeProvider([
      { text: 'Branching.', toolCalls: [branchCall], inputTokens: 100 },
      { text: 'Done.', toolCalls: [], inputTokens: 50 },
    ]);
    const { loop } = makeLoop(engine, provider, conv.rootId, conv.id);
    await loop.run('start');

    // The branch tool creates a sibling 'user' node under rootId, so getChildren
    // returns multiple nodes; find the assistant node by role.
    const children = engine.getChildren(conv.rootId);
    const assistantNode = children.find((n) => n.role === 'assistant')!;
    expect(assistantNode).toBeDefined();
    expect(assistantNode.toolCalls).toBeDefined();
    expect(assistantNode.toolCalls![0]!.id).toBe('tc-1');
  });

  it('engine persistence: tool-results user node created after tool dispatch', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    const branchCall = {
      id: 'tc-1',
      name: 'branch',
      input: {
        from_node_id: conv.rootId,
        hypothesis: 'Hypothesis long enough to pass validation — verifying tool-result node exists in tree.',
      },
    };
    const provider = new FakeProvider([
      { text: '', toolCalls: [branchCall], inputTokens: 100 },
      { text: 'Finished.', toolCalls: [], inputTokens: 50 },
    ]);
    const { loop } = makeLoop(engine, provider, conv.rootId, conv.id);
    await loop.run('start');

    // root → assistant (turn 1) → user/tool-results → assistant (turn 2)
    const assistantNode1 = engine.getChildren(conv.rootId)[0]!;
    const toolResultsNode = engine.getChildren(assistantNode1.id)[0]!;
    expect(toolResultsNode).toBeDefined();
    expect(toolResultsNode.role).toBe('user');
    expect(toolResultsNode.toolResults).toBeDefined();
    expect(toolResultsNode.toolResults!.length).toBe(1);

    const assistantNode2 = engine.getChildren(toolResultsNode.id)[0]!;
    expect(assistantNode2.role).toBe('assistant');
    expect(assistantNode2.content).toBe('Finished.');
  });

  it('empty-text + tool-calls assistant node is persisted correctly', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    const branchCall = {
      id: 'tc-empty',
      name: 'branch',
      input: {
        from_node_id: conv.rootId,
        hypothesis: 'Testing empty-text assistant node with tool calls — must persist without error.',
      },
    };
    // text is empty string; only tool call present
    const provider = new FakeProvider([
      { text: '', toolCalls: [branchCall], inputTokens: 80 },
      { text: 'Next.', toolCalls: [], inputTokens: 30 },
    ]);
    const { loop } = makeLoop(engine, provider, conv.rootId, conv.id);

    // Should not throw
    const result = await loop.run('start');
    expect(result.endReason).toBe('no_progress');

    // The branch tool creates a sibling 'user' node under rootId; find by role.
    const children = engine.getChildren(conv.rootId);
    const assistantNode = children.find((n) => n.role === 'assistant')!;
    expect(assistantNode).toBeDefined();
    expect(assistantNode.content).toBe(''); // empty text preserved
    expect(assistantNode.toolCalls!.length).toBe(1);
  });

  // Fix 1: cumulative per-phase spend (tokenSpend delta across the phase)
  it('perPhaseSpend accumulates all input tokens billed during each phase', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    // Three recon turns: 1000 + 2000 + 3000 = 6000 total tokens billed in recon.
    const provider = new FakeProvider([
      { text: 'T1.', toolCalls: [{ id: 'tc-noop', name: 'branch', input: { from_node_id: conv.rootId, hypothesis: 'Cumulative spend test turn 1 — verifying per-phase spend accumulates correctly.' } }], inputTokens: 1000 },
      { text: 'T2.', toolCalls: [{ id: 'tc-noop2', name: 'branch', input: { from_node_id: conv.rootId, hypothesis: 'Cumulative spend test turn 2 — verifying per-phase spend accumulates correctly.' } }], inputTokens: 2000 },
      { text: 'T3.', toolCalls: [], inputTokens: 3000 },
    ]);
    const { loop } = makeLoop(engine, provider, conv.rootId, conv.id);
    const result = await loop.run('start');

    // tokenSpend = 6000, phaseEntry.recon = 0 → perPhaseSpend.recon = 6000
    expect(result.perPhaseSpend.recon).toBe(6000);
    expect(result.perPhaseSpend.deep).toBe(0);
  });

  // Fix 2: predictive total-budget enforcement — bails before turn 2 to keep spend ≤ cap
  it('predictive budget check bails before a turn that would push spend past the cap', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    // Turn 1: 8K tokens + branch (keeps loop alive). After turn 1: tokenSpend=8K.
    // Top of turn 2: projectedSpend = 8K + 8K (estimate) = 16K > 10K cap → bail.
    const branchCall = {
      id: 'tc-pred',
      name: 'branch',
      input: { from_node_id: conv.rootId, hypothesis: 'Predictive budget test — verifying next-turn projection halts before spend exceeds cap.' },
    };
    const provider = new FakeProvider([
      { text: 'Turn 1.', toolCalls: [branchCall], inputTokens: 8_000 },
      { text: 'Turn 2 — should never be reached.', toolCalls: [], inputTokens: 8_000 },
    ]);
    const budget: ResolvedBudget = { ...BUDGET, totalInputTokens: 10_000 };
    const router = makeRouter(engine, conv.id);
    const loop = new SupervisorLoop({
      engine,
      provider,
      initialNodeId: conv.rootId,
      router,
      composePrompt: () => 'sys',
      budget,
      models: { supervisor: 'x' },
    });
    const result = await loop.run('start');

    expect(result.endReason).toBe('budget_exhausted');
    expect(result.turnCount).toBe(1);
    expect(result.tokenSpend).toBe(8_000);
    expect(result.tokenSpend).toBeLessThanOrEqual(10_000); // never exceeded cap
  });

  // Fix 1: cumulative per-phase budget enforcement — checks accumulated spend, not context window
  it('phase force-advance fires on cumulative phase spend, not single-turn context size', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    // phaseRecon cap = 5K, reserve = 500.
    // 3 turns × 2K = 6K cumulative recon spend.
    // After T3: remaining = 5K - 6K = -1K < 500 → forced term fires.
    // Forced turn (0 tokens): emit_hypothesis_list.
    // T4 runs in deep.
    const branchInput = { hypothesis: 'Cumulative phase cap test — each turn 2K, cap 5K, should force-advance after 3 turns.' };
    const provider = new FakeProvider([
      { text: 'T1.', toolCalls: [{ id: 'tc-1', name: 'branch', input: branchInput }], inputTokens: 2_000 },
      { text: 'T2.', toolCalls: [{ id: 'tc-2', name: 'branch', input: branchInput }], inputTokens: 2_000 },
      { text: 'T3.', toolCalls: [{ id: 'tc-3', name: 'branch', input: branchInput }], inputTokens: 2_000 },
      { text: '', toolCalls: [EMIT_CALL], inputTokens: 0 },  // forced term turn
      { text: 'T4 in deep.', toolCalls: [], inputTokens: 2_000 },
    ]);
    const budget: ResolvedBudget = { ...BUDGET, totalInputTokens: 50_000, phaseRecon: 5_000, terminationReserveTokens: 500 };
    const runId = 'run-cumulative-test';
    const tmpDir = mkdtempSync(join(tmpdir(), 'loci-loop-test-'));
    const hypothesisStore = new HypothesisStore(tmpDir);
    const findings = new FindingTracker({ runId });
    const router = new SupervisorToolRouter({ engine, conversationId: conv.id, findings, hypothesisStore, runId });
    const loop = new SupervisorLoop({
      engine, provider, initialNodeId: conv.rootId, router,
      composePrompt: () => 'sys', budget, models: { supervisor: 'x' },
      hypothesisStore, runId,
    });
    const result = await loop.run('start');

    // Forced from recon → deep after T3 (via emit); T4 runs in deep with no tools.
    // Forced turn uses 0 tokens, so recon spend = 3×2K = 6K, deep spend = 2K.
    expect(result.finalPhase).toBe('deep');
    expect(result.endReason).toBe('no_progress');
    expect(result.perPhaseSpend.recon).toBe(6_000); // 3 × 2K cumulative
    expect(result.perPhaseSpend.deep).toBe(2_000);   // 1 × 2K in deep
  });

  // Fix 3: richer logger events
  it('logger receives tool_dispatch and tool_result events for each tool call', async () => {
    const { createInMemoryLogger } = await import('../logging/json-l-logger.js');
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    const branchCall = {
      id: 'tc-log',
      name: 'branch',
      input: { from_node_id: conv.rootId, hypothesis: 'Logger instrumentation test — verifying tool_dispatch and tool_result events are emitted.' },
    };
    const provider = new FakeProvider([
      { text: 'Dispatching.', toolCalls: [branchCall], inputTokens: 100 },
      { text: 'Done.', toolCalls: [], inputTokens: 200 },
    ]);
    const logger = createInMemoryLogger();
    const router = makeRouter(engine, conv.id);
    const loop = new SupervisorLoop({
      engine,
      provider,
      initialNodeId: conv.rootId,
      router,
      composePrompt: () => 'sys',
      budget: BUDGET,
      models: { supervisor: 'x' },
      logger,
    });
    await loop.run('start');

    const dispatchEvents = logger.events.filter((e) => e.type === 'tool_dispatch');
    const resultEvents = logger.events.filter((e) => e.type === 'tool_result');
    expect(dispatchEvents).toHaveLength(1);
    expect(dispatchEvents[0]!.toolName).toBe('branch');
    expect(resultEvents).toHaveLength(1);
    expect(resultEvents[0]!.toolName).toBe('branch');
  });

  it('per-phase spend tracked correctly across turns', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    // Recon turn emits hypothesis list (100 tokens) → phase='deep', phaseEntry.deep=100.
    // Deep turn (75 tokens) → no_progress.
    // recon=100, deep=75.
    const provider = new FakeProvider([
      { text: 'Turn 1.', toolCalls: [EMIT_CALL], inputTokens: 100 },
      { text: 'Turn 2 in deep.', toolCalls: [], inputTokens: 75 },
    ]);
    const { loop } = makeLoop(engine, provider, conv.rootId, conv.id);
    const result = await loop.run('start');

    expect(result.perPhaseSpend.recon).toBe(100);
    expect(result.perPhaseSpend.deep).toBe(75);
    expect(result.perPhaseSpend.chain).toBe(0);
  });

  // Stream error / retry tests
  it('transient stream error is retried — first retry succeeds, loop continues', async () => {
    const { createInMemoryLogger } = await import('../logging/json-l-logger.js');
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    const provider = new FakeProvider([
      { text: '', toolCalls: [], inputTokens: 0, streamError: 'terminated' },
      { text: 'Recovered.', toolCalls: [], inputTokens: 100 },
    ]);
    const logger = createInMemoryLogger();
    const router = makeRouter(engine, conv.id);
    const loop = new SupervisorLoop({
      engine,
      provider,
      initialNodeId: conv.rootId,
      router,
      composePrompt: () => 'sys',
      budget: BUDGET,
      models: { supervisor: 'x' },
      logger,
    });

    vi.useFakeTimers();
    const promise = loop.run('start');
    await vi.advanceTimersByTimeAsync(5000); // fires the 5s backoff after attempt 1
    const result = await promise;

    // Retry succeeded — loop should end normally, not as an error.
    expect(result.endReason).toBe('no_progress');
    expect(result.turnCount).toBe(1);

    // One stream_retry event logged (between attempt 1 and attempt 2).
    const retryEvents = logger.events.filter((e) => e.type === 'stream_retry');
    expect(retryEvents).toHaveLength(1);
    expect(retryEvents[0]!.error).toMatch(/terminated/i);
    expect(retryEvents[0]!.attempt).toBe(1);
  });

  it('first two transient failures retried, third attempt succeeds', async () => {
    const { createInMemoryLogger } = await import('../logging/json-l-logger.js');
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    const provider = new FakeProvider([
      { text: '', toolCalls: [], inputTokens: 0, streamError: 'terminated' },
      { text: '', toolCalls: [], inputTokens: 0, streamError: 'terminated' },
      { text: 'Recovered on third attempt.', toolCalls: [], inputTokens: 100 },
    ]);
    const logger = createInMemoryLogger();
    const router = makeRouter(engine, conv.id);
    const loop = new SupervisorLoop({
      engine,
      provider,
      initialNodeId: conv.rootId,
      router,
      composePrompt: () => 'sys',
      budget: BUDGET,
      models: { supervisor: 'x' },
      logger,
    });

    vi.useFakeTimers();
    const promise = loop.run('start');
    await vi.advanceTimersByTimeAsync(5000);   // fires after attempt 1 fails (5s base)
    await vi.advanceTimersByTimeAsync(10000);  // fires after attempt 2 fails (10s backoff)
    const result = await promise;

    expect(result.endReason).toBe('no_progress');
    expect(result.turnCount).toBe(1);

    // Two stream_retry events: attempt 1 and attempt 2.
    const retryEvents = logger.events.filter((e) => e.type === 'stream_retry');
    expect(retryEvents).toHaveLength(2);
    expect(retryEvents[0]!.attempt).toBe(1);
    expect(retryEvents[0]!.nextDelayMs).toBe(5000);
    expect(retryEvents[1]!.attempt).toBe(2);
    expect(retryEvents[1]!.nextDelayMs).toBe(10000);
  });

  it('stream error after progress → stream_error_after_progress, not error', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    // All three attempts fail — exhausts withRetry.
    const provider = new FakeProvider([
      { text: '', toolCalls: [], inputTokens: 0, streamError: 'terminated' },
      { text: '', toolCalls: [], inputTokens: 0, streamError: 'terminated' },
      { text: '', toolCalls: [], inputTokens: 0, streamError: 'terminated' },
    ]);
    const router = makeRouter(engine, conv.id);
    const loop = new SupervisorLoop({
      engine,
      provider,
      initialNodeId: conv.rootId,
      router,
      composePrompt: () => 'sys',
      budget: BUDGET,
      models: { supervisor: 'x' },
      getFindingCount: () => 3, // has progress
    });

    vi.useFakeTimers();
    const promise = loop.run('start');
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(10000);
    const result = await promise;

    expect(result.endReason).toBe('stream_error_after_progress');
  });

  it('stream error with no progress → error', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    // All three attempts fail — exhausts withRetry.
    const provider = new FakeProvider([
      { text: '', toolCalls: [], inputTokens: 0, streamError: 'terminated' },
      { text: '', toolCalls: [], inputTokens: 0, streamError: 'terminated' },
      { text: '', toolCalls: [], inputTokens: 0, streamError: 'terminated' },
    ]);
    const router = makeRouter(engine, conv.id);
    const loop = new SupervisorLoop({
      engine,
      provider,
      initialNodeId: conv.rootId,
      router,
      composePrompt: () => 'sys',
      budget: BUDGET,
      models: { supervisor: 'x' },
      getFindingCount: () => 0, // no progress
    });

    vi.useFakeTimers();
    const promise = loop.run('start');
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(10000);
    const result = await promise;

    expect(result.endReason).toBe('error');
  });

  it('non-transient error is not retried', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    // throwError causes streamCompletion to throw before yielding — doesn't match stream regex.
    const provider = new FakeProvider([
      { text: '', toolCalls: [], inputTokens: 0, throwError: 'Invalid model specified' },
      { text: 'Should never reach.', toolCalls: [], inputTokens: 100 }, // never consumed
    ]);
    const router = makeRouter(engine, conv.id);
    const loop = new SupervisorLoop({
      engine,
      provider,
      initialNodeId: conv.rootId,
      router,
      composePrompt: () => 'sys',
      budget: BUDGET,
      models: { supervisor: 'x' },
    });

    const result = await loop.run('start');

    // No retry — immediate error, second queue item never consumed.
    expect(result.endReason).toBe('error');
    expect(result.endMessage).toMatch(/Invalid model/);
    expect(provider.callLog).toHaveLength(1); // only one call made
  });

  it('retryConfig: { maxAttempts: 1 } disables retries — transient error returns error on first attempt', async () => {
    const { createInMemoryLogger } = await import('../logging/json-l-logger.js');
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    const logger = createInMemoryLogger();
    // First call: transient error; second: would succeed but should not be called.
    const provider = new FakeProvider([
      { text: '', toolCalls: [], inputTokens: 0, streamError: 'terminated' },
      { text: 'Should never reach.', toolCalls: [], inputTokens: 100 },
    ]);
    const router = makeRouter(engine, conv.id);
    const loop = new SupervisorLoop({
      engine,
      provider,
      initialNodeId: conv.rootId,
      router,
      composePrompt: () => 'sys',
      budget: BUDGET,
      models: { supervisor: 'x' },
      logger,
      retryConfig: { maxAttempts: 1 },
    });

    const result = await loop.run('start');

    // maxAttempts: 1 means no retry — first transient error returns immediately.
    expect(result.endReason).toBe('error');
    expect(provider.callLog).toHaveLength(1);
    // No stream_retry events logged.
    expect(logger.events.filter((e) => e.type === 'stream_retry')).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // Executor-aware predictive budget estimate
  // ---------------------------------------------------------------------------

  it('predictive budget estimate includes 5K per ask_executor call from last turn', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    const sharedSpend = new SpendTracker();
    const router = makeRouter(engine, conv.id);

    // Mock dispatch: ask_executor returns a fake result and records 10K executor spend.
    vi.spyOn(router, 'dispatch').mockImplementation(async (call) => {
      if (call.name === 'ask_executor') {
        sharedSpend.addExecutorSpend(10_000, 0);
      }
      return { toolUseId: call.id, content: 'ok', isError: false };
    });

    // Turn 1: 4 ask_executor calls, 4K supervisor tokens.
    // After turn 1: totalInputTokens = 4K supervisor + 40K executor = 44K.
    // lastTurnAskExecutorCount = 4.
    // Next turn estimate: 4K supervisor + 4*5K executor = 24K.
    // Projected: 44K + 24K = 68K > 50K cap → bail before turn 2.
    const provider = new FakeProvider([
      {
        text: 'Verifying 4 hypotheses.',
        toolCalls: [
          { id: 'ae-1', name: 'ask_executor', input: { question: 'Trace user input through the SQL query builder in pkg/db.' } },
          { id: 'ae-2', name: 'ask_executor', input: { question: 'Trace user input through the template renderer in pkg/render.' } },
          { id: 'ae-3', name: 'ask_executor', input: { question: 'Check path traversal in the file handler pkg/fs.' } },
          { id: 'ae-4', name: 'ask_executor', input: { question: 'Inspect SSRF surface in the outbound HTTP client pkg/client.' } },
        ],
        inputTokens: 4_000,
      },
      { text: 'Turn 2 — should never run.', toolCalls: [], inputTokens: 4_000 },
    ]);

    const budget: ResolvedBudget = { ...BUDGET, totalInputTokens: 50_000 };
    const loop = new SupervisorLoop({
      engine,
      provider,
      initialNodeId: conv.rootId,
      router,
      composePrompt: () => 'sys',
      budget,
      models: { supervisor: 'x' },
      spend: sharedSpend,
    });

    const result = await loop.run('start');

    expect(result.endReason).toBe('budget_exhausted');
    expect(result.turnCount).toBe(1);
    expect(result.tokenSpend).toBe(44_000); // 4K supervisor + 40K executor
  });

  it('no ask_executor in last turn → executor estimate is zero, loop continues', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    // Turn 1: branch only (no ask_executor), 8K supervisor tokens.
    // lastTurnAskExecutorCount = 0.
    // Next turn estimate: 8K supervisor + 0 executor = 8K.
    // Budget = 18K. Projected: 8K + 8K = 16K < 18K → turn 2 runs.
    // (If executor cost were wrongly added as 10K: 8K + 8K + 10K = 26K > 18K → bail, which would be wrong.)
    const provider = new FakeProvider([
      {
        text: 'Branching only.',
        toolCalls: [
          { id: 'br-1', name: 'branch', input: { hypothesis: 'No ask_executor in this turn — executor estimate must be zero for next turn.' } },
        ],
        inputTokens: 8_000,
      },
      { text: 'Turn 2 no tools.', toolCalls: [], inputTokens: 10 },
    ]);
    const budget: ResolvedBudget = { ...BUDGET, totalInputTokens: 18_000 };
    const { loop } = makeLoop(engine, provider, conv.rootId, conv.id, budget);

    const result = await loop.run('start');

    // Turn 2 must have run — proves executor estimate was not inflated.
    expect(result.turnCount).toBe(2);
    expect(result.endReason).toBe('no_progress');
  });

  it('mixed turn: 2 ask_executor + 2 branch → next estimate includes 10K executor cost', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    const sharedSpend = new SpendTracker();
    const router = makeRouter(engine, conv.id);

    vi.spyOn(router, 'dispatch').mockImplementation(async (call) => {
      if (call.name === 'ask_executor') {
        sharedSpend.addExecutorSpend(10_000, 0);
      }
      return { toolUseId: call.id, content: 'ok', isError: false };
    });

    // Turn 1: 2 ask_executor + 2 branch, 3K supervisor.
    // After turn 1: totalInputTokens = 3K + 20K = 23K; lastTurnAskExecutorCount = 2.
    // Next turn estimate: 3K supervisor + 2*5K executor = 13K.
    // Projected: 23K + 13K = 36K > 30K cap → bail before turn 2.
    const provider = new FakeProvider([
      {
        text: 'Mixed dispatch.',
        toolCalls: [
          { id: 'ae-1', name: 'ask_executor', input: { question: 'Verify SQL injection in the search handler at pkg/search/handler.go.' } },
          { id: 'ae-2', name: 'ask_executor', input: { question: 'Verify path traversal in the download endpoint at pkg/files/download.go.' } },
          { id: 'br-1', name: 'branch', input: { hypothesis: 'First branch hypothesis in mixed-turn test — should not affect executor count.' } },
          { id: 'br-2', name: 'branch', input: { hypothesis: 'Second branch hypothesis in mixed-turn test — should not affect executor count.' } },
        ],
        inputTokens: 3_000,
      },
      { text: 'Turn 2 — should never run.', toolCalls: [], inputTokens: 1_000 },
    ]);

    const budget: ResolvedBudget = { ...BUDGET, totalInputTokens: 30_000 };
    const loop = new SupervisorLoop({
      engine,
      provider,
      initialNodeId: conv.rootId,
      router,
      composePrompt: () => 'sys',
      budget,
      models: { supervisor: 'x' },
      spend: sharedSpend,
    });

    const result = await loop.run('start');

    expect(result.endReason).toBe('budget_exhausted');
    expect(result.turnCount).toBe(1);
    expect(result.tokenSpend).toBe(23_000); // 3K supervisor + 20K executor
  });

  // ---------------------------------------------------------------------------
  // Phase-aware prompt composition
  // ---------------------------------------------------------------------------

  it('system prompt switches to phase-appropriate value after phase transition', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');

    // Composer returns a distinct string per phase so we can assert which was sent.
    const composePrompt = (phase: 'recon' | 'deep' | 'chain') => `prompt-${phase}`;

    const provider = new FakeProvider([
      // Turn 1 (recon): emit hypothesis list → advances to deep
      { text: 'Emitting.', toolCalls: [EMIT_CALL], inputTokens: 100 },
      // Turn 2 (deep): no tools → loop ends
      { text: 'Done.', toolCalls: [], inputTokens: 50 },
    ]);

    const router = makeRouter(engine, conv.id);
    const loop = new SupervisorLoop({
      engine,
      provider,
      initialNodeId: conv.rootId,
      router,
      composePrompt,
      budget: BUDGET,
      models: { supervisor: 'x' },
    });

    await loop.run('start');

    // Turn 1 was sent with 'prompt-recon'; advance_phase fires during turn 1's dispatch.
    // Turn 2 must use 'prompt-deep' because the phase changed.
    expect(provider.callLog[0]!.systemPrompt).toBe('prompt-recon');
    expect(provider.callLog[1]!.systemPrompt).toBe('prompt-deep');
  });

  it('composer is called exactly once per phase, not once per turn', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');

    let callCount = 0;
    const phasesSeen: string[] = [];
    const composePrompt = (phase: 'recon' | 'deep' | 'chain'): string => {
      callCount += 1;
      phasesSeen.push(phase);
      return `prompt-${phase}`;
    };

    const branchInput = { hypothesis: 'Composer invocation count test — should stay in recon for 3 turns then advance.' };
    const provider = new FakeProvider([
      // 2 turns in recon (branch keeps loop alive), then emit to transition
      { text: 'T1.', toolCalls: [{ id: 'br-1', name: 'branch', input: branchInput }], inputTokens: 100 },
      { text: 'T2.', toolCalls: [{ id: 'br-2', name: 'branch', input: branchInput }], inputTokens: 100 },
      { text: 'T3.', toolCalls: [EMIT_CALL], inputTokens: 100 },
      // 2 turns in deep
      { text: 'T4.', toolCalls: [{ id: 'br-3', name: 'branch', input: branchInput }], inputTokens: 100 },
      { text: 'T5 done.', toolCalls: [], inputTokens: 100 },
    ]);

    const router = makeRouter(engine, conv.id);
    const loop = new SupervisorLoop({
      engine,
      provider,
      initialNodeId: conv.rootId,
      router,
      composePrompt,
      budget: BUDGET,
      models: { supervisor: 'x' },
    });

    await loop.run('start');

    // composer called once for recon, once for deep — not 5 times (once per turn)
    expect(callCount).toBe(2);
    expect(phasesSeen).toEqual(['recon', 'deep']);
  });

  // ---------------------------------------------------------------------------
  // Canonical verifier early exit
  // ---------------------------------------------------------------------------

  it('use_canonical_verifier:true exits after emit_hypothesis_list with recon_complete_canonical', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    const provider = new FakeProvider([
      { text: 'Emitting.', toolCalls: [EMIT_CALL], inputTokens: 200 },
      // No second response queued — the loop must exit before making a second call.
    ]);
    const { loop } = makeLoop(engine, provider, conv.rootId, conv.id, BUDGET, {
      useCanonicalVerifier: true,
    });

    const result = await loop.run('start');

    expect(result.endReason).toBe('recon_complete_canonical');
    expect(result.finalPhase).toBe('recon');
    expect(result.turnCount).toBe(1);
    expect(result.toolCallCount).toBe(1);
    // Provider queue must be exhausted (no extra calls)
    expect(provider.callLog).toHaveLength(1);
  });

  it('use_canonical_verifier:false (explicit) allows loop to continue into deep phase', async () => {
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    const provider = new FakeProvider([
      { text: 'Emitting.', toolCalls: [EMIT_CALL], inputTokens: 200 },
      { text: 'Done in deep.', toolCalls: [], inputTokens: 150 },
    ]);
    const { loop } = makeLoop(engine, provider, conv.rootId, conv.id, BUDGET, {
      useCanonicalVerifier: false,
    });

    const result = await loop.run('start');

    expect(result.endReason).toBe('no_progress');
    expect(result.finalPhase).toBe('deep');
    expect(result.turnCount).toBe(2);
    expect(provider.callLog).toHaveLength(2);
  });

  // ---------------------------------------------------------------------------
  // Budget-forced recon termination + canonical verifier
  // ---------------------------------------------------------------------------

  it('budget-forced recon + canonical verifier: exits with recon_complete_canonical when hypotheses emitted', async () => {
    // phaseRecon=50, reserve=20. Turn 1 spends 40 → remaining=10 < 20 → forced term fires.
    // Forced turn returns emit_hypothesis_list WITH hypotheses → hypothesisStore has entries.
    // With use_canonical_verifier, loop must return recon_complete_canonical instead of
    // continuing into deep phase.
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    const EMIT_WITH_HYPS = {
      id: 'tc-emit-with-hyps',
      name: 'emit_hypothesis_list',
      input: {
        hypotheses: [{
          subsystem: 'auth',
          vulnClass: 'Server-Side Request Forgery',
          location: { file: 'handler.ts' },
          whySuspicious: 'Passes user-controlled URL to fetch without an allowlist.',
          evidencePointers: [{ reconTurn: 1, description: 'fetch(userUrl) with no validation.' }],
          confidence: 'high',
          estimatedSeverity: 'high',
        }],
        reconSummary: 'Budget-forced recon — one SSRF hypothesis emitted before budget guard.',
        unexplored: [],
      },
    };
    const provider = new FakeProvider([
      { text: 'Recon.', toolCalls: [{ id: 'br-1', name: 'branch', input: { hypothesis: 'Checking HTTP headers for injection in auth module.' } }], inputTokens: 40 },
      { text: '', toolCalls: [EMIT_WITH_HYPS], inputTokens: 5 },
      // No third response queued — loop must exit before reaching deep phase.
    ]);
    const budget: ResolvedBudget = {
      ...BUDGET,
      totalInputTokens: 100_000,
      phaseRecon: 50,
      terminationReserveTokens: 20,
    };
    const runId = 'run-canonical-budget-forced-with-hyps';
    const tmpDir = mkdtempSync(join(tmpdir(), 'loci-loop-test-'));
    const hypothesisStore = new HypothesisStore(tmpDir);
    const findings = new FindingTracker({ runId });
    const router = new SupervisorToolRouter({ engine, conversationId: conv.id, findings, hypothesisStore, runId });
    const loop = new SupervisorLoop({
      engine, provider, initialNodeId: conv.rootId, router,
      composePrompt: () => 'sys', budget, models: { supervisor: 'x' },
      hypothesisStore, runId, useCanonicalVerifier: true,
    });

    const result = await loop.run('start');

    expect(result.endReason).toBe('recon_complete_canonical');
    expect(result.finalPhase).toBe('recon');
    // Provider must not have been called a third time (no deep phase entry).
    expect(provider.callLog).toHaveLength(2);
    // Hypothesis store must have the emitted hypothesis.
    expect(hypothesisStore.get()?.hypotheses).toHaveLength(1);
  });

  it('budget-forced recon + canonical verifier: exits with recon_budget_exhausted_no_hypotheses when forced emit fails', async () => {
    // phaseRecon=50, reserve=20. Turn 1 spends 40 → remaining=10 < 20 → forced term fires.
    // Forced turn returns NO tool calls → emergency termination → empty hypothesis list.
    // With use_canonical_verifier, loop must return recon_budget_exhausted_no_hypotheses.
    const engine = makeEngine();
    const conv = engine.createConversation('start');
    const provider = new FakeProvider([
      { text: 'Recon.', toolCalls: [{ id: 'br-1', name: 'branch', input: { hypothesis: 'Checking HTTP headers for injection in auth module.' } }], inputTokens: 40 },
      { text: 'Oops, no idea what to emit.', toolCalls: [], inputTokens: 5 },
      // No third response queued — loop must exit before reaching deep phase.
    ]);
    const budget: ResolvedBudget = {
      ...BUDGET,
      totalInputTokens: 100_000,
      phaseRecon: 50,
      terminationReserveTokens: 20,
    };
    const runId = 'run-canonical-budget-forced-no-hyps';
    const tmpDir = mkdtempSync(join(tmpdir(), 'loci-loop-test-'));
    const hypothesisStore = new HypothesisStore(tmpDir);
    const findings = new FindingTracker({ runId });
    const router = new SupervisorToolRouter({ engine, conversationId: conv.id, findings, hypothesisStore, runId });
    const loop = new SupervisorLoop({
      engine, provider, initialNodeId: conv.rootId, router,
      composePrompt: () => 'sys', budget, models: { supervisor: 'x' },
      hypothesisStore, runId, useCanonicalVerifier: true,
    });

    const result = await loop.run('start');

    expect(result.endReason).toBe('recon_budget_exhausted_no_hypotheses');
    expect(result.finalPhase).toBe('recon');
    expect(result.endMessage).toMatch(/increase total_input_tokens/i);
    // Provider must not have been called a third time.
    expect(provider.callLog).toHaveLength(2);
    // Emergency termination saves empty list.
    expect(hypothesisStore.get()?.hypotheses).toHaveLength(0);
  });
});
