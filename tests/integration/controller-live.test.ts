import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeTaskResources } from '../../src/controller/interrupt.js';
import { commitApprovedHiddenTests, loadApprovedSuite } from '../../src/examiner/examiner-room.js';
import { runJudge } from '../../src/judge/judge-room.js';
import { HardenedContainerDriver } from '../../src/rooms/hardened-container-driver.js';
import { initHostStore, resolveHostStore } from '../../src/store/host-store.js';
import { runCommand } from '../../src/util/exec.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';

afterEach(() => {
  delete process.env.GIT_CONFIG_GLOBAL;
  delete process.env.GIT_CONFIG_NOSYSTEM;
  cleanupTempDirs();
});

const listed = async (filter: string) => {
  const ids = async (args: string[]) => (await runCommand('docker', args)).stdout.split(/\s+/).filter(Boolean);
  return [...(await ids(['ps', '-a', '-q', '--filter', filter])), ...(await ids(['network', 'ls', '-q', '--filter', filter]))];
};

describe.runIf(process.env.VF_LIVE_DOCKER === '1')('controller pieces (live Docker)', () => {
  it('a real Judge room receives added and modified files byte for byte under a CRLF host git config', async () => {
    const config = makeTempDir('vf-gitconfig-');
    writeFileSync(join(config, 'attributes'), '* text eol=crlf\n');
    writeFileSync(join(config, 'config'), `[core]\n\tautocrlf = true\n\tattributesFile = ${join(config, 'attributes').replace(/\\/g, '/')}\n`);
    const repo = makeGitRepo();
    const store = resolveHostStore(repo, { platform: process.platform, env: { VERIFACT_HOME: makeTempDir('vf-home-') }, homedir: makeTempDir() });
    initHostStore(store, repo, process.platform);
    const snap = makeTempDir('vf-snap-');
    mkdirSync(join(snap, 'src'));
    writeFileSync(join(snap, 'src', 'kept.txt'), 'one\n');
    const reader = "module.exports = () => ['kept', 'added'].map((n) => require('fs').readFileSync(__dirname + '/' + n + '.txt', 'latin1'));\n";
    const patch = [
      'diff --git a/src/added.txt b/src/added.txt', 'new file mode 100644', '--- /dev/null', '+++ b/src/added.txt', '@@ -0,0 +1 @@', '+new',
      'diff --git a/src/kept.txt b/src/kept.txt', '--- a/src/kept.txt', '+++ b/src/kept.txt', '@@ -1 +1,2 @@', ' one', '+two',
      '',
    ].join('\n');
    writeFileSync(join(snap, 'src', 'read.js'), reader);
    const committed = commitApprovedHiddenTests({
      store,
      taskId: 't-bytes',
      drafts: [{ id: 'bytes', requirementLabel: 'files arrive with LF endings', filename: 'bytes.test.js', content: "module.exports = async ({ call, assert }) => { assert.deepStrictEqual(await call('src/read.js'), ['one\\ntwo\\n', 'new\\n']); };\n" }],
      decision: { action: 'approve' },
    });
    expect(committed.status).toBe('committed');
    process.env.GIT_CONFIG_GLOBAL = join(config, 'config');
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    expect(execFileSync('git', ['config', '--get', 'core.autocrlf'], { encoding: 'utf8' }).trim()).toBe('true');
    const label = `controller-live-${Date.now()}`;
    const driver = new HardenedContainerDriver({ runner: runCommand, labels: { 'verifact.test': label } });
    try {
      const out = await runJudge({ driver, runner: runCommand, snapshotDir: snap, patch, visibleChecks: [], suite: loadApprovedSuite(store, 't-bytes'), testTimeoutMs: 60_000 });
      expect(out.verdict, `${out.reason}\n${JSON.stringify(out.logs, null, 2)}`).toBe('pass');
    } finally {
      expect(await listed(`label=verifact.test=${label}`)).toEqual([]);
    }
  }, 600_000);

  it('interrupt cleanup removes a room with its egress gate and network, found by the task label', async () => {
    const taskId = `task-live-${Date.now()}`;
    const driver = new HardenedContainerDriver({ runner: runCommand, labels: { 'verifact.task': taskId } });
    await driver.create({ role: 'builder', image: 'node:22-alpine', egress: { proxyPort: 45999, token: 'a'.repeat(64) } });
    expect(await listed(`label=verifact.task=${taskId}`)).toHaveLength(3); // room, gate, network
    await removeTaskResources(runCommand, taskId);
    expect(await listed(`label=verifact.task=${taskId}`)).toEqual([]);
  }, 600_000);
});
