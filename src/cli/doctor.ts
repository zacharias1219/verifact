import { probeKeyMode, resolveKeyMode } from '../crypto/key-seal.js';
import type { KeyMode } from '../crypto/key-seal.js';
import type { CliContext } from './main.js';

interface Check {
  ok: boolean;
  label: string;
  detail: string;
}

const MIN_NODE_MAJOR = 22;
const KEY_LABEL: Record<KeyMode, string> = { dpapi: 'DPAPI', keychain: 'Keychain', acl: 'ACL key' };

export async function doctorCommand(ctx: CliContext): Promise<number> {
  const platform =
    ctx.platform === 'win32'
      ? { ok: true, detail: 'Windows 11 (win32): verified target platform' }
      : ctx.platform === 'darwin'
        ? { ok: true, detail: 'macOS (darwin): unverified on Mac awaiting Step 0 proof' }
        : { ok: false, detail: `${ctx.platform}: unsupported platform` };

  const checks: Check[] = [
    { ok: platform.ok, label: 'platform', detail: platform.detail },
    nodeCheck(ctx.nodeVersion),
    ...(await Promise.all([
      tool(ctx, 'git', ['--version'], (s) => s, 'git not found on PATH'),
      tool(ctx, 'docker', ['version', '--format', '{{.Server.Version}}'], (s) => `engine ${s}`, 'docker engine not reachable'),
      tool(ctx, 'claude', ['--version'], (s) => s, 'Claude Code CLI not found on PATH'),
      keyCheck(ctx),
    ])),
  ];

  ctx.out(`VeriFact doctor (vf on Node ${ctx.nodeVersion})`);
  for (const c of checks) ctx.out(`${(c.ok ? 'PASS' : 'FAIL').padEnd(5)} ${c.label.padEnd(9)} ${c.detail}`);
  const ready = checks.every((c) => c.ok);
  ctx.out(ready ? 'Result: ready' : `Result: not ready (${checks.filter((c) => !c.ok).length} failing check(s))`);
  return ready ? 0 : 1;
}

function nodeCheck(version: string): Check {
  const major = Number.parseInt(version.replace(/^v/, ''), 10);
  const ok = Number.isInteger(major) && major >= MIN_NODE_MAJOR;
  return { ok, label: 'Node', detail: `v${version.replace(/^v/, '')} (>=${MIN_NODE_MAJOR} required)` };
}

async function tool(ctx: CliContext, cmd: string, args: string[], fmt: (s: string) => string, missing: string): Promise<Check> {
  // Windows npm shims (*.cmd) need a shell; the command string is fixed, never user input.
  const r = await ctx.runner(cmd, args, { timeoutMs: 20_000, shell: ctx.platform === 'win32' && cmd === 'claude' });
  const line = r.stdout.trim().split(/\r?\n/)[0] ?? '';
  return r.code === 0 && line !== '' ? { ok: true, label: cmd, detail: fmt(line) } : { ok: false, label: cmd, detail: missing };
}

async function keyCheck(ctx: CliContext): Promise<Check> {
  let mode: KeyMode;
  try {
    mode = resolveKeyMode(ctx.platform, ctx.env);
  } catch (e) {
    return { ok: false, label: 'key seal', detail: (e as Error).message };
  }
  const probe = await probeKeyMode(mode, ctx.platform, ctx.runner);
  return { ok: probe.ok, label: KEY_LABEL[mode], detail: probe.detail };
}
