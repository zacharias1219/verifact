import { chmodSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveExecutable, runCommand } from '../../src/util/exec.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);

const isWin = process.platform === 'win32';
const toolFile = isWin ? 'vftool.exe' : 'vftool';

function plantTool(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, toolFile);
  writeFileSync(p, isWin ? 'MZ' : '#!/bin/sh\necho planted\n');
  if (!isWin) chmodSync(p, 0o755);
  return p;
}

const inside = (child: string, parent: string) => {
  const rel = relative(realpathSync.native(parent).toLowerCase(), realpathSync.native(child).toLowerCase());
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

describe('resolveExecutable (Defect A)', () => {
  it('resolves a real tool to an absolute path from PATH', () => {
    const git = resolveExecutable('git', { platform: process.platform, env: process.env, untrustedDirs: [] });
    expect(git).not.toBeNull();
    expect(isAbsolute(git!)).toBe(true);
  });

  it('ignores empty, "." and relative PATH segments', () => {
    const cwdTool = makeTempDir('vf-cwd-');
    plantTool(cwdTool);
    const env = { PATH: ['', '.', 'relative\\bin', 'relative/bin'].join(delimiter), PATHEXT: '.EXE;.CMD' };
    const prev = process.cwd();
    process.chdir(cwdTool);
    try {
      expect(resolveExecutable('vftool', { platform: process.platform, env, untrustedDirs: [] })).toBeNull();
    } finally {
      process.chdir(prev);
    }
  });

  it('skips PATH entries inside the target repo or its git tree, even through a subdirectory', () => {
    const repo = makeGitRepo();
    plantTool(join(repo, 'bin'));
    const trusted = plantTool(makeTempDir('vf-trusted-'));
    const env = { PATH: [join(repo, 'bin'), join(trusted, '..')].join(delimiter), PATHEXT: '.EXE' };
    const sub = join(repo, 'src');
    mkdirSync(sub);
    const got = resolveExecutable('vftool', { platform: process.platform, env, untrustedDirs: [sub] });
    // PATHEXT casing (.EXE) may differ from the planted name on case-insensitive Windows.
    expect(isWin ? got?.toLowerCase() : got).toBe(isWin ? trusted.toLowerCase() : trusted);
  });

  it('returns null when the tool exists only inside the repo', () => {
    const repo = makeGitRepo();
    plantTool(repo);
    const env = { PATH: repo, PATHEXT: '.EXE' };
    expect(resolveExecutable('vftool', { platform: process.platform, env, untrustedDirs: [repo] })).toBeNull();
  });

  it('refuses an absolute command that sits inside an untrusted dir', () => {
    const repo = makeGitRepo();
    const planted = plantTool(repo);
    expect(resolveExecutable(planted, { platform: process.platform, env: {}, untrustedDirs: [repo] })).toBeNull();
  });
});

describe('runCommand trusted execution (Defect A)', () => {
  it('runs children from a trusted cwd outside the caller cwd with NoDefaultCurrentDirectoryInExePath=1', async () => {
    const repo = makeGitRepo();
    const prev = process.cwd();
    process.chdir(repo);
    try {
      const r = await runCommand('node', ['-e', 'process.stdout.write(process.cwd()+"\\n"+process.env.NoDefaultCurrentDirectoryInExePath)'], {
        untrustedDirs: [repo],
      });
      expect(r.code, r.stderr).toBe(0);
      const [cwd, flag] = r.stdout.split('\n');
      expect(flag).toBe('1');
      expect(inside(cwd!, repo)).toBe(false);
      expect(inside(cwd!, tmpdir())).toBe(true);
    } finally {
      process.chdir(prev);
    }
  });

  it('never runs a tool planted in the current directory or repo, even with the Windows cwd-search flag unset', async () => {
    const repo = makeGitRepo();
    plantTool(repo);
    const prevCwd = process.cwd();
    const prevFlag = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    process.chdir(repo);
    try {
      const r = await runCommand('vftool', [], { untrustedDirs: [repo] });
      expect(r.code).toBeNull();
      expect(r.stdout).not.toContain('planted');
      expect(r.stderr).toMatch(/not found/i);
    } finally {
      process.chdir(prevCwd);
      if (prevFlag !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = prevFlag;
    }
  });

  it('treats the process cwd as untrusted by default', async () => {
    const repo = makeGitRepo();
    const planted = plantTool(repo);
    const prev = process.cwd();
    process.chdir(repo);
    try {
      expect((await runCommand(planted, [])).code).toBeNull();
    } finally {
      process.chdir(prev);
    }
  });
});

describe('runCommand output limit (PR #5 slice 2)', () => {
  const say = (n: number, stream: string) => runCommand('node', ['-e', `process.${stream}.write('x'.repeat(${n}))`], { maxOutputBytes: 1000 });
  it.each(['stdout', 'stderr'] as const)('%s over the limit kills the process and is not an exit code', async (stream) => {
    expect((await say(1000, stream)).code).toBe(0);
    const r = await say(1_000_000, stream);
    expect(r.code).toBeNull();
    expect(r.timedOut).toBeUndefined();
    expect(r[stream].length).toBeLessThanOrEqual(1000);
  });

  it('an endless printer is stopped at once', async () => {
    const r = await runCommand('node', ['-e', "setInterval(() => process.stdout.write('x'.repeat(65536)), 0)"], { maxOutputBytes: 100_000, timeoutMs: 30_000 });
    expect(r.code).toBeNull();
    expect(r.timedOut).toBeUndefined();
  });
});
