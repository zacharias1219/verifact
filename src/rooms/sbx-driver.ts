import { randomBytes } from 'node:crypto';
import { VfError } from '../errors.js';
import { isAllowlistableHost } from '../policy/policy.js';
import type { CommandRunner, ExecResult } from '../util/exec.js';
import { assertFreshHostDest, assertSafeCopiedTree, assertSafeHostSource, assertSafeRoomPath } from './transfer.js';
import { assertLive, validateRoomEnv } from './types.js';
import type { RoomCreateOptions, RoomDriver, RoomExecResult, RoomHandle, RoomRunOptions } from './types.js';

/**
 * Option B: Docker Sandboxes (`sbx`) adapter over the same 5-method contract.
 *
 * Unverified: `sbx` is not installed on the development machine. Commands follow the docs.docker.com
 * `sbx` CLI reference (create/exec/cp/rm/policy/settings) and are exercised against a fake CLI only.
 *
 * - No host folder: `sbx create` is never given a workspace PATH, `--clone`, or `--mount`.
 * - Shared skills off: `--skills off` on every sandbox.
 * - SSH agent forwarding is a global sbx setting; pre-flight refuses to run unless it is `false`.
 * - Judges get `--deny-network`. Rooms never receive proxy tokens (sbx enforces egress itself).
 */
export class SbxDriver implements RoomDriver {
  readonly kind = 'sbx' as const;
  private readonly runner: CommandRunner;
  private readonly timeoutMs: number;

  constructor(opts: { runner: CommandRunner; timeoutMs?: number }) {
    this.runner = opts.runner;
    this.timeoutMs = opts.timeoutMs ?? 120_000;
  }

  /** Fails closed unless sbx is present, SSH agent forwarding is off, and the baseline policy is locked down. */
  async preflight(): Promise<void> {
    await this.sbx(['--version']);
    const ssh = (await this.sbx(['settings', 'get', 'ssh.agentForwardingEnabled'])).stdout.trim().toLowerCase();
    if (ssh !== 'false') {
      throw new VfError('sbx SSH agent forwarding is on; run `sbx settings set ssh.agentForwardingEnabled false` and `sbx daemon restart`');
    }
    const rules = await this.policyRules();
    const wideOpen = rules.some((r) => /allow/i.test(String(r.decision ?? '')) && /^(\*|\*\*|\*\.\*|0\.0\.0\.0\/0)$/.test(String(r.resource ?? '')));
    if (wideOpen) throw new VfError('sbx network policy is not locked down; initialize it with `sbx policy init deny-all`');
  }

  async create(opts: RoomCreateOptions): Promise<RoomHandle> {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(opts.image)) throw new VfError(`invalid sbx agent or kit "${opts.image}"`);
    if (opts.egress) throw new VfError('sbx rooms do not take proxy egress tokens; sbx network policy governs egress');
    const env = validateRoomEnv(opts.env);
    const name = `vf-${opts.role}-${randomBytes(4).toString('hex')}`;
    const args = ['create', '--name', name, '--skills', 'off'];
    if (opts.role === 'judge') args.push('--deny-network');
    for (const [k, v] of Object.entries(env)) args.push('--env', `${k}=${v}`);
    args.push(opts.image); // no PATH argument: no workspace bind mount
    const handle: RoomHandle = { id: name, role: opts.role, kind: 'sbx', destroyed: false };
    try {
      await this.sbx(args);
    } catch (e) {
      await this.destroy(handle).catch(() => undefined);
      throw e;
    }
    return handle;
  }

  async copyIn(handle: RoomHandle, hostPath: string, roomDest: string): Promise<void> {
    assertLive(handle);
    assertSafeRoomPath(roomDest);
    assertSafeHostSource(hostPath);
    await this.sbx(['cp', hostPath, `${handle.id}:${roomDest}`]);
  }

  async run(handle: RoomHandle, cmd: string[], opts: RoomRunOptions): Promise<RoomExecResult> {
    assertLive(handle);
    if (cmd.length === 0) throw new VfError('room command is empty');
    const env = validateRoomEnv(opts.env);
    const args = ['exec'];
    if (opts.user !== undefined) {
      if (!/^[a-z_][a-z0-9_-]{0,31}$|^\d{1,10}(:\d{1,10})?$/.test(opts.user)) throw new VfError(`invalid room user "${opts.user}"`);
      args.push('-u', opts.user);
    }
    if (opts.workdir !== undefined) {
      assertSafeRoomPath(opts.workdir);
      args.push('-w', opts.workdir);
    }
    for (const [k, v] of Object.entries(env)) args.push('-e', `${k}=${v}`);
    if (opts.input !== undefined) args.splice(1, 0, '-i');
    args.push(handle.id, ...cmd);
    const r = await this.runner('sbx', args, { timeoutMs: opts.timeoutMs, ...(opts.input !== undefined ? { input: opts.input } : {}) });
    if (r.timedOut) {
      await this.destroy(handle);
      return { exitCode: null, stdout: r.stdout, stderr: r.stderr, timedOut: true };
    }
    return { exitCode: r.code, stdout: r.stdout, stderr: r.stderr, timedOut: false };
  }

  async copyOut(handle: RoomHandle, roomSrc: string, hostDest: string): Promise<void> {
    assertLive(handle);
    assertSafeRoomPath(roomSrc);
    assertFreshHostDest(hostDest);
    await this.sbx(['cp', `${handle.id}:${roomSrc}`, hostDest]);
    assertSafeCopiedTree(hostDest);
  }

  async destroy(handle: RoomHandle): Promise<void> {
    if (handle.destroyed) return;
    const r = await this.runner('sbx', ['rm', '--force', handle.id], { timeoutMs: this.timeoutMs });
    if (r.code !== 0 && !/not found|no such/i.test(r.stderr)) throw new VfError(`sbx rm failed: ${r.stderr.trim()}`);
    handle.destroyed = true; // only after removal succeeded, so a failure can be retried
  }

  /**
   * Snapshot the global network policy, allow only `hosts` while `work` runs, then remove exactly the
   * rules it added and verify the policy matches the snapshot. Restores on throw and on SIGINT/SIGTERM.
   */
  async withLockedDownPolicy<T>(hosts: string[], work: () => Promise<T>): Promise<T> {
    for (const h of hosts) if (!isAllowlistableHost(h)) throw new VfError(`sbx allowlist entry "${h}" must be a plain hostname`);
    const snapshot = canonicalRules(await this.policyRules());
    const preexisting = new Set(JSON.parse(snapshot).map((r: { resource?: unknown }) => String(r.resource ?? '')));
    const added: string[] = [];
    const restore = async () => {
      for (const h of added.splice(0)) await this.sbx(['policy', 'rm', 'network', '--resource', h, '--force']);
      const after = canonicalRules(await this.policyRules());
      if (after !== snapshot) throw new VfError('sbx network policy restore failed: policy differs from the snapshot');
    };
    const onSignal = (sig: NodeJS.Signals) => {
      void restore().finally(() => process.kill(process.pid, sig));
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    try {
      for (const h of hosts) {
        if (preexisting.has(h)) continue;
        await this.sbx(['policy', 'allow', 'network', h]);
        added.push(h);
      }
      return await work();
    } finally {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      await restore();
    }
  }

  private async policyRules(): Promise<Record<string, unknown>[]> {
    const r = await this.sbx(['policy', 'ls', '--json', '--type', 'network']);
    let parsed: unknown;
    try {
      parsed = JSON.parse(r.stdout);
    } catch {
      throw new VfError('sbx policy ls --json returned unparseable output');
    }
    const list = Array.isArray(parsed) ? parsed : (parsed as { rules?: unknown }).rules;
    if (!Array.isArray(list)) throw new VfError('sbx policy ls --json returned an unexpected shape');
    return list as Record<string, unknown>[];
  }

  private async sbx(args: string[]): Promise<ExecResult> {
    const r = await this.runner('sbx', args, { timeoutMs: this.timeoutMs });
    if (r.code !== 0) throw new VfError(`sbx ${args[0]} failed: ${(r.stderr || r.stdout).trim().split('\n')[0]}`);
    return r;
  }
}

function canonicalRules(rules: Record<string, unknown>[]): string {
  return JSON.stringify(rules.map((r) => JSON.stringify(r, Object.keys(r).sort())).sort().map((s) => JSON.parse(s)));
}
