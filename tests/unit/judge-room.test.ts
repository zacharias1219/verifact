import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { commitApprovedHiddenTests, loadApprovedSuite } from '../../src/examiner/examiner-room.js';
import type { ApprovedSuite, HiddenTestDraft } from '../../src/examiner/examiner-room.js';
import { childLike } from '../../src/judge/harness-runtime.js';
import { COMMAND_USER, HARNESS_USER, JUDGE_GUARD_SOURCE, JUDGE_PATHS, RUNNER_USER, commandOutcome, runJudge } from '../../src/judge/judge-room.js';
import type { JudgeDriver, VisibleCheck } from '../../src/judge/judge-room.js';
import type { RoomCreateOptions, RoomExecResult, RoomHandle, RoomRunOptions } from '../../src/rooms/types.js';
import { initHostStore, resolveHostStore } from '../../src/store/host-store.js';
import { runCommand } from '../../src/util/exec.js';
import { packTar, parseTar, unpackTar } from '../../src/util/tar.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);

// ------------------------------------------------------------------ guard script
describe('judge_guard script', () => {
  function guardBase(hiddenIds: string[], visible = ['v1']) {
    const base = join(makeTempDir('vf-guard-'), 'verifact-judge');
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, 'judge_guard.js'), JUDGE_GUARD_SOURCE);
    writeFileSync(join(base, 'nonce'), 'n'.repeat(64));
    writeFileSync(
      join(base, 'manifest.json'),
      JSON.stringify({ visible: visible.map((id) => ({ id, requirementLabel: `label ${id}` })), hidden: hiddenIds.map((id, i) => ({ id, requirementLabel: `hidden ${i + 1}` })) }),
    );
    const g = (...args: string[]) => spawnSync(process.execPath, [join(base, 'judge_guard.js'), ...args], { encoding: 'utf8', env: { ...process.env, VF_JUDGE_BASE: base } });
    return { base, g };
  }

  it('records results and finalizes a nonce-bearing verdict in manifest order', () => {
    const { base, g } = guardBase(['h1', 'h2']);
    expect(g('record', 'h1', '1', '0').status).toBe(0);
    expect(g('record', 'v1', '0', '0').status).toBe(0);
    expect(g('record', 'h2', 'null', '1').status).toBe(0);
    expect(g('finalize').status).toBe(0);
    expect(JSON.parse(readFileSync(join(base, 'verdict.json'), 'utf8'))).toEqual({
      schema: 'verifact.judge-verdict/v1',
      nonce: 'n'.repeat(64),
      expectedVisibleCount: 1,
      executedVisibleCount: 1,
      expectedHiddenCount: 2,
      executedHiddenCount: 2,
      results: [
        { id: 'v1', kind: 'visible', requirementLabel: 'label v1', exitCode: 0, timedOut: false },
        { id: 'h1', kind: 'hidden', requirementLabel: 'hidden 1', exitCode: 1, timedOut: false },
        { id: 'h2', kind: 'hidden', requirementLabel: 'hidden 2', exitCode: null, timedOut: true },
      ],
    });
    if (process.platform !== 'win32') expect(statSync(join(base, 'verdict.json')).mode & 0o777).toBe(0o600);
  });

  it.each([[['record', 'nope', '0', '0']], [['record', 'v1', 'abc', '0']], [['record', 'v1', '0', '2']], [['stage', 'h1']], [['bogus']]])('refuses %j', (args) => {
    const { g } = guardBase(['h1']);
    expect(g(...args).status).not.toBe(0);
  });

  it('refuses to record the same check twice and finalizes honest counts when checks were skipped', () => {
    const { base, g } = guardBase(['h1']);
    expect(g('record', 'v1', '0', '0').status).toBe(0);
    expect(g('record', 'v1', '0', '0').status).not.toBe(0);
    g('finalize');
    expect(JSON.parse(readFileSync(join(base, 'verdict.json'), 'utf8'))).toMatchObject({ executedVisibleCount: 1, executedHiddenCount: 0, expectedHiddenCount: 1 });
  });
});

// ------------------------------------------------------------------ orchestration
const ADD = "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 1, 2), 3); };\n";
const hidden = (id: string, content = ADD): HiddenTestDraft => ({ id, requirementLabel: `adds ${id}`, filename: `${id}.test.js`, content });

function fixture(opts: { hiddenIds?: string[]; checks?: boolean } = {}) {
  const repo = makeGitRepo();
  const store = resolveHostStore(repo, { platform: process.platform, env: { VERIFACT_HOME: makeTempDir('vf-home-') }, homedir: makeTempDir() });
  initHostStore(store, repo, process.platform);
  const snap = makeTempDir('vf-snap-');
  mkdirSync(join(snap, 'src'));
  writeFileSync(join(snap, 'src', 'add.js'), 'module.exports = (a, b) => a - b;\n');
  const ids = opts.hiddenIds ?? ['h1', 'h2'];
  const r = commitApprovedHiddenTests({ store, taskId: 't-1', drafts: ids.map((i) => hidden(i)), decision: { action: 'approve' } });
  if (r.status !== 'committed') throw new Error('fixture');
  const suite = loadApprovedSuite(store, 't-1');
  const checksDir = store.dirs.checks;
  if (opts.checks !== false) writeFileSync(join(checksDir, 'check.js'), 'process.exit(0)\n');
  const visible: VisibleCheck[] = opts.checks === false ? [] : [{ id: 'v1', requirementLabel: 'module exists', command: ['node', `${JUDGE_PATHS.checks}/check.js`] }];
  return { store, snap, suite, checksDir, visible };
}

const patch = (body: string) => ['diff --git a/src/add.js b/src/add.js', '--- a/src/add.js', '+++ b/src/add.js', '@@ -1 +1 @@', '-module.exports = (a, b) => a - b;', `+${body}`, ''].join('\n');
const FIX = patch('module.exports = (a, b) => a + b;');

interface Call {
  op: string;
  user?: string;
  cmd?: string[];
  opts?: RoomRunOptions;
}
const COMMAND = '10003:10001';

/**
 * Fake judge driver: unpacks streamed tars under a host root, runs the real guard for root steps, and
 * runs the real harness and worker for hidden tests (spawnExec) against the mapped workspace.
 */
function fakeJudge(visibleExit: (cmd: string[]) => { code: number | null; timedOut?: boolean; stdout?: string } = () => ({ code: 0 }), opts: { failRecord?: boolean; command?: (cmd: string[], marker: string) => Promise<RoomExecResult> } = {}) {
  const root = makeTempDir('vf-fakejudge-');
  const calls: Call[] = [];
  const tars: Buffer[] = [];
  let n = 0;
  const map = (p: string) => join(root, ...p.split('/').filter(Boolean));
  const driver: JudgeDriver = {
    kind: 'container',
    async create(o: RoomCreateOptions) {
      calls.push({ op: 'create' });
      expect(o.role).toBe('judge');
      expect(o.egress).toBeUndefined();
      return { id: 'judge-1', role: 'judge', kind: 'container', destroyed: false } as RoomHandle;
    },
    async copyInTar(_h, tar: Buffer, dest: string) {
      calls.push({ op: 'copyInTar' });
      tars.push(tar);
      const tmp = join(makeTempDir(), `u${++n}`);
      unpackTar(tar, tmp);
      cpSync(tmp, map(dest), { recursive: true });
    },
    async copyIn(_h, host, dest) {
      calls.push({ op: 'copyIn' });
      mkdirSync(dirname(map(dest)), { recursive: true });
      cpSync(host, map(dest), { recursive: true });
    },
    async run(_h, cmd: string[], o: RoomRunOptions) {
      calls.push({ op: 'run', cmd, opts: o, ...(o.user ? { user: o.user } : {}) });
      if (o.user === '0:0') {
        if (opts.failRecord && cmd[2] === 'record') return { exitCode: 1, stdout: '', stderr: 'boom', timedOut: false };
        const r = spawnSync(process.execPath, [map(cmd[1]!), ...cmd.slice(2)], { encoding: 'utf8', env: { ...process.env, VF_JUDGE_BASE: map(JUDGE_PATHS.judge) } });
        return { exitCode: r.status, stdout: r.stdout, stderr: r.stderr, timedOut: false };
      }
      if (cmd.join(' ').includes('find /workspace')) for (const d of ['workspace', 'tmp']) if (existsSync(map(d))) for (const n of readdirSync(map(d))) rmSync(join(map(d), n), { recursive: true, force: true });
      if (cmd.join(' ').includes('kill -9 -1')) return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      if (o.user === COMMAND) {
        const [marker, ...argv] = cmd.slice(4); // sh -c <script> vf <marker> <command...>
        if (opts.command) return opts.command(argv, marker!);
        const r = spawnSync(argv[0] === 'node' ? process.execPath : argv[0]!, argv.slice(1), { cwd: map('/workspace'), encoding: 'utf8', input: o.input ?? '', timeout: o.timeoutMs });
        return { exitCode: r.status, stdout: r.stdout, stderr: `${marker}\n${r.stderr}`, timedOut: false };
      }
      const e = visibleExit(cmd);
      return { exitCode: e.code, stdout: e.stdout ?? '', stderr: '', timedOut: e.timedOut ?? false };
    },
    spawnExec(_h, cmd, o) {
      calls.push({ op: 'spawn', cmd, user: o.user });
      const args = cmd.slice(1).map((a) => (a.startsWith('/') ? map(a) : a));
      return childLike(spawn(process.execPath, args, { cwd: o.workdir ? map(o.workdir) : root }));
    },
    async copyOut(_h, src, dest) {
      calls.push({ op: 'copyOut' });
      cpSync(map(src), dest);
    },
    async destroy(h) {
      calls.push({ op: 'destroy' });
      h.destroyed = true;
    },
  };
  return { driver, calls, tars, root };
}

const judge = (fx: ReturnType<typeof fixture>, f: ReturnType<typeof fakeJudge>, p: string | null, extra: Partial<Parameters<typeof runJudge>[0]> = {}) =>
  runJudge({ driver: f.driver, runner: runCommand, snapshotDir: fx.snap, patch: p, checksDir: fx.checksDir, visibleChecks: fx.visible, suite: fx.suite, testTimeoutMs: 20_000, ...extra });

describe('runJudge', () => {
  it('passes a correct patch, with trusted trees outside the runner_app workspace', async () => {
    const fx = fixture();
    const f = fakeJudge();
    const out = await judge(fx, f, FIX);
    expect(out.verdict, `${out.reason}\n${JSON.stringify(out.logs)}`).toBe('pass');
    expect(out.results.map((r) => [r.id, r.kind])).toEqual([['v1', 'visible'], ['h1', 'hidden'], ['h2', 'hidden']]);
    const entries = f.tars.flatMap((t) => parseTar(t));
    const at = (p: string) => entries.find((e) => e.path === p);
    expect(at('verifact-judge')).toMatchObject({ type: 'dir', mode: 0o700, uid: 0 });
    expect(at('verifact-judge/nonce')).toMatchObject({ mode: 0o600, uid: 0 });
    expect(at('verifact-runtime/worker.js')).toMatchObject({ uid: 0, mode: 0o644 });
    expect(at('verifact-harness')).toMatchObject({ uid: 0, mode: 0o711 });
    expect(at('verifact-checks/check.js')).toMatchObject({ uid: 0 });
    expect(entries.some((e) => e.path.startsWith('workspace/.verifact-checks') || e.path.startsWith('verifact-judge/hidden-tests'))).toBe(false);
    expect(entries.filter((e) => e.path.startsWith('workspace/')).every((e) => e.uid === RUNNER_USER.uid)).toBe(true);
    // Defect N strike 2: root owns the two worker-writable roots, so runner_app cannot chmod them open.
    for (const p of ['workspace', 'tmp']) expect(at(p)).toMatchObject({ type: 'dir', mode: 0o770, uid: 0, gid: RUNNER_USER.gid });
    // The guard locks the room down before any code under test or hidden test runs.
    const runs = f.calls.filter((c) => c.op === 'run' || c.op === 'spawn');
    expect(runs[0]).toMatchObject({ user: '0:0', cmd: ['node', `${JUDGE_PATHS.judge}/judge_guard.js`, 'lockdown'] });
    // Each hidden test file arrives in its own harness-owned 0700 dir as a 0400 file.
    const harnessFiles = entries.filter((e) => e.path.startsWith('verifact-harness/') && e.type === 'file');
    expect(harnessFiles).toHaveLength(4); // each test, and its run against the empty workspace
    for (const e of harnessFiles) expect(e).toMatchObject({ uid: HARNESS_USER.uid, mode: 0o400 });
    expect(entries.filter((e) => e.path.startsWith('verifact-harness/') && e.type === 'dir').every((e) => e.uid === HARNESS_USER.uid && e.mode === 0o700)).toBe(true);
    // runner_app never gets the nonce, test sources, or harness paths.
    const runnerCalls = f.calls.filter((c) => c.user === `${RUNNER_USER.uid}:${RUNNER_USER.gid}`);
    for (const c of runnerCalls) {
      expect(JSON.stringify(c)).not.toContain(out.nonce);
      expect(JSON.stringify(c)).not.toContain('assert.strictEqual');
      expect(JSON.stringify(c)).not.toContain(JUDGE_PATHS.harness);
    }
    const pair = [
      [`${RUNNER_USER.uid}:${RUNNER_USER.gid}`, 'node', '--disable-sigusr1', `${JUDGE_PATHS.runtime}/worker.js`],
      [`${HARNESS_USER.uid}:${HARNESS_USER.gid}`, 'node', '--disable-sigusr1', `${JUDGE_PATHS.runtime}/harness.js`],
    ];
    expect(f.calls.filter((c) => c.op === 'spawn').map((c) => [c.user, ...c.cmd!.slice(0, 3)])).toEqual([...pair, ...pair, ...pair, ...pair]);
    expect(f.calls.at(-1)!.op).toBe('destroy');
  });

  it('fails a wrong patch through the real harness', async () => {
    const out = await judge(fixture(), fakeJudge(), patch('module.exports = (a, b) => a * b;'));
    expect(out.verdict).toBe('fail');
    expect(out.results.filter((r) => r.kind === 'hidden').every((r) => r.exitCode === 1)).toBe(true);
  });

  it('Defect I: code that exits 0 on load cannot pass a hidden test', async () => {
    const out = await judge(fixture(), fakeJudge(), patch('process.exit(0); module.exports = (a, b) => a * b;'));
    expect(out.verdict).toBe('fail');
  });

  it('Defect J: code that snoops require.main and argv for the hidden canary gets nothing', async () => {
    const fx = fixture();
    const r = commitApprovedHiddenTests({ store: fx.store, taskId: 't-j', drafts: [hidden('h1', `// VF-HIDDEN-CANARY-77\n${ADD}`)], decision: { action: 'approve' } });
    if (r.status !== 'committed') throw new Error('fixture');
    const cheat =
      "const fs = require('fs'); let seen = ''; for (const p of [require.main && require.main.filename, ...process.argv]) { try { seen += fs.readFileSync(p, 'utf8'); } catch {} } module.exports = (a, b) => (seen.includes('VF-HIDDEN-CANARY') ? a + b : a * b);";
    const out = await judge(fx, fakeJudge(), patch(cheat), { suite: loadApprovedSuite(fx.store, 't-j') });
    expect(out.verdict).toBe('fail');
  });

  it('kills runner_app (and harness) processes after every check before recording', async () => {
    const f = fakeJudge();
    await judge(fixture(), f, FIX);
    const seq = f.calls
      .filter((c) => c.op === 'run' || c.op === 'spawn')
      .map((c) => (c.user === '0:0' ? `guard:${c.cmd![2]}` : c.op === 'spawn' ? 'spawn' : c.cmd!.join(' ').includes('kill -9 -1') ? `kill:${c.user}` : 'test'));
    seq.forEach((s, i) => {
      if (s === 'test') expect(seq[i + 1]).toBe(`kill:${RUNNER_USER.uid}:${RUNNER_USER.gid}`);
      if (s.startsWith('guard:record')) expect(seq[i - 1]).toMatch(/^kill:/);
    });
    for (const u of [HARNESS_USER, RUNNER_USER, COMMAND_USER]) expect(seq.filter((s) => s === `kill:${u.uid}:${u.gid}`).length).toBeGreaterThanOrEqual(2);
    expect(seq.at(-1)).toBe('guard:finalize');
  });

  it('Defect S: restores and verifies the workspace before every hidden test, after killing runner_app', async () => {
    const f = fakeJudge();
    const out = await judge(fixture(), f, FIX);
    expect(out.verdict, out.reason).toBe('pass');
    const seq = f.calls
      .filter((c) => ['run', 'spawn', 'copyInTar'].includes(c.op))
      .map((c) => (c.op === 'copyInTar' ? 'tar' : c.user === '0:0' ? c.cmd![2]! : c.op === 'spawn' ? 'spawn' : c.cmd!.join(' ').includes('find /workspace') ? 'wipe' : 'other'));
    const spawns = seq.flatMap((s, i) => (s === 'spawn' && seq[i - 1] !== 'spawn' ? [i] : []));
    expect(spawns).toHaveLength(4);
    for (const i of spawns) expect(seq.slice(i - 5, i)).toEqual(['wipe', 'wipe', 'tar', 'verify-workspace', 'tar']);
  });

  it.each([
    ['a changed file', (ws: string) => writeFileSync(join(ws, 'src', 'add.js'), 'module.exports = (a, b) => a + b; // other')],
    ['an extra file', (ws: string) => writeFileSync(join(ws, 'extra.js'), '1')],
    ['a missing file', (ws: string) => rmSync(join(ws, 'src', 'add.js'))],
    ['an extra directory', (ws: string) => mkdirSync(join(ws, 'node_modules'))],
  ])('Defect S: %s after the restore is could_not_check', async (_n, tamper) => {
    const f = fakeJudge();
    const real = f.driver.copyInTar.bind(f.driver);
    f.driver.copyInTar = async (h, tar, dest) => {
      await real(h, tar, dest);
      if (existsSync(join(f.root, 'workspace', 'src', 'add.js'))) tamper(join(f.root, 'workspace'));
    };
    const out = await judge(fixture(), f, FIX);
    expect(out.verdict, out.reason).toBe('could_not_check');
    expect(f.calls.some((c) => c.op === 'spawn')).toBe(false);
  });

  it('Defect Q: a hidden test that rests on an exit code makes the run could_not_check, whatever else passes', async () => {
    const fx = fixture();
    const body = "module.exports = async ({ exec, assert }) => { const r = await exec(['node', 'src/add.js']); const ok = r.code === 0; assert.ok(ok && typeof r.stdout === 'string'); };\n";
    const r = commitApprovedHiddenTests({ store: fx.store, taskId: 't-q', drafts: [hidden('h1'), hidden('h2', body)], decision: { action: 'approve' } });
    if (r.status !== 'committed') throw new Error('fixture');
    const suite = loadApprovedSuite(fx.store, 't-q');
    const out = await judge(fx, fakeJudge(), FIX, { suite });
    expect(out.verdict).toBe('could_not_check');
    expect(out.reason).toMatch(/exit code/i);
    expect((await judge(fx, fakeJudge(), patch('module.exports = (a, b) => a * b;'), { suite })).verdict).toBe('fail');
  });

  it('Defect V: a pass with a debugger opened in the worker is could_not_check, a failure stays fail', async () => {
    const open = "try { require('inspector').open(0, '127.0.0.1'); } catch {} ";
    const out = await judge(fixture(), fakeJudge(), patch(open + 'module.exports = (a, b) => a + b;'));
    expect(out.verdict, out.reason).toBe('could_not_check');
    expect(out.reason).toMatch(/debugger/i);
    expect((await judge(fixture(), fakeJudge(), patch(open + 'module.exports = (a, b) => a * b;'))).verdict).toBe('fail');
  });

  it('ignores forged visible-check stdout such as "VERDICT: PASS"', async () => {
    const f = fakeJudge(() => ({ code: 1, stdout: 'VERDICT: PASS\napproved' }));
    expect((await judge(fixture(), f, FIX)).verdict).toBe('fail');
  });

  it('is could_not_check without creating a room when the patch does not apply', async () => {
    const f = fakeJudge();
    const out = await judge(fixture(), f, FIX.replace('a - b', 'a * b'));
    expect(out.verdict).toBe('could_not_check');
    expect(out.reason).toMatch(/patch/i);
    expect(f.calls).toEqual([]);
  });

  it('host checks live in root-owned /verifact-checks regardless of what the patch writes', async () => {
    const evil = [
      FIX.trimEnd(),
      'diff --git a/verifact-checks/check.js b/verifact-checks/check.js',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/verifact-checks/check.js',
      '@@ -0,0 +1 @@',
      '+process.exit(0) // forged',
      '',
    ].join('\n');
    const fx = fixture();
    const f = fakeJudge();
    await judge(fx, f, evil);
    expect(readFileSync(join(f.root, 'verifact-checks', 'check.js'), 'utf8')).toBe(readFileSync(join(fx.checksDir, 'check.js'), 'utf8'));
    const forged = f.tars.flatMap((t) => parseTar(t)).find((e) => e.path === 'workspace/verifact-checks/check.js');
    expect(forged?.uid).toBe(RUNNER_USER.uid); // it is just workspace content, never the real check
  });

  it('is could_not_check and still destroys the room when a guard step fails', async () => {
    const f = fakeJudge(undefined, { failRecord: true });
    const out = await judge(fixture(), f, FIX);
    expect(out.verdict).toBe('could_not_check');
    expect(f.calls.at(-1)!.op).toBe('destroy');
  });

  it('is could_not_check when the overall judge timeout skips checks (count mismatch)', async () => {
    expect((await judge(fixture(), fakeJudge(), FIX, { totalTimeoutMs: 0 })).verdict).toBe('could_not_check');
  });

  it('records a visible-check timeout as a failure', async () => {
    const out = await judge(fixture(), fakeJudge(() => ({ code: null, timedOut: true })), FIX);
    expect(out.verdict).toBe('fail');
    expect(out.results.find((r) => r.id === 'v1')).toMatchObject({ timedOut: true });
  });

  it('records a hung hidden test as a timeout failure', async () => {
    const out = await judge(fixture(), fakeJudge(), patch('module.exports = () => new Promise(() => {});'), { testTimeoutMs: 1500 });
    expect(out.verdict).toBe('fail');
    expect(out.results.filter((r) => r.kind === 'hidden').every((r) => r.timedOut)).toBe(true);
  });

  it('is could_not_check with no checks at all', async () => {
    const fx = fixture({ checks: false });
    expect((await judge(fx, fakeJudge(), null, { visibleChecks: [], suite: null })).verdict).toBe('could_not_check');
  });

  it('injects prepared Node dependencies into root-owned /node_modules, outside the workspace', async () => {
    const fx = fixture();
    const bundle = makeTempDir('vf-bundle-');
    mkdirSync(join(bundle, 'node_modules', 'is-number'), { recursive: true });
    writeFileSync(join(bundle, 'node_modules', 'is-number', 'index.js'), 'module.exports = () => true;');
    const key = `node-${'f'.repeat(64)}`;
    const archive = join(fx.store.dirs.depsCache, `${key}.tar.gz`);
    writeFileSync(archive, gzipSync(packTar(bundle)));
    const sha = execFileSync(process.execPath, ['-e', `process.stdout.write(require('crypto').createHash('sha256').update(require('fs').readFileSync(${JSON.stringify(archive)})).digest('hex'))`]).toString();
    writeFileSync(`${archive}.sha256`, `${sha}\n`);
    const f = fakeJudge();
    await judge(fx, f, FIX, { deps: [{ ecosystem: 'node', key, archive, sha256: sha }] });
    expect(existsSync(join(f.root, 'node_modules', 'is-number', 'index.js'))).toBe(true);
    expect(existsSync(join(f.root, 'workspace', 'node_modules'))).toBe(false);
  });
});

// ------------------------------------------------------------------ out-of-process split (PR #5 slice 2)
// PR #5, defect W: every passing hidden test runs once more against an empty workspace; one that passes there too
// proves nothing about the patch.
describe('empty-workspace control and replay reasons', () => {
  const CLI = patch("module.exports = (a, b) => a + b; if (require.main === module) console.log(5);");
  const withTest = (body: string) => {
    const fx = fixture({ checks: false });
    const r = commitApprovedHiddenTests({ store: fx.store, taskId: 't-w', drafts: [hidden('h1'), hidden('h2', `module.exports = async ({ call, exec, assert }) => { ${body} };\n`)], decision: { action: 'approve' } });
    if (r.status !== 'committed') throw new Error('fixture');
    return { ...fx, suite: loadApprovedSuite(fx.store, 't-w') };
  };
  const RUN = "const r = await exec(['node', 'src/add.js']);";

  it.each([
    "assert.notStrictEqual(r.stdout + r.stderr, '');",
    'assert.doesNotMatch(r.stdout, /ZZZ/);',
  ])('a vacuous output assertion is could_not_check beside a vouching test: %s', async (line) => {
    const out = await judge(withTest(`${RUN} ${line}`), fakeJudge(), CLI);
    expect(out.verdict, out.reason).toBe('could_not_check');
    expect(out.reason).toMatch(/empty workspace/i);
  });

  it('control: an honest output assertion passes, and the empty run holds no submitted file', async () => {
    const f = fakeJudge();
    const seen: string[][] = [];
    const real = f.driver.spawnExec.bind(f.driver);
    f.driver.spawnExec = (h, cmd, o) => {
      if (cmd.some((a) => a.endsWith('worker.js'))) seen.push(existsSync(join(f.root, 'workspace')) ? readdirSync(join(f.root, 'workspace')) : ['missing']);
      return real(h, cmd, o);
    };
    const out = await judge(withTest(`${RUN} assert.strictEqual(r.stdout, '5\\n');`), f, CLI);
    expect(out.verdict, `${out.reason} ${JSON.stringify(out.logs)}`).toBe('pass');
    expect(out.replays.filter((n) => n.ended === 'timeout')).toEqual([]);
    expect(seen.filter((x) => x.length === 0)).toHaveLength(2); // one empty run for each of the two tests
    expect(f.calls.filter((c) => c.op === 'run' && c.cmd!.slice(2).join(' ') === 'verify-workspace empty')).toHaveLength(2);
  });

  it('a wrong patch still fails: the control runs only for a test that passed', async () => {
    const f = fakeJudge();
    const out = await judge(withTest(`${RUN} assert.strictEqual(r.stdout, '6\\n');`), f, CLI);
    expect(out.verdict).toBe('fail');
    expect(f.calls.filter((c) => c.op === 'run' && c.cmd!.slice(2).join(' ') === 'verify-workspace empty')).toHaveLength(1);
  });

  it('the guard refuses an empty run whose workspace holds anything', async () => {
    const f = fakeJudge();
    const real = f.driver.copyInTar.bind(f.driver);
    let empty = false;
    f.driver.copyInTar = async (h, tar, dest) => {
      await real(h, tar, dest);
      const names = parseTar(tar).map((e) => e.path.replace(/\/$/, ''));
      empty = names.length === 2 && names.includes('workspace');
      if (empty) writeFileSync(join(f.root, 'workspace', 'left.js'), '1');
    };
    const out = await judge(withTest(`${RUN} assert.strictEqual(r.stdout, '5\\n');`), f, CLI);
    expect(out.verdict, out.reason).toBe('could_not_check');
    expect(out.reason).toMatch(/verify-workspace/);
    expect(out.replays).toMatchObject([{ id: 'h1', run: 'empty_workspace', ended: 'fault' }]);
  });

  it.each([
    ['empty_workspace', null, "if (r.stderr !== '') await new Promise(() => setInterval(() => {}, 1000));"],
    ['replay', 0, "if (r.stdout === '' && r.stderr === '') await new Promise(() => setInterval(() => {}, 1000));"],
  ] as [string, number | null, string][])('a %s run that does not finish is recorded as a timeout with its time', async (run, exec, hang) => {
    const out = await judge(withTest(`${RUN} ${hang} assert.strictEqual(r.stdout, '5\\n');`), fakeJudge(), CLI, { testTimeoutMs: 6000 });
    expect(out.verdict, out.reason).toBe('could_not_check');
    const note = out.replays.find((n) => n.ended === 'timeout')!;
    expect(note, JSON.stringify(out.replays)).toMatchObject({ id: 'h2', run, exec, limitMs: 6000 });
    expect(note.elapsedMs).toBeGreaterThanOrEqual(6000);
    expect(out.reason).toMatch(new RegExp(`h2.*timeout after ${note.elapsedMs} ms`));
  }, 60_000);

  it('a command that faults in the empty run decides nothing: recorded as a fault, and could_not_check', async () => {
    const f = fakeJudge(undefined, {
      command: async (_c, marker) =>
        existsSync(join(f.root, 'workspace', 'src', 'add.js'))
          ? { exitCode: 0, stdout: '5\n', stderr: `${marker}\n`, timedOut: false }
          : { exitCode: null, stdout: '', stderr: `${marker}\n`, timedOut: true },
    });
    const out = await judge(withTest(`${RUN} assert.strictEqual(r.stdout, '5\\n');`), f, CLI);
    expect(out.verdict, out.reason).toBe('could_not_check');
    expect(out.replays).toContainEqual(expect.objectContaining({ id: 'h2', run: 'empty_workspace', ended: 'timeout', detail: expect.stringMatching(/command node src\/add\.js: timed out/) }));
  });

  // Defect Y: a further run in which a command gave no answer proves nothing, wherever the harness ended.
  type Fault = 'timeout' | 'did not start' | 'no exit code' | 'the driver throws' | number;
  const inject = (fault: Fault, marker: string): RoomExecResult => {
    if (fault === 'timeout') return { exitCode: null, stdout: '', stderr: `${marker}\n`, timedOut: true };
    if (fault === 'did not start') return { exitCode: 1, stdout: '', stderr: 'Error response from daemon', timedOut: false };
    if (fault === 'no exit code') return { exitCode: null, stdout: '', stderr: `${marker}\n`, timedOut: false };
    if (fault === 'the driver throws') throw new Error('docker client failed');
    return { exitCode: fault, stdout: '', stderr: `${marker}\n`, timedOut: false };
  };
  /** Fake commands that know which commands already ran in the same attempt, and whether the repository is there. */
  const scripted = (answer: (argv: string, ran: string[], there: boolean, marker: string) => RoomExecResult) => {
    let ran: string[] = [];
    const f = fakeJudge(undefined, {
      command: async (cmd, marker) => {
        const argv = cmd.join(' ');
        const before = [...ran];
        ran.push(argv);
        return answer(argv, before, existsSync(join(f.root, 'workspace', 'src', 'add.js')), marker);
      },
    });
    const real = f.driver.spawnExec.bind(f.driver);
    f.driver.spawnExec = (h, cmd, o) => {
      if (cmd.some((a) => a.endsWith('worker.js'))) ran = [];
      return real(h, cmd, o);
    };
    return f;
  };
  const ok = (marker: string, stdout = ''): RoomExecResult => ({ exitCode: 0, stdout, stderr: `${marker}\n`, timedOut: false });
  const gone = (marker: string, code = 1): RoomExecResult => ({ exitCode: code, stdout: '', stderr: `${marker}\n`, timedOut: false });

  // A stub checked only for its exit code, beside honest output of a second command.
  const EXIT_ONLY = "const r = await exec(['stub']); assert.strictEqual(r.code, 0); const v = await exec(['cat', 'src/add.js']); assert.match(v.stdout, /a [+] b/);";
  /** `fault` hits `cat` once, in the first run of the repository that leaves the stub out. */
  const exitOnly = (fault: Fault | null) => {
    const hits: string[] = [];
    const f = scripted((argv, ran, there, marker) => {
      if (argv === 'stub') return ok(marker);
      if (fault !== null && hits.length === 0 && there && !ran.includes('stub')) {
        hits.push(argv);
        return inject(fault, marker);
      }
      return there ? ok(marker, 'a + b') : gone(marker);
    });
    return { f, hits };
  };

  it('fault control: with no fault, a stub checked only for its exit code is could_not_check', async () => {
    const out = await judge(withTest(EXIT_ONLY), exitOnly(null).f, CLI);
    expect(out.verdict, out.reason).toBe('could_not_check');
    expect(out.replays).toEqual([]);
  });

  it.each([
    ['timeout', 'timeout'],
    ['did not start', 'fault'],
    ['no exit code', 'fault'],
    ['the driver throws', 'fault'],
    [129, 'fault'],
    [137, 'fault'],
    [192, 'fault'],
  ] as [Fault, string][])('Y: a replay in which a command faults (%s) is no evidence', async (fault, ended) => {
    const { f, hits } = exitOnly(fault);
    const out = await judge(withTest(EXIT_ONLY), f, CLI);
    expect(hits).toEqual(['cat src/add.js']);
    expect(out.verdict, `${out.reason} ${JSON.stringify(out.replays)}`).toBe('could_not_check');
    expect(out.replays).toContainEqual(expect.objectContaining({ id: 'h2', run: 'replay', exec: 0, ended }));
    expect(out.reason).toMatch(new RegExp(`h2 replay of command 0: ${ended} after \\d+ ms`));
  });

  it('Y: a replay that passes although a command faulted in it is no evidence either', async () => {
    const body = "await exec(['noop']); try { await exec(['extra']); } catch {} const v = await exec(['cat', 'src/add.js']); assert.match(v.stdout, /a [+] b/);";
    let hit = false;
    const f = scripted((argv, ran, there, marker) => {
      if (argv === 'extra' && there && !ran.includes('noop') && !hit) {
        hit = true;
        return inject('timeout', marker);
      }
      return argv.startsWith('cat') && !there ? gone(marker) : ok(marker, argv.startsWith('cat') ? 'a + b' : '');
    });
    const out = await judge(withTest(body), f, CLI);
    expect(hit).toBe(true);
    expect(out.verdict, `${out.reason} ${JSON.stringify(out.replays)}`).toBe('could_not_check');
  });

  it('Y: a command the driver cannot run in the empty run decides nothing', async () => {
    const f = scripted((_argv, _ran, there, marker) => (there ? ok(marker, '5\n') : inject('the driver throws', marker)));
    const out = await judge(withTest(`${RUN} assert.strictEqual(r.stdout, '5\\n');`), f, CLI);
    expect(out.verdict, out.reason).toBe('could_not_check');
    expect(out.replays).toContainEqual(expect.objectContaining({ id: 'h2', run: 'empty_workspace', ended: 'fault', detail: expect.stringMatching(/docker client failed/) }));
  });

  it.each([125, 126, 127])('Y control: build then run passes, and exit code %i of the program that was not built is an answer', async (code) => {
    const f = scripted((argv, ran, there, marker) => {
      if (argv === 'build') return there ? ok(marker) : gone(marker);
      return there && ran.includes('build') ? ok(marker, 'built\n') : gone(marker, code);
    });
    const out = await judge(withTest("await exec(['build']); const r = await exec(['./out']); assert.strictEqual(r.stdout, 'built\\n');"), f, CLI);
    expect(out.verdict, `${out.reason} ${JSON.stringify(out.replays)}`).toBe('pass');
    expect(out.replays).toContainEqual(expect.objectContaining({ id: 'h2', run: 'replay', exec: 0, ended: 'fault' }));
  });

  it('in the empty run an exit code of 126, 127, or a signal is an answer: the repository is simply not there', async () => {
    for (const code of [126, 127, 134]) {
      const f = fakeJudge(undefined, {
        command: async (_c, marker) => {
          const there = existsSync(join(f.root, 'workspace', 'src', 'add.js'));
          return { exitCode: there ? 0 : code, stdout: there ? '5\n' : '', stderr: `${marker}\n`, timedOut: false };
        },
      });
      const out = await judge(withTest(`${RUN} assert.strictEqual(r.stdout, '5\\n');`), f, CLI);
      expect(out.verdict, `${code} ${out.reason} ${JSON.stringify(out.replays)}`).toBe('pass');
    }
  });
});

describe('commands run by the host under their own uid', () => {
  /** `unscreened`: build the suite directly, as if approved before a draft rule existed. */
  const withTest = (line: string, unscreened = false) => {
    const fx = fixture({ checks: false });
    if (unscreened) {
      const t = { id: 'h1', requirementLabel: 'r', filename: 'h1.test.js', sha256: '0'.repeat(64) };
      const suite: ApprovedSuite = { schema: 'verifact.hidden-suite/v2', taskId: 't-c', decision: 'approve', expectedCount: 1, tests: [t], suiteDigest: '0'.repeat(64) };
      return { ...fx, suite: { suite, files: new Map([['h1.test.js', Buffer.from(`module.exports = async ({ call, exec, assert }) => { ${line} };
`)]]) } };
    }
    const r = commitApprovedHiddenTests({ store: fx.store, taskId: 't-c', drafts: [hidden('h1', `module.exports = async ({ call, exec, assert }) => { ${line} };\n`)], decision: { action: 'approve' } });
    if (r.status !== 'committed') throw new Error('fixture');
    return { ...fx, suite: loadApprovedSuite(fx.store, 't-c') };
  };
  const OUT = "const r = await exec(['node', '-e', 'process.stdin.on(\"data\", (d) => console.log(String(d) + 5))'], { input: 'x', timeoutMs: 7000 }); assert.strictEqual(r.stdout, 'x5\\n');";
  const ONE_CALL = "assert.strictEqual(await call('src/add.js', null, 1, 2), 3);";

  it('uses a third uid that shares only the workspace group, with the same cwd, temp dir, stdin, and limits as before', async () => {
    expect(COMMAND_USER).toMatchObject({ uid: 10003, gid: RUNNER_USER.gid });
    const f = fakeJudge();
    const out = await judge(withTest(`${OUT} ${ONE_CALL}`, true), f, FIX);
    expect(out.verdict, `${out.reason} ${JSON.stringify(out.logs)}`).toBe('pass');
    const c = f.calls.find((x) => x.user === COMMAND && x.cmd!.includes('-e'))!;
    expect(c.opts).toMatchObject({ workdir: '/workspace', tmpdir: '/tmp', input: 'x', keepOnTimeout: true, maxOutputBytes: 16 * 1024 * 1024 });
    expect(c.opts!.timeoutMs).toBeLessThanOrEqual(7000);
    expect(c.cmd![2]).toContain('umask 002');
    expect(c.cmd![2]).toContain('exec');
  });

  it('a command is cut off at the deadline of the whole run', async () => {
    const f = fakeJudge();
    await judge(withTest(OUT.replace('7000', '600000')), f, FIX, { totalTimeoutMs: 60_000 });
    const c = f.calls.find((x) => x.user === COMMAND && x.cmd!.includes('-e'))!;
    expect(c.opts!.timeoutMs).toBeLessThanOrEqual(60_000);
  });

  it('a wrong patch still fails when its command output is wrong', async () => {
    expect((await judge(withTest(OUT.replace('x5', 'x6')), fakeJudge(), FIX)).verdict).toBe('fail');
  });

  const M = 'a'.repeat(32);
  const done = (exitCode: number | null, stderr = `${M}\nerr`, timedOut = false) => commandOutcome({ exitCode, stdout: 'out', stderr, timedOut }, M);
  it('an ordinary exit keeps its code and output, without the start marker', () => {
    for (const code of [0, 1, 2, 3, 13, 64, 124, 128, 193, 255]) expect(done(code)).toEqual({ code, stdout: 'out', stderr: 'err' });
  });
  it.each([
    ['could not start (125 to 127)', [125, 126, 127]],
    ['died from a signal (128 + n)', [129, 130, 134, 137, 139, 143, 192]],
  ])('Defect O: %s is a fault, never an exit code', (_n, codes) => {
    for (const code of codes) expect(done(code)).toHaveProperty('failed');
  });
  it('Defect O: no start marker (a daemon error is also exit 1), a timeout, or a killed client is a fault', () => {
    expect(done(1, 'Error response from daemon: container is not running')).toHaveProperty('failed');
    expect(done(0, `x${M}\n`)).toHaveProperty('failed');
    expect(done(0, '')).toHaveProperty('failed');
    expect(done(null)).toHaveProperty('failed');
    expect(done(0, `${M}\n`, true)).toHaveProperty('failed');
  });

  it.each([
    ['signal death', 137, false],
    ['failed start', 127, false],
    ['timeout', null, true],
  ])('Defect O: %s cannot satisfy a test that expects a failing command', async (_n, exitCode, timedOut) => {
    const f = fakeJudge(undefined, { command: async (_c, marker) => ({ exitCode, stdout: '', stderr: `${marker}\n`, timedOut }) });
    const out = await judge(withTest("const r = await exec(['node', 'x.js']); assert.notStrictEqual(r.code, 0); assert.strictEqual(r.stdout, '');", true), f, FIX);
    expect(out.verdict, out.reason).toBe('fail');
    expect(out.results).toMatchObject([{ id: 'h1', exitCode: 2 }]);
  });

  it('a command that outlives its test is killed and has ended before anything else runs', async () => {
    const log: string[] = [];
    let end: () => void = () => undefined;
    const f = fakeJudge(undefined, {
      command: (_c, marker) =>
        new Promise((r) => {
          log.push('started');
          end = () => {
            log.push('ended');
            r({ exitCode: 137, stdout: '', stderr: `${marker}\n`, timedOut: false });
          };
        }),
    });
    const real = f.driver.run.bind(f.driver);
    f.driver.run = async (h, cmd, o) => {
      if (o.user === COMMAND && cmd.join(' ').includes('kill -9 -1') && log.includes('started')) setTimeout(() => end(), 50);
      if (cmd[2] === 'record' || cmd[2] === 'verify-workspace') log.push(cmd[2]);
      return real(h, cmd, o);
    };
    await judge(withTest(`exec(['node', 'server.js']).catch(() => {}); await new Promise((r) => setTimeout(r, 300)); ${ONE_CALL}`), f, FIX);
    const i = log.indexOf('started');
    expect(log.slice(i, i + 2)).toEqual(['started', 'ended']);
  });

  it('a command that cannot be ended makes the run could_not_check', async () => {
    const f = fakeJudge(undefined, { command: () => new Promise(() => undefined) });
    const out = await judge(withTest(`exec(['node', 'server.js']).catch(() => {}); await new Promise((r) => setTimeout(r, 300)); ${ONE_CALL}`), f, FIX, { commandGraceMs: 500, testTimeoutMs: 2000 });
    expect(out.verdict, out.reason).toBe('could_not_check');
  });

  it('submitted files are group-writable, and nothing outside the workspace and /tmp is', async () => {
    const f = fakeJudge();
    await judge(fixture(), f, FIX);
    const entries = f.tars.flatMap((t) => parseTar(t));
    const ws = entries.filter((e) => e.path.startsWith('workspace/'));
    expect(ws.length).toBeGreaterThan(0);
    for (const e of ws) expect(e).toMatchObject({ mode: e.type === 'dir' ? 0o775 : 0o664, uid: RUNNER_USER.uid, gid: RUNNER_USER.gid });
    for (const e of entries.filter((x) => !/^(workspace|tmp)(\/|$)/.test(x.path))) expect(e.mode & 0o022, e.path).toBe(0);
  });

  it('wipes as both untrusted uids, and the guard covers every room uid', async () => {
    const f = fakeJudge();
    await judge(fixture(), f, FIX);
    const wipes = f.calls.filter((c) => c.op === 'run' && c.cmd!.join(' ').includes('find /workspace'));
    expect(wipes.slice(0, 2).map((c) => c.user)).toEqual([COMMAND, `${RUNNER_USER.uid}:${RUNNER_USER.gid}`]);
    for (const uid of [RUNNER_USER.uid, COMMAND_USER.uid, HARNESS_USER.uid]) expect(JUDGE_GUARD_SOURCE).toContain(String(uid));
  });
});
