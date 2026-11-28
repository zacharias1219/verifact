import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { VfError } from '../errors.js';

const ROOM_PATH = /^\/[A-Za-z0-9._\-/]*$/;

/** Absolute POSIX path inside a room: no `..`, no `:`, no backslashes, spaces, or control characters. */
export function assertSafeRoomPath(p: string): void {
  if (!ROOM_PATH.test(p) || p.startsWith('//') || p.split('/').some((s) => s === '..')) {
    throw new VfError(`invalid room path "${p}" (must be an absolute POSIX path without "..")`);
  }
}

/** A host file or directory tree with no symlinks, junctions, or special files anywhere. */
export function assertSafeHostSource(p: string): void {
  let st;
  try {
    st = lstatSync(p);
  } catch {
    throw new VfError(`host source ${p} does not exist`);
  }
  walk(p, st, (bad) => {
    throw new VfError(`host source contains a symlink, junction, or special file: ${bad}`);
  });
}

/** Host destination for copyOut: must not exist yet; its parent must. */
export function assertFreshHostDest(p: string): void {
  if (existsSync(p) || isLink(p)) throw new VfError(`host destination ${p} already exists`);
  if (!existsSync(dirname(p))) throw new VfError(`host destination parent ${dirname(p)} does not exist`);
}

/** After copyOut: anything a room produced that is a link or special file deletes the whole copy and fails closed. */
export function assertSafeCopiedTree(p: string): void {
  let st;
  try {
    st = lstatSync(p);
  } catch {
    throw new VfError(`copy from room produced nothing at ${p}`);
  }
  walk(p, st, (bad) => {
    rmSync(p, { recursive: true, force: true });
    throw new VfError(`room output contains a symlink, junction, or special file (${bad}); discarded`);
  });
}

function walk(p: string, st: Stats, onBad: (path: string) => never): void {
  if (st.isSymbolicLink()) onBad(p);
  if (st.isFile()) return;
  if (!st.isDirectory()) onBad(p);
  for (const name of readdirSync(p)) {
    const child = join(p, name);
    walk(child, lstatSync(child), onBad);
  }
}

function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
