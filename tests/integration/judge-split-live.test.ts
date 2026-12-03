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
 * PR #5 slice 2 in real rooms: what commands may keep doing, what they are refused, and what cleanup must guarantee.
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
/** What the hidden test printed after `tag` in its first attempt, parsed. */
const printed = (o: Awaited<ReturnType<typeof runJudge>>, tag: string): unknown => {
  const line = o.logs.flatMap((l) => l.stderr.split('\n')).find((l) => l.startsWith(`${tag} `));
  expect(line, why(o)).toBeDefined();
  return JSON.parse(line!.slice(tag.length + 1));
};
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

// A test here that expects `pass` asserts something from the repository: one that also holds in an empty workspace is
// could_not_check.
describe.runIf(process.env.VF_LIVE_DOCKER === '1')('out-of-process split, ordinary behaviour (live Docker)', () => {
  it('a command runs as 10003:10001 and the code host as 10001:10001', async () => {
    const o = await judge(
      [['h1', "const r = await exec(['sh', '-c', 'echo $(id -u):$(id -g)']);", "assert.strictEqual(r.stdout, '10003:10001\\n');", "assert.strictEqual(await call('src/who.js', null), '10001:10001');"]],
      { 'src/who.js': "module.exports = () => process.getuid() + ':' + process.getgid();" },
    );
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);

  // Allowed on 31389ba, where the code host starts the command itself. Permission questions only (signal 0, open and
  // close, list, read a link): nothing is sent or written to a process.
  // The code host reads its requests from fd 0 and writes its replies to fd 1. Its memory is not asked about: the
  // kernel refuses that on 31389ba too, so it would say nothing about the split.
  const ACCESS = `const fs = require('fs'), cp = require('child_process');
const ask = (f) => { try { f(); return 'allowed'; } catch (e) { return e.code; } };
const open = (p, mode) => ask(() => fs.closeSync(fs.openSync(p, mode | fs.constants.O_NONBLOCK)));
const access = (pid) => ({
  signal: ask(() => process.kill(pid, 0)),
  fdList: ask(() => fs.readdirSync('/proc/' + pid + '/fd')),
  requestRead: open('/proc/' + pid + '/fd/0', fs.constants.O_RDONLY),
  requestWrite: open('/proc/' + pid + '/fd/0', fs.constants.O_WRONLY),
  replyRead: open('/proc/' + pid + '/fd/1', fs.constants.O_RDONLY),
  replyWrite: open('/proc/' + pid + '/fd/1', fs.constants.O_WRONLY),
  env: ask(() => fs.readFileSync('/proc/' + pid + '/environ')),
  cwdLink: ask(() => fs.readlinkSync('/proc/' + pid + '/cwd')),
  cwdList: ask(() => fs.readdirSync('/proc/' + pid + '/cwd')),
});
const argv = (pid) => { try { return fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0'); } catch { return []; } };
const codeHosts = fs.readdirSync('/proc').filter((n) => /^\\d+$/.test(n) && argv(n).includes('/verifact-runtime/worker.js')).map(Number);
const sibling = cp.spawn('sleep', ['30'], { stdio: 'ignore' }); // fd 0 and 1 on /dev/null
const report = { own: access(sibling.pid), codeHosts: codeHosts.map(access), parent: process.ppid };
sibling.kill('SIGKILL');
console.log(JSON.stringify(report));`;
  const every = (answer: string, signal = answer) => ({ signal, fdList: answer, requestRead: answer, requestWrite: answer, replyRead: answer, replyWrite: answer, env: answer, cwdLink: answer, cwdList: answer });
  it('a command is refused the code host: signal, descriptors, request and reply pipes, environment and working directory', async () => {
    const o = await judge(
      [['h1', "await call('src/add.js', null, 0, 0);", "const r = await exec(['node', 'src/access.js']);", "process.stderr.write('VF-ACCESS ' + r.stdout);", 'assert.match(r.stdout, /codeHosts/);']],
      { 'src/access.js': ACCESS },
    );
    const report = printed(o, 'VF-ACCESS') as { own: unknown; codeHosts: unknown[]; parent: number };
    // Control: the same questions about another process of the command's own uid are all answered yes.
    expect(report.own).toEqual(every('allowed'));
    // Exactly one code host was found, and every question about it is refused.
    expect(report.codeHosts).toEqual([every('EACCES', 'EPERM')]);
    expect(report.parent).toBe(0);
  }, 600_000);

  it('a directory made with mkdtemp is private to its maker: a call and a command are refused each other\'s', async () => {
    const mk = "const fs = require('fs'), os = require('os'), path = require('path'); const make = () => { const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 't-')), 'f'); fs.writeFileSync(f, 'made'); return f; }; exports.make = make; exports.read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return e.code; } }; if (require.main === module) console.log(make());";
    const o = await judge(
      [['h1',
        "const mine = await call('src/mk.js', 'make');",
        "const a = await exec(['sh', '-c', 'cat \"$1\" 2>&1; true', 'x', mine]);",
        "const b = await exec(['node', 'src/mk.js']);",
        "const got = await call('src/mk.js', 'read', b.stdout.trim());",
        "process.stderr.write('VF-TMP ' + JSON.stringify([a.stdout, got]) + '\\n');",
        'assert.ok(a.stdout && got);']],
      { 'src/mk.js': mk },
    );
    expect(printed(o, 'VF-TMP')).toEqual([expect.stringMatching(/Permission denied/), 'EACCES']);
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
    const o = await judge([['h1', "const r = await exec(['cat'], { input: 'h\\u00e9llo\\n' });", "assert.strictEqual(r.stdout, 'h\\u00e9llo\\n');", ADD5]]);
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);

  it('output just under 16 MB is kept whole', async () => {
    const n = 15 * 1024 * 1024;
    const o = await judge([['h1', `const b = await exec(['node', '-e', "process.stdout.write('x'.repeat(${n}))"]);`, `assert.strictEqual(b.stdout.length, ${n});`, ADD5]]);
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
    const o = await judge([['h1', "const r = await exec(['sh', '-c', 'echo bad >&2; exit 3']);", 'assert.strictEqual(r.code, 3);', "assert.strictEqual(r.stderr, 'bad\\n');", ADD5]]);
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
    const o = await judge([['h1', `const r = await exec(['sh', '-c', ${JSON.stringify(look)}]);`, "assert.strictEqual(r.stdout, '0\\n0\\n');", ADD5]]);
    expect(o.verdict, why(o)).toBe('pass');
  }, 600_000);
});
