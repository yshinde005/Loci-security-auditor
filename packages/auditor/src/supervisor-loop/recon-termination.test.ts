import { describe, it, expect, beforeEach } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { createEngine } from '@loci/engine';
import { SupervisorLoop } from './loop.js';
import { SupervisorToolRouter } from '../tool-router/supervisor.js';
import { FindingTracker } from '../findings/tracker.js';
import { HypothesisStore } from '../hypothesis-store.js';
import { SpendTracker } from './spend-tracker.js';
import { FakeProvider } from '../test-utils/fake-provider.js';
import type { ResolvedBudget } from './budget.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const EMIT_CALL = {
  id: 'tc-emit-1',
  name: 'emit_hypothesis_list',
  input: {
    hypotheses: [
      {
        subsystem: 'auth',
        vulnClass: 'JWT alg confusion',
        location: { file: 'auth/verify.go' },
        whySuspicious: 'alg field is user-controlled',
        evidencePointers: [{ reconTurn: 2, description: 'Found alg read from header' }],
        confidence: 'medium' as const,
        estimatedSeverity: 'high' as const,
      },
    ],
    reconSummary: 'Covered 3 subsystems.',
    unexplored: [],
  },
};

function makeEnv(opts?: { tmpDir?: string; runId?: string }) {
  const engine = createEngine(':memory:');
  const conv = engine.createConversation('start');
  const runId = opts?.runId ?? 'run-test-term';
  const tmpDir = opts?.tmpDir ?? mkdtempSync(join(tmpdir(), 'loci-term-test-'));
  const hypothesisStore = new HypothesisStore(tmpDir);
  const findings = new FindingTracker({ runId });
  const spend = new SpendTracker();

  const router = new SupervisorToolRouter({
    engine,
    conversationId: conv.id,
    findings,
    hypothesisStore,
    runId,
  });

  return { engine, conv, runId, tmpDir, hypothesisStore, findings, spend, router };
}

function makeLoop(
  env: ReturnType<typeof makeEnv>,
  provider: FakeProvider,
  budget: ResolvedBudget,
): SupervisorLoop {
  return new SupervisorLoop({
    engine: env.engine,
    provider,
    initialNodeId: env.conv.rootId,
    router: env.router,
    composePrompt: () => 'system',
    budget,
    models: { supervisor: 'claude-test' },
    spend: env.spend,
    hypothesisStore: env.hypothesisStore,
    runId: env.runId,
  });
}

const AMPLE_BUDGET: ResolvedBudget = {
  totalInputTokens: 100_000,
  phaseRecon: 50_000,
  phaseDeep: 30_000,
  phaseChain: 20_000,
  perNodeExecutorCalls: 5,
  perFindingVerifications: 3,
  terminationReserveTokens: 8_000,
};

// ---------------------------------------------------------------------------
// Self-initiated termination
// ---------------------------------------------------------------------------

describe('self-initiated recon termination', () => {
  it('transitions to deep phase when supervisor calls emit_hypothesis_list', async () => {
    const env = makeEnv();
    const provider = new FakeProvider([
      { text: 'I have enough to emit.', toolCalls: [EMIT_CALL], inputTokens: 500 },
      // deep phase turn — no tool calls, ends with no_progress
      { text: 'Deep analysis beginning.', toolCalls: [], inputTokens: 100 },
    ]);

    const loop = makeLoop(env, provider, AMPLE_BUDGET);
    const result = await loop.run('start');

    expect(env.router.currentPhase).toBe('deep');
    expect(result.endReason).toBe('no_progress');
    expect(result.finalPhase).toBe('deep');
  });

  it('persists recon-output.json after self-initiated emit', async () => {
    const env = makeEnv();
    const provider = new FakeProvider([
      { text: '', toolCalls: [EMIT_CALL], inputTokens: 500 },
      { text: 'done', toolCalls: [], inputTokens: 50 },
    ]);

    const loop = makeLoop(env, provider, AMPLE_BUDGET);
    await loop.run('start');

    const outPath = join(env.tmpDir, env.runId, 'recon-output.json');
    expect(existsSync(outPath)).toBe(true);

    const parsed = JSON.parse(readFileSync(outPath, 'utf-8'));
    expect(parsed.hypotheses).toHaveLength(1);
    expect(parsed.hypotheses[0].id).toBe('h_001');
  });

  it('records the emit tool call in turn log (toolCallNames)', async () => {
    const logEvents: unknown[] = [];
    const env = makeEnv();
    const provider = new FakeProvider([
      { text: '', toolCalls: [EMIT_CALL], inputTokens: 500 },
      { text: 'done', toolCalls: [], inputTokens: 50 },
    ]);

    const loop = new SupervisorLoop({
      engine: env.engine,
      provider,
      initialNodeId: env.conv.rootId,
      router: env.router,
      composePrompt: () => 'system',
      budget: AMPLE_BUDGET,
      models: { supervisor: 'claude-test' },
      spend: env.spend,
      hypothesisStore: env.hypothesisStore,
      runId: env.runId,
      logger: {
        log: (e) => logEvents.push(e),
        close: () => {},
      },
    });

    await loop.run('start');

    const dispatchEvents = logEvents.filter(
      (e) => (e as { type: string }).type === 'tool_dispatch' &&
              (e as { toolName: string }).toolName === 'emit_hypothesis_list',
    );
    expect(dispatchEvents).toHaveLength(1);
  });

  it('getActiveTools returns emit_hypothesis_list only during recon', () => {
    const env = makeEnv();
    const reconTools = env.router.getActiveTools('recon');
    const deepTools = env.router.getActiveTools('deep');

    const reconNames = reconTools.map((t) => t.name);
    const deepNames = deepTools.map((t) => t.name);

    expect(reconNames).toContain('emit_hypothesis_list');
    expect(deepNames).not.toContain('emit_hypothesis_list');
  });
});

// ---------------------------------------------------------------------------
// Budget-forced termination
// ---------------------------------------------------------------------------

describe('budget-forced recon termination', () => {
  // phaseRecon=10000, reserve=8000. After a turn spending 3001 tokens:
  // remaining = 10000 - 3001 = 6999 < 8000 → forced term fires next iteration.
  // Turn 1 must call a tool (branch) to keep the loop alive past the first turn.
  const TIGHT_BUDGET: ResolvedBudget = {
    totalInputTokens: 100_000,
    phaseRecon: 10_000,
    phaseDeep: 50_000,
    phaseChain: 20_000,
    perNodeExecutorCalls: 5,
    perFindingVerifications: 3,
    terminationReserveTokens: 8_000,
  };

  const BRANCH_CALL = {
    id: 'tc-branch-term',
    name: 'branch',
    input: { hypothesis: 'Checking auth module during recon for potential vulnerabilities in token validation.' },
  };

  it('injects synthetic user message and runs forced turn', async () => {
    const env = makeEnv();
    const provider = new FakeProvider([
      { text: 'Mapped the codebase.', toolCalls: [BRANCH_CALL], inputTokens: 3_001 },
      { text: '', toolCalls: [EMIT_CALL], inputTokens: 200 },
      { text: 'Deep analysis.', toolCalls: [], inputTokens: 50 },
    ]);

    const loop = makeLoop(env, provider, TIGHT_BUDGET);
    const result = await loop.run('start');

    expect(env.router.currentPhase).toBe('deep');
    expect(result.finalPhase).toBe('deep');
    expect(existsSync(join(env.tmpDir, env.runId, 'recon-output.json'))).toBe(true);
  });

  it('forced turn carries toolChoice: { type: tool, name: emit_hypothesis_list }', async () => {
    const env = makeEnv();
    const provider = new FakeProvider([
      { text: 'done mapping.', toolCalls: [BRANCH_CALL], inputTokens: 3_001 },
      { text: '', toolCalls: [EMIT_CALL], inputTokens: 200 },
      { text: '', toolCalls: [], inputTokens: 50 },
    ]);

    const loop = makeLoop(env, provider, TIGHT_BUDGET);
    await loop.run('start');

    // callLog[0]=turn1, callLog[1]=forced turn
    const forcedTurnCall = provider.callLog[1];
    expect(forcedTurnCall.toolChoice).toEqual({
      type: 'tool',
      name: 'emit_hypothesis_list',
    });
  });

  it('synthetic user node is persisted with synthetic metadata', async () => {
    const env = makeEnv();
    const provider = new FakeProvider([
      { text: 'done.', toolCalls: [BRANCH_CALL], inputTokens: 3_001 },
      { text: '', toolCalls: [EMIT_CALL], inputTokens: 200 },
      { text: '', toolCalls: [], inputTokens: 50 },
    ]);

    const loop = makeLoop(env, provider, TIGHT_BUDGET);
    await loop.run('start');

    const allNodes: Array<{ id: string; role: string; metadata: Record<string, unknown> }> = [];
    function walk(nodeId: string) {
      const node = env.engine.getNode(nodeId);
      allNodes.push(node as typeof allNodes[number]);
      for (const child of env.engine.getChildren(nodeId)) {
        walk(child.id);
      }
    }
    walk(env.conv.rootId);

    const syntheticNode = allNodes.find(
      (n) => n.role === 'user' && (n.metadata as { synthetic?: boolean }).synthetic === true,
    );
    expect(syntheticNode).toBeDefined();
    expect((syntheticNode!.metadata as { syntheticReason?: string }).syntheticReason).toBe(
      'budget-forced-termination',
    );
  });

  it('forced turn tools list includes emit_hypothesis_list', async () => {
    const env = makeEnv();
    const provider = new FakeProvider([
      { text: 'done.', toolCalls: [BRANCH_CALL], inputTokens: 3_001 },
      { text: '', toolCalls: [EMIT_CALL], inputTokens: 200 },
      { text: '', toolCalls: [], inputTokens: 50 },
    ]);

    const loop = makeLoop(env, provider, TIGHT_BUDGET);
    await loop.run('start');

    const forcedTurnTools = provider.callLog[1].tools ?? [];
    expect(forcedTurnTools.map((t) => t.name)).toContain('emit_hypothesis_list');
  });

  it('forced turn emits a supervisor_turn log event with forced:true and sequential turn number', async () => {
    const logEvents: unknown[] = [];
    const env = makeEnv();
    const provider = new FakeProvider([
      { text: 'Mapped the codebase.', toolCalls: [BRANCH_CALL], inputTokens: 3_001 },
      { text: '', toolCalls: [EMIT_CALL], inputTokens: 200 },
      { text: 'Deep.', toolCalls: [], inputTokens: 50 },
    ]);

    const loop = new SupervisorLoop({
      engine: env.engine,
      provider,
      initialNodeId: env.conv.rootId,
      router: env.router,
      composePrompt: () => 'system',
      budget: TIGHT_BUDGET,
      models: { supervisor: 'claude-test' },
      spend: env.spend,
      hypothesisStore: env.hypothesisStore,
      runId: env.runId,
      logger: {
        log: (e) => logEvents.push(e),
        close: () => {},
      },
    });

    await loop.run('start');

    const turnEvents = logEvents.filter(
      (e) => (e as { type: string }).type === 'supervisor_turn',
    ) as Array<{ type: string; turn: number; phase: string; forced?: boolean }>;

    // Turn 1 ran, forced turn is sequential (turn 2)
    const forcedEvent = turnEvents.find((e) => e.forced === true);
    expect(forcedEvent).toBeDefined();
    expect(forcedEvent!.turn).toBe(2);
    expect(forcedEvent!.phase).toBe('recon');

    // Turn numbers are sequential: 1, 2, 3 (no gaps)
    const turnNumbers = turnEvents.map((e) => e.turn).sort((a, b) => a - b);
    expect(turnNumbers).toEqual([1, 2, 3]);
  });
});

// ---------------------------------------------------------------------------
// Emergency termination (forced turn produces no emit call)
// ---------------------------------------------------------------------------

describe('emergency termination', () => {
  const TIGHT_BUDGET: ResolvedBudget = {
    totalInputTokens: 100_000,
    phaseRecon: 10_000,
    phaseDeep: 50_000,
    phaseChain: 20_000,
    perNodeExecutorCalls: 5,
    perFindingVerifications: 3,
    terminationReserveTokens: 8_000,
  };

  const BRANCH_CALL = {
    id: 'tc-branch-emerg',
    name: 'branch',
    input: { hypothesis: 'Checking auth module during recon for potential vulnerabilities in token validation.' },
  };

  it('falls back to empty HypothesisList when model ignores tool_choice', async () => {
    const logEvents: Array<{ type: string }> = [];
    const env = makeEnv();

    // Turn 1: normal turn with tool call (keeps loop alive past first iteration)
    // Turn 2 (forced): model returns no tool calls (ignores tool_choice)
    // Turn 3: deep phase, ends with no_progress
    const provider = new FakeProvider([
      { text: 'done.', toolCalls: [BRANCH_CALL], inputTokens: 3_001 },
      { text: 'I choose not to emit.', toolCalls: [], inputTokens: 100 }, // disobeys
      { text: '', toolCalls: [], inputTokens: 50 },
    ]);

    const loop = new SupervisorLoop({
      engine: env.engine,
      provider,
      initialNodeId: env.conv.rootId,
      router: env.router,
      composePrompt: () => 'system',
      budget: TIGHT_BUDGET,
      models: { supervisor: 'claude-test' },
      spend: env.spend,
      hypothesisStore: env.hypothesisStore,
      runId: env.runId,
      logger: {
        log: (e) => logEvents.push(e as { type: string }),
        close: () => {},
      },
    });

    await loop.run('start');

    // EMERGENCY_TERMINATION event logged
    const emergencyEvent = logEvents.find((e) => e.type === 'EMERGENCY_TERMINATION');
    expect(emergencyEvent).toBeDefined();

    // Empty hypothesis list persisted
    const outPath = join(env.tmpDir, env.runId, 'recon-output.json');
    expect(existsSync(outPath)).toBe(true);
    const parsed = JSON.parse(readFileSync(outPath, 'utf-8'));
    expect(parsed.hypotheses).toHaveLength(0);
    expect(parsed.reconSummary).toContain('Emergency termination');
  });

  it('advances to deep phase even after emergency termination', async () => {
    const env = makeEnv();
    const provider = new FakeProvider([
      { text: 'done.', toolCalls: [BRANCH_CALL], inputTokens: 3_001 },
      { text: 'refusing to emit', toolCalls: [], inputTokens: 100 },
      { text: '', toolCalls: [], inputTokens: 50 },
    ]);

    const loop = makeLoop(env, provider, TIGHT_BUDGET);
    await loop.run('start');

    expect(env.router.currentPhase).toBe('deep');
  });
});
