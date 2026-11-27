import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VfError } from '../errors.js';
import type { CommandRunner } from '../util/exec.js';
import { windowsSystemBinary } from '../util/exec.js';

export type KeyMode = 'dpapi' | 'keychain' | 'acl';

export interface SealOptions {
  mode: KeyMode;
  /** Repo id; binds the sealed blob to one project and names the Keychain item. */
  account: string;
  platform: NodeJS.Platform;
  runner: CommandRunner;
}

type Env = Record<string, string | undefined>;

const KEYCHAIN_SERVICE = 'VeriFact';
const ACCOUNT_RE = /^[a-z0-9][a-z0-9-]{0,80}$/;

/**
 * Explicit VERIFACT_KEY_MODE wins. Otherwise: DPAPI on Windows, Keychain on macOS,
 * owner-only ACL file on macOS CI (no interactive Keychain). Anything else fails closed.
 */
export function resolveKeyMode(platform: NodeJS.Platform, env: Env): KeyMode {
  const explicit = env.VERIFACT_KEY_MODE?.trim();
  if (explicit) {
    if (explicit === 'acl') return 'acl';
    if (explicit === 'dpapi' && platform === 'win32') return 'dpapi';
    if (explicit === 'keychain' && platform === 'darwin') return 'keychain';
    throw new VfError(`key mode "${explicit}" is not supported on ${platform} (use dpapi on Windows, keychain on macOS, or acl)`);
  }
  if (platform === 'win32') return 'dpapi';
  if (platform === 'darwin') return isCi(env) ? 'acl' : 'keychain';
  throw new VfError(`no default key mode on unsupported platform ${platform}; set VERIFACT_KEY_MODE=acl explicitly`);
}

function isCi(env: Env): boolean {
  const v = env.CI?.trim().toLowerCase();
  return v !== undefined && v !== '' && v !== '0' && v !== 'false';
}

export async function writeSealedKey(file: string, privateKeyPem: string, opts: SealOptions): Promise<void> {
  assertAccount(opts.account);
  let envelope: Record<string, unknown>;
  switch (opts.mode) {
    case 'dpapi':
      envelope = { v: 1, mode: 'dpapi', ciphertext: await dpapi('protect', opts, Buffer.from(privateKeyPem, 'utf8')) };
      break;
    case 'keychain':
      envelope = { v: 1, mode: 'keychain', service: KEYCHAIN_SERVICE, ...(await keychainSeal(privateKeyPem, opts)) };
      break;
    case 'acl':
      envelope = { v: 1, mode: 'acl', pem: Buffer.from(privateKeyPem, 'utf8').toString('base64') };
      break;
  }
  // Write to a fresh temp file, lock it down, then atomically rename into place:
  // a failed ACL call never leaves a readable key (or clobbers an existing one).
  const tmp = `${file}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tmp, JSON.stringify(envelope), { mode: 0o600, flag: 'wx' });
    await restrictToOwner(tmp, opts);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export async function readSealedKey(file: string, opts: SealOptions): Promise<string> {
  assertAccount(opts.account);
  let env: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
    env = parsed as Record<string, unknown>;
  } catch (e) {
    throw new VfError(`sealed key file is unreadable or corrupted: ${(e as Error).message}`);
  }
  if (env.v !== 1) throw new VfError('sealed key file has an unknown version');
  if (env.mode !== opts.mode) {
    throw new VfError(`sealed key mode "${String(env.mode)}" does not match configured key mode "${opts.mode}"`);
  }
  try {
    switch (opts.mode) {
      case 'dpapi':
        return (await dpapi('unprotect', opts, Buffer.from(str(env.ciphertext), 'base64'))).toString('utf8');
      case 'keychain':
        return await keychainUnseal(env, opts);
      case 'acl':
        return Buffer.from(str(env.pem), 'base64').toString('utf8');
    }
  } catch (e) {
    if (e instanceof VfError) throw e;
    throw new VfError(`could not unseal private key: ${(e as Error).message}`);
  }
}

/** Non-destructive availability check used by `vf doctor`. */
export async function probeKeyMode(mode: KeyMode, platform: NodeJS.Platform, runner: CommandRunner): Promise<{ ok: boolean; detail: string }> {
  if (mode === 'acl') return { ok: true, detail: 'owner-only ACL file fallback' };
  if (mode === 'dpapi') {
    if (platform !== 'win32') return { ok: false, detail: 'DPAPI requires Windows' };
    const r = await runPowerShell(runner, DPAPI_PROBE_SCRIPT, '');
    return r.code === 0 && r.stdout.includes('VF-DPAPI-OK')
      ? { ok: true, detail: 'Windows DPAPI CurrentUser round-trip OK' }
      : { ok: false, detail: `DPAPI round-trip failed: ${firstLine(r.stderr)}` };
  }
  if (platform !== 'darwin') return { ok: false, detail: 'Keychain requires macOS' };
  const r = await runner('security', ['list-keychains'], { timeoutMs: 15_000 });
  return r.code === 0
    ? { ok: true, detail: 'macOS Keychain reachable (unverified on Mac awaiting Step 0 proof)' }
    : { ok: false, detail: `security CLI failed: ${firstLine(r.stderr)}` };
}

// ---------- DPAPI (Windows) ----------

const DPAPI_SCRIPT = (op: 'Protect' | 'Unprotect') => `
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
try {
  Add-Type -AssemblyName System.Security
  $lines = [Console]::In.ReadToEnd() -split "\`n"
  $entropy = [Text.Encoding]::UTF8.GetBytes('VeriFact-judge-key-v1:' + $lines[0].Trim())
  $data = [Convert]::FromBase64String($lines[1].Trim())
  $out = [Security.Cryptography.ProtectedData]::${op}($data, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Console]::Out.Write([Convert]::ToBase64String($out))
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
`;

const DPAPI_PROBE_SCRIPT = `
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
try {
  Add-Type -AssemblyName System.Security
  $d = [byte[]](1..16); $s = [Security.Cryptography.DataProtectionScope]::CurrentUser
  $p = [Security.Cryptography.ProtectedData]::Protect($d, $null, $s)
  $u = [Security.Cryptography.ProtectedData]::Unprotect($p, $null, $s)
  if ([Convert]::ToBase64String($u) -eq [Convert]::ToBase64String($d)) { [Console]::Out.Write('VF-DPAPI-OK') } else { exit 1 }
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
`;

async function dpapi(op: 'protect', opts: SealOptions, data: Buffer): Promise<string>;
async function dpapi(op: 'unprotect', opts: SealOptions, data: Buffer): Promise<Buffer>;
async function dpapi(op: 'protect' | 'unprotect', opts: SealOptions, data: Buffer): Promise<string | Buffer> {
  if (opts.platform !== 'win32') throw new VfError('DPAPI sealing requires Windows');
  const script = DPAPI_SCRIPT(op === 'protect' ? 'Protect' : 'Unprotect');
  const r = await runPowerShell(opts.runner, script, `${opts.account}\n${data.toString('base64')}\n`);
  const out = r.stdout.trim();
  if (r.code !== 0 || !/^[A-Za-z0-9+/]+=*$/.test(out)) {
    throw new VfError(`could not ${op === 'protect' ? 'seal' : 'unseal'} private key with DPAPI: ${firstLine(r.stderr)}`);
  }
  return op === 'protect' ? out : Buffer.from(out, 'base64');
}

function runPowerShell(runner: CommandRunner, script: string, input: string) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return runner(
    windowsSystemBinary('WindowsPowerShell\\v1.0\\powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { input, timeoutMs: 60_000 },
  );
}

// ---------- Keychain (macOS, unverified on Mac awaiting Step 0 proof) ----------

async function keychainSeal(privateKeyPem: string, opts: SealOptions) {
  if (opts.platform !== 'darwin') throw new VfError('Keychain sealing requires macOS');
  const wrapKey = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', wrapKey, iv);
  cipher.setAAD(Buffer.from(opts.account, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(privateKeyPem, 'utf8'), cipher.final()]);
  // `security -i` reads commands from stdin so the wrapping secret never appears in argv.
  const r = await opts.runner('security', ['-i'], {
    input: `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${opts.account} -w ${wrapKey.toString('hex')}\n`,
    timeoutMs: 30_000,
  });
  if (r.code !== 0) throw new VfError(`could not seal private key in macOS Keychain: ${firstLine(r.stderr)}`);
  return {
    account: opts.account,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

async function keychainUnseal(env: Record<string, unknown>, opts: SealOptions): Promise<string> {
  if (opts.platform !== 'darwin') throw new VfError('Keychain unsealing requires macOS');
  if (env.account !== opts.account) throw new VfError('could not unseal private key: Keychain account mismatch');
  const r = await opts.runner('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', opts.account, '-w'], {
    timeoutMs: 30_000,
  });
  const hex = r.stdout.trim();
  if (r.code !== 0 || !/^[0-9a-f]{64}$/.test(hex)) {
    throw new VfError(`could not unseal private key: Keychain item unavailable (${firstLine(r.stderr)})`);
  }
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(hex, 'hex'), Buffer.from(str(env.iv), 'base64'));
  decipher.setAAD(Buffer.from(opts.account, 'utf8'));
  decipher.setAuthTag(Buffer.from(str(env.tag), 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(str(env.ciphertext), 'base64')), decipher.final()]).toString('utf8');
}

// ---------- helpers ----------

/**
 * Replaces the DACL with a protected descriptor holding exactly one ACE (owner SID, full control).
 * `icacls /grant:r` alone keeps explicit creation ACEs (SYSTEM, Administrators, logon session).
 */
const OWNER_DACL_SCRIPT = `
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'
try {
  $lines = [Console]::In.ReadToEnd() -split "\`n"
  $path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($lines[0].Trim()))
  $sid = New-Object System.Security.Principal.SecurityIdentifier($lines[1].Trim())
  $sec = New-Object System.Security.AccessControl.FileSecurity
  $sec.SetAccessRuleProtection($true, $false)
  $sec.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)))
  [System.IO.File]::SetAccessControl($path, $sec)
  # Expected owner-only DACL as Windows renders it (well-known accounts use aliases, e.g. LA for RID 500).
  $expected = New-Object System.Security.AccessControl.RawSecurityDescriptor("D:P(A;;FA;;;" + $sid.Value + ")")
  [Console]::Out.Write($expected.GetSddlForm([System.Security.AccessControl.AccessControlSections]::Access))
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
`;

/** Owner-only access: POSIX 0600, or a verified protected single-owner DACL on Windows. */
async function restrictToOwner(file: string, opts: SealOptions): Promise<void> {
  if (opts.platform !== 'win32') {
    chmodSync(file, 0o600);
    return;
  }
  const who = await opts.runner(windowsSystemBinary('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { timeoutMs: 15_000 });
  const sid = /"(S-1-[0-9-]+)"/.exec(who.stdout)?.[1];
  if (who.code !== 0 || !sid) throw new VfError('could not resolve the current user SID to restrict key file access');
  const r = await runPowerShell(opts.runner, OWNER_DACL_SCRIPT, `${Buffer.from(file, 'utf8').toString('base64')}\n${sid}\n`);
  if (r.code !== 0) throw new VfError(`could not restrict key file ACL: ${firstLine(r.stderr || r.stdout)}`);
  // The owner's ACE token exactly as .NET renders it for this SID: the SID itself or a well-known alias.
  const ownerToken = /^D:P\(A;;FA;;;(S-1-[0-9-]+|[A-Z]{2})\)$/.exec(r.stdout.trim())?.[1];
  const sddl = await readDacl(file, opts.runner);
  const m = /^D:([A-Z]*)\(A;;FA;;;(S-1-[0-9-]+|[A-Z]{2})\)$/.exec(sddl);
  if (!ownerToken || !m || !m[1]!.includes('P') || m[2] !== ownerToken) {
    throw new VfError(`key file DACL is not owner-only after lockdown: ${sddl || '(unreadable)'}`);
  }
}

/** Independent read-back of a file's DACL in SDDL form via `icacls /save` (UTF-16LE: name line, SDDL line). */
async function readDacl(file: string, runner: CommandRunner): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'vf-acl-'));
  try {
    const save = join(dir, 'acl.txt');
    const r = await runner(windowsSystemBinary('icacls.exe'), [file, '/save', save], { timeoutMs: 15_000 });
    if (r.code !== 0) return '';
    return readFileSync(save).toString('utf16le').split(/\r?\n/)[1]?.trim() ?? '';
  } catch {
    return '';
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function assertAccount(account: string): void {
  if (!ACCOUNT_RE.test(account)) throw new VfError(`invalid key account id "${account}"`);
}

function str(v: unknown): string {
  if (typeof v !== 'string' || v === '') throw new VfError('sealed key file is missing a required field');
  return v;
}

function firstLine(s: string): string {
  return s.trim().split(/\r?\n/)[0] ?? '';
}
