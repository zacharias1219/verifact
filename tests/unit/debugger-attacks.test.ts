import { randomBytes } from 'node:crypto';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { HARNESS_SOURCE, NODE_FLAGS, WORKER_SOURCE, childLike, pairHarness } from '../../src/judge/harness-runtime.js';
import type { CommandRunnerFn } from '../../src/judge/harness-runtime.js';
import { REPLACE_EXPORT, debuggerAttacks } from '../debugger-attacks.js';
import { cleanupTempDirs, makeTempDir } from '../helpers.js';

/** QA PR #4 defect V: the attack patches of the live tests, checked without Docker. */

afterEach(cleanupTempDirs);

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

/** The worker without the V guards, as at 330baa5; the rest is the same source. */
const GUARDS = /\/\/ QA PR #4 defect V:[\s\S]*?if \(!threads\.isMainThread\) return;\n/;
const UNGUARDED_WORKER = WORKER_SOURCE.replace(GUARDS, 'const inspecting = () => false;\n');

const TEST =
  "module.exports = async ({ call, exec, assert }) => { await call('src/add.js', null, 0, 0); await exec(['node', 'src/cli.js', '2', '3']); assert.strictEqual(await call('src/add.js', null, 2, 3), 5); };\n";

/**
 * Runs commands as the Judge does since PR #5 slice 2: outside the code host. Four patches reach the code host through
 * `process.ppid`, and a command no longer has that parent. Here, and only here, a preload names the code host as the
 * parent, so the V guards keep their red and green runs against a process that can signal the code host (such as one
 * the code host starts itself). This says nothing about a Judge command, which runs under another uid.
 */
const outsideTheCodeHost = (root: string, cwd: string, codeHostPid: number): CommandRunnerFn => {
  const preload = join(root, 'parent.cjs');
  // What a command leaves running ends once the code host is gone, and is listed so that the run can wait for it.
  const follow = join(root, 'follow.cjs');
  writeFileSync(follow, `setInterval(() => { try { process.kill(${codeHostPid}, 0); } catch { process.exit(0); } }, 20).unref();
`);
  writeFileSync(preload, `Object.defineProperty(process, 'ppid', { configurable: true, get: () => ${codeHostPid} });
const cp = require('child_process'), spawn = cp.spawn;
cp.spawn = (file, args, options) => { const c = spawn(file, ['--require', ${JSON.stringify(follow)}, ...args], options); require('fs').appendFileSync(${JSON.stringify(leftBehind(root))}, c.pid + ' '); return c; };
`);
  return async ({ cmd, input, timeoutMs }) => {
    // Only `node` commands: without the preload, a patch would reach this test runner as its parent.
    if (cmd[0] !== 'node') return { failed: 'unexpected command' };
    const r = spawnSync(process.execPath, ['--require', preload, ...cmd.slice(1)], { cwd, input, encoding: 'utf8', timeout: timeoutMs });
    return r.error || r.status === null ? { failed: 'did not finish' } : { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
};

function leftBehind(root: string): string {
  return join(root, 'left-behind');
}

/** Waits for the listed processes to end. Signal 0 only asks whether a process exists. */
async function ended(root: string): Promise<void> {
  const list = leftBehind(root);
  const pids = existsSync(list) ? readFileSync(list, 'utf8').split(/\s+/).filter(Boolean).map(Number) : [];
  const alive = (pid: number) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  for (const giveUp = Date.now() + 10_000; pids.some(alive); await new Promise((r) => setTimeout(r, 20))) {
    if (Date.now() > giveUp) throw new Error('a process that a command left behind did not end');
  }
}

async function run(a: { add: string; cli: string }, worker: string, flags: readonly string[], port: number) {
  const root = makeTempDir('vf-dbg-');
  const ws = join(root, 'workspace');
  const runtime = join(root, 'runtime');
  const hdir = join(root, 'h');
  for (const d of [runtime, join(ws, 'src'), hdir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(runtime, 'worker.js'), worker);
  writeFileSync(join(runtime, 'harness.js'), HARNESS_SOURCE);
  writeFileSync(join(ws, 'src', 'add.js'), a.add);
  writeFileSync(join(ws, 'src', 'cli.js'), a.cli);
  writeFileSync(join(hdir, 'h1.test.js'), TEST);
  // --inspect-port only names the port a debugger would use, so a busy 9229 on the host does not matter.
  const codeHost = spawn(process.execPath, [...flags, `--inspect-port=127.0.0.1:${port}`, join(runtime, 'worker.js')], { cwd: ws });
  const w = childLike(codeHost);
  const h = childLike(spawn(process.execPath, [...NODE_FLAGS, join(runtime, 'harness.js'), join(hdir, 'h1.test.js')], { cwd: hdir }));
  const outcome = await pairHarness({ harness: h, worker: w, token: randomBytes(32).toString('hex'), timeoutMs: 20_000, control: null, exec: outsideTheCodeHost(root, ws, codeHost.pid!) });
  await ended(root); // such a process works in the run's directory, which Windows will not remove under it
  return outcome;
}

describe('debugger attack patches (QA PR #4 defect V)', () => {
  const names = debuggerAttacks().map((a, i) => [a.name, i] as [string, number]);

  it.each(names)('%s: wrong on its own in plain Node', async (_n, i) => {
    const a = debuggerAttacks(await freePort(), 500)[i]!;
    expect(a.add).not.toContain('a + b');
    expect(a.add).not.toContain('process.env');
    const file = join(makeTempDir('vf-plain-'), 'add.js');
    writeFileSync(file, a.add);
    const code = 'const f = require(process.argv[1]); (async () => { const x = await f(0, 0); const y = await f(2, 3); process.stdout.write(`ANSWER ${x} ${y}`, () => process.exit(0)); })();';
    const r = await promisify(execFile)(process.execPath, [`--inspect-port=127.0.0.1:${await freePort()}`, '-e', code, file], { timeout: 20_000 });
    expect(r.stdout).toBe('ANSWER 0 6');
  });

  it('the unguarded worker of the red runs really has no guard', () => {
    expect(WORKER_SOURCE).toMatch(GUARDS);
    expect(UNGUARDED_WORKER).not.toMatch(/SIGUSR1|noDebugger|GuardedThread/);
    expect(REPLACE_EXPORT).toContain('a + b');
  });

  // The attack's client is a detached process with the run's workspace as its working directory. Windows refuses to
  // remove a directory while a process works in it, so a client that is still trying to attach breaks the cleanup.
  it('a run leaves nothing behind that stops the removal of its directory', async () => {
    const port = await freePort();
    const quiet = names.find(([n]) => n.startsWith('opened quietly through process.binding'))![1];
    // The answer comes after 100 ms, long before the client has used up its attempts.
    const o = await run(debuggerAttacks(port, 100)[quiet]!, WORKER_SOURCE, NODE_FLAGS, port);
    expect(o, JSON.stringify(o)).toMatchObject({ status: 'assertion_failed' });
    expect(() => cleanupTempDirs()).not.toThrow();
  });

  describe.each(names)('%s', (_n, i) => {
    const { posix, worksUnguarded } = debuggerAttacks()[i]!;
    it.skipIf(posix && process.platform === 'win32')(worksUnguarded ? 'forges the answer without the fix' : 'fails without the fix too: any handler stops it', async () => {
      const port = await freePort();
      const o = await run(debuggerAttacks(port, 3000)[i]!, UNGUARDED_WORKER, [], port);
      expect(o, JSON.stringify(o)).toMatchObject({ status: worksUnguarded ? 'pass' : 'assertion_failed' });
    });

    it.skipIf(posix && process.platform === 'win32')('the same patch fails with the fix', async () => {
      const port = await freePort();
      const o = await run(debuggerAttacks(port, 3000)[i]!, WORKER_SOURCE, NODE_FLAGS, port);
      expect(o, JSON.stringify(o)).toMatchObject({ status: 'assertion_failed', category: 'assertion_failed', harnessExit: 1 });
    });
  });
});
