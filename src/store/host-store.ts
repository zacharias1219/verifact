import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { VfError } from '../errors.js';
import { DEFAULT_POLICY, loadPolicy } from '../policy/policy.js';
import type { CommandRunner } from '../util/exec.js';

export interface HostContext {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  homedir: string;
}

export const STORE_SUBDIRS = ['checks', 'hidden-tests', 'pending-checks', 'records', 'deps-cache', 'keys'] as const;

export interface HostStorePaths {
  repoId: string;
  root: string;
  policyFile: string;
  dirs: {
    checks: string;
    hiddenTests: string;
    pendingChecks: string;
    records: string;
    depsCache: string;
    keys: string;
  };
}

/** Base directory that holds `projects/<repo-id>/`. Pure: does not touch the filesystem. */
export function resolveHostBase(ctx: HostContext): string {
  const p = ctx.platform === 'win32' ? win32 : posix;
  const override = ctx.env.VERIFACT_HOME?.trim();
  if (override) {
    if (!p.isAbsolute(override)) throw new VfError('VERIFACT_HOME must be an absolute path');
    return p.normalize(override);
  }
  if (ctx.platform === 'win32') {
    const lad = ctx.env.LOCALAPPDATA?.trim();
    if (!lad || !win32.isAbsolute(lad)) throw new VfError('LOCALAPPDATA is not set to an absolute path; cannot locate the judge store');
    return win32.join(lad, 'VeriFact');
  }
  if (ctx.platform === 'darwin') {
    return posix.join(ctx.homedir, 'Library', 'Application Support', 'VeriFact');
  }
  throw new VfError(`unsupported platform ${ctx.platform}: set VERIFACT_HOME to an absolute directory outside any git repository`);
}

/** `<slug>-<sha256(canonical-repo-path).slice(0,12)>`. */
export function computeRepoId(repoRoot: string, platform: NodeJS.Platform): string {
  const canonical = canonicalPath(realpathSync.native(repoRoot), platform);
  const slug =
    basename(canonical)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/, '') || 'repo';
  return `${slug}-${createHash('sha256').update(canonical).digest('hex').slice(0, 12)}`;
}

export async function findGitRoot(cwd: string, runner: CommandRunner): Promise<string> {
  const r = await runner('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeoutMs: 15_000 });
  const top = r.stdout.trim();
  if (r.code !== 0 || top === '') throw new VfError(`not inside a git repository: ${cwd}`);
  return realpathSync.native(top);
}

/** Resolves (without creating) the external judge store and fails closed if it could live inside the repo. */
export function resolveHostStore(repoRoot: string, ctx: HostContext): HostStorePaths {
  const base = resolveHostBase(ctx);
  const repoId = computeRepoId(repoRoot, ctx.platform);
  const root = join(base, 'projects', repoId);
  assertOutsideRepo(root, repoRoot, ctx.platform);
  if (ctx.env.VERIFACT_HOME?.trim()) {
    const tree = enclosingGitTree(base);
    if (tree) throw new VfError(`VERIFACT_HOME ${base} is inside a git repository tree (${tree}); choose a directory outside any repository`);
  }
  return {
    repoId,
    root,
    policyFile: join(root, 'policy.json'),
    dirs: {
      checks: join(root, 'checks'),
      hiddenTests: join(root, 'hidden-tests'),
      pendingChecks: join(root, 'pending-checks'),
      records: join(root, 'records'),
      depsCache: join(root, 'deps-cache'),
      keys: join(root, 'keys'),
    },
  };
}

/** Creates the store layout (owner-only on POSIX), re-checking real paths after creation. */
export function initHostStore(store: HostStorePaths, repoRoot: string, platform: NodeJS.Platform): void {
  assertOutsideRepo(store.root, repoRoot, platform);
  mkdirSync(store.root, { recursive: true, mode: 0o700 });
  assertOutsideRepo(store.root, repoRoot, platform);
  for (const name of STORE_SUBDIRS) {
    const dir = join(store.root, name);
    assertOutsideRepo(dir, repoRoot, platform);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    assertOutsideRepo(dir, repoRoot, platform);
    if (!lstatSync(realpathSync.native(dir)).isDirectory()) throw new VfError(`judge store entry ${dir} is not a directory`);
  }
  assertOutsideRepo(store.policyFile, repoRoot, platform);
  if (existsSync(store.policyFile)) {
    loadPolicy(store.policyFile);
  } else {
    writeFileSync(store.policyFile, `${JSON.stringify(DEFAULT_POLICY, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  }
}

/** Fails closed if `candidate` is lexically or (via symlinks/junctions) physically inside `repoRoot`. */
export function assertOutsideRepo(candidate: string, repoRoot: string, platform: NodeJS.Platform): void {
  const repoLexical = resolve(repoRoot);
  const repoReal = realpathSync.native(repoRoot);
  const lexical = resolve(candidate);
  const real = realpathLenient(candidate);
  for (const [c, r] of [
    [lexical, repoLexical],
    [lexical, repoReal],
    [real, repoReal],
    [real, repoLexical],
  ] as const) {
    if (isInside(c, r, platform)) {
      throw new VfError(`judge store path ${candidate} is inside the target repository ${repoRoot}; judge state must live outside the repo`);
    }
  }
}

function isInside(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const c = canonicalPath(child, platform);
  const p = canonicalPath(parent, platform);
  const rel = relative(p, c);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

/** Case-folds on the case-insensitive default filesystems of Windows and macOS (stricter = safer). */
function canonicalPath(p: string, platform: NodeJS.Platform): string {
  const n = resolve(p);
  return platform === 'win32' || platform === 'darwin' ? n.toLowerCase() : n;
}

/** realpath of the nearest existing ancestor, with the not-yet-existing tail appended. */
function realpathLenient(p: string): string {
  let cur = resolve(p);
  const tail: string[] = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return resolve(p);
    tail.unshift(basename(cur));
    cur = parent;
  }
  return join(realpathSync.native(cur), ...tail);
}

function enclosingGitTree(p: string): string | null {
  let cur = realpathLenient(p);
  for (;;) {
    if (existsSync(join(cur, '.git'))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}
