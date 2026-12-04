import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { VfError } from '../errors.js';
import { childLike } from '../judge/harness-runtime.js';
import type { ChildLike } from '../judge/harness-runtime.js';
import type { CommandRunner, ExecResult } from '../util/exec.js';
import { spawnTrusted } from '../util/exec.js';
import { assertFreshHostDest, assertSafeCopiedTree, assertSafeHostSource, assertSafeRoomPath } from './transfer.js';
import { assertLive, validateRoomEnv } from './types.js';
import type { RoomCreateOptions, RoomDriver, RoomExecResult, RoomHandle, RoomRunOptions } from './types.js';

/** DNS alias of the egress relay on each room's internal network. */
export const EGRESS_ALIAS = 'vf-egress';
export const EGRESS_PORT = 3128;

const IMAGE_RE = /^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?(@sha256:[0-9a-f]{64})?$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$|^\d{1,10}(:\d{1,10})?$/;
const HARDENING = ['--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=256', '--memory=2g', '--memory-swap=2g'];
const RELAY_IMAGE = 'node:22-alpine';

/**
 * TCP relay that runs in the egress gate: listens on the room network and forwards bytes only to the
 * host credential proxy. It holds no token or key; the proxy authenticates every request.
 */
const relayScript = (proxyPort: number) =>
  `const n=require('net');n.createServer(c=>{const u=n.connect(${proxyPort},'host.docker.internal');c.pipe(u).pipe(c);c.on('error',()=>u.destroy());u.on('error',()=>c.destroy())}).listen(${EGRESS_PORT})`;

/** Flags that are never allowed, in any form or with any value. */
const ALWAYS_FORBIDDEN = new Set([
  '-v', '--volume', '--mount', '--volumes-from', '--device', '--device-cgroup-rule', '--gpus', '--privileged',
  '--cap-add', '-p', '--publish', '-P', '--publish-all', '--env-file',
]);
/** Namespace flags: forbidden when joined to the host or to another container. */
const NAMESPACE_FLAGS = new Set(['--network', '--net', '--pid', '--ipc', '--uts', '--userns', '--cgroupns']);
/** Short flags docker accepts with an attached value (`-v/x`, `-p80:80`, `-eKEY=V`). */
const ATTACHED_SHORT = ['-v', '-p', '-e'];

/**
 * Defense in depth: refuses host mounts, env files, host or container namespaces, privilege, published
 * ports, unconfined security profiles, and SSH agent env, in attached (`--flag=v`, `-vX`) and split
 * (`--flag v`) forms.
 */
export function assertNoForbiddenDockerArgs(args: string[]): void {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    let flag = a;
    let value: string | undefined;
    if (a.startsWith('--') && a.includes('=')) {
      flag = a.slice(0, a.indexOf('='));
      value = a.slice(a.indexOf('=') + 1);
    } else if (/^-[A-Za-z]./.test(a) && ATTACHED_SHORT.includes(a.slice(0, 2))) {
      flag = a.slice(0, 2);
      value = a.slice(2);
    }
    const val = () => value ?? args[i + 1] ?? '';
    const bad = (why: string) => {
      throw new VfError(`forbidden docker argument "${a}": ${why}`);
    };
    if (ALWAYS_FORBIDDEN.has(flag)) bad('mounts, devices, privilege, env files, and published ports are never allowed');
    if (NAMESPACE_FLAGS.has(flag) && (val() === 'host' || val().startsWith('container:'))) bad('host or shared container namespaces');
    if (flag === '--security-opt' && /^(seccomp|apparmor)[=:]unconfined$|^no-new-privileges[=:]false$|^label[=:]disable$/.test(val())) {
      bad('security profile disabled');
    }
    if ((flag === '--env' || flag === '-e') && /^SSH_AUTH_SOCK(=|$)/.test(val())) bad('SSH_AUTH_SOCK');
  }
}

export interface HardenedContainerDriverOptions {
  runner: CommandRunner;
  /** Extra labels on every container and network (e.g. `verifact.prove=<id>` for cleanup). */
  labels?: Record<string, string>;
  /** Timeout for docker management calls. */
  dockerTimeoutMs?: number;
  /** Streaming spawn for `spawnExec` (default: PR #1 trusted `spawnTrusted`). */
  spawner?: (cmd: string, args: string[]) => ChildProcess;
}

/** Option A: hardened Docker containers, zero bind mounts, `docker cp` transfers only. */
export class HardenedContainerDriver implements RoomDriver {
  readonly kind = 'container' as const;
  private readonly runner: CommandRunner;
  private readonly spawner: (cmd: string, args: string[]) => ChildProcess;
  private readonly labels: string[];
  private readonly timeoutMs: number;

  constructor(opts: HardenedContainerDriverOptions) {
    this.runner = opts.runner;
    this.spawner = opts.spawner ?? ((cmd, args) => spawnTrusted(cmd, args));
    this.timeoutMs = opts.dockerTimeoutMs ?? 120_000;
    this.labels = ['--label', 'verifact.managed=true'];
    for (const [k, v] of Object.entries(opts.labels ?? {})) {
      if (!/^[a-z0-9.-]+$/.test(k) || !/^[A-Za-z0-9._-]+$/.test(v)) throw new VfError(`invalid label ${k}`);
      this.labels.push('--label', `${k}=${v}`);
    }
  }

  async create(opts: RoomCreateOptions): Promise<RoomHandle> {
    if (!IMAGE_RE.test(opts.image)) throw new VfError(`invalid image reference "${opts.image}"`);
    const env = validateRoomEnv(opts.env);
    if (opts.role === 'judge' && opts.egress) throw new VfError('judge rooms are offline: egress is forbidden');
    if (opts.egress && (!Number.isInteger(opts.egress.proxyPort) || opts.egress.proxyPort < 1 || opts.egress.proxyPort > 65535 || !/^[0-9a-f]{64}$/.test(opts.egress.token))) {
      throw new VfError('invalid egress settings');
    }
    const base = `vf-${opts.role}-${randomBytes(4).toString('hex')}`;
    const room = `${base}-room`;
    const gate = opts.egress ? `${base}-gate` : undefined;
    const network = opts.egress ? `${base}-net` : undefined;
    const handle: RoomHandle = { id: room, role: opts.role, kind: 'container', destroyed: false, ...(network ? { network } : {}), ...(gate ? { gate } : {}) };

    const roomEnv: Record<string, string> = { ...env, VF_ROOM_ROLE: opts.role };
    if (opts.egress) {
      const proxyUrl = `http://vf:${opts.egress.token}@${EGRESS_ALIAS}:${EGRESS_PORT}`;
      Object.assign(roomEnv, {
        HTTPS_PROXY: proxyUrl,
        HTTP_PROXY: proxyUrl,
        https_proxy: proxyUrl,
        http_proxy: proxyUrl,
        NO_PROXY: EGRESS_ALIAS,
        no_proxy: EGRESS_ALIAS,
        ANTHROPIC_BASE_URL: `http://${EGRESS_ALIAS}:${EGRESS_PORT}`,
        ANTHROPIC_AUTH_TOKEN: opts.egress.token,
      });
    }

    try {
      if (opts.egress && network && gate) {
        await this.docker(['network', 'create', '--internal', ...this.labels, network]);
        await this.docker([
          'create', '--name', gate, ...this.labels, '--label', 'verifact.role=egress-gate',
          '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=64', '--memory=128m', '--read-only',
          '--user', 'node', '--network=bridge', '--entrypoint', 'node', RELAY_IMAGE, '-e', relayScript(opts.egress.proxyPort),
        ]);
        await this.docker(['network', 'connect', '--alias', EGRESS_ALIAS, network, gate]);
        await this.docker(['start', gate]);
      }
      const envArgs = Object.entries(roomEnv).flatMap(([k, v]) => ['--env', `${k}=${v}`]);
      await this.docker([
        'create', '--name', room, ...this.labels, '--label', `verifact.role=${opts.role}`, '--hostname', `vf-${opts.role}`,
        ...HARDENING, `--network=${network ?? 'none'}`, ...envArgs, '--entrypoint', 'sleep', opts.image, 'infinity',
      ]);
      await this.docker(['start', room]);
      return handle;
    } catch (e) {
      await this.teardown(handle).catch(() => undefined); // keep the original failure as the reported error
      throw e;
    }
  }

  async copyIn(handle: RoomHandle, hostPath: string, roomDest: string): Promise<void> {
    assertLive(handle);
    assertSafeRoomPath(roomDest);
    assertSafeHostSource(hostPath);
    await this.docker(['cp', hostPath, `${handle.id}:${roomDest}`]);
  }

  async run(handle: RoomHandle, cmd: string[], opts: RoomRunOptions): Promise<RoomExecResult> {
    assertLive(handle);
    if (cmd.length === 0) throw new VfError('room command is empty');
    const env = validateRoomEnv(opts.env);
    const args = ['exec', '-i'];
    if (opts.user !== undefined) {
      if (!USER_RE.test(opts.user)) throw new VfError(`invalid room user "${opts.user}"`);
      args.push('-u', opts.user);
    }
    if (opts.workdir !== undefined) {
      assertSafeRoomPath(opts.workdir);
      args.push('-w', opts.workdir);
    }
    for (const [k, v] of Object.entries(env)) args.push('--env', `${k}=${v}`);
    if (opts.tmpdir !== undefined) {
      assertSafeRoomPath(opts.tmpdir);
      args.push('--env', `TMPDIR=${opts.tmpdir}`);
    }
    args.push(handle.id, ...cmd);
    const r = await this.runner('docker', args, {
      timeoutMs: opts.timeoutMs,
      ...(opts.input !== undefined ? { input: opts.input } : {}),
      ...(opts.maxOutputBytes !== undefined ? { maxOutputBytes: opts.maxOutputBytes } : {}),
    });
    if (r.timedOut) {
      // The exec'd process would outlive the CLI: kill the whole room unless the caller cleans up itself.
      if (!opts.keepOnTimeout) await this.destroy(handle);
      return { exitCode: null, stdout: r.stdout, stderr: r.stderr, timedOut: true };
    }
    return { exitCode: r.code, stdout: r.stdout, stderr: r.stderr, timedOut: false };
  }

  /**
   * Long-lived `docker exec -i` with live stdio, for host-brokered pipes between two room processes
   * (the Judge's hidden-test harness and its runner_app worker). The caller must clean up the process.
   */
  spawnExec(handle: RoomHandle, cmd: string[], opts: { user: string; workdir?: string; tmpdir?: string }): ChildLike {
    assertLive(handle);
    if (cmd.length === 0) throw new VfError('room command is empty');
    if (!USER_RE.test(opts.user)) throw new VfError(`invalid room user "${opts.user}"`);
    const args = ['exec', '-i', '-u', opts.user];
    if (opts.workdir !== undefined) {
      assertSafeRoomPath(opts.workdir);
      args.push('-w', opts.workdir);
    }
    if (opts.tmpdir !== undefined) {
      assertSafeRoomPath(opts.tmpdir);
      args.push('--env', `TMPDIR=${opts.tmpdir}`);
    }
    args.push(handle.id, ...cmd);
    return childLike(this.spawner('docker', args));
  }

  /**
   * `docker cp <room>:<path> -`: a room tree as a tar stream, so an untrusted tree is parsed and checked in memory
   * before anything touches the host filesystem (links, odd names, and case collisions stay visible).
   */
  async copyOutTar(handle: RoomHandle, roomSrc: string, maxBytes: number): Promise<Buffer> {
    assertLive(handle);
    assertSafeRoomPath(roomSrc);
    const args = ['cp', `${handle.id}:${roomSrc}`, '-'];
    assertNoForbiddenDockerArgs(args);
    const r = await this.runner('docker', args, { timeoutMs: this.timeoutMs, binary: true, maxOutputBytes: maxBytes });
    if (r.code !== 0 || !r.stdoutBytes) throw new VfError(`docker cp (export) failed: ${r.stderr.trim().split('\n')[0] ?? ''}`);
    return r.stdoutBytes;
  }

  /**
   * Stream a host-built tar into the room with `docker cp -a -`, so the archive's uid/gid and modes are
   * applied by the daemon. This is how the Judge gets root-only and runner_app-owned trees under
   * `--cap-drop=ALL`, where nothing inside the room can chown.
   */
  async copyInTar(handle: RoomHandle, tar: Buffer, roomDest: string): Promise<void> {
    assertLive(handle);
    assertSafeRoomPath(roomDest);
    const args = ['cp', '-a', '-', `${handle.id}:${roomDest}`];
    assertNoForbiddenDockerArgs(args);
    const r = await this.runner('docker', args, { timeoutMs: this.timeoutMs, input: tar });
    if (r.code !== 0) throw new VfError(`docker cp (tar) failed: ${(r.stderr || r.stdout).trim().split('\n')[0]}`);
  }

  async copyOut(handle: RoomHandle, roomSrc: string, hostDest: string): Promise<void> {
    assertLive(handle);
    assertSafeRoomPath(roomSrc);
    assertFreshHostDest(hostDest);
    await this.docker(['cp', `${handle.id}:${roomSrc}`, hostDest]);
    assertSafeCopiedTree(hostDest);
  }

  async destroy(handle: RoomHandle): Promise<void> {
    if (handle.destroyed) return;
    await this.teardown(handle);
  }

  /** Evidence for proofs: mounts, network mode, and env of a live room. */
  async inspect(handle: RoomHandle): Promise<{ mounts: unknown[]; binds: unknown; networkMode: string; env: string[]; privileged: boolean; capDrop: string[] }> {
    assertLive(handle);
    const r = await this.docker(['inspect', handle.id]);
    const info = (JSON.parse(r.stdout) as Record<string, unknown>[])[0] as {
      Mounts?: unknown[];
      HostConfig?: { Binds?: unknown; NetworkMode?: string; Privileged?: boolean; CapDrop?: string[] };
      Config?: { Env?: string[] };
    };
    return {
      mounts: info.Mounts ?? [],
      binds: info.HostConfig?.Binds ?? null,
      networkMode: info.HostConfig?.NetworkMode ?? '',
      env: info.Config?.Env ?? [],
      privileged: info.HostConfig?.Privileged ?? false,
      capDrop: info.HostConfig?.CapDrop ?? [],
    };
  }

  /** True if any container with this room's name still exists. */
  async exists(handle: RoomHandle): Promise<boolean> {
    const r = await this.runner('docker', ['ps', '-a', '-q', '--filter', `name=^/${handle.id}$`], { timeoutMs: this.timeoutMs });
    if (r.code !== 0) throw new VfError(`docker ps failed: ${r.stderr.trim()}`);
    return r.stdout.trim() !== '';
  }

  /** Removes room, relay, and network. The handle is marked destroyed only when every step succeeded, so a failure can be retried. */
  private async teardown(handle: RoomHandle): Promise<void> {
    const errors: string[] = [];
    const attempt = async (args: string[]) => {
      const r = await this.runner('docker', args, { timeoutMs: this.timeoutMs });
      if (r.code !== 0 && !/No such (container|network)|not found/i.test(r.stderr)) errors.push(`${args.join(' ')}: ${r.stderr.trim()}`);
    };
    await attempt(['rm', '-f', handle.id]);
    if (handle.gate) await attempt(['rm', '-f', handle.gate]);
    if (handle.network) await attempt(['network', 'rm', handle.network]);
    if (errors.length > 0) throw new VfError(`room cleanup failed: ${errors.join('; ')}`);
    handle.destroyed = true;
  }

  private async docker(args: string[]): Promise<ExecResult> {
    assertNoForbiddenDockerArgs(args);
    const r = await this.runner('docker', args, { timeoutMs: this.timeoutMs });
    if (r.code !== 0) throw new VfError(`docker ${args[0]} failed: ${(r.stderr || r.stdout).trim().split('\n')[0]}`);
    return r;
  }
}
