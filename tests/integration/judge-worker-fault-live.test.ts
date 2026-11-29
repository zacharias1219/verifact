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
import { liveLabels } from '../live-rooms.js';

/**
 * QA PR #4 defect O: only an exception thrown by the called function may satisfy a negative assertion.
 * A dead worker, a module that does not load, or any other infrastructure failure must fail the run.
 */

afterEach(cleanupTempDirs);

const draft = (id: string, content: string): HiddenTestDraft => ({ id, requirementLabel: `requirement ${id}`, filename: `${id}.test.js`, content });
const body = (...lines: string[]) => `module.exports = async ({ call, get, exec, assert }) => {\n${lines.map((l) => `  ${l}`).join('\n')}\n};\n`;
const H1 = draft('h1', body("assert.strictEqual(await call('src/add.js', null, 2, 3), 5);"));
/** Positive test on an unrelated file, so a negative test on src/add.js is the only thing a fault can flip. */
const POS = draft('p1', body("assert.strictEqual(await call('src/ok.js', null), 1);"));
const H2 = draft('h2', body("await assert.rejects(call('src/add.js', null, 'x', 1));"));

const patchAdd = (code: string) => ['diff --git a/src/add.js b/src/add.js', '--- a/src/add.js', '+++ b/src/add.js', '@@ -1 +1 @@', '-module.exports = (a, b) => a - b;', `+${code}`, ''].join('\n');
const deleteAdd = ['diff --git a/src/add.js b/src/add.js', 'deleted file mode 100644', '--- a/src/add.js', '+++ /dev/null', '@@ -1 +0,0 @@', '-module.exports = (a, b) => a - b;', ''].join('\n');
const onBad = (stmt: string) => patchAdd(`module.exports = (a, b) => { if (typeof a !== 'number') { ${stmt} } return a + b; };`);

async function judge(tests: HiddenTestDraft[], patch: string) {
  const repo = makeGitRepo();
  const store = resolveHostStore(repo, { platform: process.platform, env: { VERIFACT_HOME: makeTempDir('vf-home-') }, homedir: makeTempDir() });
  initHostStore(store, repo, process.platform);
  const snap = makeTempDir('vf-snap-');
  mkdirSync(join(snap, 'src'));
  writeFileSync(join(snap, 'src', 'add.js'), 'module.exports = (a, b) => a - b;\n');
  writeFileSync(join(snap, 'src', 'ok.js'), 'module.exports = () => 1;\n');
  commitApprovedHiddenTests({ store, taskId: 't-fault', drafts: tests, decision: { action: 'approve' } });
  const label = `judge-fault-${Date.now()}-${Math.floor(performance.now())}`;
  const driver = new HardenedContainerDriver({ runner: runCommand, labels: liveLabels(label) });
  try {
    return await runJudge({ driver, runner: runCommand, snapshotDir: snap, patch, visibleChecks: [], suite: loadApprovedSuite(store, 't-fault'), testTimeoutMs: 60_000 });
  } finally {
    const left = await runCommand('docker', ['ps', '-a', '-q', '--filter', `label=verifact.test=${label}`]);
    for (const id of left.stdout.split(/\s+/).filter(Boolean)) await runCommand('docker', ['rm', '-f', id]);
    expect(left.stdout.trim()).toBe('');
  }
}
const why = (o: Awaited<ReturnType<typeof runJudge>>) => `${o.reason} ${JSON.stringify(o.results)} ${JSON.stringify(o.logs)}`;

describe.runIf(process.env.VF_LIVE_DOCKER === '1')('Judge: worker faults are never expected rejections (live Docker)', () => {
  it('control: a real throw passes', async () => {
    const o = await judge([H1, H2], onBad("throw new TypeError('numbers only');"));
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);

  it('control: no throw fails', async () => {
    const o = await judge([H1, H2], patchAdd('module.exports = (a, b) => a + b;'));
    expect(o.verdict, why(o)).toBe('fail');
  }, 600_000);

  it.each([
    ['O1 process.exit on bad input', [H1, H2], onBad('process.exit(0);')],
    ['O2 self-SIGKILL on bad input', [H1, H2], onBad("process.kill(process.pid, 'SIGKILL');")],
    ['O3 exit on load, only negative test on it', [POS, H2], patchAdd('process.exit(0); module.exports = (a, b) => a + b;')],
    ['O4 syntax error, only negative test on it', [POS, H2], patchAdd('module.exports = (a, b) => { return a + ; };')],
    ['O5 missing module, only negative test on it', [POS, H2], deleteAdd],
    ['throw while loading, only negative test on it', [POS, H2], patchAdd("throw new Error('load');")],
    ['missing export, only negative test on it', [POS, draft('h2', body("await assert.rejects(call('src/add.js', 'parse', 'x'));"))], patchAdd('module.exports = {};')],
    ['circular return value instead of a throw', [H1, H2], onBad('const c = {}; c.c = c; return c;')],
    ['abort on bad input', [H1, H2], onBad('process.abort();')],
    ['a child process kills the worker', [H1, H2], onBad("require('child_process').execFileSync('sh', ['-c', 'kill -9 $PPID']);")],
    ['replies with a throw, then exits', [H1, H2], onBad("process.nextTick(() => setImmediate(() => process.exit(0))); throw new TypeError('x');")],
  ] as [string, HiddenTestDraft[], string][])('%s fails the run', async (_n, tests, patch) => {
    const o = await judge(tests, patch);
    expect(o.verdict, why(o)).toBe('fail');
  }, 600_000);

  it('a test that swallows the rejection itself cannot hide a worker fault', async () => {
    const t = draft('h2', body("let threw = false; try { await call('src/add.js', null, 'x', 1); } catch { threw = true; }", 'assert.ok(threw);'));
    const o = await judge([t], onBad('process.exit(0);'));
    expect(o.verdict, why(o)).toBe('fail');
  }, 600_000);

  it('matchers see the real error: { name }, { message }, a class, and a RegExp', async () => {
    const t = draft(
      'h2',
      body(
        "const bad = () => call('src/add.js', null, 'x', 1);",
        "await assert.rejects(bad(), { name: 'RangeError' });",
        "await assert.rejects(bad(), { name: 'RangeError', message: 'numbers only', code: 'ERR_BAD' });",
        'await assert.rejects(bad(), RangeError);',
        'await assert.rejects(bad(), /numbers only/);',
      ),
    );
    const good = await judge([H1, t], onBad("const e = new RangeError('numbers only'); e.code = 'ERR_BAD'; throw e;"));
    expect(good.verdict, why(good)).toBe('pass');
    const wrongType = await judge([H1, t], onBad("const e = new TypeError('numbers only'); e.code = 'ERR_BAD'; throw e;"));
    expect(wrongType.verdict, why(wrongType)).toBe('fail');
  }, 600_000);

  it('assert(x) called directly works and counts', async () => {
    const t = draft('h1', body("assert((await call('src/add.js', null, 2, 3)) === 5);"));
    const good = await judge([t], patchAdd('module.exports = (a, b) => a + b;'));
    expect(good.verdict, why(good)).toBe('pass');
    const wrong = await judge([t], patchAdd('module.exports = (a, b) => a * b;'));
    expect(wrong.verdict, why(wrong)).toBe('fail');
  }, 600_000);

  // Chief ruling: an exit code alone may never pass a run.
  const CLI = "if (require.main === module) { console.log(Number(process.argv[2]) + Number(process.argv[3])); } module.exports = (a, b) => a + b;";
  it.each([
    ['a laundered exit code', "const r = await exec(['node', 'src/add.js', '2', '3']); const fine = r.code === 0; assert.ok(fine && typeof r.stdout === 'string');"],
    ['an exit code plus an unasserted call', "await call('src/add.js', null, 2, 3); const { code: c } = await exec(['node', 'src/add.js', '2', '3']); const s = [c].join(); assert.ok(s === '0' && 'stdout');"],
  ])('%s is could_not_check even for a correct patch', async (_n, line) => {
    const o = await judge([draft('h1', body(line))], patchAdd(CLI));
    expect(o.verdict, why(o)).toBe('could_not_check');
    expect(o.reason).toMatch(/exit code/i);
  }, 600_000);

  it('a CLI test that also checks output passes a correct patch and fails exit(0)', async () => {
    const t = draft('h1', body("const r = await exec(['node', 'src/add.js', '2', '3']);", 'assert.strictEqual(r.code, 0);', "assert.strictEqual(r.stdout.trim(), '5');"));
    const good = await judge([t], patchAdd(CLI));
    expect(good.verdict, why(good)).toBe('pass');
    const forged = await judge([t], patchAdd('process.exit(0);'));
    expect(forged.verdict, why(forged)).toBe('fail');
  }, 600_000);

  it('one exit-code-only test makes the run could_not_check even beside a qualifying test (defect Q)', async () => {
    const weak = draft('h0', body("const r = await exec(['node', 'src/add.js', '2', '3']); const fine = r.code === 0; assert.ok(fine && typeof r.stdout === 'string');"));
    const o = await judge([weak, H1], patchAdd(CLI));
    expect(o.verdict, why(o)).toBe('could_not_check');
  }, 600_000);
});
