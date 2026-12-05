import { describe, expect, it } from 'vitest';
import { classifyPatch, parseUnifiedDiff } from '../../src/risk/risk-classifier.js';

/** Minimal git-style diff for one modified file. */
const mod = (path: string, added = 1, removed = 0) =>
  [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${removed} +1,${added} @@`,
    ...Array.from({ length: removed }, (_, i) => `-old ${i}`),
    ...Array.from({ length: added }, (_, i) => `+new ${i}`),
  ].join('\n');

const rename = (from: string, to: string) =>
  [`diff --git a/${from} b/${to}`, 'similarity index 100%', `rename from ${from}`, `rename to ${to}`].join('\n');

describe('PR #10 finding N1: whitespace separates words in a sensitive file name', () => {
  /** What git prints for a modified file whose name holds a space: the ---/+++ lines end in a tab. */
  const spaced = (path: string) => [`diff --git a/${path} b/${path}`, 'index 1111111..2222222 100644', `--- a/${path}\t`, `+++ b/${path}\t`, '@@ -1 +1 @@', '-a', '+b'].join('\n');

  it.each(['src/auth helper.js', 'src/my auth.js', 'src/Login Page.tsx', 'lib/the payments/total.ts', 'app/user session store.js', 'src/api keys.js'])('%s is High risk', (path) => {
    const r = classifyPatch(spaced(path));
    expect(r.level, r.reasons.join('; ')).toBe('High');
    expect(r.reasons).toContain(`auth, crypto, proxy, payments, or database path: ${path}`);
  });

  it('a non-breaking space separates words too', () => {
    expect(classifyPatch(spaced('src/auth\u00a0helper.js')).level).toBe('High');
  });

  it.each(['src/hello world.js', 'src/monkey business.js', 'src/blog index.js'])('control: %s stays Normal', (path) => {
    expect(classifyPatch(spaced(path)).level).toBe('Normal');
  });
});

describe('parseUnifiedDiff', () => {
  it('extracts paths, statuses, and line counts', () => {
    const files = parseUnifiedDiff([mod('src/a.ts', 3, 2), rename('old/x.md', 'new/x.md')].join('\n'));
    expect(files).toEqual([
      expect.objectContaining({ oldPath: 'src/a.ts', newPath: 'src/a.ts', status: 'modified', added: 3, deleted: 2, binary: false }),
      expect.objectContaining({ oldPath: 'old/x.md', newPath: 'new/x.md', status: 'renamed', added: 0, deleted: 0 }),
    ]);
  });

  it('decodes git C-quoted paths with spaces and non-ASCII', () => {
    const d = ['diff --git "a/docs/my file \\303\\251.md" "b/docs/my file \\303\\251.md"', 'index 1..2 100644', '--- "a/docs/my file \\303\\251.md"', '+++ "b/docs/my file \\303\\251.md"', '@@ -0,0 +1 @@', '+x'].join('\n');
    expect(parseUnifiedDiff(d)[0]).toMatchObject({ oldPath: 'docs/my file é.md', newPath: 'docs/my file é.md' });
  });

  it('drops the tab git appends to the ---/+++ lines of a path with a space', () => {
    const d = ['diff --git a/docs/My Notes.md b/docs/My Notes.md', 'index 1111111..2222222 100644', '--- a/docs/My Notes.md\t', '+++ b/docs/My Notes.md\t', '@@ -0,0 +1 @@', '+x'].join('\n');
    expect(parseUnifiedDiff(d)[0]).toMatchObject({ oldPath: 'docs/My Notes.md', newPath: 'docs/My Notes.md' });
    expect(classifyPatch(d).level).toBe('Low');
  });

  it('handles added and deleted files via /dev/null', () => {
    const add = ['diff --git a/n.txt b/n.txt', 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', '+++ b/n.txt', '@@ -0,0 +1 @@', '+hi'].join('\n');
    const del = ['diff --git a/g.txt b/g.txt', 'deleted file mode 100644', 'index 1111111..0000000', '--- a/g.txt', '+++ /dev/null', '@@ -1 +0,0 @@', '-bye'].join('\n');
    expect(parseUnifiedDiff(`${add}\n${del}`).map((f) => [f.status, f.oldPath, f.newPath])).toEqual([
      ['added', null, 'n.txt'],
      ['deleted', 'g.txt', null],
    ]);
  });
});

describe('classifyPatch', () => {
  it('Low: docs and plain text only', () => {
    const r = classifyPatch([mod('README.md'), mod('docs/guide/setup.md'), mod('LICENSE'), mod('CHANGELOG.md'), mod('notes.txt')].join('\n'));
    expect(r.level).toBe('Low');
  });

  it('Low: an empty patch', () => {
    expect(classifyPatch('').level).toBe('Low');
  });

  it('Normal: ordinary source code', () => {
    const r = classifyPatch([mod('src/app/util.ts', 10, 2), mod('README.md')].join('\n'));
    expect(r.level).toBe('Normal');
  });

  it.each([
    'src/auth/session.ts', 'app/login/page.tsx', 'lib/oauth-client.js', 'server/signin.py', 'src/crypto/aes.ts', 'src/proxy/relay.ts',
    'billing/invoice.ts', 'src/payments/charge.ts', 'db/schema.prisma', 'migrations/0001_init.sql', 'queries/report.sql',
    'package.json', 'apps/web/package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock', 'pyproject.toml',
    'requirements.txt', 'requirements-dev.txt', 'uv.lock', 'poetry.lock', 'Pipfile', 'Pipfile.lock', 'Dockerfile',
    'docker/Dockerfile.prod', 'docker-compose.yml', '.github/workflows/ci.yml', 'scripts/deploy.ps1', 'scripts/build.sh',
    'Makefile', 'tsconfig.json', 'tsconfig.build.json', 'vitest.config.ts', 'eslint.config.js', 'checks/lint.json',
    'hidden-tests/t1.test.ts', '.factory/SPEC.md', '.git/config', '.githooks/pre-commit',
  ])('High: touching %s', (p) => {
    const r = classifyPatch(mod(p));
    expect(r.level).toBe('High');
    expect(r.reasons.join(' ')).toContain(p);
  });

  it('High: renaming a High path to a docs path cannot downgrade (old path counts)', () => {
    const r = classifyPatch(rename('src/auth/login.ts', 'docs/login.md'));
    expect(r.level).toBe('High');
  });

  it('High: copying from a High path counts both paths', () => {
    const d = ['diff --git a/package.json b/notes.txt', 'similarity index 90%', 'copy from package.json', 'copy to notes.txt'].join('\n');
    expect(classifyPatch(d).level).toBe('High');
  });

  it('Normal, not Low: renaming code to a .md file', () => {
    expect(classifyPatch(rename('src/a.ts', 'docs/a.md')).level).toBe('Normal');
  });

  it.each([
    ['binary diff', ['diff --git a/img.png b/img.png', 'index 1..2 100644', 'Binary files a/img.png and b/img.png differ'].join('\n')],
    ['GIT binary patch', ['diff --git a/a.md b/a.md', 'index 1..2 100644', 'GIT binary patch', 'literal 5', 'zcmXp'].join('\n')],
    ['new symlink', ['diff --git a/l.md b/l.md', 'new file mode 120000', 'index 0..1', '--- /dev/null', '+++ b/l.md', '@@ -0,0 +1 @@', '+/etc/passwd'].join('\n')],
    ['mode change to symlink', ['diff --git a/x.md b/x.md', 'old mode 100644', 'new mode 120000'].join('\n')],
    ['executable bit', ['diff --git a/run.md b/run.md', 'old mode 100644', 'new mode 100755'].join('\n')],
    ['new executable file', ['diff --git a/t.txt b/t.txt', 'new file mode 100755', 'index 0..1', '--- /dev/null', '+++ b/t.txt', '@@ -0,0 +1 @@', '+x'].join('\n')],
  ])('High: %s', (_n, d) => {
    expect(classifyPatch(d).level).toBe('High');
  });

  it('High: more than 40 files, even if all docs', () => {
    const d = Array.from({ length: 41 }, (_, i) => mod(`docs/p${i}.md`)).join('\n');
    expect(classifyPatch(d)).toMatchObject({ level: 'High', totals: { files: 41 } });
    expect(classifyPatch(Array.from({ length: 40 }, (_, i) => mod(`docs/p${i}.md`)).join('\n')).level).toBe('Low');
  });

  it('High: more than 1,500 changed lines', () => {
    expect(classifyPatch(mod('src/big.ts', 1000, 501)).level).toBe('High');
    expect(classifyPatch(mod('src/big.ts', 1000, 500)).level).toBe('Normal');
  });

  it('matches paths case-insensitively (case-insensitive filesystems)', () => {
    expect(classifyPatch(mod('SRC/AUTH/Login.TS')).level).toBe('High');
    expect(classifyPatch(mod('.GitHub/Workflows/ci.yml')).level).toBe('High');
  });

  it('policy globs escalate to High but never downgrade built-in High paths', () => {
    expect(classifyPatch(mod('src/feature/flags.ts'), { highGlobs: ['src/feature/**'] }).level).toBe('High');
    expect(classifyPatch(mod('README.md'), { highGlobs: ['**/*.md'] }).level).toBe('High');
    expect(classifyPatch(mod('package.json'), { highGlobs: [] }).level).toBe('High');
  });

  it('fails closed to High on an unparseable diff', () => {
    const r = classifyPatch('diff --git garbage\n+++ nonsense\n');
    expect(r.level).toBe('High');
    expect(r.reasons.join(' ')).toMatch(/unparseable/i);
  });

  it('High on diff headers it cannot attribute to a file', () => {
    expect(classifyPatch('@@ -1 +1 @@\n-a\n+b\n').level).toBe('High');
  });

  it('summarizes dependency manifest and lockfile changes for the approval gate', () => {
    const d = [
      'diff --git a/package.json b/package.json',
      'index 1..2 100644',
      '--- a/package.json',
      '+++ b/package.json',
      '@@ -3,3 +3,4 @@',
      '   "dependencies": {',
      '-    "left-pad": "1.0.0"',
      '+    "left-pad": "1.3.0",',
      '+    "evil-pkg": "^9.9.9"',
      '   }',
      mod('requirements.txt', 1, 0),
      mod('src/a.ts'),
    ].join('\n');
    const r = classifyPatch(d);
    expect(r.level).toBe('High');
    expect(r.dependencyChanges).toEqual([
      { file: 'package.json', ecosystem: 'node', added: ['"left-pad": "1.3.0",', '"evil-pkg": "^9.9.9"'], removed: ['"left-pad": "1.0.0"'], truncated: false },
      { file: 'requirements.txt', ecosystem: 'python', added: ['new 0'], removed: [], truncated: false },
    ]);
  });

  it('reports no dependency changes for ordinary patches', () => {
    expect(classifyPatch(mod('src/a.ts')).dependencyChanges).toEqual([]);
  });
});
