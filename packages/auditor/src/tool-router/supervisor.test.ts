import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SupervisorToolRouter } from './supervisor.js';
import { FindingTracker } from '../findings/tracker.js';
import type { ToolCall } from '@loci/engine';
import type { RouterEngine } from './supervisor.js';
import type { ExecutorBridge } from '../executor-bridge/bridge.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makeEngine(): RouterEngine {
  return {
    branchFrom: vi.fn(() => ({ id: 'branch-node-id' })),
    abandonBranch: vi.fn(),
    setAnchor: vi.fn(),
    createSynthesisNode: vi.fn(() => ({ id: 'synth-node-id' })),
    getNode: vi.fn(() => ({ id: 'current-node', parentId: 'parent-node-id' })),
    getChildren: vi.fn(() => [{ id: 'sibling-1' }, { id: 'sibling-2' }, { id: 'sibling-3' }]),
  };
}

function makeRouter(engine = makeEngine(), executorBridge?: ExecutorBridge) {
  const findings = new FindingTracker({ runId: 'run-test' });
  const router = new SupervisorToolRouter({
    engine,
    conversationId: 'conv-1',
    findings,
    executorBridge,
  });
  return { router, engine, findings };
}

function makeFakeBridge(result: Awaited<ReturnType<ExecutorBridge['run']>>): ExecutorBridge {
  return {
    run: vi.fn(async () => result),
  } as unknown as ExecutorBridge;
}

function call(name: string, input: unknown): ToolCall {
  return { id: `tc-${name}`, name, input };
}

// A valid hypothesis and rationale of ≥ 20 / ≥ 50 chars
const HYPOTHESIS = 'The session cookie may not be rotated after login';
const RATIONALE = 'A'.repeat(50);

const VALID_POC = {
  source: 'req.query.id',
  sink: 'db.query(id)',
  payload: "' OR 1=1 --",
  impact: 'Authentication bypass',
};
const VALID_CITATIONS = [{ file: 'src/auth.ts', line: 1, excerpt: 'x', role: 'sink' }];

// ---------------------------------------------------------------------------
// branch
// ---------------------------------------------------------------------------

describe('SupervisorToolRouter — branch', () => {
  it('uses explicit from_node_id when provided', async () => {
    const { router, engine } = makeRouter();
    router.currentPhase = 'recon';
    const result = await router.dispatch(
      call('branch', { from_node_id: 'parent-node', hypothesis: HYPOTHESIS }),
      'current-node',
    );
    expect(result.isError).toBe(false);
    expect(engine.branchFrom).toHaveBeenCalledWith('parent-node', '', undefined, {}, HYPOTHESIS);
    expect(result.content).toContain('branch-node-id');
    expect(result.content).toContain(HYPOTHESIS);
  });

  it('uses currentNodeId when from_node_id is absent', async () => {
    const { router, engine } = makeRouter();
    const result = await router.dispatch(
      call('branch', { hypothesis: HYPOTHESIS }),
      'current-node',
    );
    expect(result.isError).toBe(false);
    expect(engine.branchFrom).toHaveBeenCalledWith('current-node', '', undefined, {}, HYPOTHESIS);
  });

  it('validation failure: hypothesis too short returns isError', async () => {
    const { router } = makeRouter();
    const result = await router.dispatch(
      call('branch', { hypothesis: 'too short' }),
      'current-node',
    );
    expect(result.isError).toBe(true);
  });

  it('engine error is caught and returned as isError', async () => {
    const engine = makeEngine();
    (engine.branchFrom as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('Node not found: parent-node');
    });
    const { router } = makeRouter(engine);
    const result = await router.dispatch(
      call('branch', { from_node_id: 'missing', hypothesis: HYPOTHESIS }),
      'cur',
    );
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/Node not found/);
  });
});

// ---------------------------------------------------------------------------
// abandon
// ---------------------------------------------------------------------------

describe('SupervisorToolRouter — abandon', () => {
  it('uses explicit node_id when provided', async () => {
    const { router, engine } = makeRouter();
    const result = await router.dispatch(
      call('abandon', { node_id: 'node-x', reason: 'Hit a sanitizer, path is safe' }),
      'cur',
    );
    expect(result.isError).toBe(false);
    expect(engine.abandonBranch).toHaveBeenCalledWith('node-x', 'Hit a sanitizer, path is safe');
  });

  it('uses currentNodeId when node_id is absent', async () => {
    const { router, engine } = makeRouter();
    const result = await router.dispatch(
      call('abandon', { reason: 'Hit a sanitizer, the input is validated upstream' }),
      'current-node',
    );
    expect(result.isError).toBe(false);
    expect(engine.abandonBranch).toHaveBeenCalledWith('current-node', 'Hit a sanitizer, the input is validated upstream');
  });

  it('validation failure: reason too short returns isError', async () => {
    const { router } = makeRouter();
    const result = await router.dispatch(
      call('abandon', { reason: 'short' }),
      'cur',
    );
    expect(result.isError).toBe(true);
  });

  it('engine error is caught and returned as isError', async () => {
    const engine = makeEngine();
    (engine.abandonBranch as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('Node not found: node-x');
    });
    const { router } = makeRouter(engine);
    const result = await router.dispatch(
      call('abandon', { node_id: 'node-x', reason: 'Node is not reachable from attacker' }),
      'cur',
    );
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/Node not found/);
  });
});

// ---------------------------------------------------------------------------
// anchor
// ---------------------------------------------------------------------------

describe('SupervisorToolRouter — anchor', () => {
  it('uses explicit node_id when provided', async () => {
    const { router, engine } = makeRouter();
    const result = await router.dispatch(call('anchor', { node_id: 'anchor-node' }), 'cur');
    expect(result.isError).toBe(false);
    expect(engine.setAnchor).toHaveBeenCalledWith('conv-1', 'anchor-node');
  });

  it('uses currentNodeId when node_id is absent', async () => {
    const { router, engine } = makeRouter();
    const result = await router.dispatch(call('anchor', {}), 'current-node');
    expect(result.isError).toBe(false);
    expect(engine.setAnchor).toHaveBeenCalledWith('conv-1', 'current-node');
  });

  it('engine error is caught and returned as isError', async () => {
    const engine = makeEngine();
    (engine.setAnchor as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('Node does not belong to conversation');
    });
    const { router } = makeRouter(engine);
    const result = await router.dispatch(call('anchor', { node_id: 'foreign-node' }), 'cur');
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/belong to conversation/);
  });
});

// ---------------------------------------------------------------------------
// synthesize
// ---------------------------------------------------------------------------

describe('SupervisorToolRouter — synthesize', () => {
  const SUMMARY = 'B'.repeat(50);

  it('uses explicit source_node_ids when provided', async () => {
    const { router, engine } = makeRouter();
    const result = await router.dispatch(
      call('synthesize', { source_node_ids: ['n1', 'n2'], summary: SUMMARY }),
      'current-node',
    );
    expect(result.isError).toBe(false);
    expect(engine.createSynthesisNode).toHaveBeenCalledWith('current-node', SUMMARY, ['n1', 'n2']);
    expect(result.content).toContain('synth-node-id');
    expect(engine.getNode).not.toHaveBeenCalled();
  });

  it('uses recent siblings when source_node_ids is absent', async () => {
    const { router, engine } = makeRouter();
    const result = await router.dispatch(
      call('synthesize', { summary: SUMMARY }),
      'current-node',
    );
    expect(result.isError).toBe(false);
    expect(engine.getNode).toHaveBeenCalledWith('current-node');
    expect(engine.getChildren).toHaveBeenCalledWith('parent-node-id');
    expect(engine.createSynthesisNode).toHaveBeenCalledWith(
      'current-node', SUMMARY, ['sibling-1', 'sibling-2', 'sibling-3'],
    );
  });

  it('uses children of current node when it is the root (no parentId)', async () => {
    const engine = makeEngine();
    (engine.getNode as ReturnType<typeof vi.fn>).mockReturnValue({ id: 'root-node', parentId: null });
    (engine.getChildren as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: 'child-1' }, { id: 'child-2' },
    ]);
    const { router } = makeRouter(engine);
    const result = await router.dispatch(
      call('synthesize', { summary: SUMMARY }),
      'root-node',
    );
    expect(result.isError).toBe(false);
    expect(engine.getChildren).toHaveBeenCalledWith('root-node');
    expect(engine.createSynthesisNode).toHaveBeenCalledWith(
      'root-node', SUMMARY, ['child-1', 'child-2'],
    );
  });

  it('validation failure: summary too short returns isError', async () => {
    const { router } = makeRouter();
    const result = await router.dispatch(
      call('synthesize', { source_node_ids: ['n1', 'n2'], summary: 'too short' }),
      'cur',
    );
    expect(result.isError).toBe(true);
  });

  it('engine error is caught and returned as isError', async () => {
    const engine = makeEngine();
    (engine.createSynthesisNode as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('Reference node not found: n1');
    });
    const { router } = makeRouter(engine);
    const result = await router.dispatch(
      call('synthesize', { source_node_ids: ['n1', 'n2'], summary: SUMMARY }),
      'cur',
    );
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/not found/);
  });
});

// ---------------------------------------------------------------------------
// record_finding — phase guard
// ---------------------------------------------------------------------------

describe('SupervisorToolRouter — record_finding phase guard', () => {
  const validFinding = {
    attack_class: 'sqli',
    severity: 'high',
    description: 'A'.repeat(50),
    poc: VALID_POC,
    citations: VALID_CITATIONS,
  };

  it('returns isError when called during recon phase', async () => {
    const { router } = makeRouter();
    router.currentPhase = 'recon';
    const result = await router.dispatch(call('record_finding', validFinding), 'cur');
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/recon/);
  });

  it('returns isError when called during complete phase', async () => {
    const { router } = makeRouter();
    router.currentPhase = 'complete';
    const result = await router.dispatch(call('record_finding', validFinding), 'cur');
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/complete/);
  });

  it('succeeds when called during deep phase', async () => {
    const { router } = makeRouter();
    router.currentPhase = 'deep';
    const result = await router.dispatch(call('record_finding', validFinding), 'node-1');
    expect(result.isError).toBe(false);
    expect(result.content).toContain('run-test-finding-1');
  });

  it('succeeds when called during chain phase', async () => {
    const { router, findings } = makeRouter();
    router.currentPhase = 'chain';
    const result = await router.dispatch(call('record_finding', validFinding), 'node-2');
    expect(result.isError).toBe(false);
    const stored = findings.getAll();
    expect(stored[0].phase).toBe('chain');
    expect(stored[0].nodeId).toBe('node-2');
  });

  it('validation failure: missing required poc fields returns isError', async () => {
    const { router } = makeRouter();
    router.currentPhase = 'deep';
    const result = await router.dispatch(
      call('record_finding', { attack_class: 'sqli', severity: 'high', description: 'A'.repeat(50), citations: VALID_CITATIONS }),
      'cur',
    );
    expect(result.isError).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// advance_phase
// ---------------------------------------------------------------------------

describe('SupervisorToolRouter — advance_phase', () => {
  it('happy path: updates currentPhase and returns success', async () => {
    const { router } = makeRouter();
    router.advancePhaseInternal('deep'); // skip recon (blocked for advance_phase)
    const result = await router.dispatch(
      call('advance_phase', { to_phase: 'chain', rationale: RATIONALE }),
      'cur',
    );
    expect(result.isError).toBe(false);
    expect(router.currentPhase).toBe('chain');
    expect(result.content).toContain('chain');
  });

  it('can advance through all phases in sequence (deep → chain → complete)', async () => {
    const { router } = makeRouter();
    router.advancePhaseInternal('deep'); // skip recon (advance_phase to deep is blocked during recon)
    await router.dispatch(call('advance_phase', { to_phase: 'chain', rationale: RATIONALE }), 'c');
    expect(router.currentPhase).toBe('chain');
    await router.dispatch(call('advance_phase', { to_phase: 'complete', rationale: RATIONALE }), 'c');
    expect(router.currentPhase).toBe('complete');
  });

  it('advance_phase to deep is blocked during recon (use emit_hypothesis_list instead)', async () => {
    const { router } = makeRouter();
    const result = await router.dispatch(
      call('advance_phase', { to_phase: 'deep', rationale: RATIONALE }),
      'cur',
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('emit_hypothesis_list');
  });

  it('validation failure: rationale too short returns isError', async () => {
    const { router } = makeRouter();
    const result = await router.dispatch(
      call('advance_phase', { to_phase: 'deep', rationale: 'short' }),
      'cur',
    );
    expect(result.isError).toBe(true);
  });

  it('validation failure: invalid to_phase returns isError', async () => {
    const { router } = makeRouter();
    const result = await router.dispatch(
      call('advance_phase', { to_phase: 'invalid', rationale: RATIONALE }),
      'cur',
    );
    expect(result.isError).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Unknown tool
// ---------------------------------------------------------------------------

describe('SupervisorToolRouter — unknown tool', () => {
  it('returns isError for an unknown tool name', async () => {
    const { router } = makeRouter();
    const result = await router.dispatch(call('ask_executor', { question: 'Q?' }), 'cur');
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/ask_executor/);
  });

  it('toolNames does not include ask_executor', () => {
    const { router } = makeRouter();
    expect(router.toolNames).not.toContain('ask_executor');
  });

  it('toolNames contains all six implemented handlers', () => {
    const { router } = makeRouter();
    const expected = ['branch', 'abandon', 'anchor', 'synthesize', 'record_finding', 'advance_phase'];
    for (const name of expected) {
      expect(router.toolNames).toContain(name);
    }
    expect(router.toolNames).toHaveLength(6);
  });
});

// ---------------------------------------------------------------------------
// toolUseId passthrough
// ---------------------------------------------------------------------------

describe('SupervisorToolRouter — toolUseId passthrough', () => {
  it('result.toolUseId matches call.id', async () => {
    const { router } = makeRouter();
    const c: ToolCall = { id: 'my-call-id', name: 'anchor', input: { node_id: 'n' } };
    const result = await router.dispatch(c, 'cur');
    expect(result.toolUseId).toBe('my-call-id');
  });
});

// ---------------------------------------------------------------------------
// ask_executor
// ---------------------------------------------------------------------------

describe('SupervisorToolRouter — ask_executor', () => {
  const TASK = 'Read auth/session.ts and check for session fixation vulnerabilities.';

  it('delegates to bridge and includes summary and stats in result', async () => {
    const bridge = makeFakeBridge({
      summary: 'Session token not rotated on login.',
      inputTokens: 1000,
      outputTokens: 500,
      toolCallCount: 3,
      budgetExceeded: false,
    });
    const { router } = makeRouter(makeEngine(), bridge);
    const result = await router.dispatch(call('ask_executor', { question: TASK }), 'node-5');
    expect(result.isError).toBe(false);
    expect(result.content).toContain('Session token not rotated on login.');
    expect(result.content).toContain('3 tool calls');
    expect(result.content).toContain('1000 in, 500 out');
  });

  it('passes parentNodeId from currentNodeId to bridge.run', async () => {
    const bridge = makeFakeBridge({
      summary: 'ok',
      inputTokens: 100,
      outputTokens: 50,
      toolCallCount: 1,
      budgetExceeded: false,
    });
    const { router } = makeRouter(makeEngine(), bridge);
    await router.dispatch(call('ask_executor', { question: TASK }), 'parent-node-xyz');
    expect(bridge.run).toHaveBeenCalledWith(
      expect.objectContaining({ parentNodeId: 'parent-node-xyz' }),
    );
  });

  it('includes budget exceeded note when bridge reports budget exceeded', async () => {
    const bridge = makeFakeBridge({
      summary: 'Partial result.',
      inputTokens: 40_000,
      outputTokens: 15_000,
      toolCallCount: 10,
      budgetExceeded: true,
    });
    const { router } = makeRouter(makeEngine(), bridge);
    const result = await router.dispatch(call('ask_executor', { question: TASK }), 'n');
    expect(result.isError).toBe(false);
    expect(result.content).toContain('[budget exceeded]');
  });

  it('returns isError when no bridge is configured', async () => {
    const { router } = makeRouter();
    const result = await router.dispatch(call('ask_executor', { question: TASK }), 'n');
    expect(result.isError).toBe(true);
    // Schema is present (all tools share the canonical schema map), but the
    // handler gate checks for the bridge and returns an error.
    expect(result.content).toMatch(/ask_executor/);
  });

  it('toolNames includes ask_executor when bridge is provided', () => {
    const bridge = makeFakeBridge({
      summary: '',
      inputTokens: 0,
      outputTokens: 0,
      toolCallCount: 0,
      budgetExceeded: false,
    });
    const { router } = makeRouter(makeEngine(), bridge);
    expect(router.toolNames).toContain('ask_executor');
    expect(router.toolNames).toHaveLength(7);
  });

  it('validation failure: question too short returns isError', async () => {
    const bridge = makeFakeBridge({
      summary: '',
      inputTokens: 0,
      outputTokens: 0,
      toolCallCount: 0,
      budgetExceeded: false,
    });
    const { router } = makeRouter(makeEngine(), bridge);
    const result = await router.dispatch(call('ask_executor', { question: 'short' }), 'n');
    expect(result.isError).toBe(true);
  });

  it('round-trip: question field passes; task field (old schema) fails', async () => {
    const bridge = makeFakeBridge({
      summary: 'ok',
      inputTokens: 100,
      outputTokens: 50,
      toolCallCount: 1,
      budgetExceeded: false,
    });
    const { router } = makeRouter(makeEngine(), bridge);

    const ok = await router.dispatch(
      call('ask_executor', { question: 'Check auth/session.ts for session fixation vulnerabilities.' }),
      'n',
    );
    expect(ok.isError).toBe(false);

    const fail = await router.dispatch(
      call('ask_executor', { task: 'Check auth/session.ts for session fixation vulnerabilities.' }),
      'n',
    );
    expect(fail.isError).toBe(true);
    expect(fail.content).toContain('question');
  });
});

// ---------------------------------------------------------------------------
// Schema source integrity
// ---------------------------------------------------------------------------

describe('SupervisorToolRouter — schema source', () => {
  it('ask_executor schema requires question, not task', async () => {
    const bridge = makeFakeBridge({
      summary: '',
      inputTokens: 0,
      outputTokens: 0,
      toolCallCount: 0,
      budgetExceeded: false,
    });
    const { router } = makeRouter(makeEngine(), bridge);
    // Input with 'task' should fail; input with 'question' should pass
    const withTask = await router.dispatch(
      call('ask_executor', { task: 'a long enough question here to exceed twenty characters' }),
      'n',
    );
    const withQuestion = await router.dispatch(
      call('ask_executor', { question: 'a long enough question here to exceed twenty characters' }),
      'n',
    );
    expect(withTask.isError).toBe(true);
    expect(withQuestion.isError).toBe(false);
  });
});
