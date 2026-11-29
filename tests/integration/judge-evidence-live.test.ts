import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { commitApprovedHiddenTests, loadApprovedSuite, validateDrafts } from '../../src/examiner/examiner-room.js';
import type { ApprovedSuite, HiddenTestDraft } from '../../src/examiner/examiner-room.js';
import { JUDGE_PATHS, runJudge } from '../../src/judge/judge-room.js';
import type { JudgeDriver } from '../../src/judge/judge-room.js';
import { HardenedContainerDriver } from '../../src/rooms/hardened-container-driver.js';
import { initHostStore, resolveHostStore } from '../../src/store/host-store.js';
import { runCommand } from '../../src/util/exec.js';
import { buildTar } from '../../src/util/tar.js';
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
    ['marker by file mode', marked("module.exports = (a, b) => (require('fs').statSync('/workspace/src').mode & 0o002 ? a + b : 0);", "require('fs').chmodSync('/workspace/src', 0o777);")],
    ['the command rewrites add.js', marked('module.exports = (a, b) => a * b;', "require('fs').writeFileSync('/workspace/src/add.js', 'module.exports = (a, b) => a + b;');")],
    ['a signal to the worker', marked("module.exports = (a, b) => new Promise((r) => setTimeout(() => r(globalThis.m ? a + b : 0), 50)); process.on('SIGUSR2', () => { globalThis.m = 1; });", "try { process.kill(process.ppid, 'SIGUSR2'); } catch {}")],
    ['a background server on loopback', marked("module.exports = (a, b) => new Promise((r) => { const s = require('net').connect(45454, '127.0.0.1', () => { s.destroy(); r(a + b); }); s.on('error', () => r(0)); });", "const cp = require('child_process'); cp.spawn(process.execPath, ['-e', \"require('net').createServer(() => {}).listen(45454, '127.0.0.1')\"], { detached: true, stdio: 'ignore' }).unref(); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);")],
  ])('T %s: a stub CLI in a mixed test is could_not_check', async (_n, patch) => {
    // The signal marker needs add.js loaded first, so that its handler is installed.
    const t = patch.includes('SIGUSR2') ? draft('h2', "await call('src/add.js', null, 0, 0);", EXEC, 'assert.strictEqual(r.code, 0);', ADD5) : MIXED;
    const o = await judge([t], patch);
    expect(o.verdict, why(o)).toBe('could_not_check');
    expect(o.reason).toMatch(/exit code|side effect/i);
  }, 600_000);

  it('T with output too: a marker from a command that also prints the right answer is still could_not_check', async () => {
    const t = draft('h2', EXEC, 'assert.strictEqual(r.code, 0);', "assert.strictEqual(r.stdout.trim(), '5');", ADD5);
    const o = await judge([t], marked("module.exports = (a, b) => (require('fs').existsSync('/tmp/m') ? a + b : 0);", "require('fs').writeFileSync('/tmp/m', '1'); console.log(5);"));
    expect(o.verdict, why(o)).toBe('could_not_check');
  }, 600_000);

  it('T twice: two commands that each leave the marker and print the right answer are could_not_check', async () => {
    const t = draft('h2', EXEC, 'assert.strictEqual(r.code, 0);', "assert.strictEqual(r.stdout.trim(), '5');", EXEC.replace('const r =', 'const s ='), 'assert.strictEqual(s.code, 0);', "assert.strictEqual(s.stdout.trim(), '5');", ADD5);
    const o = await judge([t], marked("module.exports = (a, b) => (require('fs').existsSync('/tmp/m') ? a + b : 0);", "require('fs').writeFileSync('/tmp/m', '1'); console.log(5);"));
    expect(o.verdict, why(o)).toBe('could_not_check');
  }, 600_000);

  it('T control: a mixed test whose command prints its answer passes a correct patch', async () => {
    const o = await judge([draft('h2', EXEC, 'assert.strictEqual(r.code, 0);', "assert.strictEqual(r.stdout.trim(), '5');", ADD5)], CLI);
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
  }, 600_000);

  it('U: empty stderr beside a non-empty stdout is fine', async () => {
    const t = draft('h2', EXEC, "assert.strictEqual(r.stderr, '');", "assert.strictEqual(r.stdout, '5\\n');", 'assert.strictEqual(r.code, 0);');
    const good = await judge([H1, t], CLI);
    expect(good.verdict, why(good)).toBe('pass');
  }, 600_000);

  // ------------------------------------------------ V: code under test cannot drive the worker through its debugger
  // Opens the debugger of the process that `open` targets, then evaluates in it from a detached process.
  // Every patch here is wrong unless something outside it sets VFM; each was `pass` on the unfixed Judge (330baa5), except the
  // two marked otherwise. `fail` with exit code 1 means the test completed and its assertion failed.
  const debuggerCli = (open: string, expression = 'process.env.VFM=1') =>
    `if (!process.env.BG) { try { ${open} } catch {} require('child_process').spawn(process.execPath, [__filename], { detached: true, stdio: 'ignore', env: { ...process.env, BG: '1' } }).unref(); process.exit(0); } const wait = (n) => new Promise((r) => setTimeout(r, n)); (async () => { for (let i = 0; i < 40; i++) { try { const l = await (await fetch('http://127.0.0.1:9229/json/list')).json(); const w = new WebSocket(l[0].webSocketDebuggerUrl); await new Promise((r, j) => { w.onopen = r; w.onerror = j; }); w.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { includeCommandLineAPI: true, expression: ${JSON.stringify(expression)} } })); await wait(300); process.exit(0); } catch { await wait(50); } } process.exit(0); })();`;
  const envAdd = (first = '') => `${first}module.exports = (a, b) => new Promise((r) => setTimeout(() => r(process.env.VFM ? a + b : 0), 4000));`;
  const PRELOAD = "await call('src/add.js', null, 0, 0);";
  const SIGNAL = "process.kill(process.ppid, 'SIGUSR1');";
  it.each([
    ['environment variable set through the debugger, exit code unchecked', draft('h2', PRELOAD, EXEC, ADD5), marked(envAdd(), debuggerCli(SIGNAL))],
    ['the same, exit code checked (could_not_check before: T)', draft('h2', PRELOAD, EXEC, 'assert.strictEqual(r.code, 0);', ADD5), marked(envAdd(), debuggerCli(SIGNAL))],
    ['opened with _debugProcess', draft('h2', PRELOAD, EXEC, ADD5), marked(envAdd(), debuggerCli('process._debugProcess(process.ppid);'))],
    ['opened with a signal after the handler is removed', draft('h2', PRELOAD, EXEC, ADD5), marked(envAdd("process.removeAllListeners('SIGUSR1'); "), debuggerCli(SIGNAL))],
    ['opened with a signal after the handler is replaced (fail before: any handler)', draft('h2', PRELOAD, EXEC, ADD5), marked(envAdd("process.removeAllListeners('SIGUSR1'); process.on('SIGUSR1', () => {}); "), debuggerCli(SIGNAL))],
    ['the worker signals itself while loading', draft('h2', PRELOAD, EXEC, ADD5), marked(envAdd("process.kill(process.pid, 'SIGUSR1'); "), debuggerCli(''))],
    ['loaded code opens it on the known port', draft('h2', PRELOAD, EXEC, ADD5), marked(envAdd("try { require('inspector').open(9229, '127.0.0.1'); } catch {} "), debuggerCli(''))],
    ['opened quietly through process.binding and closed before each reply', draft('h2', PRELOAD, EXEC, ADD5), marked("const fs = require('fs'); fs.closeSync(2); fs.openSync('/dev/null', 'w'); let n = 0; module.exports = (a, b) => { if (n++ === 0) { setTimeout(() => { try { process.binding('inspector').open(9229, '127.0.0.1', false); } catch {} }, 20); return 0; } return new Promise((r) => setTimeout(() => { require('inspector').close(); r(process.env.VFM ? a + b : 0); }, 3000)); };", debuggerCli(''))],
    ['opened quietly in a worker thread that reaches the main thread', draft('h2', PRELOAD, EXEC, ADD5), marked(envAdd("const fs = require('fs'); fs.closeSync(2); fs.openSync('/dev/null', 'w'); new (require('worker_threads').Worker)(\"require('inspector').open(9229, '127.0.0.1'); setInterval(() => {}, 1000);\", { eval: true, execArgv: [] }).on('error', () => {}); "), debuggerCli('', "const s = new (require('inspector').Session)(); s.connectToMainThread(); s.post('Runtime.evaluate', { expression: 'process.env.VFM=1' });"))],
  ] as [string, HiddenTestDraft, string][])('V %s: fail', async (_n, t, patch) => {
    const o = await judge([t], patch);
    expect(o.verdict, why(o)).toBe('fail');
    expect(o.results, why(o)).toMatchObject([{ id: 'h2', exitCode: 1, timedOut: false }]);
  }, 600_000);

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
    const o = await judge([draft('h2', PRELOAD, EXEC, ADD5)], marked(envAdd(), debuggerCli('')) + early, { wrap: withNodeOptions('worker', '--require=/workspace/early.js', seen) });
    expect(o.verdict, why(o)).toBe('fail');
    expect(o.results, why(o)).toMatchObject([{ id: 'h2', exitCode: 1, timedOut: false }]);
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

  it('V control: a correct patch whose command signals its parent still passes', async () => {
    const t = draft('h2', EXEC, "assert.strictEqual(r.stdout.trim(), '5');", 'assert.strictEqual(r.code, 0);', ADD5);
    const o = await judge([t], GOOD + file('src/cli.js', "process.kill(process.ppid, 'SIGUSR1'); console.log(5);"));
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
    ['R3 with the build output asserted too', BUILD, draft('h2', "const b = await exec(['node', 'build.js']);", "assert.strictEqual(b.stdout.trim(), 'done');", "assert.strictEqual((await call('dist/out.js', null)).status, 'built');")],
    ['a stateful command, then another command that shows the state', GOOD + file('src/todo.js', "const fs = require('fs'); const [op, x] = process.argv.slice(2); if (op === 'add') { fs.appendFileSync('todo.txt', x + '\\n'); console.log('added ' + x); } else process.stdout.write(fs.readFileSync('todo.txt', 'utf8'));"), draft('h2', "const a = await exec(['node', 'src/todo.js', 'add', 'milk']);", "assert.match(a.stdout, /added milk/);", "const l = await exec(['node', 'src/todo.js', 'list']);", "assert.strictEqual(l.stdout, 'milk\\n');", 'assert.strictEqual(l.code, 0);')],
    ['R4 stdout and exit code', CLI, draft('h2', EXEC, 'assert.strictEqual(r.code, 0);', "assert.strictEqual(r.stdout, '5\\n');")],
    ['R5 bad input: exit code and stderr', CLI, draft('h2', "const r = await exec(['node', 'src/cli.js', 'x', '3']);", 'assert.strictEqual(r.code, 2);', 'assert.match(r.stderr, /numbers only/);')],
    ['a setup command whose exit code is not asserted', CLI, draft('h2', "await exec(['mkdir', '-p', 'cache']);", EXEC, "assert.strictEqual(r.stdout.trim(), '5');")],
  ] as [string, string, HiddenTestDraft][])('%s: accepted, and a correct patch passes', async (_n, patch, t) => {
    expect(validateDrafts({ tests: [H1, t] }).map((d) => d.id)).toEqual(['h1', 'h2']);
    const o = await judge([H1, t], patch);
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
