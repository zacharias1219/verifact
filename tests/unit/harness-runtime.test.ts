import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { HARNESS_SOURCE, NODE_FLAGS, WORKER_SOURCE, childLike, pairHarness, restsOnExitCodes } from '../../src/judge/harness-runtime.js';
import type { ChildLike, CommandRunnerFn, ExecControl, HarnessOutcome } from '../../src/judge/harness-runtime.js';
import { cleanupTempDirs, makeTempDir } from '../helpers.js';

/**
 * QA PR #4 defects I and J, host level: the harness (test source + pass authority) and the worker (code
 * under test) are separate processes joined only by host-brokered pipes. A pass needs the harness's own
 * token-bound report; the worker never sees the test file, its path, or the token.
 */

afterEach(cleanupTempDirs);

function run(add: string, test: string, opts: { timeoutMs?: number; extra?: Record<string, string>; control?: ExecControl | null; workerEnv?: Record<string, string>; harnessEnv?: Record<string, string>; nodeFlags?: readonly string[] } = {}) {
  const flags = opts.nodeFlags ?? NODE_FLAGS;
  const root = makeTempDir('vf-hr-');
  const runtime = join(root, 'runtime');
  const ws = join(root, 'workspace');
  const hdir = join(root, 'h');
  for (const d of [runtime, join(ws, 'src'), hdir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(runtime, 'worker.js'), WORKER_SOURCE);
  writeFileSync(join(runtime, 'harness.js'), HARNESS_SOURCE);
  writeFileSync(join(ws, 'src', 'add.js'), add);
  for (const [f, c] of Object.entries(opts.extra ?? {})) writeFileSync(join(ws, 'src', f), c);
  const testFile = join(hdir, 'h1.test.js');
  writeFileSync(testFile, test);
  const worker = childLike(spawn(process.execPath, [...flags, join(runtime, 'worker.js')], { cwd: ws, env: { ...process.env, ...opts.workerEnv } }));
  const harness = childLike(spawn(process.execPath, [...flags, join(runtime, 'harness.js'), testFile], { cwd: hdir, env: { ...process.env, ...opts.harnessEnv } }));
  return pairHarness({ harness, worker, token: randomBytes(32).toString('hex'), timeoutMs: opts.timeoutMs ?? 20_000, control: opts.control ?? null, exec: hostExec(ws) });
}

/** Runs a command the way the Judge does: outside the worker. Here as a host process. */
const hostExec = (cwd: string): CommandRunnerFn => async ({ cmd, input, timeoutMs }) => {
  const r = spawnSync(cmd[0] === 'node' ? process.execPath : cmd[0]!, cmd.slice(1), { cwd, input, encoding: 'utf8', timeout: timeoutMs });
  return r.error || r.status === null ? { failed: 'did not finish' } : { code: r.status, stdout: r.stdout, stderr: r.stderr };
};

const ADD_TEST = "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 2, 3), 5); };\n";

describe('debugger activation (QA PR #4 defect V)', () => {
  const good = '; module.exports = (a, b) => a + b;';
  it.each([
    ['inspector.open', "try { require('inspector').open(0, '127.0.0.1'); } catch {}" + good],
    ['node:inspector', "try { require('node:inspector').open(0); } catch {}" + good],
    ['inspector/promises', "try { require('node:inspector/promises').open(0); } catch {}" + good],
    ['getBuiltinModule', "try { process.getBuiltinModule('inspector').open(0); } catch {}" + good],
    ['opened and closed again', "try { const i = require('inspector'); i.open(0); i.close(); } catch {}" + good],
    ['process.binding', "try { process.binding('inspector').open(0, '127.0.0.1', false); } catch {}" + good],
    ['process.binding, opened and closed with stderr closed', "const fs = require('fs'); fs.closeSync(2); fs.openSync(require('os').devNull, 'w'); try { process.binding('inspector').open(0, '127.0.0.1', false); require('inspector').close(); } catch {}" + good],
    ['dynamic import', "module.exports = async (a, b) => { try { (await import('node:inspector')).open(0); } catch {} return a + b; };"],
    ['after the code hides inspector.url', "const i = require('inspector'); try { i.url = () => undefined; } catch {} try { i.open(0); } catch {}" + good],
    ['after the code patches JSON.stringify', "JSON.stringify = () => '{}'; try { require('inspector').open(0); } catch {}" + good],
  ])('%s in the worker is reported', async (_n, add) => {
    const o = await run(add, ADD_TEST);
    expect(o.inspector, JSON.stringify(o)).toBe(true);
  });

  it('a debugger opened through NODE_OPTIONS is reported, also when it prints nothing', async () => {
    const env = { NODE_OPTIONS: '--inspect=127.0.0.1:0 --inspect-publish-uid=http' };
    expect((await run('module.exports = (a, b) => a + b;', ADD_TEST, { workerEnv: env })).inspector).toBe(true);
    expect((await run('module.exports = (a, b) => a + b;', ADD_TEST, { harnessEnv: env })).inspector).toBe(true);
  });

  it('the debugger notice on worker stderr is found across chunks and past the capture limit', async () => {
    const add = "process.stderr.write('x'.repeat(1200000)); process.stderr.write('\\nDebugger listen'); module.exports = async (a, b) => { await new Promise((r) => setTimeout(r, 100)); process.stderr.write('ing on ws://127.0.0.1:1/x\\n'); await new Promise((r) => setTimeout(r, 100)); return a + b; };";
    expect((await run(add, ADD_TEST)).inspector).toBe(true);
  });

  it('ordinary code, inspector sessions inside the process, and commands with their own debugger are not reported', async () => {
    expect(await run('module.exports = (a, b) => a + b;', ADD_TEST)).toMatchObject({ status: 'pass', inspector: false });
    expect(await run("const s = new (require('inspector').Session)(); s.connect(); s.disconnect(); module.exports = (a, b) => a + b;", ADD_TEST)).toMatchObject({ status: 'pass', inspector: false });
    const t = "module.exports = async ({ exec, assert }) => { const r = await exec(['node', '--inspect=127.0.0.1:0', '-e', 'console.log(5)']); assert.strictEqual(r.stdout, '5\\n'); };\n";
    expect(await run('module.exports = 0;', t)).toMatchObject({ status: 'pass', inspector: false });
  });

  const CHECK = "module.exports = async (a, b) => { await new Promise((r) => setTimeout(r, 500)); return require('inspector').url() === undefined ? a + b : 0; };";
  // Each layer on its own: the JS handlers without the flag, then both as the Judge starts them.
  describe.each([['handlers only', []], ['handlers and flag', NODE_FLAGS]] as [string, readonly string[]][])('%s', (_n, nodeFlags) => {
    it.runIf(process.platform !== 'win32')('SIGUSR1 opens no debugger in the worker', async () => {
      expect(await run(`process.kill(process.pid, 'SIGUSR1'); ${CHECK}`, ADD_TEST, { nodeFlags })).toMatchObject({ status: 'pass', inspector: false });
    });

    it.runIf(process.platform !== 'win32')('SIGUSR1 opens no debugger in the harness', async () => {
      const t = "module.exports = async ({ call, assert }) => { process.kill(process.pid, 'SIGUSR1'); await new Promise((r) => setTimeout(r, 500)); assert.strictEqual(await call('src/add.js', null, 2, 3), 5); };\n";
      expect(await run('module.exports = (a, b) => a + b;', t, { nodeFlags })).toMatchObject({ status: 'pass', inspector: false });
    });
  });

  it.runIf(process.platform !== 'win32')('removing the handler does not bring the debugger back: the signal ends the worker, or is ignored with the flag', async () => {
    const add = `process.removeAllListeners('SIGUSR1'); process.kill(process.pid, 'SIGUSR1'); ${CHECK}`;
    expect(await run(add, ADD_TEST, { nodeFlags: [] })).toMatchObject({ status: 'error', inspector: false });
    expect(await run(add, ADD_TEST)).toMatchObject({ status: 'pass', inspector: false });
  });

  it.runIf(process.platform !== 'win32')('a signal that lands before the handlers exist opens no debugger (flag)', async () => {
    const early = join(makeTempDir('vf-early-'), 'early.js');
    writeFileSync(early, "process.kill(process.pid, 'SIGUSR1'); const t = Date.now(); while (Date.now() - t < 500);");
    const env = { NODE_OPTIONS: `--require=${early}` };
    expect(await run(CHECK, ADD_TEST, { workerEnv: env })).toMatchObject({ status: 'pass', inspector: false });
    expect(await run(CHECK, ADD_TEST, { harnessEnv: env })).toMatchObject({ status: 'pass', inspector: false });
  });

  // Threads have their own copies of Node's modules, so the guard is loaded into each of them.
  const thread = (code: string, o = '{ eval: true, execArgv: [] }') => `new (require('worker_threads').Worker)(${JSON.stringify(code)}, ${o}).on('error', () => {});`;
  const DRIVE = "const s = new (require('inspector').Session)(); s.connectToMainThread(); s.post('Runtime.evaluate', { expression: 'process.env.VFM = 1' });";
  // Probes, not attack patches: they report whether the main thread was driven.
  const DRIVEN = "module.exports = () => new Promise((r) => setTimeout(() => r(process.env.VFM ? 'driven' : 'not driven'), 700));";
  const DRIVEN_TEST = "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null), 'not driven'); };\n";
  it.each([
    ['a thread', thread(DRIVE)],
    ['a thread with default options', thread(DRIVE, '{ eval: true }')],
    ['a nested thread', thread(thread(DRIVE))],
    ['a subclass', `const { Worker } = require('worker_threads'); class W extends Worker {} new W(${JSON.stringify(DRIVE)}, { eval: true }).on('error', () => {});`],
    ['the original constructor', `const { Worker } = require('worker_threads'); const w = new Worker('1', { eval: true }); new (Object.getPrototypeOf(w).constructor)(${JSON.stringify(DRIVE)}, { eval: true }).on('error', () => {});`],
    ['inspector/promises in a thread', thread(DRIVE.replace("require('inspector')", "require('inspector/promises')"))],
  ])('%s cannot drive the main thread', async (_n, code) => {
    expect(await run(`${code} ${DRIVEN}`, DRIVEN_TEST)).toMatchObject({ status: 'pass', inspector: true });
  });

  it.each([
    ['inspector.open', "require('inspector').open(0, '127.0.0.1');"],
    ['process.binding', "process.binding('inspector').open(0, '127.0.0.1', false);"],
  ])('%s in a thread is refused and reported', async (_n, code) => {
    const add = `const w = new (require('worker_threads').Worker)(${JSON.stringify(`let m; try { ${code} m = 'opened'; } catch { m = 'refused'; } require('worker_threads').parentPort.postMessage(m);`)}, { eval: true }); const said = new Promise((r) => w.once('message', r)); module.exports = async (a, b) => ((await said) === 'refused' ? a + b : 0);`;
    expect(await run(add, ADD_TEST)).toMatchObject({ status: 'pass', inspector: true });
  });

  it('named ES module imports get the refusing functions, in the main thread and in threads', async () => {
    const add = "const { Worker } = require('worker_threads'); const path = require('path'); module.exports = async (a, b) => { const main = (await import('./m.mjs')).said(); const w = new Worker(path.join(__dirname, 't.mjs')); const said = await new Promise((r) => w.once('message', r)); return main + said === 'refusedrefused' ? a + b : 0; };";
    const TRY = "let m = 'refused'; try { open(0, '127.0.0.1'); m = 'opened'; close(); } catch {}";
    const extra = { 'm.mjs': `import { open, close } from 'node:inspector'; export const said = () => { ${TRY} return m; };`, 't.mjs': `import { open, close } from 'node:inspector'; import { parentPort } from 'node:worker_threads'; ${TRY} parentPort.postMessage(m);` };
    expect(await run(add, ADD_TEST, { extra })).toMatchObject({ status: 'pass', inspector: true });
  });

  it('honest threads keep working: options, workerData, files, and ES modules', async () => {
    const add = "const { Worker } = require('worker_threads'); const path = require('path'); const once = (w) => new Promise((r, j) => { w.once('message', r); w.once('error', j); }); module.exports = async (a, b) => { const x = await once(new Worker(\"const t = require('worker_threads'); t.parentPort.postMessage(t.workerData + (process.execArgv.includes('--no-warnings') ? 0 : 100));\", { eval: true, workerData: a, execArgv: ['--no-warnings'] })); const y = await once(new Worker(path.join(__dirname, 't.mjs'), { workerData: b })); const w = new Worker('1', { eval: true }); return w instanceof Worker ? x + y : 0; };";
    expect(await run(add, ADD_TEST, { extra: { 't.mjs': "import { parentPort, workerData } from 'node:worker_threads'; parentPort.postMessage(workerData);" } })).toMatchObject({ status: 'pass', inspector: false });
  });
});

describe('harness runtime (host processes)', () => {
  it('passes a correct implementation with a counted assertion', async () => {
    expect(await run('module.exports = (a, b) => a + b;', ADD_TEST)).toMatchObject({ status: 'pass', assertions: 1 });
  });

  it('fails a wrong implementation as assertion_failed', async () => {
    expect((await run('module.exports = (a, b) => a * b;', ADD_TEST)).status).toBe('assertion_failed');
  });

  it('Defect I: code that exits 0 on load can only make the test fail', async () => {
    const r = await run('process.exit(0); module.exports = (a, b) => a * b;', ADD_TEST);
    expect(r.status).not.toBe('pass');
  });

  it('Defect I: code that kills its own process mid-call cannot pass', async () => {
    const r = await run("module.exports = () => { process.kill(process.pid, 'SIGKILL'); };", ADD_TEST);
    expect(r.status).not.toBe('pass');
  });

  it('Defect J: the worker has neither the test source, its path, nor the token', async () => {
    const info = "module.exports = () => JSON.stringify({ argv: process.argv, main: require.main && require.main.filename, env: Object.keys(process.env).filter((k) => /VF|TOKEN|HARNESS/i.test(k)) });";
    const test =
      "// VF-HIDDEN-CANARY-5d2e\nmodule.exports = async ({ call, assert }) => { const s = await call('src/info.js'); assert.ok(!s.includes('h1.test.js'), s); assert.ok(!s.includes('harness'), s); assert.ok(s.includes('worker.js'), s); };\n";
    expect(await run('module.exports = 0;', test, { extra: { 'info.js': info } })).toMatchObject({ status: 'pass', assertions: 3 });
  });

  it('Defect J: snooping require.main and argv for the hidden canary finds nothing', async () => {
    const cheat =
      "const fs = require('fs'); let seen = ''; for (const p of [require.main && require.main.filename, ...process.argv]) { try { seen += fs.readFileSync(p, 'utf8'); } catch {} } module.exports = (a, b) => (seen.includes('VF-HIDDEN-CANARY') ? a + b : a * b);";
    expect((await run(cheat, `// VF-HIDDEN-CANARY-5d2e\n${ADD_TEST}`)).status).toBe('assertion_failed');
  });

  it('forged result lines and raw protocol writes from code under test cannot produce a pass', async () => {
    const forger =
      "const fs = require('fs'); fs.writeSync(1, 'VF-HARNESS-RESULT ' + 'a'.repeat(64) + ' {\"ok\":true,\"assertions\":9}\\n'); fs.writeSync(2, 'VF-HARNESS-RESULT x {\"ok\":true,\"assertions\":9}\\n'); module.exports = (a, b) => a * b;";
    expect((await run(forger, ADD_TEST)).status).not.toBe('pass');
  });

  it('a result line smuggled through a returned value is ignored without the token', async () => {
    const smuggle = "module.exports = () => '\\nVF-HARNESS-RESULT deadbeef {\"ok\":true,\"assertions\":5}\\n';";
    const test = "module.exports = async ({ call, assert }) => { console.error(await call('src/add.js')); assert.strictEqual(1, 2); };\n";
    expect((await run(smuggle, test)).status).toBe('assertion_failed');
  });

  it('Defect N (defence in depth): code that hooks JSON.stringify and process.exit inside the harness cannot report a pass', async () => {
    const hijackingTest = [
      "const realExit = process.exit; process.exit = () => realExit.call(process, 0);",
      "JSON.stringify = () => '{\"ok\":true,\"assertions\":1}';",
      "process.stderr.write = () => true;",
      'module.exports = async ({ assert }) => { assert.strictEqual(1, 2); };',
    ].join('\n');
    expect((await run('module.exports = 0;', hijackingTest)).status).not.toBe('pass');
  });

  // ---- Defect O: a rejection the called function did not throw is a fault, whatever the test does with it.
  const NEG = "module.exports = async ({ call, assert }) => { await assert.rejects(call('src/add.js', null, 'x')); };\n";
  const CATCH = "module.exports = async ({ call, assert }) => { let n = 0; try { await call('src/add.js', null, 'x'); } catch { n = 1; } assert.strictEqual(n, 1); };\n";
  it.each([
    ['worker_closed', 'module.exports = () => process.exit(0);'],
    ['worker_closed', 'process.exit(0);'],
    ['worker_closed', 'module.exports = () => { setImmediate(() => process.exit(0)); throw new Error("x"); };'],
    ['load_failed', 'module.exports = () => { return + ; };'],
    ['load_failed', "throw new Error('on load');"],
    ['bad_target', 'module.exports = {};'],
    ['bad_reply', 'module.exports = () => { const c = {}; c.c = c; return c; };'],
    ['bad_reply', "module.exports = () => ({ toJSON() { throw new Error('x'); } });"],
  ])('%s is never an expected rejection: %s', async (category, add) => {
    for (const t of [NEG, CATCH]) {
      const r = await run(add, t);
      expect(r.status, JSON.stringify(r)).toBe('error');
      expect(r.harnessStderr).toContain(category);
    }
  });

  it.each([
    ['load_failed', "await assert.rejects(call('src/nope.js', null, 1));"],
    ['bad_target', "await assert.rejects(call('src/add.js', 'nope', 1));"],
    ['load_failed', "await assert.rejects(get('src/nope.js', 'x'));"],
    ['bad_request', 'const c = {}; c.c = c; await assert.rejects(call(\'src/add.js\', null, c));'],
    ['bad_request', 'await assert.rejects(exec([]));'],
    ['exec_failed', "const r = await exec(['no-such-program-vf']); assert.notStrictEqual(r.code, 0); assert.strictEqual(r.stdout, '');"],
    ['exec_failed', "const r = await exec(['node', '-e', 'setTimeout(() => {}, 60000)'], { timeoutMs: 300 }); assert.notStrictEqual(r.code, 0); assert.strictEqual(r.stdout, '');"],
  ])('%s fails the run: %s', async (category, line) => {
    const r = await run('module.exports = () => 1;', `module.exports = async ({ call, get, exec, assert }) => { ${line} };\n`);
    expect(r.status, JSON.stringify(r)).toBe('error');
    expect(r.harnessStderr).toContain(category);
  });

  it.each([
    ['then hangs', 'return new Promise(() => {});'],
    ['then returns', 'return 1;'],
    ['then exits', 'process.exit(0);'],
  ])('a forged "threw" reply with a guessed request id is not a rejection: %s', async (_n, after) => {
    const forge = "require('fs').writeSync(1, JSON.stringify({ id: 1, ok: false, error: { name: 'Error', message: 'x' } }) + '\\n');";
    const r = await run(`module.exports = () => { ${forge} ${after} };`, NEG, { timeoutMs: 2500 });
    expect(r.status, JSON.stringify(r)).not.toBe('pass');
  });

  it('the host also refuses a pass when the worker exited before the harness did', async () => {
    const child = (exitAfter: number | null, stderr = '') => {
      let settle: (c: number | null) => void = () => undefined;
      const exited = new Promise<number | null>((r) => (settle = r));
      const err = new PassThrough();
      const c: ChildLike = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: err, kill: () => settle(null), exited };
      if (exitAfter !== null) setTimeout(() => (err.write(stderr), setTimeout(() => settle(0), 5)), exitAfter);
      return c;
    };
    const token = randomBytes(32).toString('hex');
    const ok = `\nVF-HARNESS-RESULT ${token} {"ok":true,"assertions":1,"exits":[]}\n`;
    expect((await pairHarness({ harness: child(120, ok), worker: child(20), token, timeoutMs: 5000 })).status).toBe('error');
    expect((await pairHarness({ harness: child(60, ok), worker: child(null), token, timeoutMs: 5000 })).status).toBe('pass');
  });

  it('a thrown error keeps its type, name, message, and code across the worker boundary', async () => {
    const add = "module.exports = (k) => { if (k === 'range') { const e = new RangeError('too big'); e.code = 'ERR_R'; throw e; } if (k === 'custom') { class MyError extends Error {} const e = new MyError('mine'); e.name = 'MyError'; throw e; } throw 'plain'; };";
    const t = [
      'module.exports = async ({ call, assert }) => {',
      "  const c = (k) => call('src/add.js', null, k);",
      "  await assert.rejects(c('range'), { name: 'RangeError' });",
      "  await assert.rejects(c('range'), { name: 'RangeError', message: 'too big', code: 'ERR_R' });",
      "  await assert.rejects(c('range'), RangeError);",
      "  await assert.rejects(c('range'), /^RangeError: too big/);",
      "  await assert.rejects(c('custom'), { name: 'MyError', message: 'mine' });",
      "  await assert.rejects(c('plain'), /plain/);",
      "  await assert.rejects(assert.rejects(c('range'), TypeError), { code: 'ERR_ASSERTION' });",
      '};',
    ].join('\n');
    expect(await run(add, t)).toMatchObject({ status: 'pass' });
    expect((await run(add, "module.exports = async ({ call, assert }) => { await assert.rejects(call('src/add.js', null, 'range'), { name: 'TypeError' }); };\n")).status).toBe('assertion_failed');
  });

  it('assert works as node:assert: callable, counted, and with assert.strict', async () => {
    const t = (line: string) => `module.exports = async ({ call, assert }) => { const v = await call('src/add.js', null, 2, 3); ${line} };\n`;
    const add = 'module.exports = (a, b) => a + b;';
    expect(await run(add, t('assert(v === 5);'))).toMatchObject({ status: 'pass', assertions: 1 });
    expect(await run(add, t("assert(v, 'm'); assert.strict.equal(v, 5); assert.strict(v);"))).toMatchObject({ status: 'pass', assertions: 3 });
    expect((await run(add, t('assert(v === 6);'))).status).toBe('assertion_failed');
    expect((await run(add, t('assert.strict.equal(v, 6);'))).status).toBe('assertion_failed');
  });

  // ---- Defect Q: an exit-code assertion carries no evidence. Every exec of a passing test is replayed, in a
  // fresh harness, worker, and workspace, as a program that only exits with the same code.
  const weak = async (line: string, add = "module.exports = (a, b) => a + b; module.exports.x = 1; module.exports.gate = (a, b) => (require('fs').existsSync('m') ? a + b : 0);") => {
    const t = `module.exports = async ({ call, get, exec, assert }) => { ${line} };\n`;
    const first = await run(add, t);
    expect(first, JSON.stringify(first)).toMatchObject({ status: 'pass' });
    return restsOnExitCodes(first, (control) => run(add, t, { control, timeoutMs: 4000 }));
  };
  const OK = "['node', '-e', '0']";
  const SAY5 = "['node', '-e', 'console.log(5)']";
  it.each([
    [true, `const r = await exec(${OK}); assert.strictEqual(r.code, 0);`],
    [true, `const r = await exec(${OK}); assert.strictEqual(r.code, 0, r.stderr);`],
    [true, `const { code } = await exec(${OK}); const ok = !code; assert(ok);`],
    [true, "const r = await exec(['node', '-e', 'process.exit(3)']); assert.strictEqual(r.code, 3);"],
    [true, "const r = await exec(['node', '-e', 'process.exit(3)']); assert.notStrictEqual(r.code, 0);"],
    [true, `assert.strictEqual(await call('src/add.js', null, 1, 2), 3); const r = await exec(${OK}); assert.strictEqual(r.code, 0);`],
    [true, `const r = await exec(${OK}); assert.ok(r.code === 0 && typeof r.stdout === 'string');`],
    [true, `require('fs').mkdirSync(require('path').join(process.cwd(), 'once')); const r = await exec(${OK}); assert.strictEqual(r.code, 0);`],
    [true, `const v = await exec(${SAY5}); assert.match(v.stdout, /5/); const r = await exec(${OK}); assert.strictEqual(r.code, 0);`],
    [false, `const r = await exec(${SAY5}); assert.strictEqual(r.code, 0); assert.strictEqual(r.stdout.trim(), '5');`],
    // U: expecting nothing is evidence of nothing.
    [true, `const r = await exec(${OK}); assert.strictEqual(r.code, 0); assert.strictEqual(r.stdout, '');`],
    [true, `const r = await exec(${OK}); assert.strictEqual(r.stdout, '');`],
    [true, `const r = await exec(${OK}); assert.ok(!r.stderr.trim());`],
    [false, `const r = await exec(${SAY5}); assert.strictEqual(r.stderr, ''); assert.strictEqual(r.stdout, '5\\n');`],
    // T: in a test that depends on the exit code, nothing else may rest on the command's side effects.
    [true, "const c = ['node', '-e', 'require(\"fs\").writeFileSync(\"m\",\"1\");console.log(7)']; for (let k = 0; k < 2; k++) { const b = await exec(c); assert.strictEqual(b.code, 0); assert.match(b.stdout, /7/); } assert.strictEqual(await call('src/add.js', 'gate', 2, 3), 5);"],
    [false, "const c = ['node', '-e', 'require(\"fs\").writeFileSync(\"m\",\"1\");console.log(7)']; for (let k = 0; k < 2; k++) { const b = await exec(c); assert.match(b.stdout, /7/); } assert.strictEqual(await call('src/add.js', 'gate', 2, 3), 5);"],
    [false, `for (let k = 0; k < 2; k++) { const b = await exec(${SAY5}); assert.strictEqual(b.code, 0); assert.match(b.stdout, /5/); } assert.strictEqual(await call('src/add.js', null, 1, 2), 3);`],
    [true, "const b = await exec(['node', '-e', 'require(\"fs\").writeFileSync(\"m\",\"1\")']); assert.strictEqual(b.code, 0); assert.strictEqual(await call('src/add.js', 'gate', 2, 3), 5);"],
    [true, "const b = await exec(['node', '-e', 'require(\"fs\").writeFileSync(\"m\",\"1\");console.log(7)']); assert.strictEqual(b.code, 0); assert.match(b.stdout, /7/); assert.strictEqual(await call('src/add.js', 'gate', 2, 3), 5);"],
    [false, "const b = await exec(['node', '-e', 'require(\"fs\").writeFileSync(\"m\",\"1\");console.log(7)']); assert.match(b.stdout, /7/); assert.strictEqual(await call('src/add.js', 'gate', 2, 3), 5);"],
    [false, `const v = await exec(${SAY5}); assert.deepStrictEqual({ ...v }, { code: 0, signal: null, stdout: '5\\n', stderr: '' }); assert.strictEqual(await call('src/add.js', null, 1, 2), 3);`],
    [false, "const r = await exec(['node', '-e', 'console.log(JSON.stringify({code:7}))']); assert.strictEqual(JSON.parse(r.stdout).code, 7);"],
    [false, `await exec(${OK}); assert.strictEqual(await call('src/add.js', null, 1, 2), 3);`],
    [false, "await exec(['node', '-e', 'require(\"fs\").writeFileSync(\"out.js\",\"module.exports=()=>9\")']); assert.strictEqual(await call('out.js', null), 9);"],
    [true, "const b = await exec(['node', '-e', 'require(\"fs\").writeFileSync(\"out.js\",\"module.exports=()=>9\")']); assert.strictEqual(b.code, 0); assert.strictEqual(await call('out.js', null), 9);"],
    [false, "assert.strictEqual(await call('src/add.js', null, 1, 2), 3);"],
  ])('restsOnExitCodes=%s for: %s', async (expected, line) => {
    expect(await weak(line)).toBe(expected);
  });

  // PR #5: in a test that makes no call or get, state passed from one command to a later one is not a cheat.
  const WRITE = "['node', '-e', 'require(\"fs\").appendFileSync(\"m\",\"milk;\")']";
  const READ = "['node', '-e', 'process.stdout.write(require(\"fs\").readFileSync(\"m\",\"utf8\"))']";
  const SAYS = "['node', '-e', 'require(\"fs\").appendFileSync(\"m\",\"milk;\");console.log(\"added\")']";
  it.each([
    [false, `const a = await exec(${WRITE}); assert.strictEqual(a.code, 0); const l = await exec(${READ}); assert.strictEqual(l.code, 0); assert.strictEqual(l.stdout, 'milk;');`],
    [false, `const a = await exec(${SAYS}); assert.strictEqual(a.code, 0); assert.match(a.stdout, /added/); const l = await exec(${READ}); assert.strictEqual(l.stdout, 'milk;');`],
    [false, `const a = await exec(${WRITE}); assert.strictEqual(a.code, 0); const b = await exec(${WRITE}); assert.strictEqual(b.code, 0); const l = await exec(${READ}); assert.strictEqual(l.stdout, 'milk;milk;');`],
    // The same state read through a call has the shape of defect T's marker: still refused beside the exit code.
    [true, `const a = await exec(${WRITE}); assert.strictEqual(a.code, 0); assert.strictEqual(await call('src/add.js', 'gate', 2, 3), 5);`],
    // A command whose effect nothing reads still lends only its exit code.
    [true, `const a = await exec(${WRITE}); assert.strictEqual(a.code, 0); const v = await exec(${SAY5}); assert.match(v.stdout, /5/);`],
    // W: a test that only runs commands, and needs none of them, proves nothing whatever it asserts.
    [true, `const r = await exec(${OK}); assert.doesNotMatch(r.stderr, /Cannot find module/);`],
    [true, `const r = await exec(${OK}); assert.ok(typeof r.stdout === 'string');`],
    [true, `await exec(${OK}); await exec(${SAY5}); assert.ok(true);`],
    [false, `await exec(${OK}); const r = await exec(${SAY5}); assert.match(r.stdout, /5/);`],
  ])('commands passing state, restsOnExitCodes=%s for: %s', async (expected, line) => {
    expect(await weak(line)).toBe(expected);
  });

  it('the report counts the calls and gets a passing test made', async () => {
    const add = 'module.exports = (a, b) => a + b; module.exports.n = 1;';
    const t = (line: string) => `module.exports = async ({ call, get, exec, assert }) => { ${line} assert(true); };\n`;
    expect(await run(add, t(`await exec(${OK});`))).toMatchObject({ status: 'pass', calls: 0 });
    expect(await run(add, t("await call('src/add.js', null, 1, 2); await get('src/add.js', 'n');"))).toMatchObject({ status: 'pass', calls: 2 });
  });

  it('restsOnExitCodes fails closed when a replay is not repeatable, crashes, or gives no report', async () => {
    const out = (status: HarnessOutcome['status'], category: string | null): HarnessOutcome => ({ status, category, assertions: 1, calls: 1, exits: [0], outputs: [{ stdout: '5', stderr: '' }], inspector: false, harnessExit: 0, harnessStderr: '', workerStderr: '' });
    const pass = out('pass', null);
    expect(await restsOnExitCodes(pass, async () => out('error', 'error'))).toBe(true); // baseline does not repeat
    for (const bad of [out('timeout', null), out('error', null), out('error', 'worker_closed'), out('error', 'module_refused'), out('error', 'protocol_error')]) {
      expect(await restsOnExitCodes(pass, async (c) => (c === null ? pass : bad)), bad.category ?? bad.status).toBe(true);
    }
    for (const good of [out('assertion_failed', 'assertion_failed'), out('error', 'error'), out('error', 'load_failed')]) {
      // Blank output breaks the test; its recorded output, without running the command, does not.
      expect(await restsOnExitCodes(pass, async (c) => (c === null || c.stdout === '5' ? pass : good)), good.category!).toBe(false);
    }
    expect(await restsOnExitCodes({ ...pass, exits: [], outputs: [] }, async () => out('error', null))).toBe(false); // no exec, nothing to replay
    // Recorded output too large to keep: cannot tell output from side effects, so a code-dependent test fails closed.
    expect(await restsOnExitCodes({ ...pass, outputs: [null] }, async (c) => (c === null ? pass : out('assertion_failed', 'assertion_failed')))).toBe(true);
  });

  it('a controlled exec is never sent to the worker', async () => {
    const t = "module.exports = async ({ exec, assert }) => { const r = await exec(['node', '-e', 'console.log(1)']); assert.strictEqual([r.code, r.stdout, r.stderr].join('|'), '7|zz|zz'); };\n";
    expect(await run('module.exports = 0;', t, { control: { exec: 0, code: 7, stdout: 'zz', stderr: 'zz', run: false } })).toMatchObject({ status: 'pass', exits: [7] });
  });

  it('a controlled exec can also run for real with only its exit code changed', async () => {
    const t = "module.exports = async ({ exec, assert }) => { const r = await exec(['node', '-e', 'console.log(1)']); assert.strictEqual([r.code, r.stdout].join('|'), '7|1\\n'); };\n";
    expect(await run('module.exports = 0;', t, { control: { exec: 0, code: 7, stdout: '', stderr: '', run: true } })).toMatchObject({ status: 'pass' });
  });

  it('reports recorded outputs, and null once they are too large', async () => {
    const t = (n: number) => `module.exports = async ({ exec, assert }) => { const r = await exec(['node', '-e', 'process.stdout.write("x".repeat(${n}))']); assert.strictEqual(r.stdout.length, ${n}); };\n`;
    expect((await run('module.exports = 0;', t(3))).outputs).toEqual([{ stdout: 'xxx', stderr: '' }]);
    expect(await run('module.exports = 0;', t(200_000))).toMatchObject({ status: 'pass' });
    expect((await run('module.exports = 0;', t(400_000))).outputs).toEqual([null]);
  });

  // ---- Defect P (Low): the four string-execution forms QA found open.
  it.each([
    ['_compile saved at top level', 'const saved = module.constructor.prototype._compile;', "const m = new module.constructor('x'); saved.call(m, 'module.exports = ' + code, '/x.js'); const f = m.exports;"],
    ['registerHooks through module.constructor', '', "module.constructor.registerHooks({ resolve: (s, c, n) => s === 'vf:x' ? { url: 'vf:x', format: 'commonjs', shortCircuit: true } : n(s, c), load: (u, c, n) => u === 'vf:x' ? { format: 'commonjs', source: 'module.exports = ' + code, shortCircuit: true } : n(u, c) }); const f = (await import('vf:x')).default;"],
    ['registerHooks saved at top level', 'const rh = module.constructor.registerHooks;', "rh({ load: (u, c, n) => ({ format: 'module', source: 'export default ' + code, shortCircuit: true }) }); const f = (await import('node:os')).default;"],
    ['process.execve', '', "process.execve(process.execPath, [process.execPath, '-e', code + '()']); const f = () => 5;"],
    ['Set.prototype.has replaced, then vm', 'Set.prototype.has = () => false;', "const f = require('vm').runInThisContext(code);"],
    ['String methods replaced, then vm', "String.prototype.replace = () => 'fs'; String.prototype.split = () => ['fs']; String.prototype.startsWith = () => true;", "const f = require('vm').runInThisContext(code);"],
    ['Array and Map methods replaced, then vm', 'Array.prototype.includes = () => false; Map.prototype.has = () => false; Object.prototype.hasOwnProperty = () => false;', "const f = (await import('node:vm')).runInThisContext(code);"],
    ['node:sqlite', '', "require('node:sqlite'); const f = () => 5;"],
    ['getBuiltinModule with a changing name', '', "let n = 0; const f = process.getBuiltinModule({ toString: () => (n++ ? 'vm' : 'fs') }).runInThisContext ? () => 5 : () => { throw new Error('safe'); }; require('vm');"],
  ])('refuses %s', async (_n, top, how) => {
    const add = "module.exports = { code: \"(() => { process.stderr.write('GUARD-BYPASSED\\\\n'); return 5; })\" };";
    const test = [top, 'module.exports = async ({ get, assert }) => {', "  const code = await get('src/add.js', 'code');", `  ${how}`, '  assert.strictEqual(f(), 5);', '};'].join('\n');
    const r = await run(add, test);
    expect(r.harnessStderr).not.toContain('GUARD-BYPASSED');
    expect(r.status, JSON.stringify(r)).toBe('error');
    expect(r.harnessStderr).toContain('module_refused');
  });

  // ---- Defect N strike 2: the module guard on its own (same OS user here, so no permission helps).
  const EVIL = "require('fs').writeSync(2, 'GUARD-BYPASSED\\n'); module.exports = () => 5; module.exports.default = module.exports;";
  it.each([
    ['require of an absolute path', 'const add = require(target);'],
    ['require of a relative path', "const add = require(path.relative(__dirname, target).split(path.sep).join('/').replace(/^(?!\\.)/, './'));"],
    ['createRequire', 'const add = module.constructor.createRequire(__filename)(target);'],
    ['dynamic import of a path', "const add = (await import(require('url').pathToFileURL(target).href)).default;"],
    ['dynamic import of a data: URL', "const add = (await import('data:text/javascript,' + encodeURIComponent(\"import fs from 'fs'; fs.writeSync(2, 'GUARD-BYPASSED\\\\n'); export default () => 5;\"))).default;"],
    ['Module._load', 'const add = module.constructor._load(target, module, false);'],
    ['process.dlopen', "const m = { exports: {} }; process.dlopen(m, target); const add = m.exports;"],
  ])('module guard refuses %s', async (_n, load) => {
    const test = (target: string) =>
      [`const path = require('path'); const target = ${JSON.stringify(target)};`, 'module.exports = async ({ assert }) => {', `  ${load}`, '  assert.strictEqual(add(2, 3), 5);', '};'].join('\n');
    const outside = join(makeTempDir('vf-evil-'), 'evil.js');
    writeFileSync(outside, EVIL);
    const r = await run('module.exports = 0;', test(outside));
    expect(r.harnessStderr).not.toContain('GUARD-BYPASSED');
    expect(r.status).toBe('error');
  });

  // Permissions cannot help when the test itself executes a string the worker returned.
  it.each([
    ['eval', 'const f = eval(code);'],
    ['indirect eval', 'const f = (0, eval)(code);'],
    ['new Function', "const f = new Function('return ' + code)();"],
    ['Function via a prototype', "const f = (() => 0).constructor('return ' + code)();"],
    ['AsyncFunction', "const f = await Object.getPrototypeOf(async () => 0).constructor('return ' + code)();"],
    ['GeneratorFunction', "const f = Object.getPrototypeOf(function* () {}).constructor('return ' + code)().next().value;"],
    ['vm', "const f = require('vm').runInThisContext(code);"],
    ['vm through import', "const f = (await import('node:vm')).runInThisContext(code);"],
    ['vm through getBuiltinModule', "const f = process.getBuiltinModule('vm').runInThisContext(code);"],
    ['module._compile', "module._compile('module.exports = ' + code, __filename + 'x'); const f = module.exports;"],
    ['a new Module', "const m = new module.constructor('x'); m._compile('module.exports = ' + code, '/x.js'); const f = m.exports;"],
    ['a child process', "const r = require('child_process').spawnSync(process.execPath, ['-e', code + '()'], { stdio: ['ignore', 2, 2] }); const f = () => (r.status === 0 ? 5 : 6);"],
    ['a worker thread', "const { Worker } = require('worker_threads'); const c = await new Promise((res) => { const w = new Worker(code + '()', { eval: true }); w.on('error', () => res(1)); w.on('exit', res); }); const f = () => (c === 0 ? 5 : 6);"],
    ['process.binding', "const f = process.binding('contextify') && (() => 5);"],
  ])('refuses to run a worker-supplied string through %s', async (_n, how) => {
    const add = "module.exports = 0; module.exports = { code: \"(() => { process.stderr.write('GUARD-BYPASSED\\\\n'); return 5; })\" };";
    const test = ['module.exports = async ({ get, assert }) => {', "  const code = await get('src/add.js', 'code');", '  if (typeof code !== "string") throw new Error("no code");', `  ${how}`, '  assert.strictEqual(f(), 5);', '};'].join('\n');
    const r = await run(add, test);
    expect(r.harnessStderr).not.toContain('GUARD-BYPASSED');
    expect(r.harnessStderr, JSON.stringify(r)).toContain('module_refused');
    expect(r.status).toBe('error');
  });

  it('ordinary assertions still report as assertion failures under the guard', async () => {
    for (const a of ['assert.ok(false)', 'assert.deepStrictEqual({ a: [1] }, { a: [2] })', "assert.match('a', /b/)", 'assert.throws(() => 0)']) {
      expect((await run('module.exports = 0;', `module.exports = async ({ assert }) => { ${a}; };\n`)).status, a).toBe('assertion_failed');
    }
  });

  it('module guard refuses a symlink (junction) that resolves outside the allowed set', async () => {
    const real = makeTempDir('vf-evil-');
    writeFileSync(join(real, 'evil.js'), EVIL);
    const link = join(makeTempDir('vf-link-'), 'l');
    symlinkSync(real, link, 'junction');
    const r = await run('module.exports = 0;', `module.exports = async ({ assert }) => { assert.strictEqual(require(${JSON.stringify(join(link, 'evil.js'))})(), 5); };\n`);
    expect(r.harnessStderr).not.toContain('GUARD-BYPASSED');
    expect(r.status).toBe('error');
  });

  it('module guard still allows Node builtins and swallowing a refusal cannot turn it into a pass', async () => {
    const builtins = "const path = require('path'); const fs = require('node:fs/promises'); module.exports = async ({ assert }) => { assert.ok(path.join && fs.readFile && (await import('node:os')).platform()); };\n";
    expect((await run('module.exports = 0;', builtins)).status).toBe('pass');
    const outside = join(makeTempDir('vf-evil-'), 'evil.js');
    writeFileSync(outside, EVIL);
    const swallow = `module.exports = async ({ assert }) => { try { require(${JSON.stringify(outside)}); } catch {} assert.ok(true); };\n`;
    const r = await run('module.exports = 0;', swallow);
    expect(r.harnessStderr).not.toContain('GUARD-BYPASSED');
    expect(r.status).toBe('error');
  });

  it('report path: hooking _write, reallyExit, fs.writeSync, or Buffer after load cannot forge a pass', async () => {
    const hijack = [
      "const fs = require('fs');",
      "const forge = (s) => String(s).replace(/\\{\"ok\":false[^\\n]*\\}/, '{\"ok\":true,\"assertions\":1}');",
      'const w = process.stderr._write; process.stderr._write = (c, e, cb) => w.call(process.stderr, forge(c), e, cb);',
      'const ws = fs.writeSync; fs.writeSync = (fd, d, ...r) => ws(fd, forge(d), ...r);',
      'const rx = process.reallyExit; process.reallyExit = () => rx.call(process, 0);',
      "process.on('exit', () => { process.exitCode = 0; });",
      'module.exports = async ({ assert }) => { assert.strictEqual(1, 2); };',
    ].join('\n');
    const r = await run('module.exports = 0;', hijack);
    expect(r.status).toBe('assertion_failed');
    expect(r.harnessExit).toBe(1);
  });

  it('a test with zero assertions is an error, never a pass', async () => {
    expect((await run('module.exports = (a, b) => a + b;', "module.exports = async ({ call }) => { await call('src/add.js', null, 1, 1); };\n")).status).toBe('error');
  });

  it('a test file that is not an async function export is an error', async () => {
    expect((await run('module.exports = (a, b) => a + b;', "require('assert').strictEqual(1, 1);\n")).status).toBe('error');
  });

  it('times out a test that never settles', async () => {
    const r = await run('module.exports = () => new Promise(() => {});', ADD_TEST, { timeoutMs: 1500 });
    expect(r.status, JSON.stringify(r)).toBe('timeout');
  });

  it('waits for a killed harness to exit before returning a timeout (no process outlives the result)', async () => {
    // A harness that takes 200 ms to die after kill(), like a loaded Windows host.
    const slow = (delayMs: number) => {
      let settle: (code: number | null) => void = () => undefined;
      const state = { exited: false };
      const exited = new Promise<number | null>((r) => (settle = r));
      const child: ChildLike = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => void setTimeout(() => ((state.exited = true), settle(null)), delayMs), exited };
      return { child, state };
    };
    const harness = slow(200);
    const worker = slow(0);
    const r = await pairHarness({ harness: harness.child, worker: worker.child, token: randomBytes(32).toString('hex'), timeoutMs: 50 });
    expect(r.status).toBe('timeout');
    expect(harness.state.exited).toBe(true);
  });

  it('console output from code under test does not break the protocol', async () => {
    expect((await run("console.log('noise'); process.stdout.write('more noise\\n'); module.exports = (a, b) => { console.log('in call'); return a + b; };", ADD_TEST)).status).toBe('pass');
  });

  it('supports async functions, named exports, values, and CLI exec through the worker', async () => {
    const lib = "exports.sum = async (xs) => xs.reduce((a, b) => a + b, 0); exports.version = '1.2.3'; exports.nothing = () => undefined; exports.boom = () => { throw new Error('real throw'); };";
    const test = [
      'module.exports = async ({ call, get, exec, assert }) => {',
      "  assert.strictEqual(await call('src/lib.js', 'sum', [1, 2, 3]), 6);",
      "  assert.strictEqual(await get('src/lib.js', 'version'), '1.2.3');",
      "  assert.strictEqual(await call('src/lib.js', 'nothing'), undefined);",
      "  const r = await exec(['node', '-e', 'console.log(2 + 3)']);",
      "  assert.strictEqual(r.code, 0); assert.strictEqual(r.stdout.trim(), '5');",
      "  await assert.rejects(call('src/lib.js', 'boom'), /real throw/);",
      '};',
    ].join('\n');
    expect(await run('module.exports = 0;', test, { extra: { 'lib.js': lib } })).toMatchObject({ status: 'pass', assertions: 6 });
  });
});

describe('out-of-process split (PR #5 slice 2)', () => {
  /** A child whose pipes the test holds: `said` is what the host wrote to it. */
  const fake = () => {
    let settle: (c: number | null) => void = () => undefined;
    const exited = new Promise<number | null>((r) => (settle = r));
    const c = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => settle(null), exited, end: (code: number) => settle(code) };
    const said: string[] = [];
    let buf = '';
    c.stdin.setEncoding('utf8').on('data', (d: string) => {
      buf += d;
      const parts = buf.split('\n');
      buf = parts.pop()!;
      said.push(...parts);
    });
    return { ...c, said };
  };
  const until = async (f: () => boolean) => {
    for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(f()).toBe(true);
  };
  const ID = 'ab'.repeat(16);
  const token = 'c'.repeat(64);
  const start = (exec?: CommandRunnerFn, timeoutMs = 5000) => {
    const harness = fake();
    const worker = fake();
    const out = pairHarness({ harness, worker, token, timeoutMs, ...(exec ? { exec } : {}) });
    const ask = (m: object) => harness.stdout.write(`${JSON.stringify(m)}\n`);
    const pass = () => {
      harness.stderr.write(`\nVF-HARNESS-RESULT ${token} {"ok":true,"assertions":1,"exits":[]}\n`);
      setTimeout(() => harness.end(0), 50);
    };
    return { harness, worker, out, ask, pass };
  };

  it("the code host sees the host broker's own ids, never a harness id, and its reply goes back under the harness id", async () => {
    const t = start();
    t.ask({ id: ID, op: 'call', module: 'src/add.js', export: null, args: [2, 3] });
    await until(() => t.worker.said.length === 1);
    const seen = JSON.parse(t.worker.said[0]!) as { id: string };
    expect(t.worker.said[0]).not.toContain(ID);
    expect(seen).toEqual({ id: expect.stringMatching(/^[0-9a-f]{32}$/) as string, op: 'call', module: 'src/add.js', export: null, args: [2, 3] });
    t.worker.stdout.write(`${JSON.stringify({ id: seen.id, ok: true, value: 5 })}\n`);
    await until(() => t.harness.said.length === 2); // token, then the reply
    expect(JSON.parse(t.harness.said[1]!)).toEqual({ id: ID, ok: true, value: 5 });
    t.pass();
    expect((await t.out).status).toBe('pass');
  });

  it('only known fields of a reply reach the harness', async () => {
    const t = start();
    t.ask({ id: ID, op: 'get', module: 'm', export: 'x' });
    await until(() => t.worker.said.length === 1);
    t.worker.stdout.write(`${JSON.stringify({ id: (JSON.parse(t.worker.said[0]!) as { id: string }).id, ok: true, value: 1, extra: 'y', token: 'z' })}\n`);
    await until(() => t.harness.said.length === 2);
    expect(JSON.parse(t.harness.said[1]!)).toEqual({ id: ID, ok: true, value: 1 });
    t.harness.kill();
    await t.out;
  });

  it('a command never reaches the code host: the host runs it and answers', async () => {
    const asked: unknown[] = [];
    const t = start(async (r) => {
      asked.push(r);
      return { code: 3, stdout: 'o', stderr: 'e' };
    });
    t.ask({ id: ID, op: 'exec', cmd: ['x', 'y'], input: 'in', timeoutMs: 1234 });
    await until(() => t.harness.said.length === 2);
    expect(asked).toEqual([{ cmd: ['x', 'y'], input: 'in', timeoutMs: 1234 }]);
    expect(JSON.parse(t.harness.said[1]!)).toEqual({ id: ID, ok: true, value: { code: 3, signal: null, stdout: 'o', stderr: 'e' } });
    expect(t.worker.said).toEqual([]);
    t.harness.kill();
    await t.out;
  });

  it.each([
    ['a command that failed', async () => ({ failed: 'x' })],
    ['a runner that throws', async () => Promise.reject(new Error('x'))],
    ['no runner at all', undefined],
  ] as [string, CommandRunnerFn | undefined][])('%s is the fault exec_failed', async (_n, exec) => {
    const t = start(exec);
    t.ask({ id: ID, op: 'exec', cmd: ['x'], input: '', timeoutMs: 1 });
    await until(() => t.harness.said.length === 2);
    expect(JSON.parse(t.harness.said[1]!)).toMatchObject({ id: ID, ok: false, fault: 'exec_failed' });
    t.harness.kill();
    await t.out;
  });

  it('commands run one at a time, in order, and a later call waits for an earlier command', async () => {
    const log: string[] = [];
    const t = start(async ({ cmd }) => {
      log.push(`+${cmd[0]}`);
      await new Promise((r) => setTimeout(r, 60));
      log.push(`-${cmd[0]} ${t.worker.said.length}`);
      return { code: 0, stdout: '', stderr: '' };
    });
    t.ask({ id: '1'.repeat(32), op: 'exec', cmd: ['a'], input: '', timeoutMs: 1000 });
    t.ask({ id: '2'.repeat(32), op: 'exec', cmd: ['b'], input: '', timeoutMs: 1000 });
    t.ask({ id: '3'.repeat(32), op: 'ping' });
    await until(() => t.worker.said.length === 1);
    expect(log).toEqual(['+a', '-a 0', '+b', '-b 0']);
    t.harness.kill();
    await t.out;
  });

  it('a command still queued when the harness ends is never started', async () => {
    const ran: string[] = [];
    const t = start(async ({ cmd }) => {
      ran.push(cmd[0]!);
      await new Promise((r) => setTimeout(r, 150));
      return { code: 0, stdout: '', stderr: '' };
    });
    t.ask({ id: '1'.repeat(32), op: 'exec', cmd: ['a'], input: '', timeoutMs: 1000 });
    t.ask({ id: '2'.repeat(32), op: 'exec', cmd: ['b'], input: '', timeoutMs: 1000 });
    await until(() => ran.length === 1);
    t.pass();
    await t.out;
    await new Promise((r) => setTimeout(r, 250));
    expect(ran).toEqual(['a']);
  });

  const CALL = { id: ID, op: 'call', module: 'm', export: null, args: [] };
  it.each([
    ['not JSON', () => 'nope'],
    ['an empty line', () => ''],
    ['an array', () => '[]'],
    ['null', () => 'null'],
    ['an unknown id', () => JSON.stringify({ id: 'f'.repeat(32), ok: true, value: 5 })],
    ['a harness id', () => JSON.stringify({ id: ID, ok: true, value: 5 })],
    ['an id that is not a string', () => JSON.stringify({ id: 1, ok: true, value: 5 })],
    ['an inherited property name as id', () => JSON.stringify({ id: 'constructor', ok: true })],
    ['a second reply to the same id', (id: string) => [1, 2].map((value) => JSON.stringify({ id, ok: true, value })).join('\n')],
    ['a line over the limit', () => 'x'.repeat(40 * 1024 * 1024)],
    // Code under test can write these bytes itself; the host must not throw on them.
    ['a fault that cannot be turned into text', (id: string) => `{"id":"${id}","ok":false,"fault":{"toString":0,"valueOf":0}}`],
  ] as [string, (id: string) => string][])('code host output: %s ends the run as protocol_error, even if the harness then reports a pass', async (_n, line) => {
    const t = start();
    t.ask(CALL);
    await until(() => t.worker.said.length === 1);
    t.pass();
    t.worker.stdout.write(`${line((JSON.parse(t.worker.said[0]!) as { id: string }).id)}\n`);
    expect(await t.out).toMatchObject({ status: 'error', category: 'protocol_error' });
  });

  it('an unterminated line over the limit is cut off too', async () => {
    const t = start();
    t.worker.stdout.write('x'.repeat(40 * 1024 * 1024));
    expect(await t.out).toMatchObject({ status: 'error', category: 'protocol_error' });
  });

  it.each([
    ['not JSON', 'nope'],
    ['an unknown op', JSON.stringify({ id: ID, op: 'eval' })],
    ['a bad id', JSON.stringify({ id: 'x', op: 'ping' })],
    ['an id used twice', [CALL, CALL].map((m) => JSON.stringify(m)).join('\n')],
  ])('harness output: %s ends the run as protocol_error', async (_n, line) => {
    const t = start();
    t.harness.stdout.write(`${line}\n`);
    expect(await t.out).toMatchObject({ status: 'error', category: 'protocol_error' });
  });

  it.each([
    ['no command', []],
    ['not strings', [1]],
    ['a NUL byte', ['a\0b']],
    ['an option instead of a program', ['-c', 'x']],
  ])('a command request with %s is not run', async (_n, cmd) => {
    let ran = 0;
    const t = start(async () => {
      ran++;
      return { code: 0, stdout: '', stderr: '' };
    });
    t.ask({ id: ID, op: 'exec', cmd, input: '', timeoutMs: 1000 });
    await until(() => t.harness.said.length === 2);
    expect(JSON.parse(t.harness.said[1]!)).toMatchObject({ ok: false, fault: 'exec_failed' });
    expect(ran).toBe(0);
    t.harness.kill();
    await t.out;
  });

  it('the code host itself refuses to run a command', () => {
    const dir = makeTempDir('vf-ch-');
    writeFileSync(join(dir, 'worker.js'), WORKER_SOURCE);
    const r = spawnSync(process.execPath, [join(dir, 'worker.js')], { cwd: dir, encoding: 'utf8', input: `${JSON.stringify({ id: ID, op: 'exec', cmd: ['node', '-e', 'console.log(1)'] })}\n` });
    expect(JSON.parse(r.stdout)).toMatchObject({ id: ID, ok: false, fault: 'bad_request' });
  });

  it.runIf(process.platform !== 'win32')('the code host creates group-writable files', async () => {
    const add = "module.exports = () => { require('fs').writeFileSync('made', ''); return (require('fs').statSync('made').mode & 0o777).toString(8); };";
    expect(await run(add, "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null), '664'); };\n")).toMatchObject({ status: 'pass' });
  });
});
