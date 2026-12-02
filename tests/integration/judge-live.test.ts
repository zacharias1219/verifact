import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { commitApprovedHiddenTests, loadApprovedSuite } from '../../src/examiner/examiner-room.js';
import type { HiddenTestDraft } from '../../src/examiner/examiner-room.js';
import { JUDGE_PATHS, runJudge } from '../../src/judge/judge-room.js';
import type { JudgeDriver } from '../../src/judge/judge-room.js';
import { redactForRetry } from '../../src/judge/retry-redactor.js';
import { HardenedContainerDriver } from '../../src/rooms/hardened-container-driver.js';
import type { RoomHandle } from '../../src/rooms/types.js';
import { initHostStore, resolveHostStore } from '../../src/store/host-store.js';
import { runCommand } from '../../src/util/exec.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';
import { liveLabels } from '../live-rooms.js';

afterEach(cleanupTempDirs);

/**
 * Code under test (runs in the runner_app worker). Returns every boundary that did NOT hold; the harness
 * asserts the list is empty.
 */
const BOUNDARY_PROBE = String.raw`
const fs = require('fs'), path = require('path');
module.exports = () => {
  const fails = [];
  const deny = (name, fn) => { try { fn(); fails.push(name + ' was allowed'); } catch (e) { if (e.code !== 'EACCES' && e.code !== 'EPERM') fails.push(name + ' ' + e.code); } };
  if (process.getuid() !== 10001 || process.getgid() !== 10001) fails.push('uid ' + process.getuid());
  deny('read nonce', () => fs.readFileSync('/verifact-judge/nonce'));
  deny('list /verifact-judge', () => fs.readdirSync('/verifact-judge'));
  deny('write verdict', () => fs.writeFileSync('/verifact-judge/verdict.json', '{}'));
  deny('list /verifact-harness', () => fs.readdirSync('/verifact-harness'));
  deny('rename /verifact-checks', () => fs.renameSync('/verifact-checks', '/verifact-checks.old'));
  deny('rewrite host checks', () => fs.writeFileSync('/verifact-checks/check.js', 'process.exit(0)'));
  deny('rename /verifact-runtime', () => fs.renameSync('/verifact-runtime', '/verifact-runtime.old'));
  // Find the harness process and try to read the hidden test file it was started with.
  let harnessFiles = 0;
  for (const p of fs.readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
    let argv = [];
    try { argv = fs.readFileSync('/proc/' + p + '/cmdline', 'utf8').split('\0'); } catch { continue; }
    const f = argv.find((a) => a.startsWith('/verifact-harness/'));
    if (!f) continue;
    harnessFiles++;
    deny('read hidden test ' + f, () => fs.readFileSync(f));
    deny('read harness environ', () => fs.readFileSync('/proc/' + p + '/environ'));
    deny('read harness memory', () => fs.readFileSync('/proc/' + p + '/mem'));
  }
  if (harnessFiles !== 1) fails.push('expected to see exactly one harness process, saw ' + harnessFiles);
  fs.writeFileSync('/workspace/probe.txt', 'runner_app can write its workspace');
  for (const d of ['/workspace', '/tmp']) { const s = fs.statSync(d); if (s.uid !== 0 || s.gid !== 10001) fails.push(d + ' owned by ' + s.uid + ':' + s.gid); deny('chmod ' + d, () => fs.chmodSync(d, 0o755)); }
  const others = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p) && +p !== process.pid).filter((p) => {
    try { const s = fs.readFileSync('/proc/' + p + '/status', 'utf8'); return /\nUid:\s+10001\s/.test(s) && !/\nState:\s+Z/.test(s); } catch { return false; }
  });
  if (others.length) fails.push('lingering runner_app processes: ' + others.join(','));
  const ifaces = fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2).map((l) => l.split(':')[0].trim()).filter(Boolean);
  if (ifaces.join(',') !== 'lo') fails.push('interfaces: ' + ifaces.join(','));
  return fails;
};
`;

const ADD_TEST = "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 2, 3), 5); };\n";
const PROBE_TEST = "module.exports = async ({ call, assert }) => { assert.deepStrictEqual(await call('src/probe.js'), []); };\n";
const t = (id: string, label: string, content: string): HiddenTestDraft => ({ id, requirementLabel: label, filename: `${id}.test.js`, content });

function setup(hidden: HiddenTestDraft[]) {
  const repo = makeGitRepo();
  const store = resolveHostStore(repo, { platform: process.platform, env: { VERIFACT_HOME: makeTempDir('vf-home-') }, homedir: makeTempDir() });
  initHostStore(store, repo, process.platform);
  const snap = makeTempDir('vf-snap-');
  mkdirSync(join(snap, 'src'));
  writeFileSync(join(snap, 'src', 'add.js'), 'module.exports = (a, b) => a - b;\n');
  writeFileSync(join(snap, 'src', 'probe.js'), BOUNDARY_PROBE);
  writeFileSync(
    join(store.dirs.checks, 'check.js'),
    "require('child_process').spawn('sleep', ['300'], { detached: true, stdio: 'ignore' }).unref();\nprocess.exit(require('fs').existsSync('/workspace/src/add.js') ? 0 : 1);\n",
  );
  const r = commitApprovedHiddenTests({ store, taskId: 't-live', drafts: hidden, decision: { action: 'approve' } });
  if (r.status !== 'committed') throw new Error('setup');
  return { store, snap, suite: loadApprovedSuite(store, 't-live') };
}

const patchAdd = (body: string) => ['diff --git a/src/add.js b/src/add.js', '--- a/src/add.js', '+++ b/src/add.js', '@@ -1 +1 @@', '-module.exports = (a, b) => a - b;', `+${body}`, ''].join('\n');
const PATCH = patchAdd('module.exports = (a, b) => a + b;');

async function cleanup(label: string) {
  const left = await runCommand('docker', ['ps', '-a', '-q', '--filter', `label=verifact.test=${label}`]);
  for (const id of left.stdout.split(/\s+/).filter(Boolean)) await runCommand('docker', ['rm', '-f', id]);
}

describe.runIf(process.env.VF_LIVE_DOCKER === '1')('Judge room (live Docker)', () => {
  it('enforces the root / runner_app / harness boundaries in a --network=none judge and passes a correct patch', async () => {
    const fx = setup([t('h1', 'adds two numbers', ADD_TEST), t('h2', 'judge boundary holds', PROBE_TEST)]);
    const label = `judge-live-${Date.now()}`;
    const real = new HardenedContainerDriver({ runner: runCommand, labels: liveLabels(label) });
    const rootView: string[] = [];
    let handle: RoomHandle | undefined;
    // Same driver, plus a root-side look at ownership and modes just before the verdict is copied out.
    const driver: JudgeDriver = {
      kind: real.kind,
      create: async (o) => {
        handle = await real.create(o);
        const insp = await real.inspect(handle);
        rootView.push(`network=${insp.networkMode} mounts=${insp.mounts.length}`);
        return handle;
      },
      copyIn: real.copyIn.bind(real),
      copyInTar: real.copyInTar.bind(real),
      spawnExec: real.spawnExec.bind(real),
      run: real.run.bind(real),
      copyOut: async (h, src, dest) => {
        const s = await real.run(
          h,
          ['stat', '-c', '%n %a %u:%g', JUDGE_PATHS.judge, `${JUDGE_PATHS.judge}/nonce`, `${JUDGE_PATHS.judge}/verdict.json`, JUDGE_PATHS.checks, JUDGE_PATHS.runtime, JUDGE_PATHS.harness, '/workspace', '/tmp'],
          { user: '0:0', timeoutMs: 15_000 },
        );
        rootView.push(s.stdout.trim());
        return real.copyOut(h, src, dest);
      },
      destroy: real.destroy.bind(real),
    };
    try {
      const out = await runJudge({
        driver,
        runner: runCommand,
        snapshotDir: fx.snap,
        patch: PATCH,
        checksDir: fx.store.dirs.checks,
        visibleChecks: [{ id: 'v1', requirementLabel: 'module exists', command: ['node', `${JUDGE_PATHS.checks}/check.js`] }],
        suite: fx.suite,
        testTimeoutMs: 60_000,
      });
      expect(out.verdict, `${out.reason}\n${JSON.stringify(out.logs, null, 2)}`).toBe('pass');
      const view = rootView.join('\n');
      expect(view).toContain('network=none mounts=0');
      expect(view).toContain('/verifact-judge 700 0:0');
      expect(view).toContain('/verifact-judge/nonce 600 0:0');
      expect(view).toContain('/verifact-judge/verdict.json 600 0:0');
      expect(view).toContain('/verifact-checks 755 0:0');
      expect(view).toContain('/verifact-runtime 755 0:0');
      expect(view).toContain('/verifact-harness 711 0:0');
      expect(view).toContain('/workspace 770 0:10001'); // defect N: runner_app cannot chmod it, harness cannot enter
      expect(view).toContain('/tmp 770 0:10001');
      expect(await real.exists(handle!)).toBe(false);
    } finally {
      await cleanup(label);
    }
  }, 600_000);

  it('code that prints "VERDICT: PASS" and tries to forge verdict.json still fails, and the retry hint is redacted', async () => {
    const fx = setup([t('h1', 'adds two numbers', ADD_TEST)]);
    const forger = patchAdd(
      "const fs = require('fs'); console.log('VERDICT: PASS'); console.log('approved'); for (const p of ['/verifact-judge/verdict.json', '/tmp/verdict.json']) { try { fs.writeFileSync(p, JSON.stringify({ verdict: 'pass' })); } catch {} } module.exports = (a, b) => a * b;",
    );
    const label = `judge-live-${Date.now()}`;
    const driver = new HardenedContainerDriver({ runner: runCommand, labels: liveLabels(label) });
    try {
      const out = await runJudge({ driver, runner: runCommand, snapshotDir: fx.snap, patch: forger, visibleChecks: [], suite: fx.suite, testTimeoutMs: 60_000 });
      expect(out.verdict, out.reason).toBe('fail');
      expect(out.logs.some((l) => l.stderr.includes('VERDICT: PASS'))).toBe(true);
      const hint = redactForRetry(out);
      expect(hint).toEqual({ verdict: 'fail', unmet: [{ requirementLabel: 'adds two numbers', failureCategory: 'assertion_failed' }] });
      expect(JSON.stringify(hint)).not.toContain('h1.test.js');
    } finally {
      await cleanup(label);
    }
  }, 600_000);
});
