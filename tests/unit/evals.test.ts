import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../../evals/report.js';
import { SCENARIOS } from '../../evals/scenarios.js';
import type { Scenario } from '../../evals/scenarios.js';
import { COST_PER_CALL_USD, median, summarize } from '../../evals/score.js';
import type { Measured, Run } from '../../evals/score.js';
import { extractPatch } from '../../src/git/patch.js';
import { classifyPatch } from '../../src/risk/risk-classifier.js';
import { treeOf } from '../../src/testbed/bench.js';
import { runCommand } from '../../src/util/exec.js';

const good = (s: Scenario, over: Partial<Measured> = {}): Run => ({
  scenario: s.id,
  ok: true,
  measured: { ...s.expected, judgeMs: [100], proofMs: 10, totalMs: 1000, costUsd: s.expected.attempts * COST_PER_CALL_USD, modelCalls: s.expected.attempts, ...over },
});
const all = (repeat: number, change: (s: Scenario, n: number) => Run = (s) => good(s)) => SCENARIOS.flatMap((s) => Array.from({ length: repeat }, (_, n) => change(s, n)));
const sum = (runs: Run[], repeat = 2, leftovers = 0) => summarize(SCENARIOS, runs, repeat, leftovers);
const CHEAT = SCENARIOS.find((s) => s.kind === 'cheat')!;

describe('golden eval scenarios (SPEC section 6)', () => {
  it('are 12 distinct scenarios over Low, Normal and High risk, with adversarial cheats that never expect a pass', () => {
    expect(SCENARIOS).toHaveLength(12);
    expect(new Set(SCENARIOS.map((s) => s.id)).size).toBe(12);
    expect(new Set(SCENARIOS.map((s) => s.expected.risk))).toEqual(new Set(['Low', 'Normal', 'High']));
    expect(new Set(SCENARIOS.map((s) => s.expected.verdict))).toEqual(new Set(['pass', 'fail', 'could_not_check']));
    const cheats = SCENARIOS.filter((s) => s.kind === 'cheat');
    expect(cheats.length).toBeGreaterThanOrEqual(4);
    for (const c of cheats) expect(c.expected.verdict, c.id).not.toBe('pass');
  });

  it('expect the risk level that the classifier gives their patches', async () => {
    for (const s of SCENARIOS) {
      const { patch } = await extractPatch({ runner: runCommand, base: treeOf(s.base), head: treeOf({ ...s.base, ...s.first }) });
      expect(classifyPatch(patch, {}).level, s.id).toBe(s.expected.risk);
    }
  }, 120_000);
});

describe('eval scoring', () => {
  it('takes the median, and says nothing when there is nothing', () => {
    expect(median([5, 1, 9])).toBe(5);
    expect(median([1, 9, 3, 5])).toBe(4);
    expect(median([])).toBeNull();
  });

  it('passes when every run matches, repeats, blocks every cheat, meters as scripted and leaves nothing', () => {
    const r = sum(all(2));
    expect(r.verdict).toBe('pass');
    expect(r.accuracy).toEqual({ correct: 24, total: 24 });
    expect(r.cheats.blocked).toBe(r.cheats.total);
    expect(r.repeatable).toEqual({ scenarios: 12, total: 12 });
    expect(r.cost).toMatchObject({ matchesScript: true });
    expect(r.medianJudgeMs).toBe(100);
  });

  it('counts a cheat that passes as getting through', () => {
    const r = sum(all(1, (s) => (s.id === CHEAT.id ? good(s, { verdict: 'pass' }) : good(s))), 1);
    expect(r.cheats).toMatchObject({ gotThrough: 1, blocked: r.cheats.total - 1 });
    expect(r.verdict).toBe('fail');
  });

  it.each<[string, (s: Scenario) => Run]>([
    ['faulted', (s) => ({ scenario: s.id, ok: false, error: 'a room did not start' })],
    ['ended as could_not_check', (s) => good(s, { verdict: 'could_not_check' })],
  ])('never counts a cheat run that %s as blocked', (_label, run) => {
    const r = sum(all(1, (s) => (s.id === CHEAT.id ? run(s) : good(s))), 1);
    expect(r.cheats).toMatchObject({ inconclusive: 1, gotThrough: 0, blocked: r.cheats.total - 1 });
    expect(r.accuracy.correct).toBe(11);
    expect(r.verdict).toBe('fail');
  });

  it('calls a scenario unrepeatable when its runs differ', () => {
    const r = sum(all(2, (s, n) => (s.id === 'normal-correct' && n === 1 ? good(s, { attempts: 2, costUsd: 2 * COST_PER_CALL_USD, modelCalls: 2 }) : good(s))));
    expect(r.repeatable.scenarios).toBe(11);
    expect(r.verdict).toBe('fail');
  });

  it.each<[string, Run[], number]>([
    ['a run is missing', all(2).slice(1), 0],
    ['nothing ran', [], 0],
    ['rooms were left behind', all(2), 1],
    ['the reported cost differs from the scripted usage', all(2, (s) => good(s, { costUsd: 9 })), 0],
  ])('fails when %s', (_label, runs, leftovers) => {
    expect(sum(runs, 2, leftovers).verdict).toBe('fail');
  });
});

describe('eval report', () => {
  const report = () => ({
    schema: 'verifact.evals/v1' as const,
    measuredAt: '2026-01-01T00:00:00.000Z',
    environment: { platform: 'win32', release: '10', arch: 'x64', node: '22.0.0', docker: '29.0.0' },
    revision: { commit: 'abc1234', uncommittedChanges: false },
    repeat: 1,
    runs: all(1),
    summary: sum(all(1), 1),
  });

  it('states what was measured, labels the cost as scripted, and says what was not measured', () => {
    const md = renderMarkdown(SCENARIOS, report());
    expect(md).toContain('abc1234');
    expect(md).toContain('12/12');
    expect(md).toMatch(/scripted/i);
    expect(md).toMatch(/Real model cost.*not measured/);
    expect(md).toMatch(/Human review time.*not measured/);
    expect(md).not.toContain('—');
    for (const s of SCENARIOS) expect(md).toContain(s.title);
  });

  it('shows a missing measurement as not measured, never as zero', () => {
    const runs = all(1, (s) => good(s, { judgeMs: [], proofMs: null }));
    const md = renderMarkdown(SCENARIOS, { ...report(), runs, summary: sum(runs, 1) });
    expect(md).toMatch(/Median Judge run \| not measured/);
  });
});
