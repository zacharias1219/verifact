import { randomBytes } from 'node:crypto';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { HARNESS_SOURCE, NODE_FLAGS, WORKER_SOURCE, childLike, pairHarness } from '../../src/judge/harness-runtime.js';
import type { ChildLike, CommandRunnerFn } from '../../src/judge/harness-runtime.js';
import { REPLACE_EXPORT, debuggerAttacks } from '../debugger-attacks.js';
import { cleanupTempDirs, makeTempDir } from '../helpers.js';

/** QA PR #4 defect V: the attack patches of the live tests, checked without Docker. */

/** The directories of the runs. Not `makeTempDir`: `cleanupTempDirs` forgets a directory before it removes it. */
const runDirs: string[] = [];

function makeRunDir(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'vf-dbg-')));
  runDirs.push(dir);
  return dir;
}

/** How Windows refuses to remove a directory that a process works in: `EBUSY` on Node 22, `EPERM` on Node 24 and 25. */
const REFUSED = ['EBUSY', 'EPERM'];

/**
 * Removes the run directories. Windows can refuse for a while to remove a directory that a process worked in, also
 * once that process counts as ended: in loaded runs QA saw refusals over after 1 to 88 ms, and one that lasted past
 * half a second; which process held the directory is unconfirmed. Tried again for five seconds at most. That also
 * outlasts a process that is merely slow to end, so a run waits for its processes itself (see `run`). `rmSync`'s own
 * `maxRetries` did not retry this on Node 25.9.0.
 */
async function removeRunDirs(): Promise<void> {
  const giveUp = Date.now() + 5000;
  for (let dir = runDirs.at(-1); dir !== undefined; dir = runDirs.at(-1)) {
    try {
      rmSync(dir, { recursive: true, force: true });
      runDirs.pop();
    } catch (e) {
      if (!REFUSED.includes((e as NodeJS.ErrnoException).code ?? '') || Date.now() + 10 >= giveUp) throw e;
      await delay(10);
    }
  }
}

afterEach(async () => {
  await removeRunDirs();
  cleanupTempDirs();
});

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
const outsideTheCodeHost = (root: string, cwd: string, codeHostPid: number, lingerMs: number): CommandRunnerFn => {
  const preload = join(root, 'parent.cjs');
  // What a command leaves running ends once the code host is gone, and is listed so that the run can wait for it.
  const follow = join(root, 'follow.cjs');
  writeFileSync(follow, `const watch = setInterval(() => { try { process.kill(${codeHostPid}, 0); } catch { clearInterval(watch); setTimeout(() => process.exit(0), ${lingerMs}); } }, 20);
watch.unref();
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

/** The processes that the commands of a run left behind. */
function listed(root: string): number[] {
  const list = leftBehind(root);
  return existsSync(list) ? readFileSync(list, 'utf8').split(/\s+/).filter(Boolean).map(Number) : [];
}

/** Those still running. Signal 0 only asks whether a process exists. */
function running(root: string): number[] {
  return listed(root).filter((pid) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  });
}

async function ended(root: string): Promise<void> {
  for (const giveUp = Date.now() + 10_000; running(root).length > 0; await delay(20)) {
    if (Date.now() > giveUp) throw new Error('a process that a command left behind did not end');
  }
}

/** `lingerMs`: how long a process that a command leaves behind takes to end after the code host has gone. */
async function run(a: { add: string; cli: string }, worker: string, flags: readonly string[], port: number, lingerMs = 0, asCodeHost: (c: ChildLike) => ChildLike = (c) => c) {
  const root = makeRunDir();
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
  const w = asCodeHost(childLike(codeHost));
  const h = childLike(spawn(process.execPath, [...NODE_FLAGS, join(runtime, 'harness.js'), join(hdir, 'h1.test.js')], { cwd: hdir }));
  const outcome = await pairHarness({ harness: h, worker: w, token: randomBytes(32).toString('hex'), timeoutMs: 20_000, control: null, exec: outsideTheCodeHost(root, ws, codeHost.pid!, lingerMs) });
  // All of them work in the run's directory, which Windows will not remove under them. The broker's own wait for the
  // two it started is bounded; this one is not, and the test timeout covers a process that never closes.
  await Promise.all([w.exited, h.exited]);
  await ended(root);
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

  /** A process that works in a new run directory until it is released. Always release it: it blocks later removals. */
  const holdARunDirectory = async () => {
    const holder = spawn(process.execPath, ['-e', "process.stdout.write('up'); setTimeout(() => {}, 30000)"], { cwd: makeRunDir() });
    const exited = once(holder, 'exit');
    await once(holder.stdout, 'data');
    return async () => {
      holder.kill();
      await exited;
    };
  };

  it('a removal that is refused for longer than half a second is still tried again', async () => {
    const release = await holdARunDirectory();
    const soon = setTimeout(() => void release(), 1000);
    try {
      await expect(removeRunDirs()).resolves.toBeUndefined();
      expect(runDirs).toEqual([]);
    } finally {
      clearTimeout(soon);
      await release();
    }
  });

  // Windows only: elsewhere a directory can be removed while a process works in it.
  it.runIf(process.platform === 'win32')('a removal that stays refused fails after about five seconds, and the directory is kept for later', { timeout: 20_000 }, async () => {
    const release = await holdARunDirectory();
    try {
      const started = Date.now();
      const refusal: unknown = await removeRunDirs().catch((e: unknown) => e);
      expect(REFUSED).toContain((refusal as NodeJS.ErrnoException | undefined)?.code);
      const took = Date.now() - started;
      expect(took).toBeGreaterThanOrEqual(4900);
      expect(took).toBeLessThan(10_000);
      expect(runDirs).toHaveLength(1);
    } finally {
      await release();
    }
  });

  // The attack's client is a detached process with the run's workspace as its working directory. Windows refuses to
  // remove a directory while a process works in it, so a client that is still trying to attach breaks the cleanup.
  it('a run leaves nothing behind that stops the removal of its directory', async () => {
    const port = await freePort();
    const quiet = names.find(([n]) => n.startsWith('opened quietly through process.binding'))![1];
    // The answer comes after 100 ms, long before the client has used up its attempts. Here the client also takes a
    // second to end after the code host. The removal alone would outlast that, so the processes still running when the
    // run returns are checked too: without the wait for them this fails.
    const o = await run(debuggerAttacks(port, 100)[quiet]!, WORKER_SOURCE, NODE_FLAGS, port, 1000);
    expect(o, JSON.stringify(o)).toMatchObject({ status: 'assertion_failed' });
    const root = runDirs.at(-1)!;
    expect(listed(root).length, 'control: the command left a process behind').toBeGreaterThan(0);
    const stillRunning = running(root);
    await expect(removeRunDirs()).resolves.toBeUndefined();
    expect(stillRunning).toEqual([]); // also where the removal under a running process is allowed
  });

  // The broker waits two seconds at most for the processes it killed. The code host works in the run's directory.
  it('a run returns only after the code host has closed, also when that takes longer than the broker waits', async () => {
    let closed = false;
    const late = (c: ChildLike): ChildLike => ({
      ...c,
      exited: c.exited.then(async (code) => {
        await delay(2500);
        closed = true;
        return code;
      }),
    });
    const port = await freePort();
    const quiet = names.find(([n]) => n.startsWith('opened quietly through process.binding'))![1];
    const o = await run(debuggerAttacks(port, 100)[quiet]!, WORKER_SOURCE, NODE_FLAGS, port, 0, late);
    expect(o, JSON.stringify(o)).toMatchObject({ status: 'assertion_failed' });
    expect(closed).toBe(true);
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
