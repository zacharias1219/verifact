import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { VfError } from '../errors.js';
import type { CommandRunner } from '../util/exec.js';
import { buildTar, safePath, unpackTar } from '../util/tar.js';
import type { TarInput } from '../util/tar.js';

export interface SnapshotFile {
  path: string;
  size: number;
  mode: number;
}

export interface Snapshot {
  /** Full commit object id the snapshot was taken from. */
  commit: string;
  /** Host directory holding exactly the committed files. */
  dir: string;
  files: SnapshotFile[];
  /** SHA-256 of the deterministic tar of the snapshot (sorted paths, mtime 0). */
  archiveSha256: string;
}

const REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/@{}^~-]{0,199}$/;
/** Never let repo config run anything: no fsmonitor, no hooks, no pager. */
const GIT_SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '--no-pager'];

/**
 * Export exactly the committed files of `ref` into the fresh directory `dest`.
 *
 * Reads raw blobs with `git ls-tree` + `git cat-file --batch` instead of `git archive`: archive applies
 * attribute-driven smudge filters from the repository's git config, which could run commands on the
 * host. `.git/`, untracked, and ignored files are never included. Symlinks and submodules fail closed.
 */
export async function exportCommit(o: { repo: string; ref: string; dest: string; runner: CommandRunner }): Promise<Snapshot> {
  if (!REF_RE.test(o.ref)) throw new VfError(`invalid git ref ${JSON.stringify(o.ref)}`);
  if (existsSync(o.dest)) throw new VfError(`snapshot destination ${o.dest} already exists`);
  const git = (args: string[], extra: { input?: string; binary?: boolean } = {}) =>
    o.runner('git', [...GIT_SAFE, '-C', o.repo, ...args], { timeoutMs: 300_000, ...extra });

  const rev = await git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${o.ref}^{commit}`]);
  const commit = rev.stdout.trim();
  if (rev.code !== 0 || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) throw new VfError(`cannot resolve ref ${JSON.stringify(o.ref)} to a commit`);

  const tree = await git(['ls-tree', '-r', '-z', '--full-tree', commit]);
  if (tree.code !== 0) throw new VfError(`git ls-tree failed for ${commit}: ${tree.stderr.trim()}`);
  const blobs: { path: string; oid: string; mode: number }[] = [];
  for (const rec of tree.stdout.split('\0').filter(Boolean)) {
    const m = /^(\d{6}) (\w+) ([0-9a-f]+)\t(.+)$/s.exec(rec);
    if (!m) throw new VfError('unparseable git ls-tree output');
    const [, mode, type, oid, path] = m as unknown as [string, string, string, string, string];
    if (mode === '120000') throw new VfError(`commit contains a symlink (${path}); symlinks are not supported in room snapshots`);
    if (mode === '160000' || type === 'commit') throw new VfError(`commit contains a submodule (${path}); submodules are not supported in room snapshots`);
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) throw new VfError(`commit contains an unsupported entry ${path} (mode ${mode})`);
    blobs.push({ path: safePath(path), oid, mode: mode === '100755' ? 0o755 : 0o644 });
  }

  const contents = new Map<string, Buffer>();
  if (blobs.length > 0) {
    const unique = [...new Set(blobs.map((b) => b.oid))];
    const cat = await git(['cat-file', '--batch'], { input: `${unique.join('\n')}\n`, binary: true });
    if (cat.code !== 0 || !cat.stdoutBytes) throw new VfError(`git cat-file failed: ${cat.stderr.trim()}`);
    parseCatFileBatch(cat.stdoutBytes, contents);
  }

  const items: TarInput[] = blobs
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((b) => {
      const data = contents.get(b.oid);
      if (!data) throw new VfError(`missing blob ${b.oid} for ${b.path}`);
      return { path: b.path, type: 'file' as const, mode: b.mode, data };
    });
  const tar = buildTar(items);
  try {
    unpackTar(tar, o.dest); // validates paths and collisions, then writes
  } catch (e) {
    rmSync(o.dest, { recursive: true, force: true });
    throw e;
  }
  return {
    commit,
    dir: o.dest,
    files: items.map((i) => ({ path: i.path, size: i.data!.length, mode: i.mode })),
    archiveSha256: createHash('sha256').update(tar).digest('hex'),
  };
}

/** `<oid> blob <size>\n<bytes>\n` per object. */
function parseCatFileBatch(buf: Buffer, into: Map<string, Buffer>): void {
  let off = 0;
  while (off < buf.length) {
    const nl = buf.indexOf(0x0a, off);
    if (nl === -1) throw new VfError('truncated git cat-file output');
    const header = buf.subarray(off, nl).toString('latin1');
    const m = /^([0-9a-f]+) blob (\d+)$/.exec(header);
    if (!m) throw new VfError(`unexpected git cat-file header: ${header.slice(0, 80)}`);
    const size = Number(m[2]);
    const start = nl + 1;
    if (start + size + 1 > buf.length) throw new VfError('truncated git cat-file output');
    into.set(m[1]!, Buffer.from(buf.subarray(start, start + size)));
    off = start + size + 1;
  }
}
