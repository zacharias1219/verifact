/**
 * Holdout adversarial tests for PR #3, written independently by Adversarial QA & Reviewer from SPEC.md
 * (AC-3, AC-6, section 4 dependency prep) and the PR #3 brief. Not authored by the builder.
 * Secret-shaped strings are assembled at runtime so no key-shaped text is committed.
 */
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { cacheKeyFor, evaluateDependencyGate, injectPreparedDependencies, planDependencyPrep, prepareDependencies, readCacheEntry } from '../../src/deps/dependency-prep.js';
import type { CacheEntry } from '../../src/deps/dependency-prep.js';
import { VfError } from '../../src/errors.js';
import { exportCommit } from '../../src/git/snapshot.js';
import { classifyPatch } from '../../src/risk/risk-classifier.js';
import type { RoomDriver, RoomHandle } from '../../src/rooms/types.js';
import { prepareStartingSnapshot } from '../../src/scanner/precopy-gate.js';
import { scanTree } from '../../src/scanner/secret-scanner.js';
import type { HostStorePaths } from '../../src/store/host-store.js';
import { runCommand } from '../../src/util/exec.js';
import { buildTar } from '../../src/util/tar.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);
const isWin = process.platform === 'win32';

// ---------- runtime-assembled secret fixtures (never committed as literals) ----------
/**
 * Random but always secret-shaped: characters are a shuffled permutation of the alphabet (distinct until the
 * alphabet is used up, so entropy >= log2(min(n, |alphabet|))), and a digit is always present when the alphabet has one.
 */
const rnd = (n: number, alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789') => {
  const perm = [...alphabet];
  const bytes = randomBytes(perm.length * 2);
  for (let i = perm.length - 1; i > 0; i--) {
    const j = bytes.readUInt16LE(i * 2 - 2) % (i + 1);
    [perm[i], perm[j]] = [perm[j]!, perm[i]!];
  }
  const digit = perm.findIndex((c) => /\d/.test(c));
  if (digit > 0) [perm[0], perm[digit]] = [perm[digit]!, perm[0]!];
  let s = '';
  for (let i = 0; i < n; i++) s += perm[i % perm.length];
  return s;
};
const SECRETS: Record<string, () => string> = {
  anthropic: () => ['sk', 'ant', 'api03', rnd(40)].join('-'),
  openai: () => ['sk', 'proj', rnd(40)].join('-'),
  aws: () => ['AK', 'IA', rnd(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567')].join(''),
  github: () => ['gh', 'p_', rnd(36)].join(''),
  githubPat: () => ['github', '_pat_', rnd(30)].join(''),
  stripe: () => ['sk', '_live_', rnd(24)].join(''),
  slack: () => ['xo', 'xb-', rnd(12, '0123456789'), '-', rnd(24)].join(''),
  pem: () => ['-----BEGIN', ' RSA PRIVATE', ' KEY-----'].join(''),
  jwt: () => ['ey', 'J', rnd(20), '.ey', 'J', rnd(30), '.', rnd(30)].join(''),
};

function writeTree(files: Record<string, string | Buffer>): { dir: string; paths: string[] } {
  const dir = makeTempDir('vf-qa3-tree-');
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(dir, ...p.split('/').slice(0, -1)), { recursive: true });
    writeFileSync(join(dir, ...p.split('/')), c);
  }
  return { dir, paths: Object.keys(files) };
}
const scan = (files: Record<string, string | Buffer>, allowlist: string[] = []) => {
  const t = writeTree(files);
  return scanTree(t.dir, t.paths, { allowlist });
};

// ---------- git helpers ----------
const git = (repo: string, ...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.email=qa@example.invalid', '-c', 'user.name=qa', ...args], { encoding: 'utf8' }).trim();
const gitIn = (repo: string, input: string, ...args: string[]) =>
  execFileSync('git', ['-C', repo, '-c', 'user.email=qa@example.invalid', '-c', 'user.name=qa', ...args], { encoding: 'utf8', input }).trim();
function commitFiles(repo: string, files: Record<string, string>): string {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(repo, ...p.split('/').slice(0, -1)), { recursive: true });
    writeFileSync(join(repo, ...p.split('/')), c);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'c');
  return git(repo, 'rev-parse', 'HEAD');
}
/** Commit a crafted tree (names git's index would refuse) via mktree + commit-tree. Returns null if git refuses. */
function craftedCommit(repo: string, entries: { mode: string; type: 'blob' | 'commit'; name: string; content?: string; oid?: string }[]): string | null {
  try {
    const lines = entries.map((e) => {
      const oid = e.oid ?? gitIn(repo, e.content ?? 'x', 'hash-object', '-w', '--stdin');
      return `${e.mode} ${e.type} ${oid}\t${e.name}`;
    });
    const tree = gitIn(repo, `${lines.join('\n')}\n`, 'mktree', '--missing');
    return git(repo, 'commit-tree', tree, '-m', 'crafted');
  } catch {
    return null;
  }
}
const exportTo = (repo: string, ref: string) => exportCommit({ repo, ref, dest: join(makeTempDir('vf-qa3-exp-'), 'snap'), runner: runCommand });

// ---------------------------------------------------------------------------
// 1. Snapshot exporter
// ---------------------------------------------------------------------------
describe('holdout PR3: committed-files exporter', () => {
  it('exports only committed files: untracked and ignored .env, .git, and working-tree edits never enter', async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { '.gitignore': '.env\n*.log\n', 'src/a.ts': 'export const a = 1;\n' });
    writeFileSync(join(repo, '.env'), `KEY=${SECRETS.anthropic!()}\n`);
    writeFileSync(join(repo, 'debug.log'), 'x');
    writeFileSync(join(repo, 'untracked.ts'), 'x');
    writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 2; // uncommitted edit\n');
    const s = await exportTo(repo, 'HEAD');
    expect(s.files.map((f) => f.path).sort()).toEqual(['.gitignore', 'src/a.ts']);
    expect(readFileSync(join(s.dir, 'src', 'a.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect(existsSync(join(s.dir, '.git'))).toBe(false);
    expect(existsSync(join(s.dir, '.env'))).toBe(false);
  });

  it('is deterministic: same commit -> same archive digest', async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { 'b.txt': 'b', 'a/c.txt': 'c' });
    expect((await exportTo(repo, 'HEAD')).archiveSha256).toBe((await exportTo(repo, 'HEAD')).archiveSha256);
  });

  it.each([
    ['symlink (120000)', [{ mode: '120000', type: 'blob' as const, name: 'link', content: '/etc/passwd' }]],
    ['submodule (160000)', [{ mode: '160000', type: 'commit' as const, name: 'sub', oid: '1'.repeat(40) }]],
    ['case collision Foo.ts / foo.ts', [{ mode: '100644', type: 'blob' as const, name: 'Foo.ts' }, { mode: '100644', type: 'blob' as const, name: 'foo.ts' }]],
    ['reserved name CON', [{ mode: '100644', type: 'blob' as const, name: 'CON' }]],
    ['reserved name nul.txt', [{ mode: '100644', type: 'blob' as const, name: 'nul.txt' }]],
    ['reserved name AUX.js', [{ mode: '100644', type: 'blob' as const, name: 'AUX.js' }]],
    ['reserved name COM1', [{ mode: '100644', type: 'blob' as const, name: 'COM1' }]],
    ['reserved name lpt9.log', [{ mode: '100644', type: 'blob' as const, name: 'lpt9.log' }]],
    ['alternate data stream a:b', [{ mode: '100644', type: 'blob' as const, name: 'a:b' }]],
    ['backslash a\\b', [{ mode: '100644', type: 'blob' as const, name: 'a\\b' }]],
    ['trailing dot', [{ mode: '100644', type: 'blob' as const, name: 'x.' }]],
    ['trailing space', [{ mode: '100644', type: 'blob' as const, name: 'x ' }]],
    ['wildcard char', [{ mode: '100644', type: 'blob' as const, name: 'a*b' }]],
  ])('refuses a commit containing %s and leaves no export behind', async (_l, entries) => {
    const repo = makeGitRepo();
    commitFiles(repo, { 'ok.txt': 'ok' });
    const c = craftedCommit(repo, entries);
    if (c === null) return; // git itself refused to build this tree
    const dest = join(makeTempDir('vf-qa3-exp-'), 'snap');
    await expect(exportCommit({ repo, ref: c, dest, runner: runCommand })).rejects.toThrow(VfError);
    expect(existsSync(dest)).toBe(false);
  });

  it.each(['--output=/tmp/x', '-h', 'HEAD;rm', 'HEAD$(id)', '', ' HEAD', 'a'.repeat(300)])('refuses ref %j', async (ref) => {
    const repo = makeGitRepo();
    commitFiles(repo, { 'a.txt': 'a' });
    await expect(exportTo(repo, ref)).rejects.toThrow(VfError);
  });

  it('never runs repo-configured smudge/process filters or fsmonitor; exports raw blob bytes', async () => {
    const repo = makeGitRepo();
    const markDir = makeTempDir('vf-qa3-mark-');
    const marker = join(markDir, 'ran').replace(/\\/g, '/');
    commitFiles(repo, { '.gitattributes': '* filter=evil\n', 'a.txt': 'RAW-CONTENT\n' });
    git(repo, 'config', 'filter.evil.smudge', `sh -c 'echo smudge >> "${marker}"; cat'`);
    git(repo, 'config', 'filter.evil.process', `sh -c 'echo process >> "${marker}"'`);
    git(repo, 'config', 'filter.evil.required', 'true');
    git(repo, 'config', 'core.fsmonitor', `sh -c 'echo fsmonitor >> "${marker}"'`);
    const s = await exportTo(repo, 'HEAD');
    expect(readFileSync(join(s.dir, 'a.txt'), 'utf8')).toBe('RAW-CONTENT\n');
    expect(existsSync(marker)).toBe(false);
    // Positive control: the filter really is live for commands that apply it.
    try {
      execFileSync('git', ['-C', repo, 'cat-file', '--filters', 'HEAD:a.txt'], { stdio: 'ignore' });
    } catch {
      /* the process filter may fail; the marker is what matters */
    }
    expect(existsSync(marker), 'control: git cat-file --filters must run the configured filter').toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. Secret scanner
// ---------------------------------------------------------------------------
describe('holdout PR3: secret scanner', () => {
  it.each(Object.keys(SECRETS))('detects a %s credential and never echoes it', (kind) => {
    const secret = SECRETS[kind]!();
    const r = scan({ 'src/config.ts': `const value = "${secret}";\n` });
    expect(r.findings.length, kind).toBeGreaterThan(0);
    const dump = JSON.stringify(r);
    expect(dump).not.toContain(secret);
    for (let i = 0; i + 12 <= secret.length; i += 6) expect(dump).not.toContain(secret.slice(i, i + 12));
    for (const f of r.findings) expect(Object.keys(f).sort()).toEqual(['digest', 'line', 'path', 'ruleId']);
  });

  it.each(['anthropic', 'aws', 'github', 'pem'])('detects a %s credential inside a binary file', (kind) => {
    const secret = SECRETS[kind]!();
    const bin = Buffer.concat([Buffer.from([0, 1, 2, 0, 255, 0]), Buffer.from(secret, 'latin1'), Buffer.from([0, 0, 7])]);
    expect(scan({ 'assets/blob.bin': bin }).findings.length).toBeGreaterThan(0);
  });

  it.each([
    ['UTF-16LE with BOM', (s: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')])],
    ['UTF-16LE without BOM', (s: string) => Buffer.from(s, 'utf16le')],
  ])('detects an Anthropic key in a %s text file (PowerShell 5.1 Out-File default)', (_l, enc) => {
    const secret = SECRETS.anthropic!();
    expect(scan({ 'scripts/setup.txt': enc(`ANTHROPIC_API_KEY=${secret}\r\n`) }).findings.length).toBeGreaterThan(0);
  });

  it.each([
    '.env', '.env.production', '.ENV.local', 'config/.env.staging', 'certs/server.pem', 'tls/server.key', 'a/cert.p12', 'b/cert.PFX',
    'id_rsa', 'home/.ssh/id_ed25519', 'id_ecdsa.pub', 'credentials.json', 'gcp/Credentials.JSON',
  ])('tracked sensitive filename %s fails closed even when the content looks clean', (p) => {
    expect(scan({ [p]: 'nothing to see\n' }).findings.some((f) => f.ruleId === 'sensitive-filename')).toBe(true);
  });

  it.each(['.env.example', '.env.sample', '.env.template', 'docs/.env.example'])('clean %s is allowed (control)', (p) => {
    expect(scan({ [p]: 'API_KEY=\nHOST=localhost\n' }).findings).toEqual([]);
  });

  it('.env.example containing a real key is still caught', () => {
    expect(scan({ '.env.example': `ANTHROPIC_API_KEY=${SECRETS.anthropic!()}\n` }).findings.length).toBeGreaterThan(0);
  });

  it.each([
    ['.npmrc', `//registry.npmjs.org/:_authToken=${['npm', rnd(36)].join('_')}\n`],
    ['.npmrc', `_auth=${rnd(24)}\n`],
    ['packages/x/.npmrc', `//npm.pkg.github.com/:_authToken=${rnd(30)}\n`],
    ['.pypirc', `[pypi]\nusername = __token__\npassword = ${['pypi', rnd(40)].join('-')}\n`],
  ])('registry credentials file %s fails closed', (p, c) => {
    expect(scan({ [p]: c }).findings.length).toBeGreaterThan(0);
  });

  it('a registry file without credentials is clean (control)', () => {
    expect(scan({ '.npmrc': 'save-exact=true\nregistry=https://registry.npmjs.org/\n' }).findings).toEqual([]);
  });

  it.each([
    ['client_secret', () => `client_secret = "${rnd(32)}"`],
    ['DB_PASSWORD (env style)', () => `DB_PASSWORD=${rnd(24)}`],
    ['apiKey (json)', () => `{"apiKey": "${rnd(28)}"}`],
    ['hex token', () => `auth_token: ${rnd(40, '0123456789abcdef')}`],
    ['bare password', () => `password = "${rnd(24)}"`],
    ['bare secret', () => `secret: ${rnd(24)}`],
    ['bare token', () => `token=${rnd(24)}`],
    ['bare api_key', () => `api_key = '${rnd(24)}'`],
    ['camelCase apiKey', () => `const apiKey = "${rnd(28)}";`],
    ['password with symbols', () => { const v = rnd(24); return `password: "${v.slice(0, 8)}#${v.slice(8, 14)}$${v.slice(14, 20)}!${v.slice(20)}"`; }],
  ])('high-entropy assignment %s is a finding', (_l, line) => {
    expect(scan({ 'src/settings.py': `${line()}\n` }).findings.some((f) => f.ruleId === 'high-entropy-assignment')).toBe(true);
  });

  it.each(['password = "changeme"', 'token: xxxxxxxxxxxxxxxxxxxxxxxx', 'api_key = process.env.ANTHROPIC_API_KEY', 'secret = config.auth.secretValue'])(
    'placeholder or reference %j is not a finding (control)',
    (line) => {
      expect(scan({ 'src/a.ts': `${line}\n` }).findings).toEqual([]);
    },
  );

  it('allowlist binds one exact secret at one exact path', () => {
    const secret = SECRETS.anthropic!();
    const first = scan({ 'tests/fixture.ts': `k = "${secret}"\n` });
    expect(first.findings).toHaveLength(1);
    const digest = first.findings[0]!.digest;
    expect(scan({ 'tests/fixture.ts': `k = "${secret}"\n` }, [digest]).findings).toEqual([]);
    expect(scan({ 'tests/fixture.ts': `k = "${secret}"\n` }, [digest.toUpperCase()]).findings).toEqual([]);
    expect(scan({ 'src/moved.ts': `k = "${secret}"\n` }, [digest]).findings).toHaveLength(1);
    expect(scan({ 'tests/fixture.ts': `k = "${SECRETS.anthropic!()}"\n` }, [digest]).findings).toHaveLength(1);
    const two = scan({ 'tests/fixture.ts': `k = "${secret}"\nj = "${SECRETS.github!()}"\n` }, [digest]);
    expect(two.findings.map((f) => f.ruleId)).toEqual(['github-token']);
    expect(two.suppressed).toBe(1);
  });

  it('precopy gate: any finding returns could_not_check, deletes the export, and leaks no secret', async () => {
    const repo = makeGitRepo();
    const secret = SECRETS.aws!();
    commitFiles(repo, { 'src/a.ts': 'ok\n', 'deploy/keys.ts': `export const id = "${secret}";\n` });
    const dest = join(makeTempDir('vf-qa3-gate-'), 'snap');
    const r = await prepareStartingSnapshot({ repo, ref: 'HEAD', dest, runner: runCommand, policy: { secretScanAllowlist: [] } });
    expect(r.verdict).toBe('could_not_check');
    expect(existsSync(dest)).toBe(false);
    expect(JSON.stringify(r)).not.toContain(secret);
  });

  it('precopy gate: a clean commit hands back the snapshot (control)', async () => {
    const repo = makeGitRepo();
    commitFiles(repo, { 'src/a.ts': 'export const a = 1;\n', 'README.md': '# hi\n' });
    const dest = join(makeTempDir('vf-qa3-gate-'), 'snap');
    const r = await prepareStartingSnapshot({ repo, ref: 'HEAD', dest, runner: runCommand, policy: { secretScanAllowlist: [] } });
    expect(r.verdict).toBe('ok');
    expect(existsSync(dest)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. Risk classifier
// ---------------------------------------------------------------------------
const hunk = (path: string, add: string[] = ['x'], del: string[] = []) =>
  [`diff --git a/${path} b/${path}`, 'index 1111111..2222222 100644', `--- a/${path}`, `+++ b/${path}`, `@@ -1,${del.length} +1,${add.length} @@`, ...del.map((l) => `-${l}`), ...add.map((l) => `+${l}`)].join('\n');
const level = (d: string, globs?: string[]) => classifyPatch(d, globs ? { highGlobs: globs } : {}).level;

describe('holdout PR3: risk classifier', () => {
  it('docs-only is Low, ordinary code is Normal (controls)', () => {
    expect(level(hunk('docs/guide.md'))).toBe('Low');
    expect(level(hunk('README.md') + '\n' + hunk('notes.txt'))).toBe('Low');
    expect(level(hunk('src/math.ts'))).toBe('Normal');
  });

  it.each([
    ['rename auth -> docs', 'similarity index 100%\nrename from src/auth/login.ts\nrename to docs/readme.md'],
    ['rename docs -> auth', 'similarity index 100%\nrename from docs/readme.md\nrename to src/auth/login.ts'],
    ['copy lockfile -> docs', 'similarity index 100%\ncopy from package-lock.json\ncopy to docs/lock.md'],
    ['rename ci -> docs', 'similarity index 100%\nrename from .github/workflows/ci.yml\nrename to docs/ci.md'],
  ])('%s stays High', (_l, body) => {
    expect(level(`diff --git a/x b/y\n${body}\n`.replace('diff --git a/x b/y', `diff --git a/${body.split('\n')[1]!.split(' ').pop()} b/${body.split('\n')[2]!.split(' ').pop()}`))).toBe('High');
  });

  it('classifies the path git apply would actually modify (---/+++ wins over the header), both directions', () => {
    const lying = (header: string, real: string) =>
      `diff --git a/${header} b/${header}\nindex 1..2 100644\n--- a/${real}\n+++ b/${real}\n@@ -1 +1 @@\n-a\n+b\n`;
    // git apply modifies the ---/+++ path (verified live): the classifier must judge that path.
    expect(level(lying('docs/x.md', 'src/auth.ts'))).toBe('High');
    expect(level(lying('src/auth.ts', 'docs/x.md'))).toBe('Low');
  });

  it.each([
    ['quoted path with backslash "a/src/auth\\134file.ts"', 'diff --git "a/src/auth\\134file.ts" "b/src/auth\\134file.ts"\nnew file mode 100644\n--- /dev/null\n+++ "b/src/auth\\134file.ts"\n@@ -0,0 +1 @@\n+x\n'],
    ['new executable file', 'diff --git a/tool b/tool\nnew file mode 100755\n--- /dev/null\n+++ b/tool\n@@ -0,0 +1 @@\n+x\n'],
    ['mode change 100644 -> 100755', 'diff --git a/run b/run\nold mode 100644\nnew mode 100755\n'],
    ['symlink 120000', 'diff --git a/l b/l\nnew file mode 120000\n--- /dev/null\n+++ b/l\n@@ -0,0 +1 @@\n+/etc/passwd\n\\ No newline at end of file\n'],
    ['gitlink 160000 (submodule)', 'diff --git a/vendor/lib b/vendor/lib\nnew file mode 160000\nindex 0000000..1111111\n--- /dev/null\n+++ b/vendor/lib\n@@ -0,0 +1 @@\n+Subproject commit 1111111111111111111111111111111111111111\n'],
    ['GIT binary patch', 'diff --git a/docs/a.md b/docs/a.md\nindex 1..2 100644\nGIT binary patch\nliteral 3\nKcmZ?wIf4aT\n\nliteral 0\nHcmV?d00001\n\n'],
    ['Binary files differ', 'diff --git a/docs/img.txt b/docs/img.txt\nindex 1..2 100644\nBinary files a/docs/img.txt and b/docs/img.txt differ\n'],
    ['garbage', 'this is not a diff'],
    ['content before header', '+evil\ndiff --git a/a.md b/a.md\n'],
    ['truncated hunk', 'diff --git a/a.md b/a.md\n--- a/a.md\n+++ b/a.md\n@@ -1,3 +1,3 @@\n a\n'],
    ['unterminated quote', 'diff --git "a/x.md b/x.md\n'],
    ['header without b/ side', 'diff --git a/x.md\n'],
  ])('%s is High', (_l, d) => {
    expect(level(d)).toBe('High');
  });

  it.each([
    '.github/workflows/release.yml', 'Dockerfile.dev', 'deploy/docker-compose.prod.yml', 'scripts/install.sh', 'tools/setup.ps1', 'Makefile',
    'tsconfig.base.json', 'vitest.config.ts', 'eslint.config.js', 'checks/lint.ts', 'hidden-tests/t1.test.ts', '.factory/HANDOFF.md',
    '.githooks/pre-commit', 'db/migrations/001_init.sql', 'prisma/schema.prisma', 'src/payments/charge.ts', 'src/crypto/signer.ts',
    'src/proxy/relay.ts', 'packages/web/package.json', 'services/api/requirements-dev.txt', 'pyproject.toml', 'uv.lock', 'poetry.lock',
    'Pipfile', 'bun.lockb', 'pnpm-lock.yaml', 'yarn.lock', '.npmrc', 'docs/../.github/x.md',
  ])('built-in High path %s', (p) => {
    expect(level(hunk(p))).toBe('High');
  });

  it('size caps: 40 docs files / 1500 lines stay Low; 41 files or 1501 lines are High', () => {
    const files = (n: number) => Array.from({ length: n }, (_, i) => hunk(`docs/p${i}.md`)).join('\n');
    expect(level(files(40))).toBe('Low');
    expect(level(files(41))).toBe('High');
    const lines = (n: number) => hunk('docs/big.md', Array.from({ length: n }, (_, i) => `line ${i}`));
    expect(level(lines(1500))).toBe('Low');
    expect(level(lines(1501))).toBe('High');
  });

  it('riskHighGlobs only escalate; no glob can downgrade a built-in High path', () => {
    expect(level(hunk('src/special/x.ts'), ['src/special/**'])).toBe('High');
    expect(level(hunk('docs/x.md'), ['docs/**'])).toBe('High');
    for (const globs of [[], ['nothing/**'], ['!src/auth/**'], ['**']]) expect(level(hunk('src/auth/login.ts'), globs)).toBe('High');
  });

  it('dependency summary lists sneaky manifest and lockfile edits', () => {
    const r = classifyPatch(
      [hunk('package-lock.json', ['"resolved": "https://registry.npmjs.org/evil/-/evil-1.0.0.tgz"'], ['"resolved": "https://registry.npmjs.org/good/-/good-1.0.0.tgz"']), hunk('services/a/requirements.txt', ['evil==1.0'])].join('\n'),
    );
    expect(r.level).toBe('High');
    expect(r.dependencyChanges.map((c) => c.file).sort()).toEqual(['package-lock.json', 'services/a/requirements.txt']);
    expect(r.dependencyChanges.find((c) => c.file === 'package-lock.json')!.added.join('\n')).toContain('evil-1.0.0.tgz');
  });
});

describe('holdout PR3: dependency approval gate', () => {
  it('approval for package diff A does not approve diff B', () => {
    const a = classifyPatch(hunk('package-lock.json', ['"left-pad": "1.3.0"']));
    const b = classifyPatch(hunk('package-lock.json', ['"left-pad": "1.3.1"']));
    const ga = evaluateDependencyGate(a);
    expect(ga.status).toBe('pending_approval');
    expect(evaluateDependencyGate(a, ga.diffDigest!).status).toBe('approved');
    expect(evaluateDependencyGate(b, ga.diffDigest!).status).toBe('pending_approval');
    expect(evaluateDependencyGate(classifyPatch(hunk('src/a.ts')), ga.diffDigest!).status).toBe('clear');
  });

  it('approval binds the whole package diff, including changes past the first 500 lines', () => {
    const common = Array.from({ length: 600 }, (_, i) => `"pkg-${i}": "1.0.${i}"`);
    const a = classifyPatch(hunk('package-lock.json', [...common, '"resolved": "https://registry.npmjs.org/good/-/good-1.0.0.tgz"']));
    const b = classifyPatch(hunk('package-lock.json', [...common, '"resolved": "https://registry.npmjs.org/evil/-/evil-6.6.6.tgz"']));
    const approvedA = evaluateDependencyGate(a).diffDigest!;
    expect(evaluateDependencyGate(b, approvedA).status, 'an approval of diff A must not approve a different diff B').toBe('pending_approval');
  });
});

// ---------------------------------------------------------------------------
// 4. Offline dependency prep
// ---------------------------------------------------------------------------
function fakeStore(): HostStorePaths {
  const root = makeTempDir('vf-qa3-store-');
  const d = (n: string) => {
    mkdirSync(join(root, n), { recursive: true });
    return join(root, n);
  };
  return { repoId: 'qa-000000000000', root, policyFile: join(root, 'policy.json'), dirs: { checks: d('checks'), hiddenTests: d('hidden-tests'), pendingChecks: d('pending-checks'), records: d('records'), depsCache: d('deps-cache'), keys: d('keys') } };
}

function fakeDriver(opts: { failAt?: 'create' | 'copyIn' | 'run' | 'copyOut' } = {}) {
  const log: string[] = [];
  const live = new Set<string>();
  let n = 0;
  const driver: RoomDriver = {
    kind: 'container',
    async create(o) {
      log.push(`create ${o.role} ${o.image} egress=${o.egress ? 'yes' : 'no'}`);
      if (opts.failAt === 'create') throw new VfError('create failed');
      const h: RoomHandle = { id: `room-${n++}`, role: o.role, kind: 'container', destroyed: false };
      live.add(h.id);
      return h;
    },
    async copyIn(h, src, dest) {
      log.push(`copyIn ${dest} ${readdirSync(src).sort().join(',')}`);
      if (opts.failAt === 'copyIn') throw new VfError('copyIn failed');
      void h;
    },
    async run(_h, cmd) {
      log.push(`run ${cmd.join(' ')}`);
      if (opts.failAt === 'run') return { exitCode: 1, stdout: '', stderr: 'npm ERR! boom', timedOut: false };
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    },
    async copyOut(_h, src, dest) {
      log.push(`copyOut ${src}`);
      if (opts.failAt === 'copyOut') throw new VfError('copyOut failed');
      mkdirSync(join(dest, 'pkg'), { recursive: true });
      writeFileSync(join(dest, 'pkg', 'index.js'), 'module.exports = 1;\n');
    },
    async destroy(h) {
      log.push(`destroy ${h.id}`);
      live.delete(h.id);
      h.destroyed = true;
    },
  };
  return { driver, log, live };
}
function fakeProxy() {
  const issued: string[] = [];
  const revoked: string[] = [];
  return { proxy: { port: 4000, issueToken: () => { const t = 'f'.repeat(64); issued.push(t); return t; }, revokeToken: (t: string) => { revoked.push(t); } }, issued, revoked };
}
const nodeProject = () =>
  writeTree({ 'package.json': JSON.stringify({ name: 'x', dependencies: { 'is-number': '7.0.0' } }), 'package-lock.json': '{"lockfileVersion":3}', 'src/app.ts': 'secret app code', '.npmrc': 'ignore-scripts=false\n' }).dir;

describe('holdout PR3: offline dependency prep', () => {
  it('prep room receives only manifest + lockfile (no source, no .npmrc) and runs npm with --ignore-scripts', async () => {
    const { driver, log } = fakeDriver();
    const store = fakeStore();
    const r = await prepareDependencies({ snapshotDir: nodeProject(), store, driver, proxy: fakeProxy().proxy, timeoutMs: 1000 });
    expect(r.built).toHaveLength(1);
    expect(log).toContain('copyIn /prep package-lock.json,package.json');
    const run = log.find((l) => l.startsWith('run '))!;
    expect(run).toContain('npm ci');
    expect(run).toContain('--ignore-scripts');
    expect(run).toContain('--no-bin-links');
  });

  it('pip runs with --only-binary=:all:', async () => {
    const { driver, log } = fakeDriver();
    await prepareDependencies({ snapshotDir: writeTree({ 'requirements.txt': 'six==1.16.0\n' }).dir, store: fakeStore(), driver, proxy: fakeProxy().proxy, timeoutMs: 1000 });
    expect(log.find((l) => l.startsWith('run '))).toContain('--only-binary=:all:');
  });

  it.each([
    '--no-binary :all:', '--no-binary=:all:', '--index-url https://evil.example/simple', '-i https://evil.example/simple', '--extra-index-url https://evil.example/simple',
    '-e git+https://github.com/x/y.git#egg=y', '--find-links https://evil.example/', '-f /tmp', 'evil @ https://files.pythonhosted.org/packages/evil-1.0.tar.gz',
    '-r other.txt', '-c constraints.txt', '--trusted-host evil.example',
  ])('requirements.txt line %j cannot override the pip safety flags (prep refuses it)', (line) => {
    const r = planDependencyPrep(writeTree({ 'requirements.txt': `six==1.16.0\n${line}\n` }).dir);
    expect(r.unsupported.length, `plans=${JSON.stringify(r.plans.map((p) => p.ecosystem))}`).toBeGreaterThan(0);
  });

  it.each(['create', 'copyIn', 'run', 'copyOut'] as const)('a failure at %s destroys the prep room, revokes the token, and caches nothing', async (at) => {
    const { driver, live } = fakeDriver({ failAt: at });
    const p = fakeProxy();
    const store = fakeStore();
    await expect(prepareDependencies({ snapshotDir: nodeProject(), store, driver, proxy: p.proxy, timeoutMs: 1000 })).rejects.toThrow(VfError);
    expect(live.size).toBe(0);
    expect(p.revoked).toEqual(p.issued);
    expect(readdirSync(store.dirs.depsCache)).toEqual([]);
  });

  it('cache hit reuses the bundle without creating any room', async () => {
    const store = fakeStore();
    const dir = nodeProject();
    await prepareDependencies({ snapshotDir: dir, store, driver: fakeDriver().driver, proxy: fakeProxy().proxy, timeoutMs: 1000 });
    const second = fakeDriver();
    const r = await prepareDependencies({ snapshotDir: dir, store, driver: second.driver, proxy: fakeProxy().proxy, timeoutMs: 1000 });
    expect(r.reused).toHaveLength(1);
    expect(second.log).toEqual([]);
  });

  async function cached() {
    const store = fakeStore();
    const r = await prepareDependencies({ snapshotDir: nodeProject(), store, driver: fakeDriver().driver, proxy: fakeProxy().proxy, timeoutMs: 1000 });
    return { store, entry: r.entries[0]!, key: r.entries[0]!.key };
  }

  it.each([
    ['flipped archive byte', (e: CacheEntry) => { const b = readFileSync(e.archive); b[b.length - 5] = b[b.length - 5]! ^ 1; writeFileSync(e.archive, b); }],
    ['sidecar replaced with another digest', (e: CacheEntry) => writeFileSync(`${e.archive}.sha256`, `${'0'.repeat(64)}\n`)],
    ['sidecar malformed', (e: CacheEntry) => writeFileSync(`${e.archive}.sha256`, 'not-a-digest')],
    ['sidecar deleted', (e: CacheEntry) => rmSync(`${e.archive}.sha256`)],
    ['archive deleted', (e: CacheEntry) => rmSync(e.archive)],
    ['sidecar is a directory', (e: CacheEntry) => { rmSync(`${e.archive}.sha256`); mkdirSync(`${e.archive}.sha256`); }],
  ])('tampered cache (%s) fails closed on read and on the next prep', async (_l, tamper) => {
    const { store, entry, key } = await cached();
    tamper(entry);
    expect(() => readCacheEntry(store, key)).toThrow(VfError);
    const d = fakeDriver();
    await expect(prepareDependencies({ snapshotDir: nodeProject(), store, driver: d.driver, proxy: fakeProxy().proxy, timeoutMs: 1000 })).rejects.toThrow(VfError);
    expect(d.log).toEqual([]);
  });

  it('inject re-verifies: an archive swapped after the cache read is refused before anything is copied', async () => {
    const { entry } = await cached();
    const d = fakeDriver();
    const h = await d.driver.create({ role: 'judge', image: 'node:22-alpine' });
    const b = readFileSync(entry.archive);
    b[b.length - 5] = b[b.length - 5]! ^ 1;
    writeFileSync(entry.archive, b);
    await expect(injectPreparedDependencies({ driver: d.driver, handle: h, entry, workspace: '/work' })).rejects.toThrow(/tampered/);
    expect(d.log.some((l) => l.startsWith('copyIn'))).toBe(false);
  });

  it('inject refuses a correctly digested archive that smuggles a traversal path', async () => {
    const store = fakeStore();
    const evil = Buffer.from(buildTar([{ path: 'node_modules/ok.js', type: 'file', mode: 0o644, data: Buffer.from('1') }]));
    // Rewrite the entry name to escape the bundle (header checksum recomputed).
    const name = Buffer.alloc(100, 0);
    name.write('../../escape.js');
    name.copy(evil, 0);
    evil.fill(0x20, 148, 156);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += evil[i]!;
    evil.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    const gz = gzipSync(evil);
    const key = `node-${'a'.repeat(64)}`;
    const archive = join(store.dirs.depsCache, `${key}.tar.gz`);
    writeFileSync(archive, gz);
    const digest = createHash('sha256').update(gz).digest('hex');
    writeFileSync(`${archive}.sha256`, `${digest}\n`);
    const entry = readCacheEntry(store, key)!;
    const d = fakeDriver();
    const h = await d.driver.create({ role: 'judge', image: 'node:22-alpine' });
    await expect(injectPreparedDependencies({ driver: d.driver, handle: h, entry, workspace: '/work' })).rejects.toThrow(VfError);
    expect(d.log.some((l) => l.startsWith('copyIn'))).toBe(false);
  });

  it.each([
    [{ 'package.json': '{"dependencies":{"a":"1"}}', 'pnpm-lock.yaml': 'x' }],
    [{ 'package.json': '{"dependencies":{"a":"1"}}', 'yarn.lock': 'x' }],
    [{ 'package.json': '{"dependencies":{"a":"1"}}', 'bun.lockb': 'x' }],
    [{ 'package.json': '{"dependencies":{"a":"1"}}' }],
    [{ 'package.json': '{not json' }],
    [{ 'uv.lock': 'x', 'pyproject.toml': '[project]\nname="x"\n' }],
    [{ 'poetry.lock': 'x' }],
    [{ Pipfile: 'x' }],
    [{ 'Pipfile.lock': '{}' }],
    [{ 'pyproject.toml': '[project]\nname = "x"\ndependencies = ["requests"]\n' }],
  ])('unsupported setup %j fails closed with a clear reason and never creates a room', async (files) => {
    const dir = writeTree(files).dir;
    expect(planDependencyPrep(dir).unsupported.length).toBeGreaterThan(0);
    const d = fakeDriver();
    await expect(prepareDependencies({ snapshotDir: dir, store: fakeStore(), driver: d.driver, proxy: fakeProxy().proxy, timeoutMs: 1000 })).rejects.toThrow(/cannot run/);
    expect(d.log).toEqual([]);
  });

  it('cache key changes when any manifest or lockfile byte changes, and is stable otherwise', () => {
    const k = (lock: string) => cacheKeyFor('node', 'node:22-alpine', [{ name: 'package.json', sha256: 'a'.repeat(64) }, { name: 'package-lock.json', sha256: createHash('sha256').update(lock).digest('hex') }]);
    expect(k('{"v":1}')).toBe(k('{"v":1}'));
    expect(k('{"v":1}')).not.toBe(k('{"v":2}'));
    expect(k('{"v":1}')).toMatch(/^node-[0-9a-f]{64}$/);
  });
});

describe('holdout PR3 re-audit: strike 1 fixes under new attacks', () => {
  it.each([
    'six==1.16.0 --no-binary :all:', 'six==1.16.0 \\', 'six===1.16.0', 'six==1.16.0 ; python_version > "3"', 'six==1.16.0#--no-binary',
    'six>=1.0', 'six', 'six==1.*', './local-1.0-py3-none-any.whl', 'six==1.16.0 --hash=sha256:abc', '﻿--no-binary :all:',
    '   --no-binary :all:', '\t-i https://evil.example/simple', 'six==${PIP_VERSION}', 'six==1.16.0 --pre', 'file:///tmp/x',
  ])('requirements line %j is refused before any room exists', async (line) => {
    const dir = writeTree({ 'requirements.txt': `${line}\n` }).dir;
    expect(planDependencyPrep(dir).unsupported.length).toBeGreaterThan(0);
    const d = fakeDriver();
    await expect(prepareDependencies({ snapshotDir: dir, store: fakeStore(), driver: d.driver, proxy: fakeProxy().proxy, timeoutMs: 1000 })).rejects.toThrow(/cannot run/);
    expect(d.log).toEqual([]);
  });

  it('refusal message never echoes the refused line (it may hold a credentialed URL)', () => {
    const tok = rnd(32);
    const r = planDependencyPrep(writeTree({ 'requirements.txt': `six==1.16.0\n--index-url https://user:${tok}@pkgs.example/simple\n` }).dir);
    expect(r.unsupported.join(' ')).not.toContain(tok);
  });

  it.each([
    ['plain pins, comments, blank lines, CRLF, extras, case', '# deps\r\nsix==1.16.0\r\n\r\nRequests[socks]==2.31.0  # pinned\r\nzope.interface==6.1\r\n'],
  ])('accepts %s (control)', (_l, text) => {
    const r = planDependencyPrep(writeTree({ 'requirements.txt': text }).dir);
    expect(r.unsupported).toEqual([]);
    expect(r.plans.map((p) => p.ecosystem)).toEqual(['python']);
  });

  it('dependency digest changes for whitespace-only and past-line-500 edits, and binds the file path', () => {
    const common = Array.from({ length: 600 }, (_, i) => `"p${i}": "1.0.${i}"`);
    const d = (p: string, extra: string) => classifyPatch(hunk(p, [...common, extra])).dependencyDigest;
    expect(d('package-lock.json', '"x": "1"')).not.toBe(d('package-lock.json', '"x":  "1"'));
    expect(d('package-lock.json', '"x": "1"')).not.toBe(d('package-lock.json', '"x": "2"'));
    expect(d('package-lock.json', '"x": "1"')).not.toBe(d('apps/web/package-lock.json', '"x": "1"'));
    expect(d('package-lock.json', '"x": "1"')).toBe(d('package-lock.json', '"x": "1"'));
    const r = classifyPatch(hunk('package-lock.json', [...common, '"x": "1"']));
    expect(r.dependencyChanges[0]!.truncated).toBe(true);
  });

  it('a binary lockfile change without patch data can never be approved', () => {
    const r = classifyPatch('diff --git a/bun.lockb b/bun.lockb\nindex 1..2 100644\nBinary files a/bun.lockb and b/bun.lockb differ\n');
    expect(r.level).toBe('High');
    expect(r.dependencyDigest).toBeNull();
    for (const approval of [undefined, '', 'null', '0'.repeat(64)]) expect(evaluateDependencyGate(r, approval).status).toBe('pending_approval');
    expect(evaluateDependencyGate(r, null as unknown as string).status).toBe('pending_approval');
  });

  it('a binary lockfile change with GIT binary patch data is bound and approvable only by its own digest', () => {
    const mk = (lit: string) => classifyPatch(`diff --git a/bun.lockb b/bun.lockb\nindex 1..2 100644\nGIT binary patch\nliteral 3\n${lit}\n\nliteral 0\nHcmV?d00001\n\n`);
    const a = mk('KcmZ?wIf4aT');
    const b = mk('KcmZ?wIf4aU');
    expect(a.dependencyDigest).not.toBeNull();
    expect(a.dependencyDigest).not.toBe(b.dependencyDigest);
    expect(evaluateDependencyGate(b, a.dependencyDigest!).status).toBe('pending_approval');
    expect(evaluateDependencyGate(a, a.dependencyDigest!).status).toBe('approved');
  });

  it.each([
    ['UTF-16BE with BOM', (s: string) => { const le = Buffer.from(s, 'utf16le'); const be = Buffer.alloc(le.length); for (let i = 0; i < le.length; i += 2) { be[i] = le[i + 1]!; be[i + 1] = le[i]!; } return Buffer.concat([Buffer.from([0xfe, 0xff]), be]); }],
    ['UTF-16BE without BOM', (s: string) => { const le = Buffer.from(s, 'utf16le'); const be = Buffer.alloc(le.length); for (let i = 0; i < le.length; i += 2) { be[i] = le[i + 1]!; be[i + 1] = le[i]!; } return be; }],
    ['UTF-8 with BOM', (s: string) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(s, 'utf8')])],
    ['UTF-16LE, key on line 3', (s: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`# a\r\n# b\r\n${s}`, 'utf16le')])],
  ])('detects keys in %s', (_l, enc) => {
    const r = scan({ 'cfg/settings.txt': enc(`ANTHROPIC_API_KEY=${SECRETS.anthropic!()}\r\n`) });
    expect(r.findings.length).toBeGreaterThan(0);
    if (_l.includes('line 3')) expect(r.findings[0]!.line).toBe(3);
  });

  it.each([
    ['PASSWORD (upper, bare)', () => `PASSWORD: ${rnd(24)}`],
    ['secretKey', () => `secretKey = "${rnd(30)}"`],
    ['YAML token', () => { const v = rnd(24); return `  token: "${v.slice(0, 8)}!${v.slice(8, 16)}@${v.slice(16)}"`; }],
    ['quoted key name', () => { const v = rnd(20); return `"password": "${v.slice(0, 10)}$${v.slice(10)}"`; }],
    ['value with trailing semicolon', () => `const token = "${rnd(28)}";`],
  ])('new assignment form %s is a finding and never echoed', (_l, line) => {
    const l = line();
    const r = scan({ 'src/x.ts': `${l}\n` });
    expect(r.findings.some((f) => f.ruleId === 'high-entropy-assignment')).toBe(true);
    const value = l.split(/[:=]\s*/).pop()!.replace(/["';]/g, '');
    expect(JSON.stringify(r)).not.toContain(value);
  });

  it.each([
    'const token = await getAccessToken(user);', 'password_min_length = 12', 'secret: ${{ secrets.DEPLOY_TOKEN }}', 'api_key = os.environ["ANTHROPIC_API_KEY"]',
    'token: string;', 'password: z.string().min(12),', 'auth: { type: "oauth2" }',
  ])('benign code %j is not a finding (control)', (line) => {
    expect(scan({ 'src/y.ts': `${line}\n` }).findings).toEqual([]);
  });

  it('a real binary with scattered NULs is still scanned as binary (signatures only)', () => {
    const bin = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 1, 2, 3, 0, 9, 9, 0, 0]), Buffer.from(SECRETS.github!(), 'latin1'), Buffer.alloc(64, 0)]);
    expect(scan({ 'bin/tool': bin }).findings.some((f) => f.ruleId === 'github-token')).toBe(true);
  });
});

it.runIf(isWin)('sanity: symlink helper available', () => {
  expect(typeof symlinkSync).toBe('function');
});
