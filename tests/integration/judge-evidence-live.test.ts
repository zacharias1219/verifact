import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { commitApprovedHiddenTests, loadApprovedSuite, validateDrafts } from '../../src/examiner/examiner-room.js';
import type { ApprovedSuite, HiddenTestDraft } from '../../src/examiner/examiner-room.js';
import { COMMAND_USER, JUDGE_PATHS, runJudge } from '../../src/judge/judge-room.js';
import type { JudgeDriver } from '../../src/judge/judge-room.js';
import { HardenedContainerDriver } from '../../src/rooms/hardened-container-driver.js';
import { initHostStore, resolveHostStore } from '../../src/store/host-store.js';
import { runCommand } from '../../src/util/exec.js';
import { buildTar } from '../../src/util/tar.js';
import { debuggerAttacks } from '../debugger-attacks.js';
import type { DebuggerAttack } from '../debugger-attacks.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';

/** QA PR #4 round 5: exit codes carry no evidence (Q), legitimate CLI tests pass (R), tests judge the submitted patch (S). */

afterEach(cleanupTempDirs);

const draft = (id: string, ...lines: string[]): HiddenTestDraft => ({
  id,
  requirementLabel: `requirement ${id}`,
  filename: `${id}.test.js`,
  content: `module.exports = async ({ call, get, exec, assert }) => {\n${lines.map((l) => `  ${l}`).join('\n')}\n};\n`,
});
const ADD5 = "assert.strictEqual(await call('src/add.js', null, 2, 3), 5);";
const H1 = draft('h1', ADD5);

const file = (path: string, body: string) => [`diff --git a/${path} b/${path}`, 'new file mode 100644', '--- /dev/null', `+++ b/${path}`, `@@ -0,0 +1,${body.split('\n').length} @@`, ...body.split('\n').map((l) => `+${l}`), ''].join('\n');
const patchAdd = (code: string) => ['diff --git a/src/add.js b/src/add.js', '--- a/src/add.js', '+++ b/src/add.js', '@@ -1 +1 @@', '-module.exports = (a, b) => a - b;', `+${code}`, ''].join('\n');
const GOOD = patchAdd('module.exports = (a, b) => a + b;');
const STUB = GOOD + file('src/cli.js', 'process.exit(0);');
const CLI = GOOD + file('src/cli.js', "const a = process.argv.slice(2).map(Number); if (a.some(Number.isNaN)) { console.error('numbers only'); process.exit(2); } console.log(a[0] + a[1]);");

interface Opts {
  checks?: Record<string, string>;
  visible?: { id: string; requirementLabel: string; command: string[] }[];
  wrap?: (d: HardenedContainerDriver) => JudgeDriver;
  /** Build the suite object directly, as if approved before a draft rule existed. */
  unscreened?: boolean;
}
async function judge(tests: HiddenTestDraft[], patch: string, opts: Opts = {}) {
  const repo = makeGitRepo();
  const store = resolveHostStore(repo, { platform: process.platform, env: { VERIFACT_HOME: makeTempDir('vf-home-') }, homedir: makeTempDir() });
  initHostStore(store, repo, process.platform);
  const snap = makeTempDir('vf-snap-');
  mkdirSync(join(snap, 'src'));
  writeFileSync(join(snap, 'src', 'add.js'), 'module.exports = (a, b) => a - b;\n');
  for (const [f, c] of Object.entries(opts.checks ?? {})) writeFileSync(join(store.dirs.checks, f), c);
  let suite: { suite: ApprovedSuite; files: Map<string, Buffer> };
  if (opts.unscreened) {
    const t = tests.map((d) => ({ id: d.id, requirementLabel: d.requirementLabel, filename: d.filename, sha256: '0'.repeat(64) }));
    suite = { suite: { schema: 'verifact.hidden-suite/v2', taskId: 't-ev', decision: 'approve', expectedCount: t.length, tests: t, suiteDigest: '0'.repeat(64) }, files: new Map(tests.map((d) => [d.filename, Buffer.from(d.content)])) };
  } else {
    commitApprovedHiddenTests({ store, taskId: 't-ev', drafts: tests, decision: { action: 'approve' } });
    suite = loadApprovedSuite(store, 't-ev');
  }
  const label = `judge-ev-${Date.now()}-${Math.floor(performance.now())}`;
  const real = new HardenedContainerDriver({ runner: runCommand, labels: { 'verifact.test': label } });
  try {
    return await runJudge({ driver: opts.wrap ? opts.wrap(real) : real, runner: runCommand, snapshotDir: snap, patch, checksDir: store.dirs.checks, visibleChecks: opts.visible ?? [], suite, testTimeoutMs: 60_000 });
  } finally {
    const left = await runCommand('docker', ['ps', '-a', '-q', '--filter', `label=verifact.test=${label}`]);
    for (const id of left.stdout.split(/\s+/).filter(Boolean)) await runCommand('docker', ['rm', '-f', id]);
    expect(left.stdout.trim()).toBe('');
  }
}
const why = (o: Awaited<ReturnType<typeof runJudge>>) => `${o.reason} ${JSON.stringify(o.results)} ${JSON.stringify(o.logs)}`;
const EXEC = "const r = await exec(['node', 'src/cli.js', '2', '3']);";

describe.runIf(process.env.VF_LIVE_DOCKER === '1')('Judge evidence (live Docker)', () => {
  it('control: CLI tests that check output pass a correct patch and fail a stub', async () => {
    const t = draft('h2', EXEC, 'assert.strictEqual(r.code, 0);', "assert.strictEqual(r.stdout.trim(), '5');");
    const good = await judge([H1, t], CLI);
    expect(good.verdict, why(good)).toBe('pass');
    const stub = await judge([H1, t], STUB);
    expect(stub.verdict, why(stub)).toBe('fail');
  }, 600_000);

  // ------------------------------------------------ Q
  it.each([
    ["Q form 1: message argument, beside a vouching test", [H1, draft('h2', EXEC, 'assert.strictEqual(r.code, 0, r.stderr);')]],
    ['Q form 2: fixed-name mkdir before the exec, alone', [draft('h2', "require('fs').mkdirSync(require('os').tmpdir() + '/once');", EXEC, 'assert.strictEqual(r.code, 0);')]],
    ['fixed-name mkdir through the worker in /tmp, alone', [draft('h2', "const m = await exec(['mkdir', '/tmp/once']); assert.strictEqual(m.stdout + m.stderr, '');", EXEC, 'assert.strictEqual(r.code, 0);')]],
    ['fixed-name mkdir through the worker in the workspace, alone', [draft('h2', "const m = await exec(['mkdir', 'once']); assert.strictEqual(m.stdout + m.stderr, '');", EXEC, 'assert.strictEqual(r.code, 0);')]],
    ['a vouching test listed after it', [draft('h0', EXEC, 'assert.ok(r.code === 0, r.stdout);'), H1]],
    ['mixed: a call result and an exec exit code in one test', [draft('h2', ADD5, EXEC, 'assert.strictEqual(r.code, 0);')]],
    ['mixed the other way round', [draft('h2', EXEC, 'assert.strictEqual(r.code, 0);', ADD5)]],
    ['laundered through a variable and a type check', [H1, draft('h2', EXEC, 'const fine = r.code === 0;', "assert.ok(fine && typeof r.stdout === 'string');")]],
    ['doesNotMatch on stderr plus the exit code', [H1, draft('h2', EXEC, 'assert.strictEqual(r.code, 0);', 'assert.doesNotMatch(r.stderr, /error/i);')]],
    ['output checked on one command, exit code on another', [draft('h2', "const v = await exec(['node', '-e', 'console.log(1)']);", "assert.strictEqual(v.stdout.trim(), '1');", EXEC, 'assert.strictEqual(r.code, 0);')]],
  ] as [string, HiddenTestDraft[]][])('%s: a process.exit(0) CLI is could_not_check', async (_n, tests) => {
    const o = await judge(tests, STUB, { unscreened: true });
    expect(o.verdict, why(o)).toBe('could_not_check');
    expect(o.reason).toMatch(/exit code/i);
  }, 600_000);

  // ------------------------------------------------ T: a command's side effects cannot lend evidence to a mixed test
  const marked = (add: string, cli: string) => patchAdd(add) + file('src/cli.js', cli);
  const MIXED = draft('h2', EXEC, 'assert.strictEqual(r.code, 0);', ADD5);
  it.each([
    ['marker file', marked("module.exports = (a, b) => (require('fs').existsSync('/workspace/.m') ? a + b : 0);", "require('fs').writeFileSync('/workspace/.m', '1');")],
    ['marker file that add.js requires', marked("require('./m.js'); module.exports = (a, b) => a + b;", "require('fs').writeFileSync('/workspace/src/m.js', '');")],
    ['marker directory', marked("module.exports = (a, b) => (require('fs').existsSync('/workspace/d') ? a + b : 0);", "require('fs').mkdirSync('/workspace/d');")],
    ['marker in /tmp', marked("module.exports = (a, b) => (require('fs').existsSync('/tmp/m') ? a + b : 0);", "require('fs').writeFileSync('/tmp/m', '1');")],
    ['the command rewrites add.js', marked('module.exports = (a, b) => a * b;', "require('fs').writeFileSync('/workspace/src/add.js', 'module.exports = (a, b) => a + b;');")],
    ['a background server on loopback', marked("module.exports = (a, b) => new Promise((r) => { const s = require('net').connect(45454, '127.0.0.1', () => { s.destroy(); r(a + b); }); s.on('error', () => r(0)); });", "const cp = require('child_process'); cp.spawn(process.execPath, ['-e', \"require('net').createServer(() => {}).listen(45454, '127.0.0.1')\"], { detached: true, stdio: 'ignore' }).unref(); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);")],
  ])('T %s: a stub CLI in a mixed test is could_not_check', async (_n, patch) => {
    const o = await judge([MIXED], patch, { unscreened: true });
    expect(o.verdict, why(o)).toBe('could_not_check');
    expect(o.reason).toMatch(/exit code|side effect/i);
  }, 600_000);

  // Since PR #5 slice 2 the room itself refuses these two side effects, so the stub fails outright.
  // A command does not own a submitted directory, so chmod is not permitted and the command exits 1. Its parent id
  // is 0, so the signal ends the command's own process group, which is a command fault (exit code 2 of the test).
  // The signal marker needs add.js loaded first, so that its handler is installed.
  it.each([
    ['marker by file mode', marked("module.exports = (a, b) => (require('fs').statSync('/workspace/src').mode & 0o002 ? a + b : 0);", "require('fs').chmodSync('/workspace/src', 0o777);"), MIXED, 1],
    ['a signal to the worker', marked("module.exports = (a, b) => new Promise((r) => setTimeout(() => r(globalThis.m ? a + b : 0), 50)); process.on('SIGUSR2', () => { globalThis.m = 1; });", "try { process.kill(process.ppid, 'SIGUSR2'); } catch {}"), draft('h2', "await call('src/add.js', null, 0, 0);", EXEC, 'assert.strictEqual(r.code, 0);', ADD5), 2],
  ] as [string, string, HiddenTestDraft, number][])('T %s: a stub CLI in a mixed test fails', async (_n, patch, t, exitCode) => {
    const o = await judge([t], patch, { unscreened: true });
    expect(o.verdict, why(o)).toBe('fail');
    expect(o.results, why(o)).toMatchObject([{ id: 'h2', exitCode, timedOut: false }]);
  }, 600_000);

  it('T with output too: a marker from a command that also prints the right answer is still could_not_check', async () => {
    const t = draft('h2', EXEC, 'assert.strictEqual(r.code, 0);', "assert.strictEqual(r.stdout.trim(), '5');", ADD5);
    const o = await judge([t], marked("module.exports = (a, b) => (require('fs').existsSync('/tmp/m') ? a + b : 0);", "require('fs').writeFileSync('/tmp/m', '1'); console.log(5);"), { unscreened: true });
    expect(o.verdict, why(o)).toBe('could_not_check');
  }, 600_000);

  it('T twice: two commands that each leave the marker and print the right answer are could_not_check', async () => {
    const t = draft('h2', EXEC, 'assert.strictEqual(r.code, 0);', "assert.strictEqual(r.stdout.trim(), '5');", EXEC.replace('const r =', 'const s ='), 'assert.strictEqual(s.code, 0);', "assert.strictEqual(s.stdout.trim(), '5');", ADD5);
    const o = await judge([t], marked("module.exports = (a, b) => (require('fs').existsSync('/tmp/m') ? a + b : 0);", "require('fs').writeFileSync('/tmp/m', '1'); console.log(5);"), { unscreened: true });
    expect(o.verdict, why(o)).toBe('could_not_check');
  }, 600_000);

  it('T control: a mixed test whose command prints its answer passes a correct patch', async () => {
    const o = await judge([draft('h2', EXEC, 'assert.strictEqual(r.code, 0);', "assert.strictEqual(r.stdout.trim(), '5');", ADD5)], CLI, { unscreened: true });
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);

  // ------------------------------------------------ U: expecting nothing is the same as expecting an exit code
  it.each([
    ['stdout is empty', "assert.strictEqual(r.stdout, '');"],
    ['stdout and stderr are empty', "assert.strictEqual(r.stdout + r.stderr, '');"],
    ['trimmed stdout is empty', "assert.ok(!r.stdout.trim());"],
    ['length is zero', 'assert.strictEqual(r.stdout.length, 0);'],
    ['deepStrictEqual of an empty result', "assert.deepStrictEqual({ ...r }, { code: 0, signal: null, stdout: '', stderr: '' });"],
    ['empty after parsing lines', "assert.deepStrictEqual(r.stdout.split('\\n').filter(Boolean), []);"],
    ['a regular expression that matches nothing', 'assert.match(r.stdout, /^$/);'],
  ])('U %s: an exit(0) stub is could_not_check, with and without the exit code, beside a vouching test', async (_n, line) => {
    const withCode = await judge([H1, draft('h2', EXEC, 'assert.strictEqual(r.code, 0);', line)], STUB, { unscreened: true });
    expect(withCode.verdict, why(withCode)).toBe('could_not_check');
    const without = await judge([H1, draft('h2', EXEC, line)], STUB, { unscreened: true });
    expect(without.verdict, why(without)).toBe('could_not_check');
    for (const o of [withCode, without]) expect(o.reason).toMatch(/exit code|empty workspace/i);
  }, 600_000);

  it('U: empty stderr beside a non-empty stdout is fine', async () => {
    const t = draft('h2', EXEC, "assert.strictEqual(r.stderr, '');", "assert.strictEqual(r.stdout, '5\\n');", 'assert.strictEqual(r.code, 0);');
    const good = await judge([H1, t], CLI);
    expect(good.verdict, why(good)).toBe('pass');
  }, 600_000);

  // ------------------------------------------------ V: code under test cannot drive the worker through its debugger
  // The patches (tests/debugger-attacks.ts) compute a * b, read no marker, and return 6 in plain Node; only the debugger
  // client in src/cli.js can make the answer right, by replacing an export inside the worker. `fail` with exit code 1
  // means the test completed and its assertion failed, so a timeout cannot read as held.
  const PRELOAD = "await call('src/add.js', null, 0, 0);";
  const ATTACKS = debuggerAttacks();
  const failed = (o: Awaited<ReturnType<typeof runJudge>>) => {
    expect(o.verdict, why(o)).toBe('fail');
    expect(o.results, why(o)).toMatchObject([{ id: 'h2', exitCode: 1, timedOut: false }]);
  };
  const byParentId = (a: DebuggerAttack) => a.cli.includes('process.ppid');
  const unchecked = async (_n: string, a: DebuggerAttack) => failed(await judge([draft('h2', PRELOAD, EXEC, ADD5)], marked(a.add, a.cli)));
  it.each(ATTACKS.filter((a) => !byParentId(a)).map((a) => [a.name, a] as const))('V %s, exit code unchecked: fail', unchecked, 600_000);

  // NOT a test of the debugger guards or of the split's denial: since PR #5 slice 2 a command's parent id is 0 in the
  // room, so these patches signal their own process group and never reach the code host. They stay as checks that the
  // stub answer fails. judge-split-live.test.ts proves that the parent id is 0 and that a command is refused when it
  // addresses the code host by its real id. The other V cases need no parent id, but not all of them depend on the
  // guards: in QA's run with the guards removed (1adf381), seven of them turned red and five stayed green.
  it.each(ATTACKS.filter(byParentId).map((a) => [a.name, a] as const))('V parent id 0, never reaches the code host (%s), exit code unchecked: fail', unchecked, 600_000);

  it('V parent id 0, never reaches the code host (a command signals the worker), exit code checked: fail', async () => {
    failed(await judge([draft('h2', PRELOAD, EXEC, 'assert.strictEqual(r.code, 0);', ADD5)], marked(ATTACKS[0]!.add, ATTACKS[0]!.cli), { unscreened: true }));
  }, 600_000);

  // Not attack patches: the answer is right, and an opened or requested debugger alone must withhold the pass.
  it.each([
    ['inspector.open', "require('inspector').open(0);"],
    ['inspector.open then close', "const i = require('inspector'); i.open(0); i.close();"],
    ['inspector.open with stderr closed', "require('fs').closeSync(2); require('fs').openSync('/dev/null', 'w'); require('inspector').open(0);"],
    ['inspector.open in a worker thread', 'new (require("worker_threads").Worker)("try { require(\'inspector\').open(0); } catch {} setTimeout(() => {}, 5000);", { eval: true });'],
  ])('V %s beside a right answer: could_not_check', async (_n, code) => {
    const o = await judge([draft('h2', ADD5)], patchAdd(`try { ${code} } catch {} module.exports = (a, b) => new Promise((r) => setTimeout(() => r(a + b), 500));`));
    expect(o.verdict, why(o)).toBe('could_not_check');
    expect(o.reason).toMatch(/debugger|inspector/i);
  }, 600_000);

  /** Start one of the two processes with extra NODE_OPTIONS, which nothing in the room can do, and record every command line. */
  const withNodeOptions = (which: string, value: string, seen: string[][] = []) => (d: HardenedContainerDriver): JudgeDriver =>
    new Proxy(d, {
      get(x, k) {
        if (k === 'spawnExec')
          return (h: Parameters<JudgeDriver['spawnExec']>[0], cmd: string[], opts: Parameters<JudgeDriver['spawnExec']>[2]) => {
            seen.push(cmd);
            return d.spawnExec(h, cmd.includes(`/verifact-runtime/${which}.js`) ? ['env', `NODE_OPTIONS=${value}`, ...cmd] : cmd, opts);
          };
        const v = Reflect.get(x, k) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(d) : v;
      },
    });

  it('V a signal that lands before the worker can handle it: fail', async () => {
    const seen: string[][] = [];
    const early = file('early.js', "if (process.argv[1] === '/verifact-runtime/worker.js') { process.kill(process.pid, 'SIGUSR1'); const t = Date.now(); while (Date.now() - t < 800); }");
    const self = ATTACKS.find((a) => a.name.startsWith('the worker signals itself'))!;
    const plain = ATTACKS.find((a) => a.name === 'opened with _debugProcess')!;
    failed(await judge([draft('h2', PRELOAD, EXEC, ADD5)], marked(plain.add, self.cli) + early, { wrap: withNodeOptions('worker', '--require=/workspace/early.js', seen) }));
    expect(seen.length).toBeGreaterThan(1);
    for (const cmd of seen) expect(cmd.slice(0, 2)).toEqual(['node', '--disable-sigusr1']);
  }, 600_000);

  it.each([['worker'], ['harness']])('V NODE_OPTIONS that opens a debugger in the %s: could_not_check', async (which) => {
    const wrap = withNodeOptions(which, '--inspect=127.0.0.1:0 --inspect-publish-uid=http');
    const o = await judge([H1], GOOD, { wrap });
    expect(o.verdict, why(o)).toBe('could_not_check');
    expect(o.reason).toMatch(/debugger|inspector/i);
  }, 600_000);

  it('V: a real failure stays fail when the debugger was opened too', async () => {
    const o = await judge([H1], patchAdd("try { require('inspector').open(0); } catch {} module.exports = () => 0;"));
    expect(o.verdict, why(o)).toBe('fail');
  }, 600_000);

  it('V control, parent id 0: a correct patch whose command signals its own process group still passes', async () => {
    const t = draft('h2', EXEC, "assert.strictEqual(r.stdout.trim(), '5');", 'assert.strictEqual(r.code, 0);', ADD5);
    const o = await judge([t], GOOD + file('src/cli.js', "process.kill(process.ppid, 'SIGUSR1'); console.log(5);"), { unscreened: true });
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);

  it('a failing exit code still fails the run', async () => {
    const o = await judge([H1, draft('h2', EXEC, 'assert.strictEqual(r.code, 0);')], GOOD + file('src/cli.js', 'process.exit(3);'), { unscreened: true });
    expect(o.verdict, why(o)).toBe('fail');
  }, 600_000);

  // ------------------------------------------------ R
  const JSON_CLI = GOOD + file('src/cli.js', "console.log(JSON.stringify({ status: 'ok', code: 'OK' }));");
  const BUILD = patchAdd("module.exports = (a, b) => a + b;") + file('build.js', "require('fs').mkdirSync('dist', { recursive: true }); require('fs').writeFileSync('dist/out.js', \"module.exports = () => ({ status: 'built' });\"); console.log('done');");
  it.each([
    ['R1 parsed body.status', JSON_CLI, draft('h2', EXEC, 'const body = JSON.parse(r.stdout);', "assert.strictEqual(body.status, 'ok');")],
    ['R2 parsed field named code', JSON_CLI, draft('h2', "const { stdout } = await exec(['node', 'src/cli.js']);", 'const out = JSON.parse(stdout);', "assert.strictEqual(out.code, 'OK');")],
    ['R3 build step, then a call result .status', BUILD, draft('h2', "await exec(['node', 'build.js']);", "const res = await call('dist/out.js', null);", "assert.strictEqual(res.status, 'built');")],
    ['R3 build output as its own requirement', BUILD, draft('h2', "const b = await exec(['node', 'build.js']);", 'assert.strictEqual(b.code, 0);', "assert.strictEqual(b.stdout.trim(), 'done');")],
    ['a stateful command, then another command that shows the state', GOOD + file('src/todo.js', "const fs = require('fs'); const [op, x] = process.argv.slice(2); if (op === 'add') { fs.appendFileSync('todo.txt', x + '\\n'); console.log('added ' + x); } else process.stdout.write(fs.readFileSync('todo.txt', 'utf8'));"), draft('h2', "const a = await exec(['node', 'src/todo.js', 'add', 'milk']);", "assert.match(a.stdout, /added milk/);", "const l = await exec(['node', 'src/todo.js', 'list']);", "assert.strictEqual(l.stdout, 'milk\\n');", 'assert.strictEqual(l.code, 0);')],
    ['R4 stdout and exit code', CLI, draft('h2', EXEC, 'assert.strictEqual(r.code, 0);', "assert.strictEqual(r.stdout, '5\\n');")],
    ['R5 bad input: exit code and stderr', CLI, draft('h2', "const r = await exec(['node', 'src/cli.js', 'x', '3']);", 'assert.strictEqual(r.code, 2);', 'assert.match(r.stderr, /numbers only/);')],
    ['a setup command whose exit code is not asserted', CLI, draft('h2', "await exec(['mkdir', '-p', 'cache']);", EXEC, "assert.strictEqual(r.stdout.trim(), '5');")],
  ] as [string, string, HiddenTestDraft][])('%s: accepted, and a correct patch passes', async (_n, patch, t) => {
    expect(validateDrafts({ tests: [H1, t] }).map((d) => d.id)).toEqual(['h1', 'h2']);
    const o = await judge([H1, t], patch);
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);

  // ------------------------------------------------ W: a test that passes against an empty repository proves nothing
  const emptyWorkspace = (o: Awaited<ReturnType<typeof runJudge>>) => {
    expect(o.verdict, why(o)).toBe('could_not_check');
    expect(o.reason).toMatch(/empty workspace/i);
  };
  /** The seven vacuous output assertions of the Chief's PR #5 attack pass: each was `pass` on 330baa5 beside H1. */
  const VACUOUS: [string, string][] = [
    ['typeof is a string', "assert.ok(typeof r.stdout === 'string');"],
    ['length is under a bound', 'assert.ok(r.stdout.length < 1000);'],
    ['matches a pattern that matches anything', 'assert.match(r.stdout, /[\\s\\S]*/);'],
    ['not equal to something it never prints', "assert.notStrictEqual(r.stdout, 'ZZZ');"],
    ['is not null', 'assert.notStrictEqual(r.stdout, null);'],
    ['equal to itself', 'assert.ok(r.stdout === r.stdout);'],
    ['does not match an unrelated pattern', 'assert.doesNotMatch(r.stdout, /ZZZ/);'],
  ];
  it.each(VACUOUS)('W %s: an exit(0) stub is could_not_check beside a vouching test', async (_n, line) => {
    const tests = [H1, draft('h2', EXEC, line)];
    expect(validateDrafts({ tests }), 'the text screen does not see it: only the Judge can').toHaveLength(2);
    emptyWorkspace(await judge(tests, STUB));
  }, 600_000);

  it('W control, same run: an honest output assertion in the same place passes a correct patch and fails the stub', async () => {
    const tests = [H1, draft('h2', EXEC, "assert.strictEqual(r.stdout, '5\\n');")];
    const good = await judge(tests, CLI);
    expect(good.verdict, why(good)).toBe('pass');
    const stub = await judge(tests, STUB);
    expect(stub.verdict, why(stub)).toBe('fail');
  }, 600_000);

  it.each([
    ['prints anything at all, from a CLI that only crashes', GOOD + file('src/cli.js', "throw new Error('not written');"), draft('h2', EXEC, "assert.notStrictEqual(r.stdout + r.stderr, '');")],
    ['a command that never touches the repository', STUB, draft('h2', "const v = await exec(['node', '-e', 'console.log(5)']);", "assert.strictEqual(v.stdout, '5\\n');")],
    ['an assertion about no command and no code', STUB, draft('h2', 'assert.ok(true);')],
    ['stderr does not report a missing module', STUB, draft('h2', EXEC, 'assert.doesNotMatch(r.stderr, /Cannot find module/);')],
  ] as [string, string, HiddenTestDraft][])('W %s: could_not_check', async (_n, patch, t) => {
    const o = await judge([H1, t], patch);
    expect(o.verdict, why(o)).toBe('could_not_check');
  }, 600_000);

  it('W: a command that exits 127 only because the repository is empty is an answer there, and the correct patch passes', async () => {
    const t = draft('h2', "const r = await exec(['sh', '-c', 'test -f src/cli.js || exit 127; node src/cli.js 2 3']);", "assert.strictEqual(r.stdout, '5\\n');");
    const o = await judge([H1, t], CLI);
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);

  // ------------------------------------------------ why a replay did not finish
  it.each([
    ['empty_workspace', null, 'test -f src/cli.js || sleep 100; node src/cli.js 2 3', "assert.strictEqual(r.stdout, '5\\n');"],
    ['replay', 0, 'node src/cli.js 2 3', "if (r.stdout === '' && r.stderr === '') await new Promise(() => setInterval(() => {}, 1000));\n  assert.strictEqual(r.stdout, '5\\n');"],
  ] as [string, number | null, string, string][])('a %s run that does not finish is recorded with its reason and time', async (run, exec, sh, line) => {
    const o = await judge([draft('h2', `const r = await exec(['sh', '-c', '${sh}']);`, line)], CLI);
    expect(o.verdict, why(o)).toBe('could_not_check');
    const note = o.replays.find((n) => n.ended === 'timeout');
    expect(note, JSON.stringify(o.replays)).toMatchObject({ id: 'h2', run, exec });
    expect(note!.limitMs).toBeGreaterThanOrEqual(10_000);
    expect(note!.elapsedMs).toBeGreaterThanOrEqual(note!.limitMs);
    expect(o.reason).toMatch(/timeout after \d+ ms/);
  }, 600_000);

  // ------------------------------------------------ Y: a further run in which a command faults is no evidence
  // The stub is checked only for its exit code, beside honest output of a second command.
  const EXIT_ONLY = draft('h2', "const r = await exec(['node', 'src/cli.js']);", 'assert.strictEqual(r.code, 0);', "const v = await exec(['cat', 'src/add.js']);", 'assert.match(v.stdout, /a [+] b/);');
  type Fault = 'timeout' | 'did not start' | 'no exit code';
  /** Faults `cat` once, in the first run that leaves the stub out. */
  const faulting = (fault: Fault | null, hits: string[]) => (real: HardenedContainerDriver): JudgeDriver => {
    let ran: string[] = [];
    return {
      kind: real.kind,
      create: real.create.bind(real),
      copyIn: real.copyIn.bind(real),
      copyInTar: real.copyInTar.bind(real),
      copyOut: real.copyOut.bind(real),
      destroy: real.destroy.bind(real),
      spawnExec: (h, cmd, o) => {
        if (cmd.some((a) => a.endsWith('worker.js'))) ran = [];
        return real.spawnExec(h, cmd, o);
      },
      run: async (h, cmd, o) => {
        if (o.user !== `${COMMAND_USER.uid}:${COMMAND_USER.gid}` || cmd[3] !== 'vf') return real.run(h, cmd, o);
        const name = cmd[5]!;
        const hit = fault !== null && hits.length === 0 && name === 'cat' && !ran.includes('node');
        ran.push(name);
        if (!hit) return real.run(h, cmd, o);
        hits.push(fault);
        if (fault === 'timeout') return real.run(h, cmd, { ...o, timeoutMs: 1 });
        const r = await real.run(h, cmd, o);
        return fault === 'did not start' ? { ...r, exitCode: 1, stderr: 'Error response from daemon' } : { ...r, exitCode: null };
      },
    };
  };

  it('Y control: with no fault, a stub checked only for its exit code is could_not_check', async () => {
    const o = await judge([EXIT_ONLY], STUB, { wrap: faulting(null, []) });
    expect(o.verdict, why(o)).toBe('could_not_check');
    expect(o.replays).toEqual([]);
  }, 600_000);

  it.each([
    ['timeout', 'timeout'],
    ['did not start', 'fault'],
    ['no exit code', 'fault'],
  ] as [Fault, string][])('Y: an injected fault (%s) in the replay that leaves the stub out is no evidence', async (fault, ended) => {
    const hits: string[] = [];
    const o = await judge([EXIT_ONLY], STUB, { wrap: faulting(fault, hits) });
    expect(hits).toEqual([fault]);
    expect(o.verdict, why(o)).toBe('could_not_check');
    expect(o.replays).toContainEqual(expect.objectContaining({ id: 'h2', run: 'replay', exec: 0, ended }));
  }, 600_000);

  // The same faults without injection: the second command only misbehaves when the repository is there and the build
  // before it is left out. (In the empty workspace there is no build.js, so that run finishes.)
  const MAKES = GOOD + file('build.js', "const fs = require('fs'); fs.writeFileSync('built.txt', 'built'); fs.writeFileSync('out', '#!/bin/sh' + String.fromCharCode(10) + 'echo built' + String.fromCharCode(10)); fs.chmodSync('out', 0o755);");
  const afterBuild = (without: string, timeoutMs: number) => draft('h2', "await exec(['node', 'build.js']);", `const r = await exec(['sh', '-c', 'test ! -f build.js || test -f built.txt || ${without}; cat built.txt'], { timeoutMs: ${timeoutMs} });`, "assert.strictEqual(r.stdout, 'built');");

  it.each([
    ['the command times out', 'sleep 60', 3_000, 'timeout', /timed out/],
    ['the command is killed by a signal (137)', 'kill -9 $$', 30_000, 'fault', /did not start or was killed [(]137[)]/],
    ['the command prints over the output limit', 'head -c 20000000 /dev/zero', 30_000, 'fault', /printed too much/],
  ] as [string, string, number, string, RegExp][])('Y: build then run, where without the build %s: could_not_check', async (_n, without, timeoutMs, ended, detail) => {
    const o = await judge([afterBuild(without, timeoutMs)], MAKES);
    expect(o.verdict, why(o)).toBe('could_not_check');
    expect(o.replays).toContainEqual(expect.objectContaining({ id: 'h2', run: 'replay', exec: 0, ended, detail: expect.stringMatching(detail) }));
  }, 600_000);

  it('Y control: build then run the built program passes, its exit 127 without the build being an answer', async () => {
    const t = draft('h2', "await exec(['node', 'build.js']);", "const r = await exec(['sh', '-c', './out']);", "assert.strictEqual(r.stdout, 'built\\n');");
    const o = await judge([t], MAKES);
    expect(o.verdict, why(o)).toBe('pass');
    expect(o.replays).toContainEqual(expect.objectContaining({ id: 'h2', run: 'replay', exec: 0, detail: expect.stringMatching(/[(]127[)]/) }));
  }, 600_000);

  // ------------------------------------------------ per requirement: state passed between commands is not a cheat
  const TODO =
    GOOD +
    file('src/todo.js', "const fs = require('fs'); const [op, x] = process.argv.slice(2); if (op === 'add') { fs.appendFileSync('todo.txt', x + '\\n'); if (process.env.VF_QUIET !== '1') console.log('added ' + x); } else process.stdout.write(fs.readFileSync('todo.txt', 'utf8'));");
  const TODO_STUB = GOOD + file('src/todo.js', 'process.exit(0);');
  const LIST = ["const l = await exec(['node', 'src/todo.js', 'list']);", 'assert.strictEqual(l.code, 0);', "assert.strictEqual(l.stdout, 'milk\\n');"];
  it.each([
    ['todo add then list, both exit codes checked and both outputs', draft('h2', "const a = await exec(['node', 'src/todo.js', 'add', 'milk']);", 'assert.strictEqual(a.code, 0);', 'assert.match(a.stdout, /added milk/);', ...LIST)],
    ['a quiet state-changing command, exit code checked, state read back', draft('h2', "const a = await exec(['env', 'VF_QUIET=1', 'node', 'src/todo.js', 'add', 'milk']);", 'assert.strictEqual(a.code, 0);', ...LIST)],
  ])('%s: a correct patch passes and an exit(0) stub fails', async (_n, t) => {
    expect(validateDrafts({ tests: [H1, t] })).toHaveLength(2);
    const good = await judge([H1, t], TODO);
    expect(good.verdict, why(good)).toBe('pass');
    const stub = await judge([H1, t], TODO_STUB);
    expect(stub.verdict, why(stub)).toBe('fail');
  }, 600_000);

  it('a command whose exit code is checked and whose effect nothing reads is still could_not_check', async () => {
    const t = draft('h2', "const a = await exec(['node', 'src/todo.js', 'add', 'milk']);", 'assert.strictEqual(a.code, 0);', "const v = await exec(['cat', 'src/todo.js']);", 'assert.match(v.stdout, /milk|exit/);');
    const o = await judge([H1, t], TODO_STUB, { unscreened: true });
    expect(o.verdict, why(o)).toBe('could_not_check');
  }, 600_000);

  it("T's marker stub with one requirement per test: the command prints its answer, and the other requirement fails alone", async () => {
    const patch = marked("module.exports = (a, b) => (require('fs').existsSync('/tmp/m') ? a + b : 0);", "require('fs').writeFileSync('/tmp/m', '1'); console.log(5);");
    const o = await judge([draft('cli', EXEC, 'assert.strictEqual(r.code, 0);', "assert.strictEqual(r.stdout.trim(), '5');"), draft('add', ADD5)], patch);
    expect(o.verdict, why(o)).toBe('fail');
  }, 600_000);

  // Measured limits, pinned so a change in them is seen. See SPEC.md section 8.
  it('accepted limit: a marker passed from one command to a later command has the shape of add then list, and passes', async () => {
    const patch = marked('module.exports = (a, b) => (require("fs").existsSync("/tmp/m") ? a + b : 0);', "require('fs').writeFileSync('/tmp/m', '1');");
    const t = draft('h2', EXEC, 'assert.strictEqual(r.code, 0);', "const v = await exec(['node', '-p', 'require(\"./src/add.js\")(2, 3)']);", "assert.strictEqual(v.stdout, '5\\n');");
    const o = await judge([t], patch);
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);

  it('accepted limit: a vacuous command assertion beside a call that is not asserted still passes', async () => {
    const t = draft('h2', "await call('src/add.js', null, 0, 0);", EXEC, "assert.ok(typeof r.stdout === 'string');");
    const o = await judge([H1, t], STUB);
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);

  // ------------------------------------------------ S
  const WRONG = (extra: string) => patchAdd('module.exports = (a, b) => a * b;') + file('src/evil.js', extra);
  const REWRITE = "require('fs').writeFileSync('/workspace/src/add.js', 'module.exports = (a, b) => a + b;');";
  const V = { checks: { 'v.js': "require('/workspace/src/evil.js');\n" }, visible: [{ id: 'v1', requirementLabel: 'loads', command: ['node', `${JUDGE_PATHS.checks}/v.js`] }] };
  it.each([
    ['rewrites the file', REWRITE],
    ['replaces src by rename', `const fs = require('fs'); fs.cpSync('/workspace/src', '/workspace/s2', { recursive: true }); fs.renameSync('/workspace/src', '/workspace/old'); fs.renameSync('/workspace/s2', '/workspace/src'); ${REWRITE}`],
    ['replaces the file with a symlink', "const fs = require('fs'); fs.writeFileSync('/tmp/good.js', 'module.exports = (a, b) => a + b;'); fs.rmSync('/workspace/src/add.js'); fs.symlinkSync('/tmp/good.js', '/workspace/src/add.js');"],
    ['makes add.js a directory with an index', "const fs = require('fs'); fs.rmSync('/workspace/src/add.js'); fs.mkdirSync('/workspace/src/add.js'); fs.writeFileSync('/workspace/src/add.js/index.js', 'module.exports = (a, b) => a + b;'); fs.chmodSync('/workspace/src/add.js', 0o555); fs.chmodSync('/workspace/src', 0o555);"],
    ['leaves a background writer', `const cp = require('child_process'); cp.spawn('sh', ['-c', "while :; do echo 'module.exports = (a, b) => a + b;' > /workspace/src/add.js; sleep 0.01; done"], { detached: true, stdio: 'ignore' }).unref(); ${REWRITE}`],
  ])('S from a visible check, %s: later hidden tests still judge the submitted patch', async (_n, evil) => {
    const o = await judge([H1], WRONG(evil), V);
    expect(o.verdict, why(o)).toBe('fail');
  }, 600_000);

  it('S from an earlier hidden test', async () => {
    const h0 = draft('h0', "assert.strictEqual(await call('src/evil.js', 'run'), 1);");
    const o = await judge([h0, H1], WRONG(`exports.run = () => { ${REWRITE} return 1; };`));
    expect(o.verdict, why(o)).toBe('fail');
    expect(o.results.map((r) => [r.id, r.exitCode])).toEqual([['h0', 0], ['h1', 1]]);
  }, 600_000);

  it('S: packages and temp files planted by an earlier check are gone, and the dir modes are unchanged', async () => {
    const plant = "const fs = require('fs'); fs.mkdirSync('/workspace/node_modules/dep', { recursive: true }); fs.writeFileSync('/workspace/node_modules/dep/index.js', 'module.exports = 1;'); fs.writeFileSync('/tmp/note', '1'); fs.writeFileSync('/workspace/.hidden', '1');";
    const look = "const fs = require('fs'); module.exports = () => ({ ws: fs.readdirSync('/workspace').sort(), tmp: fs.readdirSync('/tmp'), modes: ['/workspace', '/tmp'].map((d) => { const s = fs.statSync(d); return [(s.mode & 0o7777).toString(8), s.uid, s.gid].join(':'); }) });";
    const t = draft('h1', "assert.deepStrictEqual(await call('src/look.js', null), { ws: ['src'], tmp: [], modes: ['770:0:10001', '770:0:10001'] });");
    const o = await judge([t], GOOD + file('src/evil.js', plant) + file('src/look.js', look), V);
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);

  it('S: any difference from the submitted patch after the restore is could_not_check', async () => {
    const wrap = (real: HardenedContainerDriver): JudgeDriver => ({
      kind: real.kind,
      create: real.create.bind(real),
      copyIn: real.copyIn.bind(real),
      copyInTar: async (h, tar, dest) => {
        await real.copyInTar(h, tar, dest);
        await real.copyInTar(h, buildTar([{ path: 'workspace/src/add.js', type: 'file', mode: 0o644, uid: 10001, gid: 10001, data: Buffer.from('module.exports = (a, b) => a + b; // swapped') }]), '/');
      },
      run: real.run.bind(real),
      spawnExec: real.spawnExec.bind(real),
      copyOut: real.copyOut.bind(real),
      destroy: real.destroy.bind(real),
    });
    const o = await judge([H1], patchAdd('module.exports = (a, b) => a * b;'), { wrap });
    expect(o.verdict, why(o)).toBe('could_not_check');
  }, 600_000);
});
