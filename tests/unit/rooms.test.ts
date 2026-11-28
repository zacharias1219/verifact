import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EGRESS_ALIAS,
  EGRESS_PORT,
  HardenedContainerDriver,
  assertNoForbiddenDockerArgs,
} from '../../src/rooms/hardened-container-driver.js';
import { assertSafeCopiedTree, assertSafeHostSource, assertSafeRoomPath } from '../../src/rooms/transfer.js';
import { ROOM_ROLES, validateRoomEnv } from '../../src/rooms/types.js';
import type { ExecResult, CommandRunner } from '../../src/util/exec.js';
import { cleanupTempDirs, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);

describe('room contract', () => {
  it('has exactly the four strict roles', () => {
    expect(ROOM_ROLES).toEqual(['examiner', 'prep', 'builder', 'judge']);
  });

  it('allows only allowlisted, secret-free env keys', () => {
    expect(validateRoomEnv({ LANG: 'C.UTF-8', CI: '1', VF_TASK_ID: 't-1', NODE_ENV: 'test' })).toEqual({
      LANG: 'C.UTF-8',
      CI: '1',
      VF_TASK_ID: 't-1',
      NODE_ENV: 'test',
    });
  });

  it.each([
    ['SSH_AUTH_SOCK', '/tmp/agent.sock'],
    ['ANTHROPIC_API_KEY', 'sk-ant-x'],
    ['OPENAI_API_KEY', 'sk-x'],
    ['GITHUB_TOKEN', 'ghp_x'],
    ['AWS_SECRET_ACCESS_KEY', 'x'],
    ['HTTPS_PROXY', 'http://evil:1'],
    ['ANTHROPIC_BASE_URL', 'http://evil'],
    ['DOCKER_HOST', 'tcp://x'],
    ['lang', 'x'],
    ['LANG', 'a\nINJECT=1'],
  ])('rejects env %s', (k, v) => {
    expect(() => validateRoomEnv({ [k]: v })).toThrow(/env/i);
  });
});

describe('transfer validation', () => {
  it.each(['/work', '/work/sub/file.txt', '/deps/node_modules', '/verifact-judge/hidden'])('accepts room path %s', (p) => {
    expect(() => assertSafeRoomPath(p)).not.toThrow();
  });

  it.each(['work', './work', '/work/../etc', '/..', '/work/..', 'C:\\x', '/a:b', '/a b', '/a\nb', '', '/a\\b', '//host/share'])(
    'rejects room path %j',
    (p) => {
      expect(() => assertSafeRoomPath(p)).toThrow(/room path/i);
    },
  );

  it('accepts a plain host directory tree', () => {
    const d = makeTempDir();
    mkdirSync(join(d, 'a', 'b'), { recursive: true });
    writeFileSync(join(d, 'a', 'b', 'f.txt'), 'x');
    expect(() => assertSafeHostSource(d)).not.toThrow();
  });

  it('rejects a host source containing a symlink or junction anywhere in the tree', () => {
    const d = makeTempDir();
    const outside = makeTempDir('vf-outside-');
    mkdirSync(join(d, 'a'));
    symlinkSync(outside, join(d, 'a', 'escape'), 'junction');
    expect(() => assertSafeHostSource(d)).toThrow(/symlink/i);
  });

  it('rejects a host source that is itself a link or is missing', () => {
    const outside = makeTempDir('vf-outside-');
    const link = join(makeTempDir(), 'l');
    symlinkSync(outside, link, 'junction');
    expect(() => assertSafeHostSource(link)).toThrow(/symlink/i);
    expect(() => assertSafeHostSource(join(outside, 'missing'))).toThrow(/does not exist/i);
  });

  it('removes a copied-out tree that contains a link and fails closed', () => {
    const d = join(makeTempDir(), 'out');
    mkdirSync(d);
    writeFileSync(join(d, 'ok.txt'), 'x');
    symlinkSync(makeTempDir('vf-outside-'), join(d, 'evil'), 'junction');
    expect(() => assertSafeCopiedTree(d)).toThrow(/symlink/i);
    expect(existsSync(d)).toBe(false);
  });
});

interface Call {
  cmd: string;
  args: string[];
  input?: string | undefined;
  timeoutMs?: number | undefined;
}

/** Minimal fake docker CLI: records every call; `fail` makes a matching subcommand fail. */
function fakeDocker(opts: { fail?: (args: string[]) => boolean; onCp?: (args: string[]) => void; timeoutExec?: boolean } = {}) {
  const calls: Call[] = [];
  const runner: CommandRunner = async (cmd, args, o) => {
    calls.push({ cmd, args, input: o?.input === undefined ? undefined : String(o.input), timeoutMs: o?.timeoutMs });
    const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
    if (opts.fail?.(args)) return { code: 1, stdout: '', stderr: 'boom' };
    switch (args[0]) {
      case 'create':
        return ok('c0ffee\n');
      case 'exec':
        if (opts.timeoutExec) return { code: null, stdout: '', stderr: 'timed out after 10ms', timedOut: true };
        return ok('hello\n');
      case 'cp':
        opts.onCp?.(args);
        return ok();
      default:
        return ok();
    }
  };
  return { runner, calls, sub: (name: string) => calls.filter((c) => c.args[0] === name) };
}

describe('HardenedContainerDriver', () => {
  const SECURITY = ['--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=256', '--memory=2g'];

  it('creates a judge room with --network=none, hardening flags, no mounts, and no proxy or secrets', async () => {
    const d = fakeDocker();
    const driver = new HardenedContainerDriver({ runner: d.runner });
    const h = await driver.create({ role: 'judge', image: 'node:22-alpine', env: { LANG: 'C.UTF-8' } });
    const create = d.sub('create');
    expect(create).toHaveLength(1);
    const args = create[0]!.args;
    for (const f of SECURITY) expect(args).toContain(f);
    expect(args).toContain('--network=none');
    expect(args.join(' ')).not.toMatch(/(^| )(-v|--volume|--mount|--volumes-from)( |=|$)/);
    expect(args.join(' ')).not.toMatch(/PROXY|ANTHROPIC|TOKEN|SSH_AUTH_SOCK/i);
    expect(d.sub('network')).toHaveLength(0);
    expect(d.sub('start')).toHaveLength(1);
    expect(h.role).toBe('judge');
    expect(d.calls.every((c) => c.cmd === 'docker')).toBe(true);
  });

  it('refuses egress for a judge room before any docker call', async () => {
    const d = fakeDocker();
    const driver = new HardenedContainerDriver({ runner: d.runner });
    await expect(driver.create({ role: 'judge', image: 'node:22-alpine', egress: { proxyPort: 4000, token: 't'.repeat(64) } })).rejects.toThrow(/judge/i);
    expect(d.calls).toHaveLength(0);
  });

  it('defaults a non-judge room without egress to --network=none', async () => {
    const d = fakeDocker();
    await new HardenedContainerDriver({ runner: d.runner }).create({ role: 'builder', image: 'node:22-alpine' });
    expect(d.sub('create')[0]!.args).toContain('--network=none');
  });

  it('puts a builder on a per-room internal network whose only exit is a secret-free relay to the host proxy', async () => {
    const d = fakeDocker();
    const token = 'a'.repeat(64);
    const driver = new HardenedContainerDriver({ runner: d.runner });
    const h = await driver.create({ role: 'builder', image: 'node:22-alpine', egress: { proxyPort: 45678, token } });
    const netCreate = d.calls.find((c) => c.args[0] === 'network' && c.args[1] === 'create')!;
    expect(netCreate.args).toContain('--internal');
    const net = netCreate.args[netCreate.args.length - 1]!;
    expect(h.network).toBe(net);

    const [gate, room] = d.sub('create');
    // Relay: hardened, default bridge only, forwards to host.docker.internal:<proxyPort>, holds no token.
    for (const f of ['--cap-drop=ALL', '--security-opt=no-new-privileges', '--read-only']) expect(gate!.args).toContain(f);
    expect(gate!.args.join(' ')).toContain('host.docker.internal');
    expect(gate!.args.join(' ')).toContain('45678');
    expect(gate!.args.join(' ')).not.toContain(token);
    const connectCall = d.calls.find((c) => c.args[0] === 'network' && c.args[1] === 'connect')!;
    expect(connectCall.args).toEqual(['network', 'connect', '--alias', EGRESS_ALIAS, net, h.gate]);

    // Room: hardened, internal network, proxy vars point at the relay, session token only.
    for (const f of SECURITY) expect(room!.args).toContain(f);
    expect(room!.args).toContain(`--network=${net}`);
    const env = room!.args.filter((_, i, a) => a[i - 1] === '--env');
    expect(env).toContain(`HTTPS_PROXY=http://vf:${token}@${EGRESS_ALIAS}:${EGRESS_PORT}`);
    expect(env).toContain(`ANTHROPIC_BASE_URL=http://${EGRESS_ALIAS}:${EGRESS_PORT}`);
    expect(env).toContain(`ANTHROPIC_AUTH_TOKEN=${token}`);
    expect(env).toContain(`NO_PROXY=${EGRESS_ALIAS}`);
    expect(env.some((e) => e.startsWith('ANTHROPIC_API_KEY='))).toBe(false);
    expect(env.some((e) => e.startsWith('SSH_AUTH_SOCK='))).toBe(false);
    expect(room!.args.join(' ')).not.toMatch(/(^| )(-v|--volume|--mount)( |=|$)/);
  });

  it.each([['UPPER:latest'], ['node:22 alpine'], ['--privileged'], ['']])('rejects image %j', async (image) => {
    const d = fakeDocker();
    await expect(new HardenedContainerDriver({ runner: d.runner }).create({ role: 'judge', image })).rejects.toThrow(/image/i);
    expect(d.calls).toHaveLength(0);
  });

  it('rejects secret env before any docker call', async () => {
    const d = fakeDocker();
    await expect(
      new HardenedContainerDriver({ runner: d.runner }).create({ role: 'builder', image: 'node:22-alpine', env: { ANTHROPIC_API_KEY: 'sk' } }),
    ).rejects.toThrow(/env/i);
    expect(d.calls).toHaveLength(0);
  });

  it('cleans up room, relay, and network when a later create step fails', async () => {
    const d = fakeDocker({ fail: (a) => a[0] === 'start' && a[1]?.endsWith('-room') === true });
    const driver = new HardenedContainerDriver({ runner: d.runner });
    await expect(driver.create({ role: 'builder', image: 'node:22-alpine', egress: { proxyPort: 4000, token: 'b'.repeat(64) } })).rejects.toThrow();
    const rm = d.sub('rm').map((c) => c.args);
    expect(rm.some((a) => a[1] === '-f' && a[2]?.endsWith('-room'))).toBe(true);
    expect(rm.some((a) => a[1] === '-f' && a[2]?.endsWith('-gate'))).toBe(true);
    expect(d.calls.some((c) => c.args[0] === 'network' && c.args[1] === 'rm')).toBe(true);
  });

  it('runs commands via docker exec with the room user/workdir and allowlisted env only', async () => {
    const d = fakeDocker();
    const driver = new HardenedContainerDriver({ runner: d.runner });
    const h = await driver.create({ role: 'judge', image: 'node:22-alpine' });
    const r = await driver.run(h, ['node', '-v'], { timeoutMs: 5000, user: 'node', workdir: '/work', env: { CI: '1' }, input: 'in' });
    expect(r).toEqual({ exitCode: 0, stdout: 'hello\n', stderr: '', timedOut: false });
    const exec = d.sub('exec')[0]!;
    expect(exec.args).toEqual(['exec', '-i', '-u', 'node', '-w', '/work', '--env', 'CI=1', h.id, 'node', '-v']);
    expect(exec.timeoutMs).toBe(5000);
    await expect(driver.run(h, ['sh'], { timeoutMs: 1000, env: { GITHUB_TOKEN: 'x' } })).rejects.toThrow(/env/i);
  });

  it('kills and removes the room on a run timeout', async () => {
    const d = fakeDocker({ timeoutExec: true });
    const driver = new HardenedContainerDriver({ runner: d.runner });
    const h = await driver.create({ role: 'judge', image: 'node:22-alpine' });
    const r = await driver.run(h, ['sleep', '99'], { timeoutMs: 10 });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBeNull();
    expect(d.sub('rm').some((c) => c.args.includes(h.id))).toBe(true);
    await expect(driver.run(h, ['true'], { timeoutMs: 10 })).rejects.toThrow(/destroyed/i);
  });

  it('destroy removes room, relay, and network and is idempotent', async () => {
    const d = fakeDocker();
    const driver = new HardenedContainerDriver({ runner: d.runner });
    const h = await driver.create({ role: 'prep', image: 'node:22-alpine', egress: { proxyPort: 4000, token: 'c'.repeat(64) } });
    await driver.destroy(h);
    await driver.destroy(h);
    const rmTargets = d.sub('rm').map((c) => c.args[2]);
    expect(rmTargets).toContain(h.id);
    expect(rmTargets).toContain(h.gate);
    expect(d.calls.filter((c) => c.args[0] === 'network' && c.args[1] === 'rm').map((c) => c.args[2])).toContain(h.network);
  });

  it('copies in only validated host trees to validated absolute room paths via docker cp', async () => {
    const d = fakeDocker();
    const driver = new HardenedContainerDriver({ runner: d.runner });
    const h = await driver.create({ role: 'judge', image: 'node:22-alpine' });
    const src = makeTempDir();
    writeFileSync(join(src, 'a.txt'), 'x');
    await driver.copyIn(h, src, '/work');
    expect(d.sub('cp')[0]!.args).toEqual(['cp', src, `${h.id}:/work`]);

    const bad = makeTempDir();
    symlinkSync(makeTempDir('vf-outside-'), join(bad, 'l'), 'junction');
    await expect(driver.copyIn(h, bad, '/work')).rejects.toThrow(/symlink/i);
    await expect(driver.copyIn(h, src, '/work/../etc')).rejects.toThrow(/room path/i);
    expect(d.sub('cp')).toHaveLength(1);
  });

  it('copies out into a fresh host path and fails closed (deleting it) if the room planted a link', async () => {
    const dest = join(makeTempDir(), 'out');
    const d = fakeDocker({
      onCp: (a) => {
        const target = a[2]!;
        mkdirSync(target);
        writeFileSync(join(target, 'result.json'), '{}');
        symlinkSync(makeTempDir('vf-outside-'), join(target, 'evil'), 'junction');
      },
    });
    const driver = new HardenedContainerDriver({ runner: d.runner });
    const h = await driver.create({ role: 'judge', image: 'node:22-alpine' });
    await expect(driver.copyOut(h, '/work/out', dest)).rejects.toThrow(/symlink/i);
    expect(existsSync(dest)).toBe(false);
  });

  it('keeps a room destroyable when cleanup partly fails, so destroy() can be retried (QA PR #2 low item 2)', async () => {
    let failRm = true;
    const d = fakeDocker({ fail: (a) => a[0] === 'rm' && a[2]?.endsWith('-gate') === true && failRm });
    const driver = new HardenedContainerDriver({ runner: d.runner });
    const h = await driver.create({ role: 'builder', image: 'node:22-alpine', egress: { proxyPort: 4000, token: 'd'.repeat(64) } });
    await expect(driver.destroy(h)).rejects.toThrow(/cleanup failed/i);
    expect(h.destroyed).toBe(false);
    failRm = false;
    await driver.destroy(h);
    expect(h.destroyed).toBe(true);
    expect(d.sub('rm').filter((c) => c.args[2] === h.gate)).toHaveLength(2);
    expect(d.calls.filter((c) => c.args[0] === 'network' && c.args[1] === 'rm')).toHaveLength(2);
  });

  it('refuses to copy out over an existing host path', async () => {
    const d = fakeDocker();
    const driver = new HardenedContainerDriver({ runner: d.runner });
    const h = await driver.create({ role: 'judge', image: 'node:22-alpine' });
    const existing = makeTempDir();
    await expect(driver.copyOut(h, '/work', existing)).rejects.toThrow(/already exists/i);
    expect(readdirSync(existing)).toEqual([]);
    expect(d.sub('cp')).toHaveLength(0);
  });
});

describe('assertNoForbiddenDockerArgs', () => {
  it.each([
    [['create', '-v', 'C:\\:/host', 'img']],
    [['create', '--volume=/:/host', 'img']],
    [['create', '--mount', 'type=bind,src=/,dst=/h', 'img']],
    [['create', '--volumes-from', 'x', 'img']],
    [['create', '--privileged', 'img']],
    [['create', '--cap-add=SYS_ADMIN', 'img']],
    [['create', '--network=host', 'img']],
    [['create', '--pid=host', 'img']],
    [['create', '-p', '80:80', 'img']],
    [['create', '--device', '/dev/x', 'img']],
    [['create', '--env', 'SSH_AUTH_SOCK=/x', 'img']],
    // QA PR #2 low item 1: attached and split variants.
    [['create', '-v/c:/x', 'img']],
    [['create', '-vC:\\:/host', 'img']],
    [['create', '-p80:80', 'img']],
    [['create', '-P', 'img']],
    [['create', '--env=SSH_AUTH_SOCK=/x', 'img']],
    [['create', '-eSSH_AUTH_SOCK=/x', 'img']],
    [['create', '-e', 'SSH_AUTH_SOCK=/x', 'img']],
    [['create', '--env-file', 'secrets.env', 'img']],
    [['create', '--env-file=secrets.env', 'img']],
    [['create', '--network=container:other', 'img']],
    [['create', '--network', 'container:other', 'img']],
    [['create', '--net=container:other', 'img']],
    [['create', '--pid', 'container:other', 'img']],
    [['create', '--ipc=container:other', 'img']],
    [['create', '--security-opt', 'seccomp=unconfined', 'img']],
    [['create', '--security-opt', 'apparmor=unconfined', 'img']],
    [['create', '--security-opt', 'no-new-privileges=false', 'img']],
    [['create', '--privileged=true', 'img']],
    [['create', '--mount=type=bind,src=/,dst=/h', 'img']],
    [['create', '--volume', 'x:/y', 'img']],
    [['create', '--cap-add', 'NET_ADMIN', 'img']],
  ])('rejects %j', (args) => {
    expect(() => assertNoForbiddenDockerArgs(args)).toThrow(/forbidden/i);
  });
});
