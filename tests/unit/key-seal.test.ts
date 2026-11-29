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
      const input = o?.input === undefined ? undefined : String(o.input);
      calls.push({ cmd, args, input });
      if (cmd !== 'security') return { code: 127, stdout: '', stderr: 'not found' };
      if (args[0] === '-i') {
        const m = /add-generic-password -U -s (\S+) -a (\S+) -w ([0-9a-f]+)/.exec(input ?? '');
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
  const OWNER = 'S-1-5-21-1-2-3-1001';
  /**
   * Fake Windows tools: PowerShell applies the DACL (exit lockCode) and prints the expected owner-only
   * SDDL as .NET renders it (`expected`); `icacls /save` reports `savedSddl`.
   */
  const recordingRunner = (
    lockCode: number,
    savedSddl = `D:PAI(A;;FA;;;${OWNER})`,
    owner = OWNER,
    expected = `D:P(A;;FA;;;${owner})`,
  ) => {
    const calls: string[] = [];
    const runner: CommandRunner = async (cmd, args) => {
      calls.push(cmd);
      const name = cmd.split(/[\\/]/).pop()!.toLowerCase();
      if (name === 'whoami.exe') return { code: 0, stdout: `"host\\u","${owner}"\n`, stderr: '' };
      if (name === 'powershell.exe') {
        return lockCode ? { code: lockCode, stdout: '', stderr: 'Access is denied.' } : { code: 0, stdout: expected, stderr: '' };
      }
      if (name === 'icacls.exe' && args[1] === '/save') {
        writeFileSync(args[2]!, Buffer.from(`x\r\n${savedSddl}\r\n`, 'utf16le'));
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: `unexpected ${cmd} ${args.join(' ')}` };
    };
    return { runner, calls };
  };

  it.each([
    ['an extra SYSTEM ACE', `D:PAI(A;;FA;;;${OWNER})(A;;FA;;;SY)`],
    ['a logon-session read ACE', `D:PAI(A;;FA;;;${OWNER})(A;;0x1200a9;;;S-1-5-5-0-1)`],
    ['an unprotected DACL', `D:AI(A;;FA;;;${OWNER})`],
    ['a non-owner single ACE', 'D:PAI(A;;FA;;;S-1-5-21-9-9-9-500)'],
    ['less than full control', `D:PAI(A;;FR;;;${OWNER})`],
  ])('fails closed and leaves nothing when the DACL read-back shows %s (Defect B)', async (_n, sddl) => {
    const dir = makeTempDir();
    const file = join(dir, 'judge-ed25519.sealed');
    const { runner } = recordingRunner(0, sddl);
    await expect(
      writeSealedKey(file, generateSigningKeyPair().privateKeyPem, { mode: 'acl', account: 'a', platform: 'win32', runner }),
    ).rejects.toThrow(/owner-only/i);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('accepts the SDDL alias Windows uses for the built-in Administrator owner (CI runner user, RID 500)', async () => {
    const dir = makeTempDir();
    const file = join(dir, 'judge-ed25519.sealed');
    const admin = 'S-1-5-21-1-2-3-500';
    const { runner } = recordingRunner(0, 'D:PAI(A;;FA;;;LA)', admin, 'D:P(A;;FA;;;LA)');
    const pem = generateSigningKeyPair().privateKeyPem;
    await writeSealedKey(file, pem, { mode: 'acl', account: 'a', platform: 'win32', runner });
    expect(await readSealedKey(file, { mode: 'acl', account: 'a', platform: 'win32', runner })).toBe(pem);
  });

  it.each([
    ['an alias that is not the owner token', 'D:PAI(A;;FA;;;LA)', `D:P(A;;FA;;;${OWNER})`],
    ['a group alias', 'D:PAI(A;;FA;;;BA)', `D:P(A;;FA;;;${OWNER})`],
    ['no expected token from PowerShell', `D:PAI(A;;FA;;;${OWNER})`, ''],
  ])('fails closed on %s', async (_n, saved, expected) => {
    const dir = makeTempDir();
    const { runner } = recordingRunner(0, saved, OWNER, expected);
    await expect(
      writeSealedKey(join(dir, 'k.sealed'), generateSigningKeyPair().privateKeyPem, { mode: 'acl', account: 'a', platform: 'win32', runner }),
    ).rejects.toThrow(/owner-only/i);
    expect(readdirSync(dir)).toEqual([]);
  });

  it.runIf(process.platform === 'win32')(
    'leaves exactly one owner full-control ACE even when the parent has no inheritable entries (Defect B, live)',
    async () => {
      const sid = /"(S-1-[0-9-]+)"/.exec(execFileSync('C:\\Windows\\System32\\whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }))![1]!;
      const dir = makeTempDir('vf-noinh-');
      execFileSync('C:\\Windows\\System32\\icacls.exe', [dir, '/inheritance:r', '/grant:r', `*${sid}:F`]);
      for (const mode of ['acl', 'dpapi'] as const) {
        const file = join(dir, `${mode}.sealed`);
        await writeSealedKey(file, generateSigningKeyPair().privateKeyPem, { mode, account: 'a', platform: 'win32', runner: runCommand });
        const save = join(makeTempDir('vf-save-'), 'acl.txt');
        execFileSync('C:\\Windows\\System32\\icacls.exe', [file, '/save', save]);
        const sddl = readFileSync(save).toString('utf16le').split(/\r?\n/)[1]!.trim();
        // Windows renders the built-in Administrator (RID 500, the CI runner user) as the alias LA.
        const owner = sid.endsWith('-500') ? `(?:${sid}|LA)` : sid;
        expect(sddl, mode).toMatch(new RegExp(`^D:P[A-Z]*\\(A;;FA;;;${owner}\\)$`));
      }
    },
  );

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
