/**
 * Holdout adversarial tests for PR #1, written independently by Adversarial QA & Reviewer
 * from SPEC.md AC-2 / AC-8 and ARCHITECTURE.md section 2. Not authored by the builder.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, cpSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CliContext } from '../../src/cli/main.js';
import { main } from '../../src/cli/main.js';
import { canonicalize } from '../../src/crypto/canonical-json.js';
import { readSealedKey, resolveKeyMode, writeSealedKey } from '../../src/crypto/key-seal.js';
import { generateSigningKeyPair, loadSigningKey, signBytes } from '../../src/crypto/signer.js';
import { VfError } from '../../src/errors.js';
import { verifyRecordBundle, writeSignedRecord } from '../../src/records/record-bundle.js';
import { resolveHostStore } from '../../src/store/host-store.js';
import type { CommandRunner } from '../../src/util/exec.js';
import { runCommand } from '../../src/util/exec.js';
import { cleanupTempDirs, flipByte, gitStatusIgnored, makeGitRepo, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);

const isWin = process.platform === 'win32';
const ROOT = join(import.meta.dirname, '..', '..');

function ctxFor(cwd: string, env: Record<string, string | undefined>, overrides: Partial<CliContext> = {}) {
  const lines: string[] = [];
  const ctx: CliContext = {
    cwd,
    env,
    platform: process.platform,
    homedir: homedir(),
    nodeVersion: process.versions.node,
    runner: runCommand,
    out: (l) => lines.push(l),
    err: (l) => lines.push(l),
    ...overrides,
  };
  return { ctx, text: () => lines.join('\n') };
}

const hostCtx = (env: Record<string, string | undefined>) => ({ platform: process.platform, env, homedir: homedir() });
const aclEnv = () => ({ VERIFACT_HOME: makeTempDir('vf-qa-home-'), VERIFACT_KEY_MODE: 'acl' });

function expectRejected(repo: string, verifactHome: string) {
  expect(() => resolveHostStore(repo, hostCtx({ VERIFACT_HOME: verifactHome }))).toThrow(VfError);
}

function junction(target: string, path: string) {
  symlinkSync(target, path, 'junction');
}

function trySymlink(target: string, path: string, type: 'dir' | 'file'): boolean {
  try {
    symlinkSync(target, path, type);
    return true;
  } catch {
    return false; // Windows without Developer Mode cannot create symlinks
  }
}

// ---------------------------------------------------------------------------
// 1. External Host Judge Store escape paths
// ---------------------------------------------------------------------------
describe('holdout: judge store escape paths', () => {
  it.each(['.vf', 'sub/..', '.', 'a/b/c'])('rejects relative VERIFACT_HOME %j', (rel) => {
    const repo = makeGitRepo();
    expectRejected(repo, rel);
  });

  it('rejects VERIFACT_HOME inside a repo subdirectory', () => {
    const repo = makeGitRepo();
    mkdirSync(join(repo, 'deep', 'er'), { recursive: true });
    expectRejected(repo, join(repo, 'deep', 'er'));
  });

  it('rejects VERIFACT_HOME inside a different git repository', () => {
    const repo = makeGitRepo();
    const other = makeGitRepo('other-repo');
    mkdirSync(join(other, 'nested'));
    expectRejected(repo, join(other, 'nested'));
  });

  it('rejects VERIFACT_HOME inside a git worktree marked by a .git file', () => {
    const repo = makeGitRepo();
    const wt = makeTempDir('vf-qa-wt-');
    writeFileSync(join(wt, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n');
    mkdirSync(join(wt, 'store'));
    expectRejected(repo, join(wt, 'store'));
  });

  it('rejects LOCALAPPDATA / homedir defaults that land inside the repo', () => {
    const repo = makeGitRepo();
    if (isWin) {
      expect(() => resolveHostStore(repo, hostCtx({ LOCALAPPDATA: join(repo, 'appdata') }))).toThrow(VfError);
    } else {
      expect(() => resolveHostStore(repo, { platform: 'darwin', env: {}, homedir: repo })).toThrow(VfError);
    }
  });

  it('accepts a clean VERIFACT_HOME outside every repo (control)', () => {
    const repo = makeGitRepo();
    const home = makeTempDir('vf-qa-ok-');
    const store = resolveHostStore(repo, hostCtx({ VERIFACT_HOME: home }));
    expect(store.root.startsWith(home)).toBe(true);
    expect(store.repoId).toMatch(/^demo-repo-[0-9a-f]{12}$/);
  });

  describe.runIf(isWin)('Windows path aliasing', () => {
    it('rejects forward slashes, mixed slashes, and drive-letter casing variants', () => {
      const repo = makeGitRepo();
      const fwd = repo.replace(/\\/g, '/');
      expectRejected(repo, `${fwd}/.vf`);
      expectRejected(repo, `${repo.replace(/\\/g, '/').replace(/\//, '\\')}\\.vf`);
      expectRejected(repo, `${repo[0]!.toLowerCase()}${repo.slice(1)}\\.vf`);
      expectRejected(repo, `${repo.toUpperCase()}\\.vf`);
      expectRejected(repo, `${repo}\\x\\..\\.vf`);
      expectRejected(repo, `${repo}\\\\.vf`);
    });

    it('drive-rooted VERIFACT_HOME without a drive letter (\\path) never resolves inside the repo', () => {
      const repo = makeGitRepo();
      // `\path` binds to the drive of process.cwd(): rejected when that is the repo drive, a different place otherwise.
      let root: string | undefined;
      try {
        root = resolveHostStore(repo, hostCtx({ VERIFACT_HOME: `${repo.slice(2)}\\.vf` })).root;
      } catch (e) {
        expect(e).toBeInstanceOf(VfError);
      }
      if (root !== undefined) expect(root.toLowerCase().startsWith(`${repo.toLowerCase()}\\`)).toBe(false);
    });

    it('rejects drive-relative VERIFACT_HOME (C:path)', () => {
      const repo = makeGitRepo();
      expectRejected(repo, `${repo.slice(0, 2)}vf-home`);
    });

    it('trailing-dot / trailing-space VERIFACT_HOME never writes inside the repo (Node uses \\\\?\\ paths: a real sibling dir)', async () => {
      for (const suffix of ['.', ' ']) {
        const repo = makeGitRepo(`r${suffix === '.' ? 'dot' : 'sp'}`);
        await main(['init'], ctxFor(repo, { VERIFACT_HOME: `${repo}${suffix}\\.vf`, VERIFACT_KEY_MODE: 'acl' }).ctx);
        expect(gitStatusIgnored(repo)).toBe('');
        expect(existsSync(join(repo, '.vf'))).toBe(false);
      }
    });

    it('never executes helper binaries planted in the target repo (cwd hijack of git/whoami/icacls/powershell)', async () => {
      const repo = makeGitRepo();
      const marker = join(makeTempDir('vf-qa-mark-'), 'ran');
      // A planted .cmd would need a shell; a planted .exe is what CreateProcess cwd-search would pick up.
      for (const name of ['git.exe', 'whoami.exe', 'icacls.exe', 'powershell.exe']) {
        writeFileSync(join(repo, name), 'MZ not a real program');
      }
      const prev = process.cwd();
      // Windows default: CreateProcess / libuv search the current directory before PATH unless this is set.
      const prevNoCwd = process.env.NoDefaultCurrentDirectoryInExePath;
      delete process.env.NoDefaultCurrentDirectoryInExePath;
      process.chdir(repo);
      try {
        const s = ctxFor(repo, aclEnv());
        expect(await main(['init'], s.ctx), s.text()).toBe(0);
        const d = ctxFor(repo, {}, { platform: 'win32' });
        await main(['doctor'], d.ctx);
        expect(d.text()).toMatch(/PASS\s+git\s+git version/);
      } finally {
        process.chdir(prev);
        if (prevNoCwd !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = prevNoCwd;
      }
      expect(existsSync(marker)).toBe(false);
    }, 90_000); // vf doctor waits up to 20 s on an unreachable docker engine

    it('rejects the \\\\?\\ extended-length prefix and \\\\.\\ device prefix', () => {
      const repo = makeGitRepo();
      expectRejected(repo, `\\\\?\\${repo}\\.vf`);
      expectRejected(repo, `\\\\.\\${repo}\\.vf`);
    });

    it('rejects an administrative UNC share alias of the repo when the share is reachable', () => {
      const repo = makeGitRepo();
      const unc = `\\\\localhost\\${repo[0]}$${repo.slice(2)}`;
      if (!existsSync(unc)) return; // admin share not reachable without elevation
      expectRejected(repo, `${unc}\\.vf`);
    });

    it('rejects an 8.3 short-name alias of the repo', () => {
      const repo = makeGitRepo();
      const short = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-Command', `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${repo}').ShortPath`],
        { encoding: 'utf8' },
      ).trim();
      if (short === '' || short.toLowerCase() === repo.toLowerCase()) return; // 8.3 names disabled on this volume
      expectRejected(repo, `${short}\\.vf`);
    });

    it('rejects a junction that points into the repo', () => {
      const repo = makeGitRepo();
      const outside = makeTempDir('vf-qa-j-');
      junction(repo, join(outside, 'link'));
      expectRejected(repo, join(outside, 'link', 'store'));
    });

    it('rejects a dangling junction that points at a not-yet-created repo subdirectory, and writes nothing into the repo', async () => {
      const repo = makeGitRepo();
      const outside = makeTempDir('vf-qa-j-');
      junction(join(repo, 'future'), join(outside, 'link'));
      const s = ctxFor(repo, { VERIFACT_HOME: join(outside, 'link'), VERIFACT_KEY_MODE: 'acl' });
      expect(await main(['init'], s.ctx)).toBe(1);
      expect(existsSync(join(repo, 'future'))).toBe(false);
      expect(gitStatusIgnored(repo)).toBe('');
    });

    it('fails closed (exit 1, no crash) on a junction loop', async () => {
      const repo = makeGitRepo();
      const outside = makeTempDir('vf-qa-loop-');
      const a = join(outside, 'a');
      const b = join(outside, 'b');
      mkdirSync(a);
      junction(a, b);
      rmSync(a, { recursive: true, force: true });
      junction(b, a); // a -> b -> a
      const s = ctxFor(repo, { VERIFACT_HOME: join(a, 'x'), VERIFACT_KEY_MODE: 'acl' });
      expect(await main(['init'], s.ctx)).toBe(1);
      expect(gitStatusIgnored(repo)).toBe('');
    });

    it('rejects a pre-existing store subdirectory replaced by a junction into the repo', async () => {
      const repo = makeGitRepo();
      const env = aclEnv();
      const s = ctxFor(repo, env);
      expect(await main(['init'], s.ctx)).toBe(0);
      const store = resolveHostStore(repo, s.ctx);
      rmSync(store.dirs.records, { recursive: true, force: true });
      mkdirSync(join(repo, 'stolen'));
      junction(join(repo, 'stolen'), store.dirs.records);
      const again = ctxFor(repo, env);
      expect(await main(['init'], again.ctx)).toBe(1);
      expect(again.text()).toMatch(/inside the target repository/i);
    });
  });

  describe.runIf(!isWin)('POSIX path aliasing', () => {
    it('rejects a symlink into the repo, double slashes, and (darwin) case variants', () => {
      const repo = makeGitRepo();
      const outside = makeTempDir('vf-qa-s-');
      symlinkSync(repo, join(outside, 'link'));
      expectRejected(repo, join(outside, 'link', 'store'));
      expectRejected(repo, `${repo}//.vf`);
      expectRejected(repo, `${repo}/x/../.vf`);
      if (process.platform === 'darwin') expectRejected(repo, `${repo.toUpperCase()}/.vf`);
    });

    it('fails closed on a symlink loop', async () => {
      const repo = makeGitRepo();
      const outside = makeTempDir('vf-qa-loop-');
      symlinkSync(join(outside, 'b'), join(outside, 'a'));
      symlinkSync(join(outside, 'a'), join(outside, 'b'));
      const s = ctxFor(repo, { VERIFACT_HOME: join(outside, 'a', 'x'), VERIFACT_KEY_MODE: 'acl' });
      expect(await main(['init'], s.ctx)).toBe(1);
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Canonical JSON + Ed25519 tamper resistance
// ---------------------------------------------------------------------------
describe('holdout: canonical JSON', () => {
  it('is invariant under nested key-order permutations', () => {
    const a = { z: { y: [1, { b: 2, a: 1 }], x: null }, a: { d: true, c: 'é' } };
    const b = { a: { c: 'é', d: true }, z: { x: null, y: [1, { a: 1, b: 2 }] } };
    expect(canonicalize(a)).toBe(canonicalize(b));
    expect(canonicalize(a)).toBe('{"a":{"c":"é","d":true},"z":{"x":null,"y":[1,{"a":1,"b":2}]}}');
  });

  it('round-trips unicode edge cases byte-for-byte (idempotent)', () => {
    const v = { nfc: 'é', nfd: 'é', emoji: '\u{1F600}', lone: '\ud800', ctl: '\u0000\u001f', sep: '  ', q: '"\\/' };
    const once = canonicalize(v);
    expect(canonicalize(JSON.parse(once))).toBe(once);
    // No silent normalization: NFC and NFD stay distinct, so the signature binds exact code points.
    expect(canonicalize({ s: 'é' })).not.toBe(canonicalize({ s: 'é' }));
  });

  it('rejects sparse arrays instead of emitting invalid JSON', () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [1, , 3];
    let out: string | undefined;
    let threw = false;
    try {
      out = canonicalize(sparse);
    } catch {
      threw = true;
    }
    if (!threw) expect(() => JSON.parse(out!)).not.toThrow();
    expect(threw).toBe(true);
  });

  it.each([
    ['undefined', undefined],
    ['nested undefined', { a: undefined }],
    ['bigint', 1n],
    ['function', () => 1],
    ['symbol', Symbol('x')],
    ['NaN', Number.NaN],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['Date', new Date(0)],
    ['Map', new Map()],
    ['Buffer', Buffer.from('x')],
  ])('fails closed on %s', (_label, value) => {
    expect(() => canonicalize(value)).toThrow();
  });
});

describe('holdout: signed record tamper resistance', () => {
  function setup(taskIds = ['t-001']) {
    const recordsDir = makeTempDir('vf-qa-rec-');
    const keys = generateSigningKeyPair();
    for (const taskId of taskIds) {
      writeSignedRecord({
        recordsDir,
        taskId,
        payload: { verdict: 'pass', attempts: 1, nested: { z: 1, a: ['é', '😀'] } },
        artifacts: { 'patch.diff': `diff for ${taskId}\n`, 'task.json': `{"task":"${taskId}"}` },
        ...keys,
      });
    }
    const v = (taskId = 't-001', pub = keys.publicKeyPem) => verifyRecordBundle({ recordsDir, taskId, publicKeyPem: pub });
    const p = (name: string, taskId = 't-001') => join(recordsDir, taskId, name);
    return { recordsDir, keys, v, p };
  }

  it('writes the ARCHITECTURE.md canonical layout records/<task-id>/{record.json,record.sig,artifacts}', () => {
    const { v, p } = setup();
    for (const f of ['record.json', 'record.sig', 'patch.diff', 'task.json']) expect(existsSync(p(f))).toBe(true);
    expect(v().ok).toBe(true);
  });

  it('rejects every single-byte flip anywhere in record.json', () => {
    const { v, p } = setup();
    const orig = readFileSync(p('record.json'));
    for (let i = 0; i < orig.length; i++) {
      writeFileSync(p('record.json'), flipByte(orig, i));
      expect(v().ok, `byte ${i}`).toBe(false);
    }
    writeFileSync(p('record.json'), orig);
    expect(v().ok).toBe(true);
  });

  it.each([
    ['trailing newline', (b: Buffer) => Buffer.concat([b, Buffer.from('\n')])],
    ['trailing space', (b: Buffer) => Buffer.concat([b, Buffer.from(' ')])],
    ['trailing NUL', (b: Buffer) => Buffer.concat([b, Buffer.from([0])])],
    ['UTF-8 BOM prefix', (b: Buffer) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), b])],
    ['truncated by one byte', (b: Buffer) => b.subarray(0, b.length - 1)],
    ['pretty-printed', (b: Buffer) => Buffer.from(JSON.stringify(JSON.parse(b.toString('utf8')), null, 2))],
    ['NFD-normalized strings', (b: Buffer) => Buffer.from(b.toString('utf8').normalize('NFD'))],
    ['unicode-escaped é', (b: Buffer) => Buffer.from(b.toString('utf8').replace('é', '\\u00e9'))],
  ])('rejects record.json with %s', (_l, mutate) => {
    const { v, p } = setup();
    writeFileSync(p('record.json'), mutate(readFileSync(p('record.json'))));
    expect(v().ok).toBe(false);
  });

  it.each([
    ['truncated by 1 char', (s: string) => s.trim().slice(0, -1)],
    ['truncated by 4 chars', (s: string) => s.trim().slice(0, -4)],
    ['half length', (s: string) => s.slice(0, 44)],
    ['empty', () => ''],
    ['whitespace only', () => '  \n'],
    ['trailing garbage', (s: string) => `${s.trim()}AAAA`],
    ['doubled signature', (s: string) => `${s.trim()}${s.trim()}`],
    ['internal newline', (s: string) => `${s.slice(0, 20)}\n${s.slice(20)}`],
    ['non-canonical base64 padding bits', (s: string) => {
      const t = s.trim();
      const last = t[t.length - 3]!;
      const alt = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
      return `${t.slice(0, -3)}${alt[(alt.indexOf(last) ^ 1) & 63]}${t.slice(-2)}`;
    }],
  ])('rejects record.sig %s', (_l, mutate) => {
    const { v, p } = setup();
    const original = readFileSync(p('record.sig'), 'utf8');
    const mutated = mutate(original);
    expect(mutated.trim()).not.toBe(original.trim()); // a mutation that changes nothing proves nothing
    writeFileSync(p('record.sig'), mutated);
    expect(v().ok).toBe(false);
  });

  it('rejects record.sig re-encoded in the base64url alphabet', () => {
    // ~6% of Ed25519 signatures contain no "+" or "/": draw fresh keys until one does, so the mutation is never a no-op.
    for (let attempt = 0; attempt < 200; attempt++) {
      const { v, p } = setup();
      const sig = readFileSync(p('record.sig'), 'utf8').trim();
      if (!/[+/]/.test(sig)) continue;
      const url = sig.replace(/\+/g, '-').replace(/\//g, '_');
      expect(url).not.toBe(sig);
      writeFileSync(p('record.sig'), url);
      expect(v().ok).toBe(false);
      return;
    }
    throw new Error('no signature with "+" or "/" in 200 draws');
  });

  it('accepts CRLF line ending on record.sig (git autocrlf safe) without weakening it', () => {
    const { v, p } = setup();
    writeFileSync(p('record.sig'), `${readFileSync(p('record.sig'), 'utf8').trim()}\r\n`);
    expect(v().ok).toBe(true);
  });

  it('rejects cross-task replay: whole bundle copied, record swapped, or artifacts swapped', () => {
    const a = setup(['t-001', 't-002']);
    // record.json + sig from t-001 placed under t-002
    writeFileSync(a.p('record.json', 't-002'), readFileSync(a.p('record.json')));
    writeFileSync(a.p('record.sig', 't-002'), readFileSync(a.p('record.sig')));
    expect(a.v('t-002').ok).toBe(false);

    const b = setup(['t-001', 't-002']);
    const tmp = b.p('patch.diff') + '.tmp';
    renameSync(b.p('patch.diff'), tmp);
    renameSync(b.p('patch.diff', 't-002'), b.p('patch.diff'));
    renameSync(tmp, b.p('patch.diff', 't-002'));
    expect(b.v('t-001').ok).toBe(false);
    expect(b.v('t-002').ok).toBe(false);

    const c = setup(['t-001']);
    cpSync(join(c.recordsDir, 't-001'), join(c.recordsDir, 't-009'), { recursive: true });
    expect(c.v('t-009').ok).toBe(false);
  });

  it('rejects a record verified against a different judge key (cross-repo replay)', () => {
    const { v } = setup();
    expect(v('t-001', generateSigningKeyPair().publicKeyPem).ok).toBe(false);
  });

  it('rejects a correctly signed record whose keyId was forged to another key', () => {
    const { recordsDir, keys, p, v } = setup();
    const rec = JSON.parse(readFileSync(p('record.json'), 'utf8'));
    rec.keyId = '0'.repeat(64);
    const bytes = Buffer.from(canonicalize(rec));
    writeFileSync(p('record.json'), bytes);
    writeFileSync(p('record.sig'), signBytes(bytes, keys.privateKeyPem));
    expect(v().ok).toBe(false);
    expect(recordsDir).toBeTruthy();
  });

  it('rejects a deleted artifact and a missing artifact table', () => {
    const { keys, p, v } = setup();
    rmSync(p('patch.diff'));
    expect(v().ok).toBe(false);
    const rec = JSON.parse(readFileSync(p('record.json'), 'utf8'));
    delete rec.artifacts;
    const bytes = Buffer.from(canonicalize(rec));
    writeFileSync(p('record.json'), bytes);
    writeFileSync(p('record.sig'), signBytes(bytes, keys.privateKeyPem));
    expect(v().ok).toBe(false);
  });

  it.runIf(isWin)('does not verify Windows trailing-dot or case aliases of a task id', () => {
    const { v } = setup();
    expect(v('t-001.').ok).toBe(false);
    expect(v('T-001').ok).toBe(false);
  });

  it('rejects a record directory replaced by a link to another task bundle', () => {
    const { recordsDir, v } = setup(['t-001', 't-002']);
    rmSync(join(recordsDir, 't-002'), { recursive: true, force: true });
    if (isWin) junction(join(recordsDir, 't-001'), join(recordsDir, 't-002'));
    else symlinkSync(join(recordsDir, 't-001'), join(recordsDir, 't-002'));
    expect(v('t-002').ok).toBe(false);
  });

  it('rejects an artifact replaced by a symlink to identical content elsewhere', () => {
    const { p, v } = setup();
    const elsewhere = join(makeTempDir('vf-qa-ext-'), 'patch.diff');
    writeFileSync(elsewhere, readFileSync(p('patch.diff')));
    rmSync(p('patch.diff'));
    if (!trySymlink(elsewhere, p('patch.diff'), 'file')) return;
    expect(v().ok).toBe(false);
  });
});

describe('holdout: key-mode downgrade', () => {
  const noRunner: CommandRunner = async () => ({ code: 1, stdout: '', stderr: 'no external commands in this test' });

  it.each([
    ['dpapi', 'win32'],
    ['keychain', 'darwin'],
  ] as const)('an acl-mode envelope cannot be read when %s is configured', async (mode, platform) => {
    const file = join(makeTempDir('vf-qa-key-'), 'k.sealed');
    const pem = generateSigningKeyPair().privateKeyPem;
    await writeSealedKey(file, pem, { mode: 'acl', account: 'demo-abc', platform: process.platform === 'win32' ? 'win32' : 'darwin', runner: process.platform === 'win32' ? runCommand : noRunner });
    await expect(readSealedKey(file, { mode, account: 'demo-abc', platform, runner: noRunner })).rejects.toThrow(/does not match/);
  });

  it.each(['keychain', 'dpapi', 'ACL', 'none', 'plaintext'])('rejects VERIFACT_KEY_MODE=%s where unsupported', (mode) => {
    const platform = mode === 'dpapi' ? 'darwin' : 'win32';
    expect(() => resolveKeyMode(platform, { VERIFACT_KEY_MODE: mode })).toThrow(VfError);
  });

  it('macOS CI=0 / CI=false keeps Keychain; CI=true selects acl', () => {
    expect(resolveKeyMode('darwin', { CI: 'false' })).toBe('keychain');
    expect(resolveKeyMode('darwin', { CI: '0' })).toBe('keychain');
    expect(resolveKeyMode('darwin', { CI: 'true' })).toBe('acl');
    expect(resolveKeyMode('win32', { CI: 'true' })).toBe('dpapi');
  });

  it('a forged acl envelope holding an attacker key is rejected by loadSigningKey even in acl mode', async () => {
    const repo = makeGitRepo();
    const env = aclEnv();
    const s = ctxFor(repo, env);
    expect(await main(['init'], s.ctx)).toBe(0);
    const store = resolveHostStore(repo, s.ctx);
    const attacker = generateSigningKeyPair().privateKeyPem;
    writeFileSync(
      join(store.dirs.keys, 'judge-ed25519.sealed'),
      JSON.stringify({ v: 1, mode: 'acl', pem: Buffer.from(attacker).toString('base64') }),
    );
    await expect(loadSigningKey(store, s.ctx)).rejects.toThrow(/does not match/);
  });

  it.runIf(isWin)('live: a DPAPI-sealed store refuses VERIFACT_KEY_MODE=acl downgrade and keeps its key', async () => {
    const repo = makeGitRepo();
    const home = makeTempDir('vf-qa-dp-');
    const first = ctxFor(repo, { VERIFACT_HOME: home });
    expect(await main(['init'], first.ctx)).toBe(0);
    const store = resolveHostStore(repo, first.ctx);
    const sealedPath = join(store.dirs.keys, 'judge-ed25519.sealed');
    const sealed = readFileSync(sealedPath, 'utf8');
    expect(JSON.parse(sealed).mode).toBe('dpapi');
    expect(sealed).not.toMatch(/PRIVATE KEY/);

    const down = ctxFor(repo, { VERIFACT_HOME: home, VERIFACT_KEY_MODE: 'acl' });
    expect(await main(['init'], down.ctx)).toBe(1);
    expect(down.text()).toMatch(/does not match configured key mode/);
    expect(readFileSync(sealedPath, 'utf8')).toBe(sealed);

    // Rewriting the envelope's mode label cannot turn DPAPI ciphertext into a usable acl key.
    const forged = { ...JSON.parse(sealed), mode: 'acl', pem: JSON.parse(sealed).ciphertext };
    writeFileSync(sealedPath, JSON.stringify(forged));
    await expect(loadSigningKey(store, down.ctx)).rejects.toThrow(VfError);
  });

  it.runIf(isWin)('live: DPAPI ciphertext sealed for one repo id does not unseal under another (entropy binding)', async () => {
    const file = join(makeTempDir('vf-qa-ent-'), 'k.sealed');
    const pem = generateSigningKeyPair().privateKeyPem;
    await writeSealedKey(file, pem, { mode: 'dpapi', account: 'repo-a-111111111111', platform: 'win32', runner: runCommand });
    await expect(
      readSealedKey(file, { mode: 'dpapi', account: 'repo-b-222222222222', platform: 'win32', runner: runCommand }),
    ).rejects.toThrow(VfError);
  });
});

describe('holdout: strike 1 regression and hardening re-audit', () => {
  it('writeSignedRecord with a sparse payload throws and leaves no record folder behind', () => {
    const recordsDir = makeTempDir('vf-qa-sp-');
    const keys = generateSigningKeyPair();
    // eslint-disable-next-line no-sparse-arrays
    const payload = { checks: [1, , 3], deep: { a: [new Array(2)] } };
    expect(() => writeSignedRecord({ recordsDir, taskId: 't-1', payload, artifacts: { 'patch.diff': 'x' }, ...keys })).toThrow(TypeError);
    expect(existsSync(join(recordsDir, 't-1'))).toBe(false);
    // The id stays usable: a valid record can still be written and verified afterwards.
    writeSignedRecord({ recordsDir, taskId: 't-1', payload: { checks: [1, null, 3] }, artifacts: {}, ...keys });
    expect(verifyRecordBundle({ recordsDir, taskId: 't-1', publicKeyPem: keys.publicKeyPem }).ok).toBe(true);
  });

  it('a failed owner-lock leaves neither a key file nor a temp file, and keeps an existing key byte-identical', async () => {
    const dir = makeTempDir('vf-qa-atomic-');
    const file = join(dir, 'judge-ed25519.sealed');
    const failLock: CommandRunner = async (cmd) =>
      /whoami/i.test(cmd)
        ? { code: 0, stdout: '"host\\user","S-1-5-21-1-2-3-1001"', stderr: '' }
        : { code: 5, stdout: '', stderr: 'Access is denied.' };
    const pem = generateSigningKeyPair().privateKeyPem;
    await expect(writeSealedKey(file, pem, { mode: 'acl', account: 'demo-abc', platform: 'win32', runner: failLock })).rejects.toThrow(VfError);
    expect(readdirSync(dir)).toEqual([]);

    writeFileSync(file, 'EXISTING');
    await expect(writeSealedKey(file, pem, { mode: 'acl', account: 'demo-abc', platform: 'win32', runner: failLock })).rejects.toThrow(VfError);
    expect(readdirSync(dir)).toEqual(['judge-ed25519.sealed']);
    expect(readFileSync(file, 'utf8')).toBe('EXISTING');
  });

  it.runIf(isWin)('resolves whoami, icacls, and PowerShell from System32 even when a shadowing PATH entry comes first', async () => {
    const calls: string[] = [];
    const spy: CommandRunner = async (cmd, args, opts) => {
      calls.push(cmd);
      return runCommand(cmd, args, opts);
    };
    const shadow = makeTempDir('vf-qa-shadow-');
    for (const n of ['whoami.exe', 'icacls.exe', 'powershell.exe']) writeFileSync(join(shadow, n), 'MZ');
    const prevPath = process.env.PATH;
    process.env.PATH = `${shadow};C:\\Program Files\\Git\\usr\\bin;${prevPath ?? ''}`;
    try {
      const repo = makeGitRepo();
      const s = ctxFor(repo, { VERIFACT_HOME: makeTempDir('vf-qa-home-') }, { runner: spy });
      expect(await main(['init'], s.ctx), s.text()).toBe(0);
      const store = resolveHostStore(repo, s.ctx);
      expect(readdirSync(store.dirs.keys).sort()).toEqual(['judge-ed25519.pub.pem', 'judge-ed25519.sealed']);
    } finally {
      process.env.PATH = prevPath;
    }
    const sys = (process.env.SystemRoot ?? 'C:\\Windows').toLowerCase();
    for (const bin of ['whoami.exe', 'icacls.exe', 'powershell.exe']) {
      const used = calls.filter((c) => c.toLowerCase().endsWith(bin));
      expect(used.length, bin).toBeGreaterThan(0);
      for (const c of used) expect(c.toLowerCase().startsWith(`${sys}\\system32\\`), c).toBe(true);
    }
  });

  it.runIf(isWin)('the sealed key DACL is owner-only even when the store parent has no inheritable entries', async () => {
    const icacls = 'C:\\Windows\\System32\\icacls.exe';
    const sid = /"(S-1-[0-9-]+)"/.exec(execFileSync('C:\\Windows\\System32\\whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }))![1]!;
    const home = makeTempDir('vf-qa-noinh-');
    execFileSync(icacls, [home, '/inheritance:r', '/grant:r', `*${sid}:F`]); // no (OI)(CI): children get the token default DACL
    for (const mode of ['acl', 'dpapi']) {
      const repo = makeGitRepo(`acl-${mode}`);
      const s = ctxFor(repo, { VERIFACT_HOME: home, VERIFACT_KEY_MODE: mode });
      expect(await main(['init'], s.ctx), s.text()).toBe(0);
      const sealed = join(resolveHostStore(repo, s.ctx).dirs.keys, 'judge-ed25519.sealed');
      const acl = execFileSync(icacls, [sealed], { encoding: 'utf8' });
      const aces = acl.split(/\r?\n/).filter((l) => /:\(/.test(l));
      expect(aces, `${mode}: ${acl}`).toHaveLength(1);
      expect(acl).not.toMatch(/\(I\)/);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. CLI exit codes and fail-closed behavior
// ---------------------------------------------------------------------------
describe('holdout: CLI fail-closed exit codes', () => {
  it.each([
    [['init', 'extra']],
    [['doctor', '--fix']],
    [['verify']],
    [['verify', 'a', 'b']],
    [['verify', '-x']],
    [['verify', '--']],
    [['verify', '']],
    [['verify', '..']],
    [['verify', '.hidden']],
    [['verify', 'a/b']],
    [['verify', 'a\\b']],
    [['verify', 'CON']],
    [['verify', 'nul.txt']],
    [['verify', 'x'.repeat(65)]],
    [['verify', 't:001']],
  ])('exits 1 for %j', async (args) => {
    const repo = makeGitRepo();
    const s = ctxFor(repo, aclEnv());
    expect(await main(['init'], s.ctx)).toBe(0);
    expect(await main(args, ctxFor(repo, s.ctx.env).ctx)).toBe(1);
  });

  it('vf init exits 1 in a bare repository and from inside .git', async () => {
    const parent = makeTempDir('vf-qa-bare-');
    const bare = join(parent, 'bare.git');
    execFileSync('git', ['init', '--bare', '--quiet', bare]);
    expect(await main(['init'], ctxFor(bare, aclEnv()).ctx)).toBe(1);
    const repo = makeGitRepo();
    expect(await main(['init'], ctxFor(join(repo, '.git'), aclEnv()).ctx)).toBe(1);
  });

  it('vf init from a repo subdirectory registers the repo root, not the subdirectory', async () => {
    const repo = makeGitRepo();
    mkdirSync(join(repo, 'src', 'deep'), { recursive: true });
    const env = aclEnv();
    const sub = ctxFor(join(repo, 'src', 'deep'), env);
    expect(await main(['init'], sub.ctx)).toBe(0);
    expect(sub.text()).toContain(resolveHostStore(repo, sub.ctx).repoId);
  });

  it('vf init refuses a corrupt or tampered policy.json and never overwrites it', async () => {
    const repo = makeGitRepo();
    const env = aclEnv();
    expect(await main(['init'], ctxFor(repo, env).ctx)).toBe(0);
    const store = resolveHostStore(repo, hostCtx(env));
    for (const bad of ['{', '[]', '{"version":1}', JSON.stringify({ version: 1, maxAttempts: 0, builderTimeoutSec: 600, judgeTimeoutSec: 300, spendCapUsd: 2.5, staleCheckThreshold: 20 }), JSON.stringify({ version: 1, maxAttempts: 3, builderTimeoutSec: 600, judgeTimeoutSec: 300, spendCapUsd: -1, staleCheckThreshold: 20 }), JSON.stringify({ version: 1, maxAttempts: 3, builderTimeoutSec: 600, judgeTimeoutSec: 300, spendCapUsd: 2.5, staleCheckThreshold: 20, bypassJudge: true })]) {
      writeFileSync(store.policyFile, bad);
      expect(await main(['init'], ctxFor(repo, env).ctx), bad).toBe(1);
      expect(readFileSync(store.policyFile, 'utf8')).toBe(bad);
    }
  });

  it('vf init writes the exact default policy values', async () => {
    const repo = makeGitRepo();
    const env = aclEnv();
    expect(await main(['init'], ctxFor(repo, env).ctx)).toBe(0);
    const policy = JSON.parse(readFileSync(resolveHostStore(repo, hostCtx(env)).policyFile, 'utf8'));
    expect(policy).toMatchObject({ maxAttempts: 3, builderTimeoutSec: 600, judgeTimeoutSec: 300, spendCapUsd: 2.5, staleCheckThreshold: 20 });
  });

  it('vf init fails closed with a half-present key pair and does not regenerate', async () => {
    const repo = makeGitRepo();
    const env = aclEnv();
    expect(await main(['init'], ctxFor(repo, env).ctx)).toBe(0);
    const store = resolveHostStore(repo, hostCtx(env));
    rmSync(join(store.dirs.keys, 'judge-ed25519.pub.pem'));
    const s = ctxFor(repo, env);
    expect(await main(['init'], s.ctx)).toBe(1);
    expect(existsSync(join(store.dirs.keys, 'judge-ed25519.pub.pem'))).toBe(false);
  });

  it('vf verify exits 1 when the public key file is corrupted', async () => {
    const repo = makeGitRepo();
    const env = aclEnv();
    const s = ctxFor(repo, env);
    expect(await main(['init'], s.ctx)).toBe(0);
    const store = resolveHostStore(repo, s.ctx);
    const keys = await loadSigningKey(store, s.ctx);
    writeSignedRecord({ recordsDir: store.dirs.records, taskId: 't-1', payload: { verdict: 'pass' }, artifacts: {}, ...keys });
    expect(await main(['verify', 't-1'], ctxFor(repo, env).ctx)).toBe(0);
    writeFileSync(join(store.dirs.keys, 'judge-ed25519.pub.pem'), 'garbage');
    expect(await main(['verify', 't-1'], ctxFor(repo, env).ctx)).toBe(1);
  });

  describe('vf doctor', () => {
    const runner = (over: Partial<Record<string, { code: number | null; stdout: string }>>): CommandRunner => async (cmd) => {
      const name = cmd.split(/[\\/]/).pop()!.replace(/\.exe$/i, '');
      const base: Record<string, { code: number | null; stdout: string }> = {
        git: { code: 0, stdout: 'git version 2.47.0\n' },
        docker: { code: 0, stdout: '28.0.0\n' },
        claude: { code: 0, stdout: '2.1.0\n' },
        powershell: { code: 0, stdout: 'VF-DPAPI-OK' },
        ...over,
      };
      const r = base[name];
      return r ? { ...r, stderr: '' } : { code: null, stdout: '', stderr: 'ENOENT' };
    };
    const run = (o: Parameters<typeof runner>[0], nodeVersion = '22.0.0') =>
      main(['doctor'], ctxFor(process.cwd(), {}, { platform: 'win32', nodeVersion, runner: runner(o) }).ctx);

    it('control: all prerequisites present exits 0 on Node 22.0.0', async () => {
      expect(await run({})).toBe(0);
    });
    it.each([
      ['docker exit 0 but empty stdout', { docker: { code: 0, stdout: '' } }],
      ['docker spawn failure (null code)', { docker: { code: null, stdout: '' } }],
      ['git missing', { git: { code: 127, stdout: '' } }],
      ['claude killed by timeout', { claude: { code: null, stdout: '2.1.0' } }],
      ['DPAPI probe exit 0 without marker', { powershell: { code: 0, stdout: 'hello' } }],
      ['DPAPI probe marker but non-zero exit', { powershell: { code: 1, stdout: 'VF-DPAPI-OK' } }],
    ])('exits 1 when %s', async (_l, o) => {
      expect(await run(o)).toBe(1);
    });
    it.each(['21.99.0', 'v21.0.0', 'abc', ''])('exits 1 on Node version %j', async (v) => {
      expect(await run({}, v)).toBe(1);
    });
    it('exits 1 when VERIFACT_KEY_MODE is invalid for the platform', async () => {
      const s = ctxFor(process.cwd(), { VERIFACT_KEY_MODE: 'keychain' }, { platform: 'win32', nodeVersion: '22.1.0', runner: runner({}) });
      expect(await main(['doctor'], s.ctx)).toBe(1);
    });
  });

  it('built dist/bin/vf.js returns real process exit codes (init 0, tampered verify 1, usage error 1, unknown 1)', async () => {
    const bin = join(ROOT, 'dist', 'bin', 'vf.js');
    if (!existsSync(bin)) execFileSync(process.execPath, [join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(ROOT, 'tsconfig.build.json')]);
    const repo = makeGitRepo();
    const env = { ...process.env, ...aclEnv() };
    const vf = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { cwd: repo, env, encoding: 'utf8' }).status;
    expect(vf('init')).toBe(0);
    const store = resolveHostStore(repo, hostCtx(env));
    const keys = await loadSigningKey(store, { platform: process.platform, env, runner: runCommand });
    writeSignedRecord({ recordsDir: store.dirs.records, taskId: 't-7', payload: { verdict: 'pass' }, artifacts: { 'patch.diff': 'x' }, ...keys });
    expect(vf('verify', 't-7')).toBe(0);
    writeFileSync(join(store.dirs.records, 't-7', 'patch.diff'), 'y');
    expect(vf('verify', 't-7')).toBe(1);
    // PR #6 builds `vf attacks`, the last stub. An argument is a usage error and creates no room.
    expect(vf('attacks', '--skip')).toBe(1);
    expect(vf('run')).toBe(1); // no task text: usage error, no room
    expect(vf('nonsense')).toBe(1);
    expect(gitStatusIgnored(repo)).toBe('');
  });
});
