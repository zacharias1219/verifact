import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ApprovedSuite } from '../../src/examiner/examiner-room.js';
import { runJudge } from '../../src/judge/judge-room.js';
import type { JudgeDriver } from '../../src/judge/judge-room.js';
import { HardenedContainerDriver } from '../../src/rooms/hardened-container-driver.js';
import { runCommand } from '../../src/util/exec.js';
import { buildTar } from '../../src/util/tar.js';
import { cleanupTempDirs, makeTempDir } from '../helpers.js';

/**
 * PR #5 slice 2, ordinary behaviour in real rooms: what commands may keep doing, and what cleanup must guarantee.
 * The adversarial escapes are written by Red Team and are not in this file.
 */

afterEach(cleanupTempDirs);

type T = [id: string, ...lines: string[]];
async function judge(tests: T[], files: Record<string, string> = {}, wrap: (d: HardenedContainerDriver) => JudgeDriver = (d) => d) {
  const snap = makeTempDir('vf-snap-');
  mkdirSync(join(snap, 'src'));
  for (const [f, c] of Object.entries({ 'src/add.js': 'module.exports = (a, b) => a + b;\n', ...files })) writeFileSync(join(snap, f), c);
  // Built directly: draft rules are tested elsewhere.
  const list = tests.map(([id]) => ({ id, requirementLabel: `requirement ${id}`, filename: `${id}.test.js`, sha256: '0'.repeat(64) }));
  const suite: ApprovedSuite = { schema: 'verifact.hidden-suite/v2', taskId: 't-sp', decision: 'approve', expectedCount: list.length, tests: list, suiteDigest: '0'.repeat(64) };
  const contents = new Map(tests.map(([id, ...lines]) => [`${id}.test.js`, Buffer.from(`module.exports = async ({ call, get, exec, assert }) => {\n${lines.join('\n')}\n};\n`)]));
  const label = `judge-sp-${Date.now()}-${Math.floor(performance.now())}`;
  const real = new HardenedContainerDriver({ runner: runCommand, labels: { 'verifact.test': label } });
  try {
    return await runJudge({ driver: wrap(real), runner: runCommand, snapshotDir: snap, patch: null, visibleChecks: [], suite: { suite, files: contents }, testTimeoutMs: 60_000 });
  } finally {
    const left = await runCommand('docker', ['ps', '-a', '-q', '--filter', `label=verifact.test=${label}`]);
    for (const id of left.stdout.split(/\s+/).filter(Boolean)) await runCommand('docker', ['rm', '-f', id]);
    expect(left.stdout.trim()).toBe('');
  }
}
const why = (o: Awaited<ReturnType<typeof runJudge>>) => `${o.reason} ${JSON.stringify(o.results)} ${JSON.stringify(o.logs)}`;
const ADD5 = "assert.strictEqual(await call('src/add.js', null, 2, 3), 5);";

/** The real driver with one method replaced. */
const replacing = (over: (d: HardenedContainerDriver) => Partial<JudgeDriver>) => (d: HardenedContainerDriver): JudgeDriver => ({
  kind: d.kind,
  create: d.create.bind(d),
  copyIn: d.copyIn.bind(d),
  copyInTar: d.copyInTar.bind(d),
  run: d.run.bind(d),
  spawnExec: d.spawnExec.bind(d),
  copyOut: d.copyOut.bind(d),
  destroy: d.destroy.bind(d),
  ...over(d),
});

describe.runIf(process.env.VF_LIVE_DOCKER === '1')('out-of-process split, ordinary behaviour (live Docker)', () => {
  it('a command runs as 10003:10001 and the code host as 10001:10001', async () => {
    const o = await judge(
      [['h1', "const r = await exec(['sh', '-c', 'echo $(id -u):$(id -g)']);", "assert.strictEqual(r.stdout, '10003:10001\\n');", "assert.strictEqual(await call('src/who.js', null), '10001:10001');"]],
      { 'src/who.js': "module.exports = () => process.getuid() + ':' + process.getgid();" },
    );
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);

  it('a command can rewrite a submitted file and write into a submitted directory', async () => {
    const o = await judge([['h1', "const r = await exec(['sh', '-c', 'echo \"module.exports = () => 7;\" > src/gen.js && echo 1 > src/new.txt && echo done']);", "assert.strictEqual(r.stdout, 'done\\n');", "assert.strictEqual(await call('src/gen.js', null), 7);"]], { 'src/gen.js': 'module.exports = () => 0;\n' });
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);

  it('the code host and commands can rewrite files and remove directories the other created', async () => {
    const lib = "const fs = require('fs'); exports.make = () => { fs.mkdirSync('a/b', { recursive: true }); fs.writeFileSync('a/b/f', 'host'); return 'made'; }; exports.edit = () => { fs.appendFileSync('c/d/f', '+host'); fs.rmSync('c/d/g'); return fs.readFileSync('c/d/f', 'utf8'); };";
    const o = await judge(
      [['h1',
        "assert.strictEqual(await call('src/lib.js', 'make'), 'made');",
        "const r = await exec(['sh', '-c', 'echo -n +cmd >> a/b/f && cat a/b/f && rm -r a && mkdir -p c/d && echo -n cmd > c/d/f && echo x > c/d/g']);",
        "assert.strictEqual(r.stdout, 'host+cmd');",
        "assert.strictEqual(await call('src/lib.js', 'edit'), 'cmd+host');"]],
      { 'src/lib.js': lib },
    );
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);

  it('a server started by one command still answers a later command and a later call', async () => {
    const server = "require('http').createServer((q, s) => s.end('pong')).listen(45455, '127.0.0.1');";
    const o = await judge(
      [['h1',
        "await exec(['sh', '-c', 'node src/server.js >/dev/null 2>&1 & for i in $(seq 50); do wget -qO- http://127.0.0.1:45455/ >/dev/null 2>&1 && break; sleep 0.1; done']);",
        "const r = await exec(['wget', '-qO-', 'http://127.0.0.1:45455/']);",
        "assert.strictEqual(r.stdout, 'pong');",
        "assert.strictEqual(await call('src/get.js', null), 'pong');"]],
      { 'src/server.js': server, 'src/get.js': "module.exports = async () => (await fetch('http://127.0.0.1:45455/')).text();" },
    );
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);

  it('stdin reaches the command', async () => {
    const o = await judge([['h1', "const r = await exec(['cat'], { input: 'h\\u00e9llo\\n' });", "assert.strictEqual(r.stdout, 'h\\u00e9llo\\n');"]]);
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);

  it('output just under 16 MB is kept whole', async () => {
    const n = 15 * 1024 * 1024;
    const o = await judge([['h1', `const b = await exec(['node', '-e', "process.stdout.write('x'.repeat(${n}))"]);`, `assert.strictEqual(b.stdout.length, ${n});`]]);
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);

  it.each([
    ['killed by a signal', "['sh', '-c', 'kill -9 $$']", ''],
    ['aborted', "['node', '-e', 'process.abort()']", ''],
    ['not found', "['no-such-program-vf']", ''],
    ['not executable', "['/workspace/src/add.js']", ''],
    ['past its timeout', "['sleep', '300']", ', { timeoutMs: 1000 }'],
    ['past the 16 MB limit', "['node', '-e', \"process.stdout.write('x'.repeat(17 * 1024 * 1024))\"]", ''],
  ])('Defect O: a command %s is a fault, also for a test that expects failure', async (_n, cmd, opts) => {
    const o = await judge([['h1', `const r = await exec(${cmd}${opts});`, 'assert.notStrictEqual(r.code, 0);', "assert.strictEqual(r.stdout, '');"]]);
    expect(o.verdict, why(o)).toBe('fail');
    expect(o.results, why(o)).toMatchObject([{ id: 'h1', exitCode: 2, timedOut: false }]);
  }, 600_000);

  it('an ordinary non-zero exit is still an exit code', async () => {
    const o = await judge([['h1', "const r = await exec(['sh', '-c', 'echo bad >&2; exit 3']);", 'assert.strictEqual(r.code, 3);', "assert.strictEqual(r.stderr, 'bad\\n');"]]);
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);

  // Reads only names and owners of running processes.
  const PS = "const fs = require('fs'); module.exports = () => fs.readdirSync('/proc').filter((n) => /^\\d+$/.test(n)).map((n) => { try { return fs.readFileSync('/proc/' + n + '/cmdline', 'utf8').split('\\0').join(' ').trim(); } catch { return ''; } }).filter((c) => c.includes('sleep 29'));";
  it('a command that timed out is not running in the next test', async () => {
    const o = await judge(
      [
        ['h0', "const r = await exec(['sleep', '299'], { timeoutMs: 1000 });", 'assert.ok(r);'],
        ['h1', "assert.deepStrictEqual(await call('src/ps.js', null), []);"],
      ],
      { 'src/ps.js': PS },
    );
    expect(o.results, why(o)).toMatchObject([{ id: 'h0', exitCode: 2 }, { id: 'h1', exitCode: 0 }]);
  }, 600_000);

  it('a command that is still running when its test ends is not running in the next test', async () => {
    const o = await judge(
      [
        ['h0', "exec(['sleep', '298']).catch(() => {});", 'await new Promise((r) => setTimeout(r, 1500));', 'assert.ok(false);'],
        ['h1', "assert.deepStrictEqual(await call('src/ps.js', null), []);"],
      ],
      { 'src/ps.js': PS },
    );
    expect(o.results, why(o)).toMatchObject([{ id: 'h0', exitCode: 1 }, { id: 'h1', exitCode: 0 }]);
  }, 600_000);

  it('private directories left by a command and by the code host are gone in the next test', async () => {
    const o = await judge(
      [
        ['h0', "const r = await exec(['sh', '-c', 'umask 077; for d in /tmp/c /workspace/c; do mkdir -p $d/x && echo 1 > $d/x/f && chmod 000 $d/x; done; echo ok']);", "assert.strictEqual(r.stdout, 'ok\\n');", "assert.strictEqual(await call('src/keep.js', null), 1);"],
        ['h1', "assert.deepStrictEqual(await call('src/ls.js', null), [['src'], []]);"],
      ],
      {
        'src/keep.js': "const fs = require('fs'); module.exports = () => { for (const d of ['/tmp/h', '/workspace/h']) { fs.mkdirSync(d + '/x', { recursive: true }); fs.writeFileSync(d + '/x/f', '1'); fs.chmodSync(d + '/x', 0); fs.chmodSync(d, 0o700); } return 1; };",
        'src/ls.js': "const fs = require('fs'); module.exports = () => [fs.readdirSync('/workspace'), fs.readdirSync('/tmp')];",
      },
    );
    expect(o.results, why(o)).toMatchObject([{ id: 'h0', exitCode: 0 }, { id: 'h1', exitCode: 0 }]);
  }, 600_000);

  it.each([['/workspace'], ['/tmp']])('a leftover in %s that no untrusted uid can remove is could_not_check', async (where) => {
    let planted = false;
    const wrap = replacing((d) => ({
      run: async (h, cmd, o) => {
        if (!planted && cmd.join(' ').includes('find /workspace')) {
          planted = true;
          const dir = `${where.slice(1)}/stuck`;
          await d.copyInTar(h, buildTar([{ path: dir, type: 'dir', mode: 0o755, uid: 0, gid: 0 }, { path: `${dir}/f`, type: 'file', mode: 0o644, uid: 0, gid: 0, data: Buffer.from('1') }]), '/');
        }
        return d.run(h, cmd, o);
      },
    }));
    const o = await judge([['h1', ADD5]], {}, wrap);
    expect(planted).toBe(true);
    expect(o.verdict, why(o)).toBe('could_not_check');
  }, 600_000);

  it.each([
    ['code host', '10001:10001'],
    ['command', '10003:10001'],
    ['harness', '10002:10002'],
  ])('a process of the %s uid that is still there when the workspace is verified is could_not_check', async (_n, user) => {
    const wrap = replacing((d) => ({
      run: async (h, cmd, o) => {
        if (cmd[2] === 'verify-workspace') {
          d.spawnExec(h, ['sleep', '297'], { user });
          await new Promise((r) => setTimeout(r, 1000));
        }
        return d.run(h, cmd, o);
      },
    }));
    const o = await judge([['h1', ADD5]], {}, wrap);
    expect(o.verdict, why(o)).toBe('could_not_check');
  }, 600_000);

  it('a file owned by the command uid outside its trees fails the lockdown', async () => {
    const wrap = replacing((d) => ({
      run: async (h, cmd, o) => {
        if (cmd[2] === 'lockdown') await d.copyInTar(h, buildTar([{ path: 'opt/mine', type: 'file', mode: 0o600, uid: 10003, gid: 10001, data: Buffer.from('1') }]), '/');
        return d.run(h, cmd, o);
      },
    }));
    const o = await judge([['h1', ADD5]], {}, wrap);
    expect(o.verdict, why(o)).toBe('could_not_check');
  }, 600_000);

  it('the umask opens nothing outside /workspace and /tmp to either untrusted uid', async () => {
    const audit = "const fs = require('fs'); const bad = []; const walk = (p) => { if (['/proc', '/sys', '/workspace', '/tmp'].includes(p)) return; let s; try { s = fs.lstatSync(p); } catch { return; } if (s.isSymbolicLink() || s.isCharacterDevice()) return; try { fs.accessSync(p, 2); bad.push(p); } catch {} if (s.isDirectory()) { let n = []; try { n = fs.readdirSync(p); } catch {} for (const x of n) walk(p === '/' ? '/' + x : p + '/' + x); } }; walk('/'); module.exports = () => bad; if (require.main === module) console.log(JSON.stringify(bad));";
    const o = await judge([['h1', "const r = await exec(['node', 'src/audit.js']);", "assert.strictEqual(r.stdout, '[]\\n');", "assert.deepStrictEqual(await call('src/audit.js', null), []);"]], { 'src/audit.js': audit });
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);

  it('the broker and the harness offer nothing to connect to: no IP socket and no named unix socket in the room', async () => {
    const look = "cat /proc/net/tcp /proc/net/tcp6 /proc/net/udp /proc/net/udp6 2>/dev/null | grep -vc local_address; awk 'NR > 1 && NF > 7' /proc/net/unix | wc -l";
    const o = await judge([['h1', `const r = await exec(['sh', '-c', ${JSON.stringify(look)}]);`, "assert.strictEqual(r.stdout, '0\\n0\\n');"]]);
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);
});
