import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { probeKeyMode, readSealedKey, resolveKeyMode, writeSealedKey } from '../../src/crypto/key-seal.js';
import { generateSigningKeyPair } from '../../src/crypto/signer.js';
import type { CommandRunner } from '../../src/util/exec.js';
import { runCommand } from '../../src/util/exec.js';
import { cleanupTempDirs, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);

describe('resolveKeyMode', () => {
  it.each([
    ['win32', {}, 'dpapi'],
    ['win32', { CI: 'true' }, 'dpapi'],
    ['darwin', {}, 'keychain'],
    ['darwin', { CI: 'true' }, 'acl'],
    ['darwin', { VERIFACT_KEY_MODE: 'acl' }, 'acl'],
    ['win32', { VERIFACT_KEY_MODE: 'acl' }, 'acl'],
    ['linux', { VERIFACT_KEY_MODE: 'acl' }, 'acl'],
  ] as const)('%s %j -> %s', (platform, env, expected) => {
    expect(resolveKeyMode(platform, env)).toBe(expected);
  });

  it.each([
    ['win32', { VERIFACT_KEY_MODE: 'none' }],
    ['win32', { VERIFACT_KEY_MODE: 'keychain' }],
    ['darwin', { VERIFACT_KEY_MODE: 'dpapi' }],
    ['linux', {}],
  ] as const)('fails closed for %s %j', (platform, env) => {
    expect(() => resolveKeyMode(platform, env)).toThrow(/key mode/i);
  });
});

describe('acl sealing', () => {
  it('round-trips the private key through an owner-only file', async () => {
    const { privateKeyPem } = generateSigningKeyPair();
    const file = join(makeTempDir(), 'judge-ed25519.sealed');
    const opts = { mode: 'acl' as const, account: 'repo-abc', platform: process.platform, runner: runCommand };
    await writeSealedKey(file, privateKeyPem, opts);
    expect(await readSealedKey(file, opts)).toBe(privateKeyPem);
    if (process.platform === 'win32') {
      const acl = execFileSync('icacls', [file], { encoding: 'utf8' });
      expect(acl).toContain(userInfo().username);
      expect(acl).not.toMatch(/Everyone|BUILTIN\\Users|Authenticated Users|\(I\)/);
    } else {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });
});

describe.runIf(process.platform === 'win32')('Windows DPAPI sealing (live)', () => {
  const opts = { mode: 'dpapi' as const, account: 'repo-abc', platform: 'win32' as const, runner: runCommand };

  it('stores only DPAPI ciphertext and unseals to the original key', async () => {
    const { privateKeyPem } = generateSigningKeyPair();
    const file = join(makeTempDir(), 'judge-ed25519.sealed');
    await writeSealedKey(file, privateKeyPem, opts);
    const raw = readFileSync(file, 'utf8');
    const pemBody = privateKeyPem.split('\n')[1]!;
    expect(raw).not.toContain(pemBody);
    expect(raw).not.toContain('PRIVATE KEY');
    expect(JSON.parse(raw).mode).toBe('dpapi');
    expect(await readSealedKey(file, opts)).toBe(privateKeyPem);
  });

  it('fails closed when the DPAPI ciphertext is tampered', async () => {
    const { privateKeyPem } = generateSigningKeyPair();
    const file = join(makeTempDir(), 'judge-ed25519.sealed');
    await writeSealedKey(file, privateKeyPem, opts);
    const env = JSON.parse(readFileSync(file, 'utf8'));
    const ct = Buffer.from(env.ciphertext, 'base64');
    ct[ct.length - 5] = (ct[ct.length - 5]! ^ 0x01) & 0xff;
    writeFileSync(file, JSON.stringify({ ...env, ciphertext: ct.toString('base64') }));
    await expect(readSealedKey(file, opts)).rejects.toThrow(/unseal/i);
  });

  it('reports DPAPI as available', async () => {
    expect((await probeKeyMode('dpapi', 'win32', runCommand)).ok).toBe(true);
  });
});

describe('macOS Keychain sealing (mocked security CLI)', () => {
  function fakeSecurity() {
    const items = new Map<string, string>();
    const calls: { cmd: string; args: string[]; input: string | undefined }[] = [];
    const runner: CommandRunner = async (cmd, args, o) => {
      calls.push({ cmd, args, input: o?.input });
      if (cmd !== 'security') return { code: 127, stdout: '', stderr: 'not found' };
      if (args[0] === '-i') {
        const m = /add-generic-password -U -s (\S+) -a (\S+) -w ([0-9a-f]+)/.exec(o?.input ?? '');
        if (!m) return { code: 1, stdout: '', stderr: 'bad input' };
        items.set(`${m[1]}/${m[2]}`, m[3]!);
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'find-generic-password') {
        const s = args[args.indexOf('-s') + 1];
        const a = args[args.indexOf('-a') + 1];
        const v = items.get(`${s}/${a}`);
        return v ? { code: 0, stdout: `${v}\n`, stderr: '' } : { code: 44, stdout: '', stderr: 'not found' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };
    return { runner, calls, items };
  }

  it('wraps the key with a Keychain-held secret passed on stdin, never argv', async () => {
    const fake = fakeSecurity();
    const { privateKeyPem } = generateSigningKeyPair();
    const file = join(makeTempDir(), 'judge-ed25519.sealed');
    const opts = { mode: 'keychain' as const, account: 'repo-abc', platform: 'darwin' as const, runner: fake.runner };
    await writeSealedKey(file, privateKeyPem, opts);
    const wrapKey = fake.items.get('VeriFact/repo-abc');
    expect(wrapKey).toMatch(/^[0-9a-f]{64}$/);
    for (const c of fake.calls) expect(c.args.join(' ')).not.toContain(wrapKey);
    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain('PRIVATE KEY');
    expect(raw).not.toContain(wrapKey);
    expect(await readSealedKey(file, opts)).toBe(privateKeyPem);
  });

  it('fails closed when the Keychain item is missing', async () => {
    const fake = fakeSecurity();
    const { privateKeyPem } = generateSigningKeyPair();
    const file = join(makeTempDir(), 'judge-ed25519.sealed');
    const opts = { mode: 'keychain' as const, account: 'repo-abc', platform: 'darwin' as const, runner: fake.runner };
    await writeSealedKey(file, privateKeyPem, opts);
    fake.items.clear();
    await expect(readSealedKey(file, opts)).rejects.toThrow(/unseal/i);
  });
});

describe('atomic owner-only key writes', () => {
  const recordingRunner = (icaclsCode: number) => {
    const calls: string[] = [];
    const runner: CommandRunner = async (cmd, args) => {
      calls.push(cmd);
      const name = cmd.split(/[\\/]/).pop()!.toLowerCase();
      if (name === 'whoami.exe') return { code: 0, stdout: '"host\\u","S-1-5-21-1-2-3-1001"\n', stderr: '' };
      if (name === 'icacls.exe') return { code: icaclsCode, stdout: '', stderr: icaclsCode ? 'Access is denied.' : '' };
      return { code: 1, stdout: '', stderr: `unexpected ${cmd} ${args.join(' ')}` };
    };
    return { runner, calls };
  };

  it('leaves no key file and no temp file when the ACL lockdown fails', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'judge-ed25519.sealed');
    const { runner } = recordingRunner(5);
    const { privateKeyPem } = generateSigningKeyPair();
    await expect(writeSealedKey(file, privateKeyPem, { mode: 'acl', account: 'a', platform: 'win32', runner })).rejects.toThrow(/ACL/);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('keeps an existing key file untouched when a re-seal fails', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'judge-ed25519.sealed');
    writeFileSync(file, 'previous');
    const { runner } = recordingRunner(5);
    await expect(
      writeSealedKey(file, generateSigningKeyPair().privateKeyPem, { mode: 'acl', account: 'a', platform: 'win32', runner }),
    ).rejects.toThrow(/ACL/);
    expect(readdirSync(dir)).toEqual(['judge-ed25519.sealed']);
    expect(readFileSync(file, 'utf8')).toBe('previous');
  });

  it('locks the temp file before it is renamed into place', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'judge-ed25519.sealed');
    const { runner } = recordingRunner(0);
    const { privateKeyPem } = generateSigningKeyPair();
    await writeSealedKey(file, privateKeyPem, { mode: 'acl', account: 'a', platform: 'win32', runner });
    expect(readdirSync(dir)).toEqual(['judge-ed25519.sealed']);
    expect(await readSealedKey(file, { mode: 'acl', account: 'a', platform: 'win32', runner })).toBe(privateKeyPem);
  });

  it.runIf(process.platform === 'win32')('calls whoami, icacls, and powershell by their System32 paths', async () => {
    const calls: string[] = [];
    const spy: CommandRunner = (cmd, args, o) => {
      calls.push(cmd);
      return runCommand(cmd, args, o);
    };
    const file = join(makeTempDir(), 'judge-ed25519.sealed');
    const opts = { mode: 'dpapi' as const, account: 'repo-abc', platform: 'win32' as const, runner: spy };
    await writeSealedKey(file, generateSigningKeyPair().privateKeyPem, opts);
    await readSealedKey(file, opts);
    expect(calls.length).toBeGreaterThanOrEqual(4);
    for (const c of calls) expect(c.toLowerCase()).toMatch(/\\system32\\(whoami|icacls|windowspowershell\\v1\.0\\powershell)\.exe$/);
  });
});

describe('sealed envelope validation', () => {
  it('refuses to read an envelope whose mode differs from the configured mode (no downgrade)', async () => {
    const { privateKeyPem } = generateSigningKeyPair();
    const file = join(makeTempDir(), 'judge-ed25519.sealed');
    await writeSealedKey(file, privateKeyPem, { mode: 'acl', account: 'a', platform: process.platform, runner: runCommand });
    await expect(
      readSealedKey(file, { mode: 'dpapi', account: 'a', platform: 'win32', runner: runCommand }),
    ).rejects.toThrow(/mode/i);
  });

  it('fails closed on a corrupted envelope', async () => {
    const file = join(makeTempDir(), 'judge-ed25519.sealed');
    writeFileSync(file, '{"v":1,"mode":"acl"');
    await expect(
      readSealedKey(file, { mode: 'acl', account: 'a', platform: process.platform, runner: runCommand }),
    ).rejects.toThrow(/sealed key/i);
  });
});
