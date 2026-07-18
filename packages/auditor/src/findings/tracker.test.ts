import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FindingTracker } from './tracker.js';
import type { FindingInput } from './tracker.js';

const VALID_POC = {
  source: 'req.query.id',
  sink: 'db.query(id)',
  payload: "' OR 1=1 --",
  impact: 'Authentication bypass',
};

const VALID_CITATIONS = [
  { file: 'src/auth.ts', line: 42, excerpt: 'db.query(id)', role: 'sink' },
];

function makeInput(overrides: Partial<FindingInput> = {}): FindingInput {
  return {
    attack_class: 'sqli',
    severity: 'high',
    description: 'A'.repeat(50),
    poc: { ...VALID_POC },
    citations: VALID_CITATIONS,
    ...overrides,
  };
}

describe('FindingTracker', () => {
  describe('record', () => {
    it('records a valid finding with correct id format', () => {
      const tracker = new FindingTracker({ runId: 'run-abc' });
      const f = tracker.record(makeInput(), { nodeId: 'node-1', phase: 'deep' });
      expect(f.id).toBe('run-abc-finding-1');
    });

    it('preserves severity when all PoC fields are valid', () => {
      const tracker = new FindingTracker({ runId: 'r' });
      const f = tracker.record(makeInput({ severity: 'critical' }), { nodeId: 'n', phase: 'deep' });
      expect(f.severity).toBe('critical');
      expect(f.verification.status).toBe('unverified');
      expect(f.verification.notes).toBeUndefined();
    });

    it('auto-downgrades to info when poc.source is empty', () => {
      const tracker = new FindingTracker({ runId: 'r' });
      const f = tracker.record(
        makeInput({ poc: { ...VALID_POC, source: '' } }),
        { nodeId: 'n', phase: 'deep' },
      );
      expect(f.severity).toBe('info');
      expect(f.verification.status).toBe('unverified');
      expect(f.verification.notes).toMatch(/auto-downgraded/);
      expect(f.verification.notes).toMatch(/source/);
    });

    it('auto-downgrades when poc.sink is empty', () => {
      const tracker = new FindingTracker({ runId: 'r' });
      const f = tracker.record(
        makeInput({ poc: { ...VALID_POC, sink: '' } }),
        { nodeId: 'n', phase: 'chain' },
      );
      expect(f.severity).toBe('info');
      expect(f.verification.notes).toMatch(/sink/);
    });

    it('auto-downgrades when poc.payload is empty', () => {
      const tracker = new FindingTracker({ runId: 'r' });
      const f = tracker.record(
        makeInput({ poc: { ...VALID_POC, payload: '' } }),
        { nodeId: 'n', phase: 'deep' },
      );
      expect(f.severity).toBe('info');
      expect(f.verification.notes).toMatch(/payload/);
    });

    it('auto-downgrades when poc.impact is empty', () => {
      const tracker = new FindingTracker({ runId: 'r' });
      const f = tracker.record(
        makeInput({ poc: { ...VALID_POC, impact: '' } }),
        { nodeId: 'n', phase: 'deep' },
      );
      expect(f.severity).toBe('info');
      expect(f.verification.notes).toMatch(/impact/);
    });

    it('auto-downgrades when poc field is placeholder: "TODO"', () => {
      const tracker = new FindingTracker({ runId: 'r' });
      const f = tracker.record(
        makeInput({ poc: { ...VALID_POC, payload: 'TODO' } }),
        { nodeId: 'n', phase: 'deep' },
      );
      expect(f.severity).toBe('info');
      expect(f.verification.notes).toMatch(/payload/);
    });

    it.each(['tbd', 'TBD', 'unknown', 'UNKNOWN', 'n/a', 'N/A', 'placeholder', 'PLACEHOLDER'])(
      'auto-downgrades on placeholder value "%s"',
      (val) => {
        const tracker = new FindingTracker({ runId: 'r' });
        const f = tracker.record(
          makeInput({ poc: { ...VALID_POC, impact: val } }),
          { nodeId: 'n', phase: 'deep' },
        );
        expect(f.severity).toBe('info');
      },
    );

    it('names all incomplete PoC fields in the downgrade note', () => {
      const tracker = new FindingTracker({ runId: 'r' });
      const f = tracker.record(
        makeInput({ poc: { source: '', sink: 'TODO', payload: 'real payload', impact: '' } }),
        { nodeId: 'n', phase: 'deep' },
      );
      expect(f.severity).toBe('info');
      expect(f.verification.notes).toMatch(/source/);
      expect(f.verification.notes).toMatch(/sink/);
      expect(f.verification.notes).toMatch(/impact/);
      expect(f.verification.notes).not.toMatch(/payload/);
    });

    it('auto-downgrades when poc.intermediate is a placeholder (chain findings)', () => {
      const tracker = new FindingTracker({ runId: 'r' });
      const f = tracker.record(
        makeInput({ poc: { ...VALID_POC, intermediate: 'TODO' } }),
        { nodeId: 'n', phase: 'chain' },
      );
      expect(f.severity).toBe('info');
      expect(f.verification.status).toBe('unverified');
      expect(f.verification.notes).toMatch(/intermediate/);
    });

    it('does not downgrade when poc.intermediate is absent (non-chain findings unaffected)', () => {
      const tracker = new FindingTracker({ runId: 'r' });
      const f = tracker.record(makeInput({ severity: 'critical' }), { nodeId: 'n', phase: 'deep' });
      expect(f.severity).toBe('critical');
      expect(f.verification.notes).toBeUndefined();
    });

    it('attaches nodeId and phase from opts', () => {
      const tracker = new FindingTracker({ runId: 'r' });
      const f = tracker.record(makeInput(), { nodeId: 'node-xyz', phase: 'chain' });
      expect(f.nodeId).toBe('node-xyz');
      expect(f.phase).toBe('chain');
      expect(f.runId).toBe('r');
    });

    it('sets createdAt to a recent unix millisecond timestamp', () => {
      const before = Date.now();
      const tracker = new FindingTracker({ runId: 'r' });
      const f = tracker.record(makeInput(), { nodeId: 'n', phase: 'deep' });
      const after = Date.now();
      expect(f.createdAt).toBeGreaterThanOrEqual(before);
      expect(f.createdAt).toBeLessThanOrEqual(after);
    });

    it('sequence increments per tracker instance (independent instances)', () => {
      const t1 = new FindingTracker({ runId: 'run-a' });
      const t2 = new FindingTracker({ runId: 'run-b' });
      t1.record(makeInput(), { nodeId: 'n', phase: 'deep' });
      t2.record(makeInput(), { nodeId: 'n', phase: 'deep' });
      t1.record(makeInput(), { nodeId: 'n', phase: 'deep' });
      expect(t1.getAll()[1].id).toBe('run-a-finding-2');
      expect(t2.getAll()[0].id).toBe('run-b-finding-1');
    });
  });

  describe('getAll', () => {
    it('returns findings in insertion order', () => {
      const tracker = new FindingTracker({ runId: 'r' });
      tracker.record(makeInput({ severity: 'high' }), { nodeId: 'n', phase: 'deep' });
      tracker.record(makeInput({ severity: 'low' }), { nodeId: 'n', phase: 'deep' });
      tracker.record(makeInput({ severity: 'critical' }), { nodeId: 'n', phase: 'chain' });
      const all = tracker.getAll();
      expect(all).toHaveLength(3);
      expect(all[0].id).toBe('r-finding-1');
      expect(all[1].id).toBe('r-finding-2');
      expect(all[2].id).toBe('r-finding-3');
    });

    it('returns empty array when no findings recorded', () => {
      const tracker = new FindingTracker({ runId: 'r' });
      expect(tracker.getAll()).toEqual([]);
    });

    it('returns a copy — mutations do not affect the store', () => {
      const tracker = new FindingTracker({ runId: 'r' });
      tracker.record(makeInput(), { nodeId: 'n', phase: 'deep' });
      const all = tracker.getAll();
      all.pop();
      expect(tracker.getAll()).toHaveLength(1);
    });
  });

  describe('disk persistence', () => {
    it('appends to findings.jsonl when outputDir is set', () => {
      const dir = mkdtempSync(join(tmpdir(), 'tracker-test-'));
      const tracker = new FindingTracker({ runId: 'run-test', outputDir: dir });
      const f = tracker.record(makeInput(), { nodeId: 'n', phase: 'verify' });
      const filePath = join(dir, 'findings.jsonl');
      expect(existsSync(filePath)).toBe(true);
      const lines = readFileSync(filePath, 'utf-8').trim().split('\n');
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ id: f.id, severity: f.severity });
    });

    it('writes nothing to disk when outputDir is absent', () => {
      // No outputDir → pure in-memory; no findings.jsonl anywhere
      const tracker = new FindingTracker({ runId: 'run-test' });
      tracker.record(makeInput(), { nodeId: 'n', phase: 'verify' });
      // If this had written to disk it would be somewhere we can't predict, but
      // we can verify the in-memory path is clean and no exception was thrown.
      expect(tracker.getAll()).toHaveLength(1);
    });

    it('multiple records produce multiple JSONL lines in insertion order', () => {
      const dir = mkdtempSync(join(tmpdir(), 'tracker-test-'));
      const tracker = new FindingTracker({ runId: 'run-test', outputDir: dir });
      tracker.record(makeInput({ severity: 'high' }), { nodeId: 'n', phase: 'verify' });
      tracker.record(makeInput({ severity: 'low' }), { nodeId: 'n', phase: 'verify' });
      tracker.record(makeInput({ severity: 'critical' }), { nodeId: 'n', phase: 'verify' });
      const lines = readFileSync(join(dir, 'findings.jsonl'), 'utf-8').trim().split('\n');
      expect(lines).toHaveLength(3);
      expect(JSON.parse(lines[0]!).id).toBe('run-test-finding-1');
      expect(JSON.parse(lines[1]!).id).toBe('run-test-finding-2');
      expect(JSON.parse(lines[2]!).id).toBe('run-test-finding-3');
    });

    it('disk record reflects auto-downgraded severity, not original severity', () => {
      const dir = mkdtempSync(join(tmpdir(), 'tracker-test-'));
      const tracker = new FindingTracker({ runId: 'run-test', outputDir: dir });
      // placeholder PoC source triggers downgrade: high → info
      tracker.record(
        makeInput({ severity: 'high', poc: { ...VALID_POC, source: 'TODO' } }),
        { nodeId: 'n', phase: 'verify' },
      );
      const line = JSON.parse(readFileSync(join(dir, 'findings.jsonl'), 'utf-8').trim());
      expect(line.severity).toBe('info');
      expect(line.verification.status).toBe('unverified');
      expect(line.verification.notes).toMatch(/auto-downgraded/);
    });
  });

  describe('getById', () => {
    it('returns the correct finding by id', () => {
      const tracker = new FindingTracker({ runId: 'r' });
      tracker.record(makeInput(), { nodeId: 'n', phase: 'deep' });
      tracker.record(makeInput({ severity: 'low' }), { nodeId: 'n', phase: 'deep' });
      const f = tracker.getById('r-finding-2');
      expect(f?.id).toBe('r-finding-2');
      expect(f?.severity).toBe('low');
    });

    it('returns undefined for an unknown id', () => {
      const tracker = new FindingTracker({ runId: 'r' });
      expect(tracker.getById('r-finding-99')).toBeUndefined();
    });

    it('returns undefined on an empty tracker', () => {
      const tracker = new FindingTracker({ runId: 'r' });
      expect(tracker.getById('anything')).toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------
// bypass_variant_type propagation
// ---------------------------------------------------------------------------

describe('FindingTracker — bypass_variant_type propagation', () => {
  it('bypass_variant_type "bypass" is preserved in the recorded finding', () => {
    const tracker = new FindingTracker({ runId: 'r' });
    const f = tracker.record(
      makeInput({ bypass_variant_type: 'bypass' }),
      { nodeId: 'n', phase: 'verify' },
    );
    expect(f.bypass_variant_type).toBe('bypass');
  });

  it('bypass_variant_type "rediscovery" is preserved in the recorded finding', () => {
    const tracker = new FindingTracker({ runId: 'r' });
    const f = tracker.record(
      makeInput({ bypass_variant_type: 'rediscovery' }),
      { nodeId: 'n', phase: 'verify' },
    );
    expect(f.bypass_variant_type).toBe('rediscovery');
  });

  it('bypass_variant_type "unclear" is preserved in the recorded finding', () => {
    const tracker = new FindingTracker({ runId: 'r' });
    const f = tracker.record(
      makeInput({ bypass_variant_type: 'unclear' }),
      { nodeId: 'n', phase: 'verify' },
    );
    expect(f.bypass_variant_type).toBe('unclear');
  });

  it('bypass_variant_type absent → undefined in recorded finding (standard audit)', () => {
    const tracker = new FindingTracker({ runId: 'r' });
    const f = tracker.record(makeInput(), { nodeId: 'n', phase: 'verify' });
    expect(f.bypass_variant_type).toBeUndefined();
  });

  it('JSONL line includes bypass_variant_type when present', () => {
    const dir = mkdtempSync(join(tmpdir(), 'loci-bvt-present-'));
    const tracker = new FindingTracker({ runId: 'run-bvt', outputDir: dir });
    tracker.record(
      makeInput({ bypass_variant_type: 'bypass' }),
      { nodeId: 'n', phase: 'verify' },
    );
    const jsonl = readFileSync(join(dir, 'findings.jsonl'), 'utf-8').trim();
    const parsed = JSON.parse(jsonl) as Record<string, unknown>;
    expect(parsed['bypass_variant_type']).toBe('bypass');
  });

  it('JSONL line omits bypass_variant_type key when absent (standard audit backward-compat)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'loci-bvt-absent-'));
    const tracker = new FindingTracker({ runId: 'run-bvt2', outputDir: dir });
    tracker.record(makeInput(), { nodeId: 'n', phase: 'verify' });
    const jsonl = readFileSync(join(dir, 'findings.jsonl'), 'utf-8').trim();
    expect(jsonl).not.toContain('bypass_variant_type');
  });
});
