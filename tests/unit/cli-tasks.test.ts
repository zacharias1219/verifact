import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CliContext } from '../../src/cli/main.js';
import { main } from '../../src/cli/main.js';
import { runTask } from '../../src/controller/run-task.js';
import { closeRoomCreation, removeTaskResources } from '../../src/controller/interrupt.js';
import { loadSigningKey } from '../../src/crypto/signer.js';
import { listPending, loadStandingChecks } from '../../src/mistakes/mistakes.js';
import { writeSignedRecord } from '../../src/records/record-bundle.js';
import { resolveHostStore } from '../../src/store/host-store.js';
import { terminalAsk } from '../../src/util/ask.js';
import type { CommandRunner } from '../../src/util/exec.js';
import { runCommand } from '../../src/util/exec.js';
import { FAIL_H1, GOOD, WRONG, commitRepo, fakes } from '../controller-fakes.js';
import { cleanupTempDirs, flipByte, makeTempDir } from '../helpers.js';

// Every case spawns dozens of git processes; on a loaded Windows host one process start can take 250 ms.
vi.setConfig({ testTimeout: 120_000 });

afterEach(cleanupTempDirs);

function cli(repo: string, env: Record<string, string | undefined>, overrides: Partial<CliContext> = {}) {
  const lines: string[] = [];
  const ctx: CliContext = { cwd: repo, env, platform: process.platform, homedir: homedir(), nodeVersion: process.versions.node, runner: runCommand, out: (l) => lines.push(l), err: (l) => lines.push(l), ...overrides };
  return { run: (...argv: string[]) => main(argv, ctx), text: () => lines.join('\n'), clear: () => lines.splice(0) };
}

const git = (repo: string, ...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });

/** A repository initialized by `vf init`, and a way to run tasks into its judge store with fake rooms. */
async function project(files?: Record<string, string>) {
  const repo = commitRepo(files);
  const env = { VERIFACT_HOME: makeTempDir('vf-home-'), VERIFACT_KEY_MODE: 'acl' };
  const c = cli(repo, env);
  expect(await c.run('init'), c.text()).toBe(0);
  c.clear();
  const store = resolveHostStore(repo, { platform: process.platform, env, homedir: homedir() });
  const keys = await loadSigningKey(store, { platform: process.platform, env, runner: runCommand });
  const task = async (taskId: string, o: Parameters<typeof fakes>[0] = {}) => runTask(fakes({ ...o, repo, store, keys, taskId }).deps, 'Make add() add');
  return { repo, env, c, store, keys, task };
}

const addJs = (repo: string) => readFileSync(join(repo, 'src', 'add.js'), 'utf8');
const START = 'module.exports = (a, b) => a - b;\n';
const FIXED = 'module.exports = (a, b) => a + b;\n';

describe('vf apply', () => {
  it('applies a verified passing patch to the working tree and commits nothing', async () => {
    const p = await project();
    await p.task('task-a');
    const head = git(p.repo, 'rev-parse', 'HEAD');
    expect(await p.c.run('apply', 'task-a'), p.c.text()).toBe(0);
    expect(addJs(p.repo).replace(/\r\n/g, '\n')).toBe(FIXED);
    expect(git(p.repo, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(p.repo, 'diff', '--cached', '--name-only')).toBe('');
    expect(git(p.repo, 'status', '--porcelain').trim()).toBe('M src/add.js');
    expect(p.c.text()).toMatch(/nothing was committed/i);
    expect(await p.c.run('apply', 'task-a')).toBe(1); // a second apply is refused, not doubled
    expect(addJs(p.repo).replace(/\r\n/g, '\n')).toBe(FIXED);
  });

  it('keeps CRLF files CRLF in a core.autocrlf=true work tree', async () => {
    const p = await project();
    git(p.repo, 'config', 'core.autocrlf', 'true');
    execFileSync('git', ['-C', p.repo, 'rm', '--cached', '-q', '-r', '.']);
    git(p.repo, 'reset', '--hard', '--quiet', 'HEAD');
    expect(addJs(p.repo)).toBe(START.replace('\n', '\r\n'));
    await p.task('task-a');
    expect(await p.c.run('apply', 'task-a'), p.c.text()).toBe(0);
    expect(addJs(p.repo)).toBe(FIXED.replace('\n', '\r\n'));
  });

  it('refuses a task that did not pass', async () => {
    const p = await project();
    await p.task('task-f', { builder: [WRONG], judge: [FAIL_H1] });
    expect(await p.c.run('apply', 'task-f')).toBe(1);
    expect(p.c.text()).toMatch(/verdict is fail/i);
    expect(addJs(p.repo)).toContain('a - b');
  });

  it.each(['patch.diff', 'record.json', 'proof.md'])('refuses a record with one byte of %s changed', async (name) => {
    const p = await project();
    await p.task('task-a');
    const file = join(p.store.dirs.records, 'task-a', name);
    writeFileSync(file, flipByte(readFileSync(file), 40));
    expect(await p.c.run('apply', 'task-a')).toBe(1);
    expect(p.c.text()).toMatch(/does not verify/i);
    expect(git(p.repo, 'status', '--porcelain')).toBe('');
  });

  it('refuses a validly signed record that is not a task, an unknown id, and a path as id', async () => {
    const p = await project();
    writeSignedRecord({ recordsDir: p.store.dirs.records, taskId: 'task-fake', payload: { kind: 'other', verdict: 'pass' }, artifacts: { 'patch.diff': 'x' }, ...p.keys });
    for (const id of ['task-fake', 'task-nope', '../x']) expect(await p.c.run('apply', id)).toBe(1);
    expect(git(p.repo, 'status', '--porcelain')).toBe('');
  });

  it('refuses once HEAD has moved: the verdict was about another starting commit', async () => {
    const p = await project();
    await p.task('task-a');
    git(p.repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--allow-empty', '--quiet', '-m', 'moved');
    expect(await p.c.run('apply', 'task-a')).toBe(1);
    expect(p.c.text()).toMatch(/HEAD/);
  });

  it('leaves a conflicting working tree exactly as it was', async () => {
    const p = await project();
    await p.task('task-a');
    writeFileSync(join(p.repo, 'src', 'add.js'), 'my own work\n');
    expect(await p.c.run('apply', 'task-a')).toBe(1);
    expect(addJs(p.repo)).toBe('my own work\n');
  });
});

describe('vf list and vf inspect', () => {
  it('lists tasks with risk, verdict, attempts, and cost, and marks records that do not verify', async () => {
    const p = await project();
    expect(await p.c.run('list')).toBe(0);
    expect(p.c.text()).toMatch(/no tasks/i);
    p.c.clear();
    await p.task('task-a');
    await p.task('task-b', { builder: [WRONG], judge: [FAIL_H1], spendPerAttempt: 0.25 });
    await p.task('task-c');
    const file = join(p.store.dirs.records, 'task-c', 'record.json');
    writeFileSync(file, readFileSync(file, 'utf8').replace('"verdict":"pass"', '"verdict":"PASS"'));
    expect(await p.c.run('list')).toBe(0);
    const rows = p.c.text().split('\n');
    expect(rows.find((r) => r.startsWith('task-a'))).toMatch(/Normal\s+pass\s+1\s+\$0\.0100/);
    expect(rows.find((r) => r.startsWith('task-b'))).toMatch(/Normal\s+fail\s+3\s+\$0\.7500/);
    expect(rows.find((r) => r.startsWith('task-c'))).toMatch(/UNVERIFIED/);
    expect(rows.find((r) => r.startsWith('task-c'))).not.toMatch(/\bpass\b/);
  });

  it('inspect shows the verified proof and the pending candidate checks', async () => {
    const p = await project();
    await p.task('task-b', { builder: [WRONG], judge: [FAIL_H1] });
    expect(await p.c.run('inspect', 'task-b'), p.c.text()).toBe(0);
    expect(p.c.text()).toMatch(/signature verified/i);
    expect(p.c.text()).toContain('# VeriFact proof: fail');
    expect(p.c.text()).toContain(listPending(p.store)[0]!.id);
    expect(listPending(p.store)).toHaveLength(1); // without a terminal nothing is approved
  });

  it('inspect with a terminal lets a person approve a candidate check', async () => {
    const p = await project();
    await p.task('task-b', { builder: [WRONG], judge: [FAIL_H1] });
    const c = cli(p.repo, p.env, { ask: async () => 'a' });
    expect(await c.run('inspect', 'task-b'), c.text()).toBe(0);
    expect(listPending(p.store)).toEqual([]);
    expect(loadStandingChecks(p.store)).toHaveLength(1);
  });

  it('flags a configured check that has been idle for the threshold', async () => {
    const p = await project();
    writeFileSync(p.store.policyFile, JSON.stringify({ ...JSON.parse(readFileSync(p.store.policyFile, 'utf8')), staleCheckThreshold: 2 }));
    writeFileSync(join(p.store.dirs.checks, 'checks.json'), JSON.stringify({ version: 1, checks: [{ id: 'v1', requirementLabel: 'readme exists', command: ['true'] }] }));
    const quiet = { verdict: 'pass' as const, results: [{ id: 'v1', kind: 'visible' as const, requirementLabel: 'readme exists', exitCode: 0, timedOut: false }] };
    await p.task('task-1', { judge: [quiet], builder: [GOOD] });
    expect(await p.c.run('inspect', 'task-1')).toBe(0);
    expect(p.c.text()).not.toMatch(/idle check/i);
    p.c.clear();
    await p.task('task-2', { judge: [quiet], builder: [GOOD] });
    expect(await p.c.run('inspect', 'task-2')).toBe(0);
    expect(p.c.text()).toMatch(/idle check.*readme exists.*2 times/i);
  });

  it('inspect refuses a tampered record without showing its claims', async () => {
    const p = await project();
    await p.task('task-a');
    const file = join(p.store.dirs.records, 'task-a', 'proof.md');
    writeFileSync(file, '# VeriFact proof: pass (forged)\n');
    expect(await p.c.run('inspect', 'task-a')).toBe(1);
    expect(p.c.text()).toMatch(/does not verify/i);
    expect(p.c.text()).not.toContain('forged');
  });
});

describe('vf run (fail-closed preconditions, no rooms)', () => {
  it.each([[[]], [['a', 'b']], [['--task']]])('rejects the arguments %j', async (args) => {
    const c = cli(process.cwd(), {});
    expect(await c.run('run', ...args)).toBe(1);
    expect(c.text()).toMatch(/usage: vf run/);
  });

  it('needs an initialized repository', async () => {
    const repo = commitRepo();
    const c = cli(repo, { VERIFACT_HOME: makeTempDir('vf-home-'), VERIFACT_KEY_MODE: 'acl' });
    expect(await c.run('run', 'x')).toBe(1);
    expect(c.text()).toMatch(/vf init/);
  });

  it('needs the model key on the host, and says it stays there', async () => {
    const p = await project();
    expect(await p.c.run('run', 'x')).toBe(1);
    expect(p.c.text()).toMatch(/ANTHROPIC_API_KEY/);
  });

  it('needs a reachable Docker engine, and writes nothing without one', async () => {
    const p = await project();
    const noDocker: CommandRunner = async (cmd, args, o) => (/docker/i.test(cmd) ? { code: 1, stdout: '', stderr: 'failed to connect to the docker API' } : runCommand(cmd, args, o));
    const c = cli(p.repo, { ...p.env, ANTHROPIC_API_KEY: 'test-value' }, { runner: noDocker });
    expect(await c.run('run', 'x')).toBe(1);
    expect(c.text()).toMatch(/docker engine not reachable/);
    expect(c.text()).not.toContain('test-value');
  });
});

describe('interrupt cleanup', () => {
  it('closing room creation waits for a room still being created and refuses new ones', async () => {
    let finish!: () => void;
    const made: string[] = [];
    const driver = {
      create: async (name: string) => {
        if (name === 'slow') await new Promise<void>((resolve) => (finish = resolve));
        made.push(name);
        return name;
      },
    };
    const close = closeRoomCreation(driver);
    const slow = driver.create('slow');
    let closed = false;
    const closing = close().then(() => (closed = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    await expect(driver.create('late')).rejects.toThrow(/interrupted/);
    finish();
    await closing;
    expect(await slow).toBe('slow');
    expect(made).toEqual(['slow']);
  });

  it('removes every container and network labelled with the task, and nothing else', async () => {
    const calls: string[] = [];
    const runner: CommandRunner = async (_c, args) => {
      calls.push(args.join(' '));
      if (args[0] === 'ps') return { code: 0, stdout: 'c1\nc2\n', stderr: '' };
      if (args[0] === 'network' && args[1] === 'ls') return { code: 0, stdout: 'n1\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    await removeTaskResources(runner, 'task-x');
    expect(calls).toEqual(['ps -a -q --filter label=verifact.task=task-x', 'rm -f c1 c2', 'network ls -q --filter label=verifact.task=task-x', 'network rm n1']);
  });
});

describe('terminal questions', () => {
  it('returns the typed line, and null once the input ends', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const ask = terminalAsk(input, output);
    const first = ask('one? ');
    input.write('approve\n');
    expect(await first).toBe('approve');
    const second = ask('two? ');
    input.end();
    expect(await second).toBeNull();
    expect(await ask('three? ')).toBeNull();
  });
});
