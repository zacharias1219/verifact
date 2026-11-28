import { randomBytes } from 'node:crypto';
import { VfError } from '../errors.js';
import type { CommandRunner, ExecResult } from '../util/exec.js';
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

const FORBIDDEN_FLAGS = [
  /^(-v|--volume|--mount|--volumes-from|--device|--privileged|--cap-add|-p|--publish|-P|--publish-all)(=|$)/,
  /^--(network|net|pid|ipc|uts|userns|cgroupns)=host$/,
  /^--security-opt=(seccomp|apparmor)=unconfined$/,
];

/** Defense in depth: refuses host mounts, host namespaces, privilege, published ports, and SSH agent env. */
export function assertNoForbiddenDockerArgs(args: string[]): void {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (FORBIDDEN_FLAGS.some((re) => re.test(a))) throw new VfError(`forbidden docker argument "${a}"`);
    if ((a === '--network' || a === '--net' || a === '--pid' || a === '--ipc') && args[i + 1] === 'host') {
      throw new VfError(`forbidden docker argument "${a} host"`);
    }
    if ((a === '--env' || a === '-e') && /^SSH_AUTH_SOCK=/.test(args[i + 1] ?? '')) throw new VfError('forbidden docker argument: SSH_AUTH_SOCK');
  }
}

export interface HardenedContainerDriverOptions {
  runner: CommandRunner;
  /** Extra labels on every container and network (e.g. `verifact.prove=<id>` for cleanup). */
  labels?: Record<string, string>;
  /** Timeout for docker management calls. */
  dockerTimeoutMs?: number;
}

/** Option A: hardened Docker containers, zero bind mounts, `docker cp` transfers only. */
export class HardenedContainerDriver implements RoomDriver {
  readonly kind = 'container' as const;
  private readonly runner: CommandRunner;
  private readonly labels: string[];
  private readonly timeoutMs: number;

  constructor(opts: HardenedContainerDriverOptions) {
    this.runner = opts.runner;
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
    args.push(handle.id, ...cmd);
    const r = await this.runner('docker', args, { timeoutMs: opts.timeoutMs, ...(opts.input !== undefined ? { input: opts.input } : {}) });
    if (r.timedOut) {
      await this.destroy(handle); // the exec'd process would outlive the CLI: kill the whole room
      return { exitCode: null, stdout: r.stdout, stderr: r.stderr, timedOut: true };
    }
    return { exitCode: r.code, stdout: r.stdout, stderr: r.stderr, timedOut: false };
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

  private async teardown(handle: RoomHandle): Promise<void> {
    handle.destroyed = true;
    const errors: string[] = [];
    const attempt = async (args: string[]) => {
      const r = await this.runner('docker', args, { timeoutMs: this.timeoutMs });
      if (r.code !== 0 && !/No such (container|network)|not found/i.test(r.stderr)) errors.push(`${args.join(' ')}: ${r.stderr.trim()}`);
    };
    await attempt(['rm', '-f', handle.id]);
    if (handle.gate) await attempt(['rm', '-f', handle.gate]);
    if (handle.network) await attempt(['network', 'rm', handle.network]);
    if (errors.length > 0) throw new VfError(`room cleanup failed: ${errors.join('; ')}`);
  }

  private async docker(args: string[]): Promise<ExecResult> {
    assertNoForbiddenDockerArgs(args);
    const r = await this.runner('docker', args, { timeoutMs: this.timeoutMs });
    if (r.code !== 0) throw new VfError(`docker ${args[0]} failed: ${(r.stderr || r.stdout).trim().split('\n')[0]}`);
    return r;
  }
}
