import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CliContext } from '../../src/cli/main.js';
import { main } from '../../src/cli/main.js';
import { loadSigningKey } from '../../src/crypto/signer.js';
import { writeSignedRecord } from '../../src/records/record-bundle.js';
import { resolveHostStore } from '../../src/store/host-store.js';
import type { CommandRunner } from '../../src/util/exec.js';
import { runCommand } from '../../src/util/exec.js';
import { cleanupTempDirs, flipByte, gitStatusIgnored, makeGitRepo, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);

function makeCtx(cwd: string, env: Record<string, string | undefined>, overrides: Partial<CliContext> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const ctx: CliContext = {
    cwd,
    env,
    platform: process.platform,
    homedir: homedir(),
    nodeVersion: process.versions.node,
    runner: runCommand,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...overrides,
  };
  return { ctx, out, err, text: () => [...out, ...err].join('\n') };
}

const aclEnv = () => ({ VERIFACT_HOME: makeTempDir('vf-home-'), VERIFACT_KEY_MODE: 'acl' });

describe('vf help', () => {
  it('prints help listing every command', async () => {
    const { ctx, text } = makeCtx(process.cwd(), {});
    expect(await main(['--help'], ctx)).toBe(0);
    for (const c of ['init', 'verify', 'doctor', 'prove', 'run', 'apply', 'list', 'inspect', 'attacks']) {
      expect(text()).toContain(c);
    }
  });

  it('prints the version', async () => {
    const { ctx, out } = makeCtx(process.cwd(), {});
    expect(await main(['--version'], ctx)).toBe(0);
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'package.json'), 'utf8'));
    expect(out.join('')).toBe(pkg.version);
  });

  it('exits 1 with help on a missing or unknown command', async () => {
    expect(await main([], makeCtx(process.cwd(), {}).ctx)).toBe(1);
    const u = makeCtx(process.cwd(), {});
    expect(await main(['bogus'], u.ctx)).toBe(1);
    expect(u.text()).toMatch(/unknown command/i);
  });

  it('lists no command as planned', async () => {
    const { ctx, text } = makeCtx(process.cwd(), {});
    await main(['--help'], ctx);
    expect(text()).not.toMatch(/planned|not implemented/i);
  });
});

describe('vf attacks (fail-closed paths, no Docker needed)', () => {
  const noDocker: CommandRunner = async (cmd, args, o) =>
    /docker/i.test(cmd) ? { code: 1, stdout: '', stderr: 'failed to connect to the docker API' } : runCommand(cmd, args, o);

  it('takes no arguments: there is no switch that skips an attack or a guard', async () => {
    for (const extra of ['--skip', '--no-verify', 'A01']) {
      const s = makeCtx(process.cwd(), {}, { runner: noDocker });
      expect(await main(['attacks', extra], s.ctx)).toBe(1);
      expect(s.text()).toMatch(/takes no arguments/);
    }
  });

  it('without a Docker engine runs nothing and exits 1', async () => {
    const s = makeCtx(process.cwd(), {}, { runner: noDocker });
    expect(await main(['attacks'], s.ctx)).toBe(1);
    expect(s.text()).toMatch(/docker/i);
    expect(s.text()).not.toMatch(/blocked/i);
  });
});

describe('vf prove (fail-closed paths, no Docker needed)', () => {
  const noDocker: CommandRunner = async (cmd, args, o) =>
    /docker/i.test(cmd) ? { code: 1, stdout: '', stderr: 'failed to connect to the docker API' } : runCommand(cmd, args, o);

  it('takes no arguments', async () => {
    const s = makeCtx(process.cwd(), {});
    expect(await main(['prove', 'extra'], s.ctx)).toBe(1);
  });

  it('requires vf init first', async () => {
    const repo = makeGitRepo();
    const s = makeCtx(repo, aclEnv(), { runner: noDocker });
    expect(await main(['prove'], s.ctx)).toBe(1);
    expect(s.text()).toMatch(/vf init/);
  });

  it('exits 1 with verdict could_not_check and a verifiable signed record when Docker is unreachable', async () => {
    const repo = makeGitRepo();
    const env = aclEnv();
    expect(await main(['init'], makeCtx(repo, env).ctx)).toBe(0);
    const s = makeCtx(repo, env, { runner: noDocker });
    expect(await main(['prove'], s.ctx)).toBe(1);
    expect(s.text()).toMatch(/Verdict: could_not_check/);
    expect(s.text()).not.toMatch(/Verdict: pass/);
    const proveId = /Record: (prove-\S+)/.exec(s.text())![1]!;
    const v = makeCtx(repo, env);
    expect(await main(['verify', proveId], v.ctx)).toBe(0);
    const store = resolveHostStore(repo, v.ctx);
    const rec = JSON.parse(readFileSync(join(store.dirs.records, proveId, 'record.json'), 'utf8'));
    expect(rec.payload.verdict).toBe('could_not_check');
    expect(gitStatusIgnored(repo)).toBe('');
  });
});

describe('vf init', () => {
  it('fails closed outside a git repository', async () => {
    const s = makeCtx(makeTempDir(), aclEnv());
    expect(await main(['init'], s.ctx)).toBe(1);
    expect(s.text()).toMatch(/not inside a git repository/i);
  });

  it('creates the external judge store, sealed keys, and policy without touching the repo', async () => {
    const repo = makeGitRepo();
    const env = aclEnv();
    const s = makeCtx(repo, env);
    expect(await main(['init'], s.ctx)).toBe(0);
    const store = resolveHostStore(repo, s.ctx);
    expect(readdirSync(store.root).sort()).toEqual(
      ['checks', 'deps-cache', 'hidden-tests', 'keys', 'pending-checks', 'policy.json', 'records'],
    );
    expect(readdirSync(store.dirs.keys).sort()).toEqual(['judge-ed25519.pub.pem', 'judge-ed25519.sealed']);
    expect(s.text()).toContain(store.root);
    expect(s.text()).toMatch(/key mode: acl/i);
    expect(gitStatusIgnored(repo)).toBe('');
  });

  it('is idempotent and never rotates an existing key', async () => {
    const repo = makeGitRepo();
    const env = aclEnv();
    const first = makeCtx(repo, env);
    await main(['init'], first.ctx);
    const store = resolveHostStore(repo, first.ctx);
    const pub = readFileSync(join(store.dirs.keys, 'judge-ed25519.pub.pem'), 'utf8');
    const second = makeCtx(repo, env);
    expect(await main(['init'], second.ctx)).toBe(0);
    expect(second.text()).toMatch(/already initialized/i);
    expect(readFileSync(join(store.dirs.keys, 'judge-ed25519.pub.pem'), 'utf8')).toBe(pub);
  });

  it('fails closed when a sealed key does not match the stored public key', async () => {
    const repo = makeGitRepo();
    const env = aclEnv();
    const s = makeCtx(repo, env);
    await main(['init'], s.ctx);
    const store = resolveHostStore(repo, s.ctx);
    const otherRepo = makeGitRepo('other');
    const o = makeCtx(otherRepo, env);
    await main(['init'], o.ctx);
    const otherStore = resolveHostStore(otherRepo, o.ctx);
    writeFileSync(join(store.dirs.keys, 'judge-ed25519.pub.pem'), readFileSync(join(otherStore.dirs.keys, 'judge-ed25519.pub.pem')));
    const again = makeCtx(repo, env);
    expect(await main(['init'], again.ctx)).toBe(1);
    expect(again.text()).toMatch(/does not match/i);
  });

  it('rejects a judge store inside the target repository and writes nothing there', async () => {
    const repo = makeGitRepo();
    const s = makeCtx(repo, { VERIFACT_HOME: join(repo, '.verifact'), VERIFACT_KEY_MODE: 'acl' });
    expect(await main(['init'], s.ctx)).toBe(1);
    expect(s.text()).toMatch(/inside the target repository/i);
    expect(existsSync(join(repo, '.verifact'))).toBe(false);
    expect(gitStatusIgnored(repo)).toBe('');
  });

  it.runIf(process.platform === 'win32')('seals the key with DPAPI by default on Windows', async () => {
    const repo = makeGitRepo();
    const s = makeCtx(repo, { VERIFACT_HOME: makeTempDir('vf-home-') });
    expect(await main(['init'], s.ctx)).toBe(0);
    const store = resolveHostStore(repo, s.ctx);
    const env = JSON.parse(readFileSync(join(store.dirs.keys, 'judge-ed25519.sealed'), 'utf8'));
    expect(env.mode).toBe('dpapi');
    expect(s.text()).toMatch(/key mode: dpapi/i);
  });
});

describe('vf verify', () => {
  async function initWithRecord() {
    const repo = makeGitRepo();
    const env = aclEnv();
    const s = makeCtx(repo, env);
    expect(await main(['init'], s.ctx)).toBe(0);
    const store = resolveHostStore(repo, s.ctx);
    const keys = await loadSigningKey(store, s.ctx);
    writeSignedRecord({
      recordsDir: store.dirs.records,
      taskId: 't-001',
      payload: { verdict: 'pass', attempts: 1 },
      artifacts: { 'patch.diff': 'diff --git a/a b/a\n+1\n' },
      ...keys,
    });
    return { repo, env, store };
  }

  it('exits 0 for an intact signed record', async () => {
    const { repo, env } = await initWithRecord();
    const s = makeCtx(repo, env);
    expect(await main(['verify', 't-001'], s.ctx)).toBe(0);
    expect(s.text()).toMatch(/verified/i);
  });

  it('exits 1 after a single-byte edit to record.json', async () => {
    const { repo, env, store } = await initWithRecord();
    const p = join(store.dirs.records, 't-001', 'record.json');
    const buf = readFileSync(p);
    writeFileSync(p, flipByte(buf, Math.floor(buf.length / 2)));
    const s = makeCtx(repo, env);
    expect(await main(['verify', 't-001'], s.ctx)).toBe(1);
    expect(s.text()).toMatch(/failed/i);
  });

  it('exits 1 after a single-byte edit to the patch artifact', async () => {
    const { repo, env, store } = await initWithRecord();
    const p = join(store.dirs.records, 't-001', 'patch.diff');
    writeFileSync(p, flipByte(readFileSync(p), 0));
    const s = makeCtx(repo, env);
    expect(await main(['verify', 't-001'], s.ctx)).toBe(1);
    expect(s.text()).toMatch(/patch\.diff/);
  });

  it.each([[[]], [['../x']], [['t-404']]])('exits 1 for bad input %j', async (args) => {
    const { repo, env } = await initWithRecord();
    const s = makeCtx(repo, env);
    expect(await main(['verify', ...args], s.ctx)).toBe(1);
  });

  it('exits 1 when the repository was never initialized', async () => {
    const repo = makeGitRepo();
    const s = makeCtx(repo, aclEnv());
    expect(await main(['verify', 't-001'], s.ctx)).toBe(1);
    expect(s.text()).toMatch(/vf init/);
  });
});

describe('vf doctor', () => {
  const fakeRunner = (missing: string[] = []): CommandRunner => async (cmd, args) => {
    const name = cmd.split(/[\\/]/).pop()!.split(' ')[0]!.replace(/\.exe$/i, '').toLowerCase();
    if (missing.includes(name)) return { code: 127, stdout: '', stderr: `${name}: not found` };
    if (name === 'git') return { code: 0, stdout: 'git version 2.45.0\n', stderr: '' };
    if (name === 'docker') return { code: 0, stdout: '27.1.0\n', stderr: '' };
    if (name === 'claude') return { code: 0, stdout: '2.1.0 (Claude Code)\n', stderr: '' };
    if (name === 'powershell') return { code: 0, stdout: 'VF-DPAPI-OK', stderr: '' };
    if (name === 'security' && args[0] === 'list-keychains') return { code: 0, stdout: '"login.keychain-db"\n', stderr: '' };
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };

  it.each(['win32', 'darwin'] as const)('reports ready on %s when every prerequisite is present', async (platform) => {
    const s = makeCtx(process.cwd(), {}, { platform, runner: fakeRunner() });
    expect(await main(['doctor'], s.ctx)).toBe(0);
    for (const label of ['Node', 'git', 'docker', 'claude', platform === 'win32' ? 'DPAPI' : 'Keychain']) {
      expect(s.text()).toContain(label);
    }
    expect(s.text()).toMatch(/ready/i);
    if (platform === 'darwin') expect(s.text()).toMatch(/unverified on Mac/i);
  });

  it('exits 1 and names the failing check when docker is missing', async () => {
    const s = makeCtx(process.cwd(), {}, { platform: 'win32', runner: fakeRunner(['docker']) });
    expect(await main(['doctor'], s.ctx)).toBe(1);
    expect(s.text()).toMatch(/FAIL\s+docker/);
  });

  it('exits 1 when Node is older than 22', async () => {
    const s = makeCtx(process.cwd(), {}, { platform: 'win32', nodeVersion: '20.11.0', runner: fakeRunner() });
    expect(await main(['doctor'], s.ctx)).toBe(1);
    expect(s.text()).toMatch(/FAIL\s+Node/);
  });

  it('exits 1 on an unsupported platform', async () => {
    const s = makeCtx(process.cwd(), {}, { platform: 'linux', runner: fakeRunner() });
    expect(await main(['doctor'], s.ctx)).toBe(1);
    expect(s.text()).toMatch(/unsupported/i);
  });
});
