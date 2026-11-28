import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateDependencyGate, planDependencyPrep, prepareDependencies } from '../../src/deps/dependency-prep.js';
import { classifyPatch } from '../../src/risk/risk-classifier.js';
import type { RoomDriver } from '../../src/rooms/types.js';
import { scanTree } from '../../src/scanner/secret-scanner.js';
import { initHostStore, resolveHostStore } from '../../src/store/host-store.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';

/** Repro tests for QA PR #3 strike 1 defects F, G, H and the low classifier item. */

afterEach(cleanupTempDirs);

function dir(files: Record<string, string | Buffer>) {
  const d = makeTempDir();
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(d, p)), { recursive: true });
    writeFileSync(join(d, p), c);
  }
  return d;
}

// ---------------------------------------------------------------- Defect F
describe('Defect F: requirements.txt may hold only pinned name==version lines', () => {
  it.each([
    '--no-binary :all:',
    '--no-binary=:all:',
    '-i https://pypi.example.invalid/simple',
    '--index-url https://pypi.example.invalid/simple',
    '--extra-index-url https://pypi.example.invalid/simple',
    '-f ./wheels',
    '--find-links ./wheels',
    '-e git+https://github.com/example/pkg#egg=pkg',
    'pkg @ https://example.invalid/pkg-1.0.tar.gz',
    'pkg@git+https://example.invalid/pkg',
    '-r other.txt',
    '-c constraints.txt',
    '--trusted-host pypi.example.invalid',
    '--pre',
    'six==1.16.0 --no-binary six',
    'six==1.16.0 \\',
    'six>=1.0',
    'six',
    'six==1.*',
    'six===1.16.0',
    './local/pkg',
    'https://example.invalid/pkg.whl',
    'six==1.16.0; python_version >= "3"',
  ])('refuses %j before any room exists', async (line) => {
    const snap = dir({ 'requirements.txt': `six==1.16.0\n${line}\n` });
    const plan = planDependencyPrep(snap);
    expect(plan.plans.map((p) => p.ecosystem)).not.toContain('python');
    expect(plan.unsupported.join(' ')).toMatch(/requirements\.txt/);
    let created = 0;
    const driver = { kind: 'container', create: async () => (created++, { id: 'x', role: 'prep', kind: 'container', destroyed: false }) } as unknown as RoomDriver;
    const repo = makeGitRepo();
    const store = resolveHostStore(repo, { platform: process.platform, env: { VERIFACT_HOME: makeTempDir('vf-home-') }, homedir: makeTempDir() });
    initHostStore(store, repo, process.platform);
    await expect(prepareDependencies({ snapshotDir: snap, store, driver, proxy: { port: 1, issueToken: () => 'a'.repeat(64), revokeToken: () => undefined }, timeoutMs: 1 })).rejects.toThrow(/requirements\.txt/);
    expect(created).toBe(0);
  });

  it('accepts comments, blank lines, extras, and pinned versions with trailing comments', () => {
    const plan = planDependencyPrep(dir({ 'requirements.txt': '# pinned\n\nsix==1.16.0\nDjango==4.2.7  # web\nzope.interface==6.0\nrequests[socks]==2.31.0\n' }));
    expect(plan.unsupported).toEqual([]);
    expect(plan.plans.map((p) => p.ecosystem)).toEqual(['python']);
  });
});

// ---------------------------------------------------------------- Defect G
describe('Defect G: approval digest covers the whole dependency diff', () => {
  const lockDiff = (tail: string, n = 600) =>
    [
      'diff --git a/package-lock.json b/package-lock.json',
      'index 1..2 100644',
      '--- a/package-lock.json',
      '+++ b/package-lock.json',
      `@@ -1,0 +1,${n + 1} @@`,
      ...Array.from({ length: n }, (_, i) => `+    "pkg-${i}": "1.0.${i}",`),
      `+    "resolved": "${tail}"`,
    ].join('\n');

  it('approving diff A does not approve diff B that differs only past line 500', () => {
    const a = classifyPatch(lockDiff('https://registry.npmjs.org/good/-/good-1.0.0.tgz'));
    const b = classifyPatch(lockDiff('https://registry.npmjs.org/evil/-/evil-6.6.6.tgz'));
    const ga = evaluateDependencyGate(a);
    expect(evaluateDependencyGate(a, ga.diffDigest!).status).toBe('approved');
    expect(evaluateDependencyGate(b, ga.diffDigest!).status).toBe('pending_approval');
  });

  it('binds whitespace and context differences too (untrimmed hunks)', () => {
    const d = (line: string) => ['diff --git a/package.json b/package.json', 'index 1..2 100644', '--- a/package.json', '+++ b/package.json', '@@ -1 +1 @@', '-"a": "1"', line].join('\n');
    const g1 = evaluateDependencyGate(classifyPatch(d('+"a": "2"')));
    expect(evaluateDependencyGate(classifyPatch(d('+"a":  "2"')), g1.diffDigest!).status).toBe('pending_approval');
  });

  it('a binary lockfile diff without patch data can never be approved', () => {
    const d = ['diff --git a/bun.lockb b/bun.lockb', 'index 1..2 100644', 'Binary files a/bun.lockb and b/bun.lockb differ'].join('\n');
    const g = evaluateDependencyGate(classifyPatch(d));
    expect(g).toMatchObject({ status: 'pending_approval', diffDigest: null });
    expect(evaluateDependencyGate(classifyPatch(d), 'a'.repeat(64)).status).toBe('pending_approval');
  });

  it('keeps the 500-line display cap but flags truncation', () => {
    const r = classifyPatch(lockDiff('x'));
    expect(r.dependencyChanges[0]!.added).toHaveLength(500);
    expect(r.dependencyChanges[0]!.truncated).toBe(true);
    expect(classifyPatch(lockDiff('x', 10)).dependencyChanges[0]!.truncated).toBe(false);
  });
});

// ---------------------------------------------------------------- Defect H
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const rand = (n: number, alphabet = ALNUM) => Array.from(randomBytes(n), (b) => alphabet[b % alphabet.length]).join('');
const anthropic = () => ['sk', 'ant', 'api03', rand(48)].join('-');
/**
 * 28 distinct alnum characters including a digit: entropy is exactly log2(28) = 4.81, always above the
 * scanner's 4.0 threshold. (Random bytes modulo the alphabet could repeat characters and, rarely, dip
 * below it: that made this test flaky on main.)
 */
const strong = () => {
  const pool = [...ALNUM.replace(/[Q7]/g, '')];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = randomBytes(1)[0]! % (i + 1);
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return `Q7${pool.slice(0, 26).join('')}`;
};
const scan = (files: Record<string, string | Buffer>) => {
  const d = dir(files);
  return scanTree(d, Object.keys(files), { allowlist: [] });
};

describe('Defect H: scanner coverage', () => {
  const utf16le = (s: string, bom: boolean) => Buffer.concat([bom ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0), Buffer.from(s, 'utf16le')]);
  const utf16be = (s: string) => {
    const le = Buffer.from(s, 'utf16le');
    const be = Buffer.alloc(le.length);
    for (let i = 0; i < le.length; i += 2) {
      be[i] = le[i + 1]!;
      be[i + 1] = le[i]!;
    }
    return Buffer.concat([Buffer.from([0xfe, 0xff]), be]);
  };

  it.each([
    ['UTF-16LE with BOM', (s: string) => utf16le(s, true)],
    ['UTF-16LE without BOM', (s: string) => utf16le(s, false)],
    ['UTF-16BE with BOM', utf16be],
  ])('finds an Anthropic key in a %s file, on the right line', (_n, encode) => {
    const key = anthropic();
    const r = scan({ 'notes.txt': encode(`first line\r\nANTHROPIC_API_KEY=${key}\r\n`) });
    expect(r.findings).toEqual([expect.objectContaining({ path: 'notes.txt', line: 2, ruleId: 'anthropic-api-key' })]);
    expect(JSON.stringify(r)).not.toContain(key);
  });

  it.each([
    (v: string) => `password = "${v}"`,
    (v: string) => `secret: ${v}`,
    (v: string) => `token=${v}`,
    (v: string) => `api_key = '${v}'`,
    (v: string) => `{"apiKey": "${v}"}`,
    (v: string) => `const apiKey = "${v}";`,
    (v: string) => `PASSWORD: "${v}"`,
    (v: string) => `  secretKey: '${v}',`,
  ])('flags a bare secret keyword assignment: %s', (fmt) => {
    const v = strong();
    const r = scan({ 'cfg.js': `${fmt(v)}\n` });
    expect(r.findings.map((f) => f.ruleId)).toContain('high-entropy-assignment');
    expect(JSON.stringify(r)).not.toContain(v);
  });

  it('flags a symbol-heavy password', () => {
    const v = `Xk9#mP2$vL8@qR5!nT3&wQ${rand(4)}`;
    const r = scan({ '.env.example': `DB_PASSWORD=${v}\n` });
    expect(r.findings.map((f) => f.ruleId)).toContain('high-entropy-assignment');
    expect(JSON.stringify(r)).not.toContain(v);
  });

  it('still ignores code references, types, and placeholders', () => {
    const r = scan({
      'a.ts': [
        'const token = req.headers.authorization;',
        'password: string;',
        'const apiKey = process.env.ANTHROPIC_API_KEY;',
        'secret: "${SECRET_FROM_VAULT}"',
        "token = os.environ['TOKEN']",
        'password = "changeme"',
        'apiKey: z.string().min(1),',
      ].join('\n'),
    });
    expect(r.findings).toEqual([]);
  });
});

// ---------------------------------------------------------------- Low item
describe('Low item: classifier marks gitlinks and backslash paths High', () => {
  it('new gitlink (submodule) is High', () => {
    const d = ['diff --git a/vendor/sub b/vendor/sub', 'new file mode 160000', 'index 0000000..1234567', '--- /dev/null', '+++ b/vendor/sub', '@@ -0,0 +1 @@', '+Subproject commit 1234567890abcdef1234567890abcdef12345678'].join('\n');
    expect(classifyPatch(d).level).toBe('High');
  });

  it('a C-quoted path with an escaped backslash is High', () => {
    const d = ['diff --git "a/src/auth\\134file.ts" "b/src/auth\\134file.ts"', 'index 1..2 100644', '--- "a/src/auth\\134file.ts"', '+++ "b/src/auth\\134file.ts"', '@@ -1 +1 @@', '-a', '+b'].join('\n');
    const r = classifyPatch(d);
    expect(r.level).toBe('High');
  });

  it('a backslash in an otherwise harmless docs path is still High', () => {
    const d = ['diff --git "a/docs\\134x.md" "b/docs\\134x.md"', 'index 1..2 100644', '--- "a/docs\\134x.md"', '+++ "b/docs\\134x.md"', '@@ -1 +1 @@', '-a', '+b'].join('\n');
    expect(classifyPatch(d).level).toBe('High');
  });
});
