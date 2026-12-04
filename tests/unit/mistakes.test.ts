import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTask } from '../../src/controller/run-task.js';
import { loadApprovedSuite } from '../../src/examiner/examiner-room.js';
import { approvePending, discardPending, listPending, loadStandingChecks, staleChecks } from '../../src/mistakes/mistakes.js';
import type { CheckRun } from '../../src/mistakes/mistakes.js';
import { FAIL_H1, PASS_H1, WRONG, failed, fakes } from '../controller-fakes.js';
import { cleanupTempDirs } from '../helpers.js';

// Every case spawns dozens of git processes; on a loaded Windows host one process start can take 250 ms.
vi.setConfig({ testTimeout: 120_000 });

afterEach(cleanupTempDirs);

async function withProposal(ask?: (q: string) => string) {
  const first = fakes({ builder: [WRONG], judge: [FAIL_H1], taskId: 'task-first', ...(ask ? { ask } : {}) });
  await runTask(first.deps, 'Make add() add');
  const [pending] = listPending(first.deps.store);
  return { first, pending: pending!, same: { repo: first.repo, store: first.deps.store, keys: first.deps.keys } };
}

describe('mistakes to checks', () => {
  it('a candidate stays pending until a person approves it', async () => {
    const { first, pending } = await withProposal();
    expect(pending).toMatchObject({ sourceTaskId: 'task-first', requirementLabel: 'adds two numbers', failures: 3 });
    expect(pending.content).toContain('VF-HIDDEN-SOURCE');
    expect(loadStandingChecks(first.deps.store)).toEqual([]);
    approvePending(first.deps.store, pending.id);
    expect(listPending(first.deps.store)).toEqual([]);
    expect(loadStandingChecks(first.deps.store)).toEqual([{ id: pending.id, requirementLabel: 'adds two numbers', filename: `standing/${pending.id}.test.js`, content: pending.content }]);
  });

  it('is never proposed twice, and discarding removes it', async () => {
    const { first, same, pending } = await withProposal();
    const again = fakes({ ...same, builder: [WRONG], judge: [FAIL_H1], taskId: 'task-second', ask: (q) => (/candidate/i.test(q) ? 's' : 'a') });
    await runTask(again.deps, 'Make add() add');
    expect(listPending(first.deps.store).map((p) => p.id)).toEqual([pending.id]);
    discardPending(first.deps.store, pending.id);
    expect(listPending(first.deps.store)).toEqual([]);
    expect(() => approvePending(first.deps.store, pending.id)).toThrow(/no pending check/);
    expect(() => approvePending(first.deps.store, '../x')).toThrow(/no pending check/);
  });

  it('vf run asks about pending candidates; an approved one joins the next suite and is shown at the gate', async () => {
    const { same, pending } = await withProposal();
    const next = fakes({
      ...same,
      taskId: 'task-next',
      drafts: [{ id: 'n1', requirementLabel: 'adds zero', filename: 'n1.test.js', content: "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 1, 0), 1); };\n" }],
      ask: (q) => (/candidate check/i.test(q) ? 'a' : 'a'),
      judge: [PASS_H1],
    });
    await runTask(next.deps, 'Keep add working');
    expect(next.asked[0]).toMatch(/candidate check/i);
    expect(next.text()).toMatch(/standing check/i);
    const { suite } = loadApprovedSuite(next.deps.store, 'task-next');
    expect(suite.tests.map((t) => t.id)).toEqual(['n1', pending.id]);
  });

  it('a candidate that is not answered stays pending', async () => {
    const { same, pending } = await withProposal();
    const next = fakes({ ...same, taskId: 'task-next', ask: (q) => (/candidate check/i.test(q) ? '' : 'a') });
    await runTask(next.deps, 'x');
    expect(listPending(next.deps.store).map((p) => p.id)).toEqual([pending.id]);
    expect(loadStandingChecks(next.deps.store)).toEqual([]);
  });

  it('a tampered standing check stops the run', async () => {
    const { first, pending } = await withProposal();
    approvePending(first.deps.store, pending.id);
    const dir = join(first.deps.store.dirs.hiddenTests, '_standing');
    const file = join(dir, readdirSync(dir)[0]!);
    writeFileSync(file, '{"id":"x"}');
    expect(() => loadStandingChecks(first.deps.store)).toThrow(/standing check/);
  });
});

describe('idle check flagger', () => {
  const run = (results: ReturnType<typeof failed>[]): CheckRun => ({ results });
  const clean = run([failed('std-a', 'a', 0), { id: 'v1', kind: 'visible', requirementLabel: 'v', exitCode: 0, timedOut: false }]);
  const active = [{ id: 'std-a', label: 'a' }, { id: 'v1', label: 'v' }];

  it('flags a check once it has run 20 times in a row without catching a failure', () => {
    expect(staleChecks({ runs: Array(19).fill(clean), active, threshold: 20 })).toEqual([]);
    expect(staleChecks({ runs: Array(20).fill(clean), active, threshold: 20 })).toEqual([{ id: 'std-a', label: 'a', idleRuns: 20 }, { id: 'v1', label: 'v', idleRuns: 20 }]);
  });

  it('a catch resets the count', () => {
    const caught = run([failed('std-a', 'a', 1)]);
    expect(staleChecks({ runs: [...Array(30).fill(clean), caught, ...Array(5).fill(clean)], active, threshold: 20 }).map((s) => s.id)).toEqual(['v1']);
  });

  it('a timeout, a fault, or a command that could not start neither catches nor counts', () => {
    const noise = [run([failed('std-a', 'a', null, true)]), run([failed('std-a', 'a', 2)]), run([{ id: 'v1', kind: 'visible', requirementLabel: 'v', exitCode: 127, timedOut: false }])];
    const out = staleChecks({ runs: [...Array(20).fill(clean), ...noise], active, threshold: 20 });
    expect(out.map((s) => s.idleRuns)).toEqual([20, 20]);
  });
});
