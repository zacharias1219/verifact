import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const created: string[] = [];

export function makeTempDir(prefix = 'vf-test-'): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  created.push(dir);
  return dir;
}

export function makeGitRepo(name = 'demo-repo'): string {
  const parent = makeTempDir('vf-repo-');
  const repo = join(parent, name);
  execFileSync('git', ['init', '--quiet', repo]);
  return repo;
}

export function gitStatusIgnored(repo: string): string {
  return execFileSync('git', ['status', '--porcelain', '--ignored'], { cwd: repo, encoding: 'utf8' });
}

export function cleanupTempDirs(): void {
  while (created.length > 0) {
    const dir = created.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
}

export function flipByte(buf: Buffer, index: number): Buffer {
  const copy = Buffer.from(buf);
  copy[index] = (copy[index]! ^ 0x01) & 0xff;
  return copy;
}
