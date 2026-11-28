import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { prepareStartingSnapshot } from '../../src/scanner/precopy-gate.js';
import { scanTree, shannonEntropy } from '../../src/scanner/secret-scanner.js';
import { DEFAULT_POLICY } from '../../src/policy/policy.js';
import { runCommand } from '../../src/util/exec.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);

// Fake credentials are assembled at runtime so no key-shaped literal is ever committed.
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const rand = (n: number, alphabet = ALNUM) => Array.from(randomBytes(n), (b) => alphabet[b % alphabet.length]).join('');
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const b64url = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const FAKE = {
  anthropic: () => ['sk', 'ant', 'api03', rand(48)].join('-'),
  openai: () => ['sk', 'proj', rand(48)].join('-'),
  aws: () => `${'AK'}${'IA'}${rand(16, UPPER)}`,
  githubClassic: () => `${'gh'}${'p_'}${rand(36)}`,
  githubOauth: () => `${'gh'}${'o_'}${rand(36)}`,
  githubServer: () => `${'gh'}${'s_'}${rand(36)}`,
  githubPat: () => `${'github'}${'_pat_'}${rand(22)}_${rand(59)}`,
  stripeLive: () => `${'sk'}${'_live_'}${rand(24)}`,
  stripeRestricted: () => `${'rk'}${'_live_'}${rand(24)}`,
  slack: () => `${'xo'}${'xb-'}${rand(11, '0123456789')}-${rand(12, '0123456789')}-${rand(24)}`,
  pem: () => `${'-----BEGIN '}${'RSA PRIVATE KEY-----'}\n${rand(64)}\n-----END RSA PRIVATE KEY-----`,
  jwt: () => `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ sub: rand(8), iat: 1 })}.${rand(43)}`,
  bearer: () => `Authorization: ${'Bear'}${'er'} ${rand(40)}`,
  entropy: () => `client_secret = "${rand(40)}"`,
};

function tree(files: Record<string, string | Buffer>) {
  const dir = makeTempDir();
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  return { dir, paths: Object.keys(files) };
}
const scan = (files: Record<string, string | Buffer>, allowlist: string[] = []) => {
  const t = tree(files);
  return scanTree(t.dir, t.paths, { allowlist });
};

describe('secret scanner: content signatures', () => {
  it.each([
    ['anthropic-api-key', FAKE.anthropic],
    ['openai-api-key', FAKE.openai],
    ['aws-access-key-id', FAKE.aws],
    ['github-token', FAKE.githubClassic],
    ['github-token', FAKE.githubOauth],
    ['github-token', FAKE.githubServer],
    ['github-token', FAKE.githubPat],
    ['stripe-live-key', FAKE.stripeLive],
    ['stripe-live-key', FAKE.stripeRestricted],
    ['slack-token', FAKE.slack],
    ['private-key-block', FAKE.pem],
    ['jwt', FAKE.jwt],
    ['bearer-token', FAKE.bearer],
    ['high-entropy-assignment', FAKE.entropy],
  ])('flags %s with path, line, rule, and digest, never the raw value', (rule, make) => {
    const secret = make();
    const r = scan({ 'src/config.js': `// header\nconst x = 1;\nconst v = \`${secret}\`;\n` });
    const f = r.findings.find((x) => x.ruleId === rule);
    expect(f, JSON.stringify(r.findings)).toBeDefined();
    expect(f).toMatchObject({ path: 'src/config.js', line: 3 });
    expect(f!.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(f!).sort()).toEqual(['digest', 'line', 'path', 'ruleId']);
    const raw = JSON.stringify(r);
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain(secret.slice(8, 24));
  });

  it('scans binary files for signatures too', () => {
    const secret = FAKE.aws();
    const r = scan({ 'blob.bin': Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(secret), Buffer.from([0, 255])]) });
    expect(r.findings.map((f) => f.ruleId)).toContain('aws-access-key-id');
  });

  it('does not flag ordinary code, low-entropy placeholders, or non-secret hashes', () => {
    const r = scan({
      'src/a.ts': [
        "const password = 'changeme';",
        'const apiKey = process.env.ANTHROPIC_API_KEY;',
        "const token = '${TOKEN}';",
        "const digest = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';",
        "headers.authorization = 'Bearer ' + token;",
        "const secret = 'xxxxxxxxxxxxxxxxxxxxxxxx';",
        "const url = 'https://example.com/path?x=1';",
      ].join('\n'),
      'README.md': '# Docs\nSet `ANTHROPIC_API_KEY=` in your shell.\n',
    });
    expect(r.findings).toEqual([]);
  });

  it('suppresses exactly the allowlisted finding digest and nothing else', () => {
    const t = tree({ 'a.js': `const a = "${FAKE.githubClassic()}";\nconst b = "${FAKE.githubClassic()}";\n` });
    const first = scanTree(t.dir, t.paths, { allowlist: [] });
    expect(first.findings).toHaveLength(2);
    const allowed = scanTree(t.dir, t.paths, { allowlist: [first.findings[0]!.digest] });
    expect(allowed.findings).toEqual([first.findings[1]]);
    expect(allowed.suppressed).toBe(1);
  });

  it('gives a stable digest for the same secret at the same path and a new digest when it moves', () => {
    const s = FAKE.stripeLive();
    const a = scan({ 'x.js': `k="${s}"\n` }).findings[0]!.digest;
    const b = scan({ 'x.js': `\n\nk="${s}"\n` }).findings[0]!.digest;
    const c = scan({ 'y.js': `k="${s}"\n` }).findings[0]!.digest;
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('treats a file it cannot fully scan as a finding (fail closed)', () => {
    const r = scan({ 'huge.dat': Buffer.alloc(51 * 1024 * 1024, 65) });
    expect(r.findings.map((f) => f.ruleId)).toContain('unscannable-file');
  });

  it('computes Shannon entropy', () => {
    expect(shannonEntropy('aaaa')).toBe(0);
    expect(shannonEntropy('abcd')).toBeCloseTo(2, 10);
  });
});

describe('secret scanner: sensitive filenames', () => {
  it.each([
    '.env', '.env.local', '.env.production', 'config/.env.staging', 'server.pem', 'tls/private.key', 'cert.p12', 'cert.pfx',
    'id_rsa', '.ssh/id_rsa.pub', 'id_ed25519', 'id_ecdsa', 'gcp/credentials.json',
  ])('flags tracked %s', (p) => {
    expect(scan({ [p]: 'harmless\n' }).findings.map((f) => f.ruleId)).toContain('sensitive-filename');
  });

  it.each(['.env.example', '.env.sample', '.env.template', 'docs/env.md', 'keys.ts', 'credentials.ts', 'monkey.json'])('allows %s', (p) => {
    expect(scan({ [p]: 'A=\nB=\n' }).findings).toEqual([]);
  });

  it('still scans the contents of an allowed .env.example', () => {
    expect(scan({ '.env.example': `ANTHROPIC_API_KEY=${FAKE.anthropic()}\n` }).findings.map((f) => f.ruleId)).toContain('anthropic-api-key');
  });

  it.each([
    ['.npmrc', `//registry.npmjs.org/:_authToken=${rand(36)}\n`],
    ['.npmrc', `_auth=${rand(24)}\n`],
    ['.pypirc', `[pypi]\nusername = __token__\npassword = ${rand(40)}\n`],
  ])('flags %s that holds a token', (p, body) => {
    expect(scan({ [p]: body }).findings.map((f) => f.ruleId)).toContain('registry-credentials-file');
  });

  it.each([['.npmrc', 'registry=https://registry.npmjs.org/\nsave-exact=true\n'], ['.pypirc', '[distutils]\nindex-servers = pypi\n']])(
    'allows token-free %s',
    (p, body) => {
      expect(scan({ [p]: body }).findings).toEqual([]);
    },
  );
});

describe('prepareStartingSnapshot (AC-3 pre-copy gate)', () => {
  const git = (repo: string, ...args: string[]) =>
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args]);

  function repoWith(files: Record<string, string>) {
    const repo = makeGitRepo();
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, p)), { recursive: true });
      writeFileSync(join(repo, p), c);
    }
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'init');
    return repo;
  }

  it('returns a clean snapshot when nothing is found', async () => {
    const repo = repoWith({ 'src/a.js': 'module.exports = 1;\n' });
    const dest = join(makeTempDir(), 'snap');
    const r = await prepareStartingSnapshot({ repo, ref: 'HEAD', dest, runner: runCommand, policy: DEFAULT_POLICY });
    expect(r.verdict).toBe('ok');
    expect(existsSync(join(dest, 'src', 'a.js'))).toBe(true);
  });

  it('halts with could_not_check, deletes the export, and reports no raw value when a committed file has a secret', async () => {
    const secret = FAKE.anthropic();
    const repo = repoWith({ 'src/a.js': `const k = "${secret}";\n` });
    const dest = join(makeTempDir(), 'snap');
    const r = await prepareStartingSnapshot({ repo, ref: 'HEAD', dest, runner: runCommand, policy: DEFAULT_POLICY });
    expect(r.verdict).toBe('could_not_check');
    if (r.verdict !== 'could_not_check') throw new Error('unreachable');
    expect(r.findings).toEqual([expect.objectContaining({ path: 'src/a.js', line: 1, ruleId: 'anthropic-api-key' })]);
    expect(existsSync(dest)).toBe(false);
    expect(JSON.stringify(r)).not.toContain(secret);
  });

  it('ignores an untracked, gitignored .env (it is never exported)', async () => {
    const repo = repoWith({ '.gitignore': '.env\n', 'a.js': '1;\n' });
    writeFileSync(join(repo, '.env'), `ANTHROPIC_API_KEY=${FAKE.anthropic()}\n`);
    const r = await prepareStartingSnapshot({ repo, ref: 'HEAD', dest: join(makeTempDir(), 'snap'), runner: runCommand, policy: DEFAULT_POLICY });
    expect(r.verdict).toBe('ok');
  });

  it('honours the policy secretScanAllowlist digest', async () => {
    const repo = repoWith({ 'fixtures/k.txt': `${FAKE.githubClassic()}\n` });
    const first = await prepareStartingSnapshot({ repo, ref: 'HEAD', dest: join(makeTempDir(), 's1'), runner: runCommand, policy: DEFAULT_POLICY });
    if (first.verdict !== 'could_not_check') throw new Error('expected a finding');
    const policy = { ...DEFAULT_POLICY, secretScanAllowlist: first.findings.map((f) => f.digest) };
    const second = await prepareStartingSnapshot({ repo, ref: 'HEAD', dest: join(makeTempDir(), 's2'), runner: runCommand, policy });
    expect(second.verdict).toBe('ok');
  });
});
