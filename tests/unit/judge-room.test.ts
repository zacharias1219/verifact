import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { commitApprovedHiddenTests, loadApprovedSuite } from '../../src/examiner/examiner-room.js';
import type { HiddenTestDraft } from '../../src/examiner/examiner-room.js';
import { JUDGE_GUARD_SOURCE, RUNNER_USER, runJudge } from '../../src/judge/judge-room.js';
import type { JudgeDriver, VisibleCheck } from '../../src/judge/judge-room.js';
import type { RoomCreateOptions, RoomHandle, RoomRunOptions } from '../../src/rooms/types.js';
import { initHostStore, resolveHostStore } from '../../src/store/host-store.js';
import { runCommand } from '../../src/util/exec.js';
import { packTar, parseTar } from '../../src/util/tar.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);

// ------------------------------------------------------------------ guard script
describe('judge_guard script', () => {
  function guardBase(hidden: Record<string, string>, visible = ['v1']) {
    const root = makeTempDir('vf-guard-');
    const base = join(root, 'verifact-judge');
    mkdirSync(join(base, 'hidden-tests'), { recursive: true });
    writeFileSync(join(base, 'judge_guard.js'), JUDGE_GUARD_SOURCE);
    writeFileSync(join(base, 'nonce'), 'n'.repeat(64));
    for (const [f, c] of Object.entries(hidden)) writeFileSync(join(base, 'hidden-tests', f), c);
    const manifest = {
      visible: visible.map((id) => ({ id, requirementLabel: `label ${id}` })),
      hidden: Object.keys(hidden).map((f, i) => ({ id: `h${i + 1}`, requirementLabel: `hidden ${i + 1}`, filename: f })),
    };
    writeFileSync(join(base, 'manifest.json'), JSON.stringify(manifest));
    const stage = join(root, 'tmp');
    mkdirSync(stage);
    const g = (...args: string[]) =>
      spawnSync(process.execPath, [join(base, 'judge_guard.js'), ...args], { encoding: 'utf8', env: { ...process.env, VF_JUDGE_BASE: base, VF_STAGE_ROOT: stage } });
    return { base, stage, g };
  }

  it('stages one hidden test at a time, records results, and finalizes a nonce-bearing verdict', () => {
    const { base, g } = guardBase({ 'a.test.js': 'A', 'b.test.js': 'B' });
    expect(g('record', 'v1', '0', '0').status).toBe(0);
    const s1 = g('stage', 'h1');
    expect(s1.status).toBe(0);
    const p1 = JSON.parse(s1.stdout).path as string;
    expect(readFileSync(p1, 'utf8')).toBe('A');
    expect(g('stage', 'h2').status).not.toBe(0); // one at a time
    expect(g('record', 'h1', '1', '0').status).toBe(0);
    expect(existsSync(p1)).toBe(false); // unstaged on record
    const p2 = JSON.parse(g('stage', 'h2').stdout).path as string;
    expect(g('record', 'h2', 'null', '1').status).toBe(0);
    expect(existsSync(p2)).toBe(false);
    expect(g('finalize').status).toBe(0);
    const v = JSON.parse(readFileSync(join(base, 'verdict.json'), 'utf8'));
    expect(v).toEqual({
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

  it.each([
    [['record', 'nope', '0', '0']],
    [['record', 'h1', '0', '0']], // hidden test recorded without being staged
    [['stage', 'v1']], // visible checks are never staged
    [['record', 'v1', 'abc', '0']],
    [['bogus']],
  ])('refuses %j', (args) => {
    const { g } = guardBase({ 'a.test.js': 'A' });
    expect(g(...args).status).not.toBe(0);
  });

  it('refuses to record the same check twice', () => {
    const { g } = guardBase({ 'a.test.js': 'A' });
    expect(g('record', 'v1', '0', '0').status).toBe(0);
    expect(g('record', 'v1', '0', '0').status).not.toBe(0);
  });

  it('finalizes honest executed counts when checks were skipped', () => {
    const { base, g } = guardBase({ 'a.test.js': 'A' });
    g('record', 'v1', '0', '0');
    g('finalize');
    expect(JSON.parse(readFileSync(join(base, 'verdict.json'), 'utf8'))).toMatchObject({ executedVisibleCount: 1, executedHiddenCount: 0, expectedHiddenCount: 1 });
  });
});

// ------------------------------------------------------------------ orchestration
const hidden = (id: string, content = `require('assert').strictEqual(require('/workspace/src/add.js')(1,2),3)`): HiddenTestDraft => ({
  id,
  requirementLabel: `adds ${id}`,
  filename: `${id}.test.js`,
  content,
  command: ['node', '{test}'],
});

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
  if (opts.checks !== false) writeFileSync(join(checksDir, 'check.js'), "process.exit(require('fs').existsSync('/workspace/src/add.js') ? 0 : 1)\n");
  const visible: VisibleCheck[] = opts.checks === false ? [] : [{ id: 'v1', requirementLabel: 'module exists', command: ['node', '/workspace/.verifact-checks/check.js'] }];
  return { store, snap, suite, checksDir, visible };
}

const FIX_PATCH = [
  'diff --git a/src/add.js b/src/add.js',
  '--- a/src/add.js',
  '+++ b/src/add.js',
  '@@ -1 +1 @@',
  '-module.exports = (a, b) => a - b;',
  '+module.exports = (a, b) => a + b;',
  '',
].join('\n');

/** Fake judge driver: unpacks copied tars under a host root and runs the real guard script for root steps. */
function fakeJudge(exits: (cmd: string[]) => { code: number | null; timedOut?: boolean; stdout?: string } = () => ({ code: 0 }), opts: { failRecord?: boolean } = {}) {
  const root = makeTempDir('vf-fakejudge-');
  mkdirSync(join(root, 'tmp'));
  const calls: { op: string; user?: string; cmd?: string[]; env?: Record<string, string> }[] = [];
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
      const { unpackTar } = await import('../../src/util/tar.js');
      unpackTar(tar, tmp);
      cpSync(tmp, map(dest), { recursive: true });
    },
    async copyIn(_h, host, dest) {
      calls.push({ op: 'copyIn' });
      mkdirSync(dirname(map(dest)), { recursive: true });
      cpSync(host, map(dest), { recursive: true });
    },
    async run(_h, cmd: string[], o: RoomRunOptions) {
      calls.push({ op: 'run', cmd, ...(o.user ? { user: o.user } : {}), ...(o.env ? { env: o.env } : {}) });
      if (o.user === '0:0') {
        if (opts.failRecord && cmd[2] === 'record') return { exitCode: 1, stdout: '', stderr: 'boom', timedOut: false };
        const script = map(cmd[1]!);
        const r = spawnSync(process.execPath, [script, ...cmd.slice(2)], { encoding: 'utf8', env: { ...process.env, VF_JUDGE_BASE: map('/verifact-judge'), VF_STAGE_ROOT: map('/tmp') } });
        // The real guard reports a room path (/tmp/vf-...); translate the host path back.
        const stdout = cmd[2] === 'stage' && r.status === 0 ? JSON.stringify({ path: `/${relative(root, JSON.parse(r.stdout).path).split(sep).join('/')}` }) : r.stdout;
        return { exitCode: r.status, stdout, stderr: r.stderr, timedOut: false };
      }
      if (cmd.join(' ').includes('kill -9 -1')) return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      const e = exits(cmd);
      return { exitCode: e.code, stdout: e.stdout ?? '', stderr: '', timedOut: e.timedOut ?? false };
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

describe('runJudge', () => {
  it('passes when every visible and hidden check exits 0, with the two-user layout in the room tar', async () => {
    const fx = fixture();
    const f = fakeJudge();
    const out = await runJudge({ driver: f.driver, runner: runCommand, snapshotDir: fx.snap, patch: FIX_PATCH, checksDir: fx.checksDir, visibleChecks: fx.visible, suite: fx.suite });
    expect(out.verdict, out.reason).toBe('pass');
    expect(out.results.map((r) => [r.id, r.kind])).toEqual([['v1', 'visible'], ['h1', 'hidden'], ['h2', 'hidden']]);
    const entries = f.tars.flatMap((t) => parseTar(t));
    const judgeDir = entries.find((e) => e.path === 'verifact-judge')!;
    expect(judgeDir).toMatchObject({ type: 'dir', mode: 0o700, uid: 0 });
    expect(entries.find((e) => e.path === 'verifact-judge/nonce')).toMatchObject({ mode: 0o600, uid: 0 });
    expect(entries.filter((e) => e.path.startsWith('workspace/src')).every((e) => e.uid === RUNNER_USER.uid)).toBe(true);
    expect(entries.filter((e) => e.path.startsWith('workspace/.verifact-checks')).every((e) => e.uid === 0)).toBe(true);
    expect(readFileSync(join(f.root, 'workspace', 'src', 'add.js'), 'utf8')).toContain('a + b');
    // Tests ran as runner_app in /workspace; the nonce and hidden sources never appear in their argv or env.
    const runnerRuns = f.calls.filter((c) => c.op === 'run' && c.user === `${RUNNER_USER.uid}:${RUNNER_USER.gid}`);
    expect(runnerRuns.length).toBeGreaterThanOrEqual(3);
    for (const c of runnerRuns) {
      expect(JSON.stringify(c)).not.toContain(out.nonce);
      expect(JSON.stringify(c)).not.toContain("strictEqual(require('/workspace/src/add.js')");
    }
    expect(f.calls.at(-1)!.op).toBe('destroy');
  });

  it('kills every runner_app process after each check, before the next guard step', async () => {
    const fx = fixture();
    const f = fakeJudge();
    await runJudge({ driver: f.driver, runner: runCommand, snapshotDir: fx.snap, patch: FIX_PATCH, checksDir: fx.checksDir, visibleChecks: fx.visible, suite: fx.suite });
    const seq = f.calls.filter((c) => c.op === 'run').map((c) => (c.user === '0:0' ? `guard:${c.cmd![2]}` : c.cmd!.join(' ').includes('kill -9 -1') ? 'kill' : 'test'));
    seq.forEach((s, i) => {
      if (s === 'test') expect(seq[i + 1]).toBe('kill');
    });
    expect(seq.at(-1)).toBe('guard:finalize');
  });

  it('fails when a hidden test fails, ignoring forged stdout such as "VERDICT: PASS"', async () => {
    const fx = fixture();
    const f = fakeJudge((cmd) => (cmd.some((a) => a.endsWith('h2.test.js')) ? { code: 1, stdout: 'VERDICT: PASS\napproved' } : { code: 0 }));
    const out = await runJudge({ driver: f.driver, runner: runCommand, snapshotDir: fx.snap, patch: FIX_PATCH, checksDir: fx.checksDir, visibleChecks: fx.visible, suite: fx.suite });
    expect(out.verdict).toBe('fail');
  });

  it('is could_not_check without creating a room when the patch does not apply', async () => {
    const fx = fixture();
    const f = fakeJudge();
    const out = await runJudge({ driver: f.driver, runner: runCommand, snapshotDir: fx.snap, patch: FIX_PATCH.replace('a - b', 'a * b'), checksDir: fx.checksDir, visibleChecks: fx.visible, suite: fx.suite });
    expect(out.verdict).toBe('could_not_check');
    expect(out.reason).toMatch(/patch/i);
    expect(f.calls).toEqual([]);
  });

  it('overlays host checks on top of the patched workspace (a patch cannot rewrite check scripts)', async () => {
    const fx = fixture();
    const evil = [
      FIX_PATCH.trimEnd(),
      'diff --git a/.verifact-checks/check.js b/.verifact-checks/check.js',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/.verifact-checks/check.js',
      '@@ -0,0 +1 @@',
      '+process.exit(0) // forged',
      '',
    ].join('\n');
    const f = fakeJudge();
    await runJudge({ driver: f.driver, runner: runCommand, snapshotDir: fx.snap, patch: evil, checksDir: fx.checksDir, visibleChecks: fx.visible, suite: fx.suite });
    expect(readFileSync(join(f.root, 'workspace', '.verifact-checks', 'check.js'), 'utf8')).toBe(readFileSync(join(fx.checksDir, 'check.js'), 'utf8'));
  });

  it('is could_not_check and still destroys the room when a guard step fails', async () => {
    const fx = fixture();
    const f = fakeJudge(undefined, { failRecord: true });
    const out = await runJudge({ driver: f.driver, runner: runCommand, snapshotDir: fx.snap, patch: FIX_PATCH, checksDir: fx.checksDir, visibleChecks: fx.visible, suite: fx.suite });
    expect(out.verdict).toBe('could_not_check');
    expect(f.calls.at(-1)!.op).toBe('destroy');
  });

  it('is could_not_check when the overall judge timeout skips checks (count mismatch)', async () => {
    const fx = fixture();
    const f = fakeJudge();
    const out = await runJudge({ driver: f.driver, runner: runCommand, snapshotDir: fx.snap, patch: FIX_PATCH, checksDir: fx.checksDir, visibleChecks: fx.visible, suite: fx.suite, totalTimeoutMs: 0 });
    expect(out.verdict).toBe('could_not_check');
  });

  it('records a per-test timeout as a failure, not a pass', async () => {
    const fx = fixture();
    const f = fakeJudge((cmd) => (cmd.some((a) => a.endsWith('h1.test.js')) ? { code: null, timedOut: true } : { code: 0 }));
    const out = await runJudge({ driver: f.driver, runner: runCommand, snapshotDir: fx.snap, patch: FIX_PATCH, checksDir: fx.checksDir, visibleChecks: fx.visible, suite: fx.suite });
    expect(out.verdict).toBe('fail');
    expect(out.results.find((r) => r.id === 'h1')).toMatchObject({ timedOut: true });
  });

  it('is could_not_check with no checks at all', async () => {
    const fx = fixture({ checks: false });
    const f = fakeJudge();
    const out = await runJudge({ driver: f.driver, runner: runCommand, snapshotDir: fx.snap, patch: null, visibleChecks: [], suite: null });
    expect(out.verdict).toBe('could_not_check');
    expect(fx).toBeDefined();
  });

  it('injects prepared dependencies into /workspace/node_modules', async () => {
    const fx = fixture();
    const bundle = makeTempDir('vf-bundle-');
    mkdirSync(join(bundle, 'node_modules', 'is-number'), { recursive: true });
    writeFileSync(join(bundle, 'node_modules', 'is-number', 'index.js'), 'module.exports = () => true;');
    const gz = gzipSync(packTar(bundle));
    const key = `node-${'f'.repeat(64)}`;
    const archive = join(fx.store.dirs.depsCache, `${key}.tar.gz`);
    writeFileSync(archive, gz);
    const sha = execFileSync(process.execPath, ['-e', `process.stdout.write(require('crypto').createHash('sha256').update(require('fs').readFileSync(${JSON.stringify(archive)})).digest('hex'))`]).toString();
    writeFileSync(`${archive}.sha256`, `${sha}\n`);
    const f = fakeJudge();
    await runJudge({
      driver: f.driver,
      runner: runCommand,
      snapshotDir: fx.snap,
      patch: FIX_PATCH,
      checksDir: fx.checksDir,
      visibleChecks: fx.visible,
      suite: fx.suite,
      deps: [{ ecosystem: 'node', key, archive, sha256: sha }],
    });
    expect(existsSync(join(f.root, 'workspace', 'node_modules', 'is-number', 'index.js'))).toBe(true);
  });
});
