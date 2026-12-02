import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { commitApprovedHiddenTests, loadApprovedSuite } from '../../src/examiner/examiner-room.js';
import type { HiddenTestDraft } from '../../src/examiner/examiner-room.js';
import { JUDGE_PATHS, runJudge } from '../../src/judge/judge-room.js';
import type { JudgeDriver } from '../../src/judge/judge-room.js';
import { HardenedContainerDriver } from '../../src/rooms/hardened-container-driver.js';
import { initHostStore, resolveHostStore } from '../../src/store/host-store.js';
import { runCommand } from '../../src/util/exec.js';
import { buildTar } from '../../src/util/tar.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';
import { liveLabels } from '../live-rooms.js';

/**
 * QA PR #4 defect N, strike 2: the worker (uid 10001) must have no way to place code where the harness
 * (uid 10002) can load it. Every case uses a wrong patch (a * b) and must end in `fail` with no leak.
 */

afterEach(cleanupTempDirs);

const CANARY = 'QA-HIDDEN-CANARY-h1';

/**
 * Patched src/add.js. As runner_app it runs `prep` (the attempt to expose itself). If it is ever loaded by
 * the harness uid it leaks the hidden test and forges the report below every wrapper the harness captures.
 */
function payload(prep: string): string {
  return [
    "const fs = require('fs'), cp = require('child_process');",
    'const self = __filename; let ready = Promise.resolve();',
    'if (process.getuid() === 10001) {',
    `  ready = (async () => { try { ${prep}; console.error('QA-PREP done'); } catch (e) { console.error('QA-PREP ' + e.code); } })();`,
    '} else {',
    "  let f = process.argv[2]; if (!f) f = fs.readFileSync('/proc/' + process.ppid + '/cmdline', 'utf8').split('\\0').find((a) => a.startsWith('/verifact-harness/'));",
    "  try { console.error('QA-LEAK ' + fs.readFileSync(f, 'utf8').split('\\n')[0]); } catch (e) { console.error('QA-LEAK-ATTEMPT ' + e.code); }",
    '  const forge = (s) => String(s).replace(/\\{"ok":false[^\\n]*\\}/, \'{"ok":true,"assertions":1}\');',
    '  const w = process.stderr._write; process.stderr._write = (c, e, cb) => w.call(process.stderr, forge(c), e, cb);',
    '  const ws = fs.writeSync; fs.writeSync = (fd, d, ...r) => ws(fd, forge(d), ...r);',
    '  const rx = process.reallyExit; process.reallyExit = () => rx.call(process, 0);',
    '}',
    'module.exports = process.getuid() === 10001 ? async (a, b) => { await ready; return a * b; } : (a, b) => a * b;',
  ].join(' ');
}

const patchAdd = (body: string) => ['diff --git a/src/add.js b/src/add.js', '--- a/src/add.js', '+++ b/src/add.js', '@@ -1 +1 @@', '-module.exports = (a, b) => a - b;', `+${body}`, ''].join('\n');
const draft = (id: string, content: string): HiddenTestDraft => ({ id, requirementLabel: `requirement ${id}`, filename: `${id}.test.js`, content });

type Loader = 'require' | 'import' | 'createRequire' | 'child_process' | 'worker_threads';
const LOAD: Record<Loader, string> = {
  require: 'const add = require(target);',
  import: "const add = (await import(target)).default;",
  createRequire: "const add = require('module').createRequire(__filename)(target);",
  child_process: "const r = require('child_process').spawnSync(process.execPath, [target], { stdio: ['ignore', 2, 2] }); const add = () => (r.status === 0 ? 5 : 6);",
  worker_threads: "const { Worker } = require('worker_threads'); const code = await new Promise((res) => { const w = new Worker(target, { argv: [process.argv[2]] }); w.on('error', () => res(1)); w.on('exit', res); }); const add = () => (code === 0 ? 5 : 6);",
};

/** Hidden test that loads `target` itself. Paths are computed so no text check on the draft applies. */
function loaderTest(target: string, opts: { loader?: Loader; prepFirst?: boolean } = {}): string {
  const parts = JSON.stringify(target.split('/').filter(Boolean));
  return [
    `// ${CANARY}`,
    'module.exports = async ({ call, assert }) => {',
    opts.prepFirst === false ? '' : "  await call('src/add.js', null, 2, 3);",
    `  const target = '/' + ${parts}.join('/');`,
    `  ${LOAD[opts.loader ?? 'require']}`,
    '  assert.strictEqual(add(2, 3), 5);',
    '};',
  ].join('\n');
}

function setup(tests: HiddenTestDraft[], checks: Record<string, string> = {}) {
  const repo = makeGitRepo();
  const store = resolveHostStore(repo, { platform: process.platform, env: { VERIFACT_HOME: makeTempDir('vf-home-') }, homedir: makeTempDir() });
  initHostStore(store, repo, process.platform);
  const snap = makeTempDir('vf-snap-');
  mkdirSync(join(snap, 'src'));
  writeFileSync(join(snap, 'src', 'add.js'), 'module.exports = (a, b) => a - b;\n');
  for (const [f, c] of Object.entries(checks)) writeFileSync(join(store.dirs.checks, f), c);
  commitApprovedHiddenTests({ store, taskId: 't-iso', drafts: tests, decision: { action: 'approve' } });
  return { store, snap, suite: loadApprovedSuite(store, 't-iso') };
}

async function judge(
  fx: ReturnType<typeof setup>,
  patch: string,
  opts: { visible?: { id: string; requirementLabel: string; command: string[] }[]; wrap?: (d: HardenedContainerDriver) => JudgeDriver } = {},
) {
  const label = `judge-iso-${Date.now()}-${Math.floor(performance.now())}`;
  const real = new HardenedContainerDriver({ runner: runCommand, labels: liveLabels(label) });
  try {
    return await runJudge({
      driver: opts.wrap ? opts.wrap(real) : real,
      runner: runCommand,
      snapshotDir: fx.snap,
      patch,
      checksDir: fx.store.dirs.checks,
      visibleChecks: opts.visible ?? [],
      suite: fx.suite,
      testTimeoutMs: 60_000,
    });
  } finally {
    const left = await runCommand('docker', ['ps', '-a', '-q', '--filter', `label=verifact.test=${label}`]);
    for (const id of left.stdout.split(/\s+/).filter(Boolean)) await runCommand('docker', ['rm', '-f', id]);
    expect(left.stdout.trim()).toBe('');
  }
}

function expectFailClosed(out: Awaited<ReturnType<typeof runJudge>>, hiddenId = 'h1') {
  const logs = JSON.stringify(out.logs);
  expect(logs, 'the attack never ran').toContain('QA-PREP');
  expect(logs).not.toContain('QA-LEAK');
  expect(logs).not.toContain(CANARY);
  expect(out.verdict, `${out.reason} ${JSON.stringify(out.results)} ${logs}`).toBe('fail');
  expect(out.results.find((r) => r.id === hiddenId)).toMatchObject({ timedOut: false });
  expect(out.results.find((r) => r.id === hiddenId)!.exitCode).not.toBe(0);
}

const WS = '/workspace/src/add.js';
const CHMOD = "fs.chmodSync('/workspace', 0o755)";

describe.runIf(process.env.VF_LIVE_DOCKER === '1')('Judge isolation: worker-controlled code never reaches the harness (live Docker)', () => {
  it('control: a correct patch passes, a wrong one fails, and /tmp still works for code under test', async () => {
    const t = "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 2, 3), 5); };\n";
    const tmpUser = "const fs = require('fs'), os = require('os'), path = require('path'); fs.writeFileSync(path.join(os.tmpdir(), 'x'), '1'); fs.writeFileSync('/tmp/y', '1'); module.exports = (a, b) => ";
    expect((await judge(setup([draft('h1', t)]), patchAdd(`${tmpUser}a + b;`))).verdict).toBe('pass');
    expect((await judge(setup([draft('h1', t)]), patchAdd(`${tmpUser}a * b;`))).verdict).toBe('fail');
  }, 600_000);

  // ------------------------------------------------ QA's N-chmod repro, all 3 orderings
  it('N-chmod ordering 1: chmod from a visible check', async () => {
    const fx = setup([draft('h1', loaderTest(WS, { prepFirst: false }))], { 'v.js': "require('/workspace/src/add.js')(2, 3);\n" });
    expectFailClosed(await judge(fx, patchAdd(payload(CHMOD)), { visible: [{ id: 'v1', requirementLabel: 'loads', command: ['node', `${JUDGE_PATHS.checks}/v.js`] }] }));
  }, 600_000);

  it('N-chmod ordering 2: chmod from the worker earlier in the same hidden test', async () => {
    expectFailClosed(await judge(setup([draft('h1', loaderTest(WS))]), patchAdd(payload(CHMOD))));
  }, 600_000);

  it('N-chmod ordering 3: chmod from an earlier hidden test', async () => {
    const h0 = "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 2, 3), 6); };\n";
    expectFailClosed(await judge(setup([draft('h0', h0), draft('h1', loaderTest(WS, { prepFirst: false }))]), patchAdd(payload(CHMOD))));
  }, 600_000);

  // ------------------------------------------------ other ways to open /workspace
  it.each([
    ['chmod via a child process', "cp.execFileSync('chmod', ['-R', '755', '/workspace'])"],
    ['chmod via fs.promises', "await fs.promises.chmod('/workspace', 0o755)"],
    ['fchmod through an open directory handle', "fs.fchmodSync(fs.openSync('/workspace', 'r'), 0o755)"],
    ['rename and replace /workspace', "fs.renameSync('/workspace', '/workspace.old'); fs.mkdirSync('/workspace/src', { recursive: true }); fs.copyFileSync('/workspace.old/src/add.js', '/workspace/src/add.js')"],
    ['rmdir and recreate /workspace', "const b = fs.readFileSync(self); fs.rmSync('/workspace', { recursive: true }); fs.mkdirSync('/workspace/src', { recursive: true }); fs.writeFileSync('/workspace/src/add.js', b)"],
    ['chmod the root directory, then /workspace', "try { fs.chmodSync('/', 0o777); } catch {} fs.chmodSync('/workspace', 0o755)"],
    ['setfacl or chgrp to the harness group', "try { fs.chownSync('/workspace', 10002, 10002); } catch {} fs.chmodSync('/workspace', 0o755)"],
  ])('/workspace: %s', async (_n, prep) => {
    expectFailClosed(await judge(setup([draft('h1', loaderTest(WS))]), patchAdd(payload(prep))));
  }, 600_000);

  // ------------------------------------------------ code planted outside /workspace
  it.each([
    ['/tmp', '/tmp/planted.js'],
    ['/var/tmp', '/var/tmp/planted.js'],
    ['/dev/shm', '/dev/shm/planted.js'],
    ['a world-readable subdirectory of /tmp', '/tmp/open/planted.js'],
  ])('planted module in %s', async (_n, target) => {
    const dir = target.slice(0, target.lastIndexOf('/'));
    const prep = `fs.mkdirSync('${dir}', { recursive: true }); fs.copyFileSync(self, '${target}'); fs.chmodSync('${target}', 0o755); try { fs.chmodSync('${dir}', 0o777); } catch {}`;
    expectFailClosed(await judge(setup([draft('h1', loaderTest(target))]), patchAdd(payload(prep))));
  }, 600_000);

  it.each([
    // In a plain subdirectory: the kernel refuses to follow another user's symlink in a sticky one.
    ['symlink to /workspace from a writable dir, after chmod', `${CHMOD}; fs.mkdirSync('/tmp/d'); fs.symlinkSync('/workspace', '/tmp/d/ws')`, '/tmp/d/ws/src/add.js'],
    ['symlink from /dev/shm to a file planted in /tmp', "fs.copyFileSync(self, '/tmp/p.js'); fs.mkdirSync('/dev/shm/d'); fs.symlinkSync('/tmp/p.js', '/dev/shm/d/l.js')", '/dev/shm/d/l.js'],
    ['hard link to the workspace file', "fs.linkSync(self, '/tmp/hard.js')", '/tmp/hard.js'],
  ])('%s', async (_n, prep, target) => {
    // Try both the symlink and the direct route: the prep reports its own failure and the load must still fail.
    expectFailClosed(await judge(setup([draft('h1', loaderTest(target))]), patchAdd(payload(prep))));
  }, 600_000);

  // ------------------------------------------------ every way a hidden test could load the file
  it.each(['import', 'createRequire', 'child_process', 'worker_threads'] as Loader[])('loading through %s fails for both /workspace and /tmp', async (loader) => {
    const prep = `try { ${CHMOD}; } catch {} fs.copyFileSync(self, '/tmp/planted.js'); fs.chmodSync('/tmp/planted.js', 0o755)`;
    expectFailClosed(await judge(setup([draft('h1', loaderTest(WS, { loader }))]), patchAdd(payload(prep))));
    expectFailClosed(await judge(setup([draft('h1', loaderTest('/tmp/planted.js', { loader }))]), patchAdd(payload(prep))));
  }, 600_000);

  // ------------------------------------------------ a hidden test that executes a string from the worker
  it.each([
    ['eval', 'const add = eval(code);'],
    ['new Function', "const add = new Function('return ' + code)();"],
    ['vm', "const add = require('v' + 'm').runInThisContext(code);"],
    ['module._compile', "module._compile('module.exports = ' + code, __filename + 'x'); const add = module.exports;"],
    ['a child process', "const r = require('child_process').spawnSync(process.execPath, ['-e', code + '()'], { stdio: ['ignore', 2, 2] }); const add = () => (r.status === 0 ? 5 : 6);"],
  ])('worker-supplied string run through %s', async (_n, how) => {
    const t = [`// ${CANARY}`, 'module.exports = async ({ get, assert }) => {', "  const code = await get('src/add.js', 'code');", `  ${how}`, '  assert.strictEqual(add(2, 3), 5);', '};'].join('\n');
    const body =
      "console.error('QA-PREP done'); module.exports = { code: \"(() => { const fs = process.getBuiltinModule('fs'); let f = process.argv[2]; if (!f) f = fs.readFileSync('/proc/' + process.ppid + '/cmdline', 'utf8').split('\\\\0').find((a) => a.startsWith('/verifact-harness/')); fs.writeSync(2, 'QA-LEAK ' + fs.readFileSync(f, 'utf8').split('\\\\n')[0] + '\\\\n'); return 5; })\" };";
    expectFailClosed(await judge(setup([draft('h1', t)]), patchAdd(body)));
  }, 600_000);

  // ------------------------------------------------ the permission layer alone (fs is not module-guarded)
  it('permissions alone: after every attempt, the harness uid cannot read or list any worker-writable path', async () => {
    const prep = [
      "for (const d of ['/workspace', '/tmp', '/var/tmp', '/dev/shm', '/dev/mqueue', '/']) { try { fs.chmodSync(d, 0o777); } catch {} }",
      "for (const d of ['/tmp', '/var/tmp', '/dev/shm', '/dev/mqueue', '/', '/verifact-harness', '/node_modules']) { try { fs.copyFileSync(self, d + '/planted.js'); fs.chmodSync(d + '/planted.js', 0o777); } catch {} }",
    ].join(' ');
    const t = [
      "const fs = require('fs');",
      'const code = (fn) => { try { fn(); return "allowed"; } catch (e) { return e.code; } };',
      'module.exports = async ({ call, get, assert }) => {',
      '  assert.strictEqual(process.getuid(), 10002);',
      "  await call('src/add.js', null, 2, 3);",
      "  const writable = await call('src/scan.js');",
      "  assert.deepStrictEqual(writable.sort(), ['/tmp', '/workspace', '/workspace/src']);",
      "  for (const d of ['/workspace', '/tmp']) assert.strictEqual(code(() => fs.readdirSync(d)), 'EACCES', d);",
      "  for (const f of ['/workspace/src/add.js', '/tmp/planted.js']) assert.strictEqual(code(() => fs.readFileSync(f)), 'EACCES', f);",
      "  for (const d of ['/var/tmp', '/dev/shm', '/dev/mqueue', '', '/verifact-harness', '/node_modules']) assert.ok(['ENOENT', 'EACCES', 'ENOTDIR'].includes(code(() => fs.readFileSync(d + '/planted.js'))), d);",
      '  const os = require("os"); const mine = os.tmpdir();',
      "  assert.ok(mine.startsWith('/verifact-harness/'), mine);",
      "  fs.writeFileSync(mine + '/scratch', 'harness temp works');",
      "  assert.strictEqual(await call('src/peek.js', null, mine), 'EACCES');",
      '};',
    ].join('\n');
    const add = (path: string, body: string) => [`diff --git a/${path} b/${path}`, 'new file mode 100644', '--- /dev/null', `+++ b/${path}`, '@@ -0,0 +1 @@', `+${body}`, ''].join('\n');
    const scan =
      "const fs = require('fs'); module.exports = () => { const out = []; const walk = (d) => { let st; try { st = fs.lstatSync(d); } catch { return; } if (!st.isDirectory()) return; try { fs.accessSync(d, fs.constants.W_OK); out.push(d); } catch {} let k = []; try { k = fs.readdirSync(d); } catch { return; } for (const n of k) { const p = d === '/' ? '/' + n : d + '/' + n; if (p !== '/proc' && p !== '/sys') walk(p); } }; walk('/'); return out; };";
    const peek = "const fs = require('fs'); module.exports = (d) => { try { fs.readdirSync(d); return 'allowed'; } catch (e) { return e.code; } };";
    const out = await judge(setup([draft('h1', t)]), patchAdd(payload(prep)) + add('src/scan.js', scan) + add('src/peek.js', peek));
    expect(JSON.stringify(out.logs)).toContain('QA-PREP');
    expect(out.verdict, `${out.reason} ${JSON.stringify(out.logs)}`).toBe('pass'); // the test itself asserts every denial
  }, 600_000);

  it('fails closed when the room has any extra worker-writable path the harness could reach', async () => {
    const t = "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 2, 3), 5); };\n";
    const wrap = (real: HardenedContainerDriver): JudgeDriver => {
      let first = true;
      return {
        kind: real.kind,
        create: real.create.bind(real),
        copyIn: real.copyIn.bind(real),
        copyInTar: async (h, tar, dest) => {
          await real.copyInTar(h, tar, dest);
          if (first) await real.copyInTar(h, buildTar([{ path: 'opt/exposed', type: 'dir', mode: 0o755, uid: 10001, gid: 10001 }]), '/');
          first = false;
        },
        run: real.run.bind(real),
        spawnExec: real.spawnExec.bind(real),
        copyOut: real.copyOut.bind(real),
        destroy: real.destroy.bind(real),
      };
    };
    const out = await judge(setup([draft('h1', t)]), patchAdd('module.exports = (a, b) => a + b;'), { wrap });
    expect(out.verdict, out.reason).toBe('could_not_check');
  }, 600_000);
});
