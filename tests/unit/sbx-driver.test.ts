import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SbxDriver } from '../../src/rooms/sbx-driver.js';
import type { CommandRunner } from '../../src/util/exec.js';
import { cleanupTempDirs, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);

/** Fake `sbx` CLI with a mutable network policy rule list. */
function fakeSbx(opts: { sshForwarding?: string; rules?: { id: string; decision: string; resource: string }[]; leakRule?: boolean } = {}) {
  const calls: string[][] = [];
  let rules = [...(opts.rules ?? [{ id: 'r-base', decision: 'deny', resource: '**' }])];
  let n = 0;
  const runner: CommandRunner = async (cmd, args) => {
    calls.push(args);
    if (cmd !== 'sbx') return { code: 127, stdout: '', stderr: 'nope' };
    const a = args.join(' ');
    if (a === '--version') return { code: 0, stdout: 'sbx version 0.9.0\n', stderr: '' };
    if (a === 'settings get ssh.agentForwardingEnabled') return { code: 0, stdout: `${opts.sshForwarding ?? 'false'}\n`, stderr: '' };
    if (a.startsWith('policy ls')) return { code: 0, stdout: JSON.stringify(rules), stderr: '' };
    if (args[0] === 'policy' && args[1] === 'allow' && args[2] === 'network') {
      rules.push({ id: `r-${++n}`, decision: 'allow', resource: args[3]! });
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'policy' && args[1] === 'rm' && args[2] === 'network') {
      const res = args[args.indexOf('--resource') + 1];
      if (!opts.leakRule) rules = rules.filter((r) => r.resource !== res);
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  return { runner, calls, rules: () => rules };
}

describe('SbxDriver (unverified: sbx CLI not installed on the dev machine)', () => {
  it('pre-flight fails closed when global SSH agent forwarding is on', async () => {
    const f = fakeSbx({ sshForwarding: 'true' });
    await expect(new SbxDriver({ runner: f.runner }).preflight()).rejects.toThrow(/ssh\.agentForwardingEnabled false/);
  });

  it('pre-flight fails closed when the baseline network policy allows everything', async () => {
    const f = fakeSbx({ rules: [{ id: 'r0', decision: 'allow', resource: '**' }] });
    await expect(new SbxDriver({ runner: f.runner }).preflight()).rejects.toThrow(/locked down|deny-all/i);
  });

  it('creates sandboxes with no host folder, no clone mode, skills off, and no network for judges', async () => {
    const f = fakeSbx();
    const driver = new SbxDriver({ runner: f.runner });
    const b = await driver.create({ role: 'builder', image: 'claude', env: { LANG: 'C.UTF-8' } });
    const j = await driver.create({ role: 'judge', image: 'shell' });
    const creates = f.calls.filter((c) => c[0] === 'create');
    expect(creates[0]).toEqual(['create', '--name', b.id, '--skills', 'off', '--env', 'LANG=C.UTF-8', 'claude']);
    expect(creates[1]).toEqual(['create', '--name', j.id, '--skills', 'off', '--deny-network', 'shell']);
    for (const c of creates) {
      expect(c).not.toContain('--clone');
      expect(c).not.toContain('--mount');
      expect(c.some((x) => x === '.' || x.includes('\\') || (x.startsWith('/') && x !== '/'))).toBe(false);
    }
  });

  it('rejects secret env and egress tokens (sbx rooms never get proxy credentials)', async () => {
    const f = fakeSbx();
    const driver = new SbxDriver({ runner: f.runner });
    await expect(driver.create({ role: 'builder', image: 'claude', env: { SSH_AUTH_SOCK: '/x' } })).rejects.toThrow(/env/i);
    await expect(driver.create({ role: 'builder', image: 'claude', egress: { proxyPort: 1, token: 'x'.repeat(64) } })).rejects.toThrow(/egress/i);
    expect(f.calls.filter((c) => c[0] === 'create')).toHaveLength(0);
  });

  it('implements copyIn, run, copyOut, and destroy over sbx cp / exec / rm', async () => {
    const f = fakeSbx();
    const driver = new SbxDriver({ runner: f.runner });
    const h = await driver.create({ role: 'judge', image: 'shell' });
    const src = makeTempDir();
    writeFileSync(join(src, 'a.txt'), 'x');
    await driver.copyIn(h, src, '/home/agent/workspace/in');
    await driver.run(h, ['sh', '-c', 'true'], { timeoutMs: 1000, user: 'agent', workdir: '/home/agent', env: { CI: '1' } });
    const dest = join(makeTempDir(), 'out');
    await driver.copyOut(h, '/home/agent/workspace/out', dest).catch(() => undefined);
    await driver.destroy(h);
    expect(f.calls).toContainEqual(['cp', src, `${h.id}:/home/agent/workspace/in`]);
    expect(f.calls).toContainEqual(['exec', '-u', 'agent', '-w', '/home/agent', '-e', 'CI=1', h.id, 'sh', '-c', 'true']);
    expect(f.calls).toContainEqual(['cp', `${h.id}:/home/agent/workspace/out`, dest]);
    expect(f.calls).toContainEqual(['rm', '--force', h.id]);
    await expect(driver.copyIn(h, src, 'relative')).rejects.toThrow();
  });

  it('snapshots the global policy, allows only the requested hosts, and restores it exactly', async () => {
    const f = fakeSbx();
    const driver = new SbxDriver({ runner: f.runner });
    const before = JSON.stringify(f.rules());
    let during = '';
    const listenersBefore = process.listenerCount('SIGINT');
    await driver.withLockedDownPolicy(['api.anthropic.com'], async () => {
      during = JSON.stringify(f.rules());
      expect(process.listenerCount('SIGINT')).toBe(listenersBefore + 1);
    });
    expect(during).toContain('api.anthropic.com');
    expect(JSON.stringify(f.rules())).toBe(before);
    expect(process.listenerCount('SIGINT')).toBe(listenersBefore);
  });

  it('restores the policy even when the work throws', async () => {
    const f = fakeSbx();
    const driver = new SbxDriver({ runner: f.runner });
    const before = JSON.stringify(f.rules());
    await expect(driver.withLockedDownPolicy(['pypi.org'], async () => {
      throw new Error('room failed');
    })).rejects.toThrow('room failed');
    expect(JSON.stringify(f.rules())).toBe(before);
  });

  it('fails closed when the restored policy does not match the snapshot', async () => {
    const f = fakeSbx({ leakRule: true });
    const driver = new SbxDriver({ runner: f.runner });
    await expect(driver.withLockedDownPolicy(['pypi.org'], async () => undefined)).rejects.toThrow(/restore/i);
  });

  it('rejects allowlist entries that are not plain hostnames', async () => {
    const f = fakeSbx();
    await expect(new SbxDriver({ runner: f.runner }).withLockedDownPolicy(['**'], async () => undefined)).rejects.toThrow(/host/i);
  });
});
