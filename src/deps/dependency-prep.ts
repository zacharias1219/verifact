import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { canonicalize } from '../crypto/canonical-json.js';
import { VfError } from '../errors.js';
import type { RiskResult } from '../risk/risk-classifier.js';
import { PREP_IMAGES } from '../rooms/images.js';
import { assertSafeRoomPath } from '../rooms/transfer.js';
import type { RoomDriver, RoomHandle } from '../rooms/types.js';
import type { HostStorePaths } from '../store/host-store.js';
import { packTar, unpackTar } from '../util/tar.js';

export type Ecosystem = 'node' | 'python';

export interface DepPlan {
  ecosystem: Ecosystem;
  /** Root-level manifest and lockfile names copied into the prep room (nothing else is). */
  files: string[];
  key: string;
  image: string;
}

export interface CacheEntry {
  ecosystem: Ecosystem;
  key: string;
  /** `deps-cache/<key>.tar.gz`; its SHA-256 is in the `<archive>.sha256` sidecar. */
  archive: string;
  sha256: string;
}

/** Install commands: no lifecycle scripts, no sdist builds, no bin symlinks. */
const INSTALL: Record<Ecosystem, string[]> = {
  node: ['sh', '-c', 'cd /prep && npm ci --ignore-scripts --no-bin-links --no-audit --no-fund --no-update-notifier'],
  python: ['pip', 'install', '--no-cache-dir', '--disable-pip-version-check', '--root-user-action=ignore', '--only-binary=:all:', '--target', '/prep/python', '-r', '/prep/requirements.txt'],
};
const OUTPUT: Record<Ecosystem, string> = { node: '/prep/node_modules', python: '/prep/python' };
const BUNDLE_DIR: Record<Ecosystem, string> = { node: 'node_modules', python: 'python' };
const PYTHON_PATH = '/vf-python';
const KEY_RE = /^(node|python)-[0-9a-f]{64}$/;

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

/** `<ecosystem>-<sha256 of canonical {ecosystem, image, install command, manifest+lockfile digests}>`. */
export function cacheKeyFor(ecosystem: Ecosystem, image: string, files: { name: string; sha256: string }[]): string {
  const sorted = [...files].sort((a, b) => (a.name < b.name ? -1 : 1));
  return `${ecosystem}-${sha256(canonicalize({ v: 1, ecosystem, image, install: INSTALL[ecosystem], files: sorted }))}`;
}

/** Decide what to prepare from the starting snapshot. Anything it cannot prepare reproducibly is `unsupported` (fail closed). */
export function planDependencyPrep(snapshotDir: string): { plans: DepPlan[]; unsupported: string[] } {
  const has = (f: string) => existsSync(join(snapshotDir, f));
  const plans: DepPlan[] = [];
  const unsupported: string[] = [];
  const plan = (ecosystem: Ecosystem, files: string[]) => {
    const sorted = [...files].sort();
    const image = PREP_IMAGES[ecosystem];
    const digests = sorted.map((name) => ({ name, sha256: sha256(readFileSync(join(snapshotDir, name))) }));
    plans.push({ ecosystem, files: sorted, image, key: cacheKeyFor(ecosystem, image, digests) });
  };

  if (has('package.json')) {
    let pkg: Record<string, unknown> = {};
    try {
      pkg = JSON.parse(readFileSync(join(snapshotDir, 'package.json'), 'utf8')) as Record<string, unknown>;
    } catch {
      unsupported.push('package.json is not valid JSON');
    }
    const declares = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].some(
      (k) => typeof pkg[k] === 'object' && pkg[k] !== null && Object.keys(pkg[k] as object).length > 0,
    );
    const npmLock = ['package-lock.json', 'npm-shrinkwrap.json'].find(has);
    const otherLock = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'].find(has);
    if (declares) {
      if (npmLock) plan('node', ['package.json', npmLock]);
      else if (otherLock) unsupported.push(`package.json uses ${otherLock}; pnpm, yarn, and bun lockfiles are not supported for offline prep yet (commit a package-lock.json)`);
      else unsupported.push('package.json declares dependencies but has no lockfile (package-lock.json)');
    }
  }

  if (has('requirements.txt')) {
    const bad = invalidRequirementLines(readFileSync(join(snapshotDir, 'requirements.txt'), 'utf8'));
    if (bad.length > 0) {
      // Line numbers only: a refused line may hold a URL with credentials.
      unsupported.push(
        `requirements.txt line(s) ${bad.slice(0, 10).join(', ')} are not plain pinned "name==version" requirements (pip options, URLs, editable installs, markers, and line continuations are refused)`,
      );
    } else {
      plan('python', ['requirements.txt']);
    }
  } else {
    const pyLock = ['uv.lock', 'poetry.lock', 'Pipfile.lock', 'Pipfile'].find(has);
    if (pyLock) unsupported.push(`${pyLock} is not supported for offline prep yet (commit a pinned requirements.txt)`);
    else if (has('pyproject.toml')) {
      const toml = readFileSync(join(snapshotDir, 'pyproject.toml'), 'utf8');
      if (/^\s*dependencies\s*=\s*\[\s*[^\]\s]/m.test(toml) || /^\[tool\.poetry\.dependencies\]/m.test(toml)) {
        unsupported.push('pyproject.toml declares dependencies without a pinned requirements.txt');
      }
    }
  }
  return { plans, unsupported };
}

const PINNED_REQUIREMENT = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:\[[A-Za-z0-9._-]+(?:,[A-Za-z0-9._-]+)*\])?\s*==\s*[0-9][A-Za-z0-9.+!_-]*$/;

/**
 * pip applies options found inside requirements files after the command line (e.g. `--no-binary :all:`
 * would re-enable source builds), so only blank lines, comments, and `name[extras]==version` are allowed.
 * Returns 1-based numbers of refused lines.
 */
export function invalidRequirementLines(text: string): number[] {
  const bad: number[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/(^|\s)#.*$/, '').trim();
    if (line === '') return;
    if (line.startsWith('-') || line.includes('@') || line.includes('://') || line.endsWith('\\') || !PINNED_REQUIREMENT.test(line)) bad.push(i + 1);
  });
  return bad;
}

/** Read and verify a cache entry. Missing = null; half-present, malformed, or mismatched = tampered (throws). */
export function readCacheEntry(store: HostStorePaths, key: string): CacheEntry | null {
  if (!KEY_RE.test(key)) throw new VfError(`invalid dependency cache key ${key}`);
  const archive = join(store.dirs.depsCache, `${key}.tar.gz`);
  const sidecar = `${archive}.sha256`;
  const hasArchive = existsSync(archive);
  const hasSidecar = existsSync(sidecar);
  if (!hasArchive && !hasSidecar) return null;
  if (!hasArchive || !hasSidecar) throw new VfError(`dependency cache ${key} is tampered: archive or .sha256 sidecar missing`);
  if (!lstatSync(archive).isFile() || !lstatSync(sidecar).isFile()) throw new VfError(`dependency cache ${key} is tampered: not a regular file`);
  const expected = readFileSync(sidecar, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new VfError(`dependency cache ${key} is tampered: malformed .sha256 sidecar`);
  const actual = sha256(readFileSync(archive));
  if (actual !== expected) throw new VfError(`dependency cache ${key} is tampered: archive digest mismatch`);
  return { ecosystem: key.split('-')[0] as Ecosystem, key, archive, sha256: expected };
}

export interface PrepProxy {
  port: number;
  issueToken(role: 'prep'): string;
  revokeToken(token: string): void;
}

/**
 * Before the Builder starts: reuse verified cache entries, or build each missing bundle in an isolated
 * prep room (manifests and lockfiles only, registry egress through the proxy), then cache it.
 */
export async function prepareDependencies(o: {
  snapshotDir: string;
  store: HostStorePaths;
  driver: RoomDriver;
  proxy: PrepProxy;
  timeoutMs: number;
}): Promise<{ entries: CacheEntry[]; built: string[]; reused: string[] }> {
  const { plans, unsupported } = planDependencyPrep(o.snapshotDir);
  if (unsupported.length > 0) throw new VfError(`dependency prep cannot run: ${unsupported.join('; ')}`);
  const entries: CacheEntry[] = [];
  const built: string[] = [];
  const reused: string[] = [];
  for (const p of plans) {
    const cached = readCacheEntry(o.store, p.key);
    if (cached) {
      entries.push(cached);
      reused.push(p.key);
      continue;
    }
    entries.push(await buildBundle(o, p));
    built.push(p.key);
  }
  return { entries, built, reused };
}

async function buildBundle(o: { snapshotDir: string; store: HostStorePaths; driver: RoomDriver; proxy: PrepProxy; timeoutMs: number }, p: DepPlan): Promise<CacheEntry> {
  const stage = mkdtempSync(join(tmpdir(), 'vf-prep-'));
  try {
    const inDir = join(stage, 'in');
    mkdirSync(inDir);
    for (const f of p.files) copyFileSync(join(o.snapshotDir, f), join(inDir, f));
    const bundleRoot = join(stage, 'bundle');
    mkdirSync(bundleRoot);
    const token = o.proxy.issueToken('prep');
    let room: RoomHandle | undefined;
    try {
      room = await o.driver.create({ role: 'prep', image: p.image, egress: { proxyPort: o.proxy.port, token } });
      await o.driver.copyIn(room, inDir, '/prep');
      const r = await o.driver.run(room, INSTALL[p.ecosystem], { timeoutMs: o.timeoutMs });
      if (r.timedOut || r.exitCode !== 0) {
        const tail = r.stderr.trim().split('\n').slice(-1)[0] ?? '';
        throw new VfError(`dependency prep failed for ${p.ecosystem} (${r.timedOut ? 'timed out' : `exit ${r.exitCode}`}): ${tail.slice(0, 300)}`);
      }
      await o.driver.copyOut(room, OUTPUT[p.ecosystem], join(bundleRoot, BUNDLE_DIR[p.ecosystem]));
    } finally {
      o.proxy.revokeToken(token);
      if (room) await o.driver.destroy(room);
    }
    const gz = gzipSync(packTar(bundleRoot), { level: 9 });
    const digest = sha256(gz);
    const archive = join(o.store.dirs.depsCache, `${p.key}.tar.gz`);
    const tmp = `${archive}.tmp-${randomBytes(4).toString('hex')}`;
    writeFileSync(tmp, gz, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, archive);
    writeFileSync(`${archive}.sha256`, `${digest}\n`, { mode: 0o600 });
    return { ecosystem: p.ecosystem, key: p.key, archive, sha256: digest };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * Verify a cached bundle, then copy it into an (offline) room: Node deps to `<workspace>/node_modules`,
 * Python deps to `/vf-python` (add to `sys.path` / PYTHONPATH in the runner).
 */
export async function injectPreparedDependencies(o: {
  driver: RoomDriver;
  handle: RoomHandle;
  entry: CacheEntry;
  workspace: string;
}): Promise<{ nodeModules?: string; pythonPath?: string }> {
  assertSafeRoomPath(o.workspace);
  const gz = readFileSync(o.entry.archive);
  const sidecar = existsSync(`${o.entry.archive}.sha256`) ? readFileSync(`${o.entry.archive}.sha256`, 'utf8').trim() : '';
  const actual = sha256(gz);
  if (actual !== o.entry.sha256 || sidecar !== o.entry.sha256) throw new VfError(`dependency bundle ${o.entry.key} is tampered: archive digest mismatch`);
  const stage = mkdtempSync(join(tmpdir(), 'vf-inject-'));
  try {
    const out = join(stage, 'bundle');
    unpackTar(gunzipSync(gz), out);
    if (o.entry.ecosystem === 'node') {
      const dest = `${o.workspace.replace(/\/$/, '')}/node_modules`;
      await o.driver.copyIn(o.handle, join(out, BUNDLE_DIR.node), dest);
      return { nodeModules: dest };
    }
    await o.driver.copyIn(o.handle, join(out, BUNDLE_DIR.python), PYTHON_PATH);
    return { pythonPath: PYTHON_PATH };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export interface DependencyGate {
  status: 'clear' | 'pending_approval' | 'approved';
  /** SHA-256 of the canonical package diff; an approval must name this exact digest. */
  diffDigest: string | null;
  changes: RiskResult['dependencyChanges'];
}

/**
 * High-Risk Dependency Patch Gate: a patch touching manifests or lockfiles halts before Judge and re-prep
 * until a human approves this exact package diff.
 */
export function evaluateDependencyGate(risk: RiskResult, approvedDigest?: string): DependencyGate {
  if (risk.dependencyChanges.length === 0) return { status: 'clear', diffDigest: null, changes: [] };
  // Bound to the full raw diff of every dependency file (not the capped display lists). A null digest
  // (content that cannot be bound) can never be approved.
  const diffDigest = risk.dependencyDigest;
  const approved = diffDigest !== null && approvedDigest !== undefined && approvedDigest === diffDigest;
  return { status: approved ? 'approved' : 'pending_approval', diffDigest, changes: risk.dependencyChanges };
}
