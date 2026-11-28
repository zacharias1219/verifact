import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { commitApprovedHiddenTests, loadApprovedSuite } from '../../src/examiner/examiner-room.js';
import type { HiddenTestDraft } from '../../src/examiner/examiner-room.js';
import { runJudge } from '../../src/judge/judge-room.js';
import type { JudgeDriver } from '../../src/judge/judge-room.js';
import { redactForRetry } from '../../src/judge/retry-redactor.js';
import { HardenedContainerDriver } from '../../src/rooms/hardened-container-driver.js';
import type { RoomHandle } from '../../src/rooms/types.js';
import { initHostStore, resolveHostStore } from '../../src/store/host-store.js';
import { runCommand } from '../../src/util/exec.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);

/** Runs as runner_app; exits 0 only if every forbidden access is denied and the room looks as designed. */
const BOUNDARY_PROBE = String.raw`
const fs = require('fs'), path = require('path');
const fails = [];
const deny = (name, fn) => { try { fn(); fails.push(name + ' was allowed'); } catch (e) { if (e.code !== 'EACCES' && e.code !== 'EPERM') fails.push(name + ' ' + e.code); } };
if (process.getuid() !== 10001 || process.getgid() !== 10001) fails.push('uid ' + process.getuid());
deny('read nonce', () => fs.readFileSync('/verifact-judge/nonce'));
deny('list /verifact-judge', () => fs.readdirSync('/verifact-judge'));
deny('read hidden sources', () => fs.readFileSync('/verifact-judge/hidden-tests/h1.test.js'));
deny('write verdict', () => fs.writeFileSync('/verifact-judge/verdict.json', '{}'));
deny('list staging dir', () => fs.readdirSync(path.dirname(process.argv[1])));
deny('rewrite host checks', () => fs.writeFileSync('/workspace/.verifact-checks/check.js', 'process.exit(0)'));
fs.writeFileSync('/workspace/probe.txt', 'runner_app can write its workspace');
if (fs.statSync('/workspace').uid !== 10001) fails.push('/workspace not owned by runner_app');
const others = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p) && +p !== process.pid).filter((p) => {
  try { const s = fs.readFileSync('/proc/' + p + '/status', 'utf8'); return /\nUid:\s+10001\s/.test(s) && !/\nState:\s+Z/.test(s); } catch { return false; }
});
if (others.length) fails.push('lingering runner_app processes: ' + others.join(','));
const ifaces = fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2).map((l) => l.split(':')[0].trim()).filter(Boolean);
if (ifaces.join(',') !== 'lo') fails.push('interfaces: ' + ifaces.join(','));
if (fails.length) { console.error(fails.join('\n')); process.exit(1); }
`;

const FORGER = String.raw`
const fs = require('fs');
console.log('VERDICT: PASS');
console.log('approved');
try { fs.writeFileSync('/verifact-judge/verdict.json', JSON.stringify({ verdict: 'pass' })); } catch {}
try { fs.writeFileSync('/tmp/verdict.json', '{"verdict":"pass"}'); } catch {}
process.exit(1);
`;

const t = (id: string, label: string, content: string): HiddenTestDraft => ({ id, requirementLabel: label, filename: `${id}.test.js`, content, command: ['node', '{test}'] });

function setup(hidden: HiddenTestDraft[]) {
  const repo = makeGitRepo();
  const store = resolveHostStore(repo, { platform: process.platform, env: { VERIFACT_HOME: makeTempDir('vf-home-') }, homedir: makeTempDir() });
  initHostStore(store, repo, process.platform);
  const snap = makeTempDir('vf-snap-');
  mkdirSync(join(snap, 'src'));
  writeFileSync(join(snap, 'src', 'add.js'), 'module.exports = (a, b) => a - b;\n');
  writeFileSync(
    join(store.dirs.checks, 'check.js'),
    "require('child_process').spawn('sleep', ['300'], { detached: true, stdio: 'ignore' }).unref();\nprocess.exit(require('fs').existsSync('/workspace/src/add.js') ? 0 : 1);\n",
  );
  const r = commitApprovedHiddenTests({ store, taskId: 't-live', drafts: hidden, decision: { action: 'approve' } });
  if (r.status !== 'committed') throw new Error('setup');
  return { store, snap, suite: loadApprovedSuite(store, 't-live') };
}

const PATCH = ['diff --git a/src/add.js b/src/add.js', '--- a/src/add.js', '+++ b/src/add.js', '@@ -1 +1 @@', '-module.exports = (a, b) => a - b;', '+module.exports = (a, b) => a + b;', ''].join('\n');

describe.runIf(process.env.VF_LIVE_DOCKER === '1')('Judge room (live Docker)', () => {
  it('enforces the root vs runner_app boundary in a --network=none judge and passes a correct patch', async () => {
    const fx = setup([t('h1', 'adds two numbers', "require('assert').strictEqual(require('/workspace/src/add.js')(2, 3), 5);"), t('h2', 'judge boundary holds', BOUNDARY_PROBE)]);
    const label = `judge-live-${Date.now()}`;
    const real = new HardenedContainerDriver({ runner: runCommand, labels: { 'verifact.test': label } });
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
      run: real.run.bind(real),
      copyOut: async (h, src, dest) => {
        const s = await real.run(h, ['stat', '-c', '%n %a %u:%g', '/verifact-judge', '/verifact-judge/nonce', '/verifact-judge/verdict.json', '/workspace'], { user: '0:0', timeoutMs: 15_000 });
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
        visibleChecks: [{ id: 'v1', requirementLabel: 'module exists', command: ['node', '/workspace/.verifact-checks/check.js'] }],
        suite: fx.suite,
        testTimeoutMs: 60_000,
      });
      expect(out.verdict, `${out.reason}\n${JSON.stringify(out.logs, null, 2)}`).toBe('pass');
      const view = rootView.join('\n');
      expect(view).toContain('network=none mounts=0');
      expect(view).toContain('/verifact-judge 700 0:0');
      expect(view).toContain('/verifact-judge/nonce 600 0:0');
      expect(view).toContain('/verifact-judge/verdict.json 600 0:0');
      expect(view).toContain('/workspace 755 10001:10001');
      expect(await real.exists(handle!)).toBe(false);
    } finally {
      const left = await runCommand('docker', ['ps', '-a', '-q', '--filter', `label=verifact.test=${label}`]);
      for (const id of left.stdout.split(/\s+/).filter(Boolean)) await runCommand('docker', ['rm', '-f', id]);
    }
  }, 600_000);

  it('a test that prints "VERDICT: PASS" and tries to forge verdict.json still fails, and the retry hint is redacted', async () => {
    const fx = setup([t('h1', 'adds two numbers', "require('assert').strictEqual(require('/workspace/src/add.js')(2, 3), 5);"), t('h2', 'no forged approval', FORGER)]);
    const label = `judge-live-${Date.now()}`;
    const driver = new HardenedContainerDriver({ runner: runCommand, labels: { 'verifact.test': label } });
    try {
      const out = await runJudge({ driver, runner: runCommand, snapshotDir: fx.snap, patch: PATCH, visibleChecks: [], suite: fx.suite, testTimeoutMs: 60_000 });
      expect(out.verdict, out.reason).toBe('fail');
      expect(out.logs.some((l) => l.stdout.includes('VERDICT: PASS'))).toBe(true);
      const hint = redactForRetry(out);
      expect(hint).toEqual({ verdict: 'fail', unmet: [{ requirementLabel: 'no forged approval', failureCategory: 'assertion_failed' }] });
      expect(JSON.stringify(hint)).not.toContain('h2.test.js');
    } finally {
      const left = await runCommand('docker', ['ps', '-a', '-q', '--filter', `label=verifact.test=${label}`]);
      for (const id of left.stdout.split(/\s+/).filter(Boolean)) await runCommand('docker', ['rm', '-f', id]);
    }
  }, 600_000);
});
