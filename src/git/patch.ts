import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { VfError } from '../errors.js';
import type { CommandRunner, ExecOptions } from '../util/exec.js';
import { safePath } from '../util/tar.js';
import { EXACT_BYTES } from './apply.js';
import type { Snapshot } from './snapshot.js';

export interface TreeFile {
  /** Relative POSIX path. */
  path: string;
  mode: 0o644 | 0o755;
  data: Buffer;
}

export function readSnapshotFiles(snapshot: Snapshot): TreeFile[] {
  return snapshot.files.map((f) => ({ path: f.path, mode: f.mode === 0o755 ? 0o755 : 0o644, data: readFileSync(join(snapshot.dir, ...f.path.split('/'))) }));
}

/** New files that tools leave behind. A tracked file is never left out. */
const TOOL_OUTPUT = /(^|\/)(node_modules|__pycache__|\.claude)\/|\.pyc$/i;
const GIT_DIR = /(^|\/)\.git(\/|$)/i;

/**
 * The Builder's patch, computed on the host from file contents alone: both trees are stored as raw blobs (no
 * attributes, filters, or line-ending conversion) and compared with plumbing that runs no external program.
 * New files that are tool output or ignored by the starting commit's `.gitignore` files are left out and listed.
 */
export async function extractPatch(o: { runner: CommandRunner; base: readonly TreeFile[]; head: readonly TreeFile[] }): Promise<{ patch: string; excluded: string[] }> {
  const scratch = mkdtempSync(join(tmpdir(), 'vf-diff-'));
  try {
    const gitDir = join(scratch, 'git');
    const run = async (args: string[], extra: ExecOptions = {}) => {
      const r = await o.runner('git', [...EXACT_BYTES, ...args], { timeoutMs: 120_000, ...extra });
      return r;
    };
    const git = async (args: string[], extra: ExecOptions = {}) => {
      const r = await run(args, extra);
      if (r.code !== 0) throw new VfError(`git failed while computing the patch: ${r.stderr.trim().split('\n')[0] ?? ''}`);
      return r;
    };
    await git(['init', '--quiet', '--bare', '--template=', gitDir]);

    const known = new Set(o.base.map((f) => f.path));
    const added = o.head.filter((f) => !known.has(f.path) && !GIT_DIR.test(f.path));
    const excluded = new Set(added.filter((f) => TOOL_OUTPUT.test(f.path)).map((f) => f.path));
    const candidates = added.filter((f) => !excluded.has(f.path)).map((f) => f.path);
    if (candidates.length > 0) {
      const rules = join(scratch, 'rules');
      await git(['init', '--quiet', '--template=', rules]);
      for (const f of o.base) {
        if (f.path.split('/').pop() !== '.gitignore') continue;
        const target = join(rules, ...safePath(f.path).split('/'));
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, f.data);
      }
      const r = await run(['-c', 'core.excludesFile=/dev/null', '-c', 'core.ignorecase=false', '-C', rules, 'check-ignore', '--no-index', '-z', '--stdin'], { input: `${candidates.join('\0')}\0` });
      if (r.code !== 0 && r.code !== 1) throw new VfError(`git check-ignore failed: ${r.stderr.trim().split('\n')[0] ?? ''}`);
      for (const p of r.stdout.split('\0').filter(Boolean)) excluded.add(p);
    }
    const head = o.head.filter((f) => !GIT_DIR.test(f.path) && !excluded.has(f.path));

    const blobs = join(scratch, 'blobs');
    mkdirSync(blobs);
    const all = [...o.base, ...head];
    all.forEach((f, i) => writeFileSync(join(blobs, String(i)), f.data));
    let ids: string[] = [];
    if (all.length > 0) {
      const r = await git([`--git-dir=${gitDir}`, '-C', blobs, 'hash-object', '-w', '--no-filters', '--stdin-paths'], { input: `${all.map((_f, i) => i).join('\n')}\n` });
      ids = r.stdout.trim().split(/\r?\n/);
      if (ids.length !== all.length) throw new VfError('git hash-object returned an unexpected number of objects');
    }
    const treeOf = async (files: readonly TreeFile[], offset: number): Promise<string> => {
      await git([`--git-dir=${gitDir}`, 'read-tree', '--empty']);
      if (files.length > 0) {
        const info = files.map((f, i) => `${f.mode === 0o755 ? '100755' : '100644'} ${ids[offset + i]}\t${safePath(f.path)}\0`).join('');
        await git([`--git-dir=${gitDir}`, 'update-index', '-z', '--index-info'], { input: info });
      }
      return (await git([`--git-dir=${gitDir}`, 'write-tree'])).stdout.trim();
    };
    const before = await treeOf(o.base, 0);
    const after = await treeOf(head, o.base.length);
    const diff = await git(
      ['-c', 'core.quotePath=false', `--git-dir=${gitDir}`, 'diff-tree', '-p', '-r', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', before, after],
      { binary: true },
    );
    const bytes = diff.stdoutBytes ?? Buffer.alloc(0);
    const patch = bytes.toString('utf8');
    if (!Buffer.from(patch, 'utf8').equals(bytes)) throw new VfError('the patch changes text that is not valid UTF-8; VeriFact cannot carry it without altering it');
    return { patch, excluded: [...excluded].sort() };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
