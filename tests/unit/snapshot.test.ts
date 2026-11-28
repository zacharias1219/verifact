import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { exportCommit } from '../../src/git/snapshot.js';
import { runCommand } from '../../src/util/exec.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);

const git = (repo: string, ...args: string[]) =>
  execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();

function seedRepo() {
  const repo = makeGitRepo();
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src', 'app.js'), 'module.exports = 1;\n');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  writeFileSync(join(repo, '.gitignore'), '.env\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  return { repo, head: git(repo, 'rev-parse', 'HEAD') };
}

describe('exportCommit', () => {
  it('exports exactly the committed files at the resolved commit, never .git, untracked, or ignored files', async () => {
    const { repo, head } = seedRepo();
    writeFileSync(join(repo, '.env'), 'IGNORED=1\n');
    writeFileSync(join(repo, 'untracked.txt'), 'u\n');
    writeFileSync(join(repo, 'src', 'app.js'), 'module.exports = 2; // uncommitted edit\n');
    const dest = join(makeTempDir(), 'snap');
    const snap = await exportCommit({ repo, ref: 'HEAD', dest, runner: runCommand });
    expect(snap.commit).toBe(head);
    expect(snap.files.map((f) => f.path).sort()).toEqual(['.gitignore', 'README.md', 'src/app.js']);
    expect(readFileSync(join(dest, 'src', 'app.js'), 'utf8')).toBe('module.exports = 1;\n');
    for (const p of ['.git', '.env', 'untracked.txt']) expect(existsSync(join(dest, p))).toBe(false);
    expect(snap.archiveSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('exports an older commit by full SHA', async () => {
    const { repo, head } = seedRepo();
    writeFileSync(join(repo, 'later.txt'), 'later\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'later');
    const snap = await exportCommit({ repo, ref: head, dest: join(makeTempDir(), 'snap'), runner: runCommand });
    expect(snap.commit).toBe(head);
    expect(snap.files.map((f) => f.path)).not.toContain('later.txt');
  });

  it.each(['no-such-branch', '--output=/tmp/x', 'HEAD;rm -rf /', ''])('fails closed on bad ref %j', async (ref) => {
    const { repo } = seedRepo();
    await expect(exportCommit({ repo, ref, dest: join(makeTempDir(), 'snap'), runner: runCommand })).rejects.toThrow(/commit|ref/i);
  });

  it('fails closed on a committed symlink', async () => {
    const { repo } = seedRepo();
    const blob = execFileSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: '/etc/passwd' }).toString().trim();
    git(repo, 'update-index', '--add', '--cacheinfo', `120000,${blob},evil-link`);
    git(repo, 'commit', '-q', '-m', 'link');
    const dest = join(makeTempDir(), 'snap');
    await expect(exportCommit({ repo, ref: 'HEAD', dest, runner: runCommand })).rejects.toThrow(/symlink|unsupported/i);
    expect(existsSync(dest)).toBe(false);
  });

  it('fails closed on a submodule (gitlink) entry', async () => {
    const { repo, head } = seedRepo();
    git(repo, 'update-index', '--add', '--cacheinfo', `160000,${head},vendor/sub`);
    git(repo, 'commit', '-q', '-m', 'sub');
    await expect(exportCommit({ repo, ref: 'HEAD', dest: join(makeTempDir(), 'snap'), runner: runCommand })).rejects.toThrow(/submodule/i);
  });

  it('requires a fresh destination', async () => {
    const { repo } = seedRepo();
    await expect(exportCommit({ repo, ref: 'HEAD', dest: makeTempDir(), runner: runCommand })).rejects.toThrow(/already exists/i);
  });
});
