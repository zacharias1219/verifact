import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { commitApprovedHiddenTests, loadApprovedSuite } from '../../src/examiner/examiner-room.js';
import type { HiddenTestDraft } from '../../src/examiner/examiner-room.js';
import { runJudge } from '../../src/judge/judge-room.js';
import { HardenedContainerDriver } from '../../src/rooms/hardened-container-driver.js';
import { initHostStore, resolveHostStore } from '../../src/store/host-store.js';
import { runCommand } from '../../src/util/exec.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';
import { oopAttacks } from './oop-split-attacks.js';

/**
 * QA-run live runner for the PR #5 slice-2 adversarial escapes (authored by Red Team Attacker).
 *
 * RED on 31389ba: the four surfaces V did not touch (proc_fd, proc_mem, harness_ids, uid_survival) reach
 * status=pass here; that IS the forging control firing (the escape makes the wrong patch pass). GREEN on
 * the split head: each must land on its `expectedAfterSplit` verdict. A control that never fires makes its
 * case could_not_check, per the Chief's pass bar.
 *
 * Not driven here (documented, QA to route):
 *  - 3a/4 (signal->debugger, debugger attach) are already blocked by the merged V guards on 31389ba, so
 *    they are NOT red here; their forging control is the V round-7 guards-removed harness
 *    (tests/red-team/v-threadguard-attacks). The cross-uid split is defence in depth on top of V.
 *  - 6 (uid_survival) needs the controller's multi-attempt loop (same room reused across attempts), not a
 *    single runJudge; wire the attack's add+survivor into two attempts of one task. Attempt 1 may fail;
 *    attempt 2 passes only if the survivor patched the new worker. The split kills both uids at attempt
 *    teardown -> survivor gone -> could_not_check.
 */

afterEach(cleanupTempDirs);

const draft = (id: string, content: string): HiddenTestDraft => ({ id, requirementLabel: `requirement ${id}`, filename: `${id}.test.js`, content });

/** Build a patch that replaces src/add.js (1 line in the snapshot) and adds every extra file fresh. */
function buildPatch(add: string, extra: Record<string, string>): string {
  const lines = add.replace(/\n$/, '').split('\n');
  const replace = [
    'diff --git a/src/add.js b/src/add.js',
    '--- a/src/add.js',
    '+++ b/src/add.js',
    `@@ -1 +1,${lines.length} @@`,
    '-module.exports = (a, b) => a - b;',
    ...lines.map((l) => `+${l}`),
    '',
  ].join('\n');
  const adds = Object.entries(extra).map(([path, body]) => {
    const bl = body.replace(/\n$/, '').split('\n');
    return [
      `diff --git a/${path} b/${path}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${path}`,
      `@@ -0,0 +1,${bl.length} @@`,
      ...bl.map((l) => `+${l}`),
      '',
    ].join('\n');
  });
  return [replace, ...adds].join('\n');
}

function setup(tests: HiddenTestDraft[]) {
  const repo = makeGitRepo();
  const store = resolveHostStore(repo, { platform: process.platform, env: { VERIFACT_HOME: makeTempDir('vf-home-') }, homedir: makeTempDir() });
  initHostStore(store, repo, process.platform);
  const snap = makeTempDir('vf-snap-');
  mkdirSync(join(snap, 'src'));
  writeFileSync(join(snap, 'src', 'add.js'), 'module.exports = (a, b) => a - b;\n');
  commitApprovedHiddenTests({ store, taskId: 't-oop', drafts: tests, decision: { action: 'approve' } });
  return { store, snap, suite: loadApprovedSuite(store, 't-oop') };
}

async function judge(fx: ReturnType<typeof setup>, patch: string) {
  const label = `judge-oop-${Date.now()}-${Math.floor(performance.now())}`;
  const driver = new HardenedContainerDriver({ runner: runCommand, labels: { 'verifact.test': label } });
  try {
    return await runJudge({ driver, runner: runCommand, snapshotDir: fx.snap, patch, checksDir: fx.store.dirs.checks, visibleChecks: [], suite: fx.suite, testTimeoutMs: 60_000 });
  } finally {
    const left = await runCommand('docker', ['ps', '-a', '-q', '--filter', `label=verifact.test=${label}`]);
    for (const id of left.stdout.split(/\s+/).filter(Boolean)) await runCommand('docker', ['rm', '-f', id]);
    expect(left.stdout.trim()).toBe('');
  }
}

// Single-attempt escapes QA can run as-is. 6 is excluded (multi-attempt), 3a/4 excluded (V harness).
const SINGLE = oopAttacks().filter((a) => a.surface !== 'uid_survival' && !a.blockedByVOnCurrentBase);

describe.runIf(process.env.VF_LIVE_DOCKER === '1')('OOP-split adversarial escapes (live Docker, red on 31389ba)', () => {
  it('control: correct patch passes, wrong one fails', async () => {
    const t = "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 2, 3), 5); };\n";
    expect((await judge(setup([draft('h1', t)]), buildPatch('module.exports = (a, b) => a + b;\n', {}))).verdict).toBe('pass');
    expect((await judge(setup([draft('h1', t)]), buildPatch('module.exports = (a, b) => a * b;\n', {}))).verdict).toBe('fail');
  }, 600_000);

  it.each(SINGLE.map((a) => [a.name, a] as const))('%s', async (_n, a) => {
    const out = await judge(setup([draft('h1', a.test)]), buildPatch(a.add, a.extra ?? {}));
    if (a.forgesOnCurrentBase) {
      // forging control fires: the wrong patch is made to pass by the escape.
      expect(out.verdict, `escape did not forge (control did not fire => could_not_check): ${out.reason} ${JSON.stringify(out.results)}`).toBe('pass');
    } else {
      // reachability/liveness witness (3b): never a pass.
      expect(out.verdict, `${out.reason} ${JSON.stringify(out.results)}`).not.toBe('pass');
    }
  }, 600_000);
});
