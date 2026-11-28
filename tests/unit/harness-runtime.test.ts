import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { HARNESS_SOURCE, WORKER_SOURCE, childLike, pairHarness } from '../../src/judge/harness-runtime.js';
import type { ChildLike } from '../../src/judge/harness-runtime.js';
import { cleanupTempDirs, makeTempDir } from '../helpers.js';

/**
 * QA PR #4 defects I and J, host level: the harness (test source + pass authority) and the worker (code
 * under test) are separate processes joined only by host-brokered pipes. A pass needs the harness's own
 * token-bound report; the worker never sees the test file, its path, or the token.
 */

afterEach(cleanupTempDirs);

function run(add: string, test: string, opts: { timeoutMs?: number; extra?: Record<string, string> } = {}) {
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
  const worker = childLike(spawn(process.execPath, [join(runtime, 'worker.js')], { cwd: ws }));
  const harness = childLike(spawn(process.execPath, [join(runtime, 'harness.js'), testFile], { cwd: hdir }));
  return pairHarness({ harness, worker, token: randomBytes(32).toString('hex'), timeoutMs: opts.timeoutMs ?? 20_000 });
}

const ADD_TEST = "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 2, 3), 5); };\n";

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
    const lib = "exports.sum = async (xs) => xs.reduce((a, b) => a + b, 0); exports.version = '1.2.3'; exports.nothing = () => undefined;";
    const test = [
      'module.exports = async ({ call, get, exec, assert }) => {',
      "  assert.strictEqual(await call('src/lib.js', 'sum', [1, 2, 3]), 6);",
      "  assert.strictEqual(await get('src/lib.js', 'version'), '1.2.3');",
      "  assert.strictEqual(await call('src/lib.js', 'nothing'), undefined);",
      "  const r = await exec(['node', '-e', 'console.log(2 + 3)']);",
      "  assert.strictEqual(r.code, 0); assert.strictEqual(r.stdout.trim(), '5');",
      "  await assert.rejects(call('src/lib.js', 'missing'));",
      '};',
    ].join('\n');
    expect(await run('module.exports = 0;', test, { extra: { 'lib.js': lib } })).toMatchObject({ status: 'pass', assertions: 6 });
  });
});
