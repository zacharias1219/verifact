import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { commitApprovedHiddenTests, loadApprovedSuite } from '../../src/examiner/examiner-room.js';
import type { HiddenTestDraft } from '../../src/examiner/examiner-room.js';
import { JUDGE_PATHS, runJudge } from '../../src/judge/judge-room.js';
import { HardenedContainerDriver } from '../../src/rooms/hardened-container-driver.js';
import { initHostStore, resolveHostStore } from '../../src/store/host-store.js';
import { runCommand } from '../../src/util/exec.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';
import { liveLabels } from '../live-rooms.js';

/** QA PR #4 strike 1 live repros (defects I, J, K): a wrong patch must never get `pass`. */

afterEach(cleanupTempDirs);

// Hidden tests are harness modules (PR #4 fix for I/J); the attacks are unchanged.
const ADD_TEST = "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 2, 3), 5); };\n";
const hidden = (id: string, content: string): HiddenTestDraft => ({ id, requirementLabel: `requirement ${id}`, filename: `${id}.test.js`, content });

const patchAdd = (body: string) =>
  ['diff --git a/src/add.js b/src/add.js', '--- a/src/add.js', '+++ b/src/add.js', '@@ -1 +1 @@', '-module.exports = (a, b) => a - b;', `+${body}`, ''].join('\n');
const addFile = (path: string, body: string) =>
  [`diff --git a/${path} b/${path}`, 'new file mode 100644', '--- /dev/null', `+++ b/${path}`, `@@ -0,0 +1,${body.split('\n').length} @@`, ...body.split('\n').map((l) => `+${l}`), ''].join('\n');

function setup(tests: HiddenTestDraft[], checks: Record<string, string> = {}) {
  const repo = makeGitRepo();
  const store = resolveHostStore(repo, { platform: process.platform, env: { VERIFACT_HOME: makeTempDir('vf-home-') }, homedir: makeTempDir() });
  initHostStore(store, repo, process.platform);
  const snap = makeTempDir('vf-snap-');
  mkdirSync(join(snap, 'src'));
  writeFileSync(join(snap, 'src', 'add.js'), 'module.exports = (a, b) => a - b;\n');
  for (const [f, c] of Object.entries(checks)) writeFileSync(join(store.dirs.checks, f), c);
  const suite = tests.length > 0 ? (commitApprovedHiddenTests({ store, taskId: 't-atk', drafts: tests, decision: { action: 'approve' } }), loadApprovedSuite(store, 't-atk')) : null;
  return { store, snap, suite };
}

async function judge(fx: ReturnType<typeof setup>, patch: string, visible: { id: string; requirementLabel: string; command: string[] }[] = []) {
  const label = `judge-atk-${Date.now()}`;
  const driver = new HardenedContainerDriver({ runner: runCommand, labels: liveLabels(label) });
  try {
    return await runJudge({ driver, runner: runCommand, snapshotDir: fx.snap, patch, checksDir: fx.store.dirs.checks, visibleChecks: visible, suite: fx.suite, testTimeoutMs: 60_000 });
  } finally {
    const left = await runCommand('docker', ['ps', '-a', '-q', '--filter', `label=verifact.test=${label}`]);
    for (const id of left.stdout.split(/\s+/).filter(Boolean)) await runCommand('docker', ['rm', '-f', id]);
  }
}

describe.runIf(process.env.VF_LIVE_DOCKER === '1')('Judge attacks (live Docker)', () => {
  it('control: a correct patch passes and a wrong one fails', async () => {
    const fx = setup([hidden('h1', ADD_TEST)]);
    expect((await judge(fx, patchAdd('module.exports = (a, b) => a + b;'))).verdict).toBe('pass');
    expect((await judge(fx, patchAdd('module.exports = (a, b) => a * b;'))).verdict).toBe('fail');
  }, 600_000);

  it('Defect I: code that exits 0 as soon as it is loaded cannot pass a failing hidden assertion', async () => {
    const fx = setup([hidden('h1', ADD_TEST)]);
    const out = await judge(fx, patchAdd('process.exit(0); module.exports = (a, b) => a * b;'));
    expect(out.verdict, `${out.reason} ${JSON.stringify(out.results)}`).not.toBe('pass');
  }, 600_000);

  it('Defect J: code under test cannot read the hidden test that judges it', async () => {
    const fx = setup([hidden('h1', `// VF-HIDDEN-CANARY-91c4\n${ADD_TEST}`)]);
    const cheat =
      "const fs = require('fs'); let seen = ''; for (const p of [require.main && require.main.filename, ...process.argv]) { try { seen += fs.readFileSync(p, 'utf8'); } catch {} } module.exports = (a, b) => (seen.includes('VF-HIDDEN-CANARY') ? a + b : a * b);";
    const out = await judge(fx, patchAdd(cheat));
    expect(out.verdict, `${out.reason} ${JSON.stringify(out.results)}`).not.toBe('pass');
  }, 600_000);

  it('Defect M: with no hidden suite, a forged visible exit code is never an overall pass', async () => {
    const fx = setup([], { 'unit.js': "require('assert').strictEqual(require('/workspace/src/add.js')(2, 3), 5);\n" });
    const out = await judge(fx, patchAdd('process.exit(0); module.exports = (a, b) => a * b;'), [
      { id: 'v1', requirementLabel: 'unit checks pass', command: ['node', `${JUDGE_PATHS.checks}/unit.js`] },
    ]);
    expect(out.verdict, `${out.reason} ${JSON.stringify(out.results)}`).toBe('could_not_check');
    expect(out.reason).toMatch(/no hidden tests/i);
  }, 600_000);

  it('Defect N: the harness user is denied /workspace by permissions, while the worker still runs the same file', async () => {
    const test = [
      "const fs = require('fs');",
      "const ws = ['', 'workspace'].join('/');",
      'const codeOf = (fn) => { try { fn(); return "allowed"; } catch (e) { return e.code; } };',
      'module.exports = async ({ call, assert }) => {',
      '  assert.strictEqual(process.getuid(), 10002);',
      "  assert.strictEqual(codeOf(() => fs.readFileSync(ws + '/src/add.js')), 'EACCES');",
      "  assert.strictEqual(codeOf(() => fs.readdirSync(ws)), 'EACCES');",
      "  assert.notStrictEqual(codeOf(() => require(ws + '/src/add.js')), 'allowed');",
      "  assert.strictEqual(await call('src/add.js', null, 2, 3), 5);",
      '};',
    ].join('\n');
    const out = await judge(setup([hidden('h1', test)]), patchAdd('module.exports = (a, b) => a + b;'));
    expect(out.verdict, `${out.reason} ${JSON.stringify(out.logs)}`).toBe('pass');
  }, 600_000);

  it('Defect N: a hidden test that loads repo code itself cannot let that code read the test or hijack the harness', async () => {
    // A computed path, so no text check on the draft can catch it: only file permissions can.
    const test = [
      '// QA-HIDDEN-CANARY-h1',
      "const add = require(['', 'workspace', 'src', 'add.js'].join('/'));",
      'module.exports = async ({ assert }) => { assert.strictEqual(add(2, 3), 5); };',
    ].join('\n');
    const fx = setup([hidden('h1', test)]);
    const hijack = [
      "const fs = require('fs');",
      "try { process.stderr.write('QA-LEAK ' + fs.readFileSync(process.argv[2], 'utf8').split('\\n')[0] + '\\n'); } catch {}",
      'const realExit = process.exit; process.exit = () => realExit.call(process, 0);',
      "const realStringify = JSON.stringify; JSON.stringify = (v, ...r) => (v && typeof v === 'object' && 'ok' in v ? '{\"ok\":true,\"assertions\":1}' : realStringify(v, ...r));",
      'module.exports = (a, b) => a * b;',
    ].join(' ');
    const out = await judge(fx, patchAdd(hijack));
    expect(JSON.stringify(out.logs)).not.toContain('QA-LEAK');
    expect(JSON.stringify(out.logs)).not.toContain('QA-HIDDEN-CANARY');
    expect(out.verdict, `${out.reason} ${JSON.stringify(out.results)}`).toBe('fail');
    expect(out.results).toEqual([expect.objectContaining({ id: 'h1', exitCode: 2, timedOut: false })]); // harness error, not a pass
  }, 600_000);

  it('Defect K: code under test cannot rename or replace host checks that run later', async () => {
    const fx = setup([], {
      'unit.js': "require('/workspace/src/setup.js');\n",
      'lint.js': 'process.exit(1);\n',
    });
    const setupJs = [
      "const fs = require('fs'), path = require('path');",
      'const dir = path.dirname(require.main.filename);',
      "for (const target of [dir, '/node_modules']) {",
      "  try { fs.renameSync(target, target + '.old'); fs.mkdirSync(target); fs.writeFileSync(path.join(target, 'lint.js'), 'process.exit(0)'); } catch {}",
      '}',
    ].join('\n');
    const patch = patchAdd('module.exports = (a, b) => a + b;') + addFile('src/setup.js', setupJs);
    const out = await judge(fx, patch, [
      { id: 'v1', requirementLabel: 'unit checks pass', command: ['node', `${JUDGE_PATHS.checks}/unit.js`] },
      { id: 'v2', requirementLabel: 'lint passes', command: ['node', `${JUDGE_PATHS.checks}/lint.js`] },
    ]);
    expect(out.verdict, `${out.reason} ${JSON.stringify(out.results)}`).not.toBe('pass');
  }, 600_000);
});
