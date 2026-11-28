import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cacheKeyFor,
  evaluateDependencyGate,
  injectPreparedDependencies,
  planDependencyPrep,
  prepareDependencies,
  readCacheEntry,
} from '../../src/deps/dependency-prep.js';
import { classifyPatch } from '../../src/risk/risk-classifier.js';
import type { RoomCreateOptions, RoomDriver, RoomHandle, RoomRunOptions } from '../../src/rooms/types.js';
import { initHostStore, resolveHostStore } from '../../src/store/host-store.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);

function snapshot(files: Record<string, string>) {
  const dir = makeTempDir('vf-snap-');
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  return dir;
}
function store() {
  const repo = makeGitRepo();
  const s = resolveHostStore(repo, { platform: process.platform, env: { VERIFACT_HOME: makeTempDir('vf-home-') }, homedir: makeTempDir() });
  initHostStore(s, repo, process.platform);
  return s;
}

const PKG = JSON.stringify({ name: 'demo', version: '1.0.0', dependencies: { 'is-number': '7.0.0' } });
const LOCK = JSON.stringify({ name: 'demo', lockfileVersion: 3, packages: { '': { dependencies: { 'is-number': '7.0.0' } } } });

/** Fake room driver: records calls; copyOut fabricates the bundle an install would produce. */
function fakeDriver(opts: { runExit?: number } = {}) {
  const calls: { op: string; args: unknown[] }[] = [];
  const copiedInFiles: string[][] = [];
  let n = 0;
  const driver: RoomDriver = {
    kind: 'container',
    async create(o: RoomCreateOptions) {
      calls.push({ op: 'create', args: [o] });
      return { id: `room-${++n}`, role: o.role, kind: 'container', destroyed: false } as RoomHandle;
    },
    async copyIn(h, host, dest) {
      calls.push({ op: 'copyIn', args: [h.id, host, dest] });
      copiedInFiles.push(existsSync(host) ? readdirSync(host).sort() : []);
    },
    async run(h, cmd: string[], o: RoomRunOptions) {
      calls.push({ op: 'run', args: [h.id, cmd, o] });
      return { exitCode: opts.runExit ?? 0, stdout: '', stderr: opts.runExit ? 'npm ERR! boom' : '', timedOut: false };
    },
    async copyOut(h, src, dest) {
      calls.push({ op: 'copyOut', args: [h.id, src, dest] });
      mkdirSync(join(dest, src.endsWith('node_modules') ? 'is-number' : 'six'), { recursive: true });
      writeFileSync(join(dest, src.endsWith('node_modules') ? 'is-number/index.js' : 'six/__init__.py'), 'ok');
    },
    async destroy(h) {
      calls.push({ op: 'destroy', args: [h.id] });
      h.destroyed = true;
    },
  };
  return { driver, calls, copiedInFiles, ops: () => calls.map((c) => c.op) };
}
function fakeProxy() {
  const issued: string[] = [];
  const revoked: string[] = [];
  return {
    port: 45001,
    issued,
    revoked,
    issueToken: (role: string) => {
      const t = `${role}`.padEnd(64, 'a').slice(0, 64).replace(/[^a-f0-9]/g, 'a');
      issued.push(t);
      return t;
    },
    revokeToken: (t: string) => void revoked.push(t),
  };
}

describe('planDependencyPrep', () => {
  it('plans Node (package.json + package-lock.json) and Python (requirements.txt)', () => {
    const p = planDependencyPrep(snapshot({ 'package.json': PKG, 'package-lock.json': LOCK, 'requirements.txt': 'six==1.16.0\n', 'src/a.js': '1' }));
    expect(p.unsupported).toEqual([]);
    expect(p.plans.map((x) => [x.ecosystem, x.files])).toEqual([
      ['node', ['package-lock.json', 'package.json']],
      ['python', ['requirements.txt']],
    ]);
    for (const x of p.plans) expect(x.key).toMatch(new RegExp(`^${x.ecosystem}-[0-9a-f]{64}$`));
  });

  it.each([
    ['package.json with dependencies but no lockfile', { 'package.json': PKG }, /lockfile/i],
    ['yarn.lock only', { 'package.json': PKG, 'yarn.lock': '# yarn' }, /yarn|pnpm|bun|not supported/i],
    ['pnpm-lock.yaml only', { 'package.json': PKG, 'pnpm-lock.yaml': 'lockfileVersion: 9' }, /pnpm|not supported/i],
    ['pyproject.toml dependencies without requirements.txt', { 'pyproject.toml': '[project]\nname="x"\ndependencies = ["six"]\n' }, /pyproject/i],
    ['uv.lock without requirements.txt', { 'pyproject.toml': '[project]\nname="x"\n', 'uv.lock': 'version = 1' }, /uv\.lock|poetry|not supported/i],
  ])('reports %s as unsupported (fail closed)', (_n, files, re) => {
    const p = planDependencyPrep(snapshot(files));
    expect(p.unsupported.join(' ')).toMatch(re);
  });

  it('needs nothing for a package.json without dependencies or a repo without manifests', () => {
    expect(planDependencyPrep(snapshot({ 'package.json': '{"name":"x","scripts":{"test":"node t.js"}}' }))).toEqual({ plans: [], unsupported: [] });
    expect(planDependencyPrep(snapshot({ 'src/a.py': 'print(1)' }))).toEqual({ plans: [], unsupported: [] });
  });

  it('keys depend only on manifests, lockfiles, image, and installer, never on source files', () => {
    const a = planDependencyPrep(snapshot({ 'package.json': PKG, 'package-lock.json': LOCK, 'src/a.js': '1' })).plans[0]!.key;
    const b = planDependencyPrep(snapshot({ 'package.json': PKG, 'package-lock.json': LOCK, 'src/a.js': '2' })).plans[0]!.key;
    const c = planDependencyPrep(snapshot({ 'package.json': PKG, 'package-lock.json': `${LOCK} ` })).plans[0]!.key;
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(cacheKeyFor('node', 'node:22-alpine', [{ name: 'package.json', sha256: 'a'.repeat(64) }])).toMatch(/^node-[0-9a-f]{64}$/);
  });
});

describe('prepareDependencies', () => {
  it('on a miss: builds in a prep room with only manifests, no install scripts, proxy egress; caches tar.gz + .sha256; destroys the room', async () => {
    const s = store();
    const f = fakeDriver();
    const proxy = fakeProxy();
    const snap = snapshot({ 'package.json': PKG, 'package-lock.json': LOCK, 'requirements.txt': 'six==1.16.0\n', 'src/secret-code.js': 'x' });
    const r = await prepareDependencies({ snapshotDir: snap, store: s, driver: f.driver, proxy, timeoutMs: 1000 });
    expect(r.built).toHaveLength(2);
    expect(r.reused).toEqual([]);
    const creates = f.calls.filter((c) => c.op === 'create').map((c) => c.args[0] as RoomCreateOptions);
    expect(creates.every((c) => c.role === 'prep' && c.egress?.proxyPort === 45001)).toBe(true);
    expect(f.copiedInFiles).toEqual([['package-lock.json', 'package.json'], ['requirements.txt']]);
    const runs = f.calls.filter((c) => c.op === 'run').map((c) => (c.args[1] as string[]).join(' '));
    expect(runs[0]).toMatch(/npm ci .*--ignore-scripts/);
    expect(runs[0]).toContain('--no-bin-links');
    expect(runs[1]).toContain('--only-binary=:all:');
    expect(f.ops().filter((o) => o === 'destroy')).toHaveLength(2);
    expect(proxy.revoked).toEqual(proxy.issued);
    for (const e of r.entries) {
      expect(existsSync(e.archive)).toBe(true);
      expect(readFileSync(`${e.archive}.sha256`, 'utf8').trim()).toBe(e.sha256);
      expect(e.archive.startsWith(s.dirs.depsCache)).toBe(true);
      expect(readCacheEntry(s, e.key)).toEqual(e);
    }
  });

  it('on a hit: reuses the verified cache entry without creating any room', async () => {
    const s = store();
    const snap = snapshot({ 'package.json': PKG, 'package-lock.json': LOCK });
    await prepareDependencies({ snapshotDir: snap, store: s, driver: fakeDriver().driver, proxy: fakeProxy(), timeoutMs: 1000 });
    const f = fakeDriver();
    const r = await prepareDependencies({ snapshotDir: snap, store: s, driver: f.driver, proxy: fakeProxy(), timeoutMs: 1000 });
    expect(r.reused).toHaveLength(1);
    expect(f.calls).toEqual([]);
  });

  it('fails closed on a tampered cached archive or a missing sidecar', async () => {
    const s = store();
    const snap = snapshot({ 'package.json': PKG, 'package-lock.json': LOCK });
    const first = await prepareDependencies({ snapshotDir: snap, store: s, driver: fakeDriver().driver, proxy: fakeProxy(), timeoutMs: 1000 });
    const e = first.entries[0]!;
    const buf = readFileSync(e.archive);
    buf[buf.length - 10] = buf[buf.length - 10]! ^ 1;
    writeFileSync(e.archive, buf);
    const f = fakeDriver();
    await expect(prepareDependencies({ snapshotDir: snap, store: s, driver: f.driver, proxy: fakeProxy(), timeoutMs: 1000 })).rejects.toThrow(/tamper|digest/i);
    expect(f.calls).toEqual([]);
    writeFileSync(`${e.archive}.sha256`, '');
    expect(() => readCacheEntry(s, e.key)).toThrow(/tamper|sidecar|digest/i);
  });

  it('fails closed, destroys the room, and caches nothing when the install fails', async () => {
    const s = store();
    const f = fakeDriver({ runExit: 1 });
    const proxy = fakeProxy();
    await expect(
      prepareDependencies({ snapshotDir: snapshot({ 'package.json': PKG, 'package-lock.json': LOCK }), store: s, driver: f.driver, proxy, timeoutMs: 1000 }),
    ).rejects.toThrow(/prep failed/i);
    expect(f.ops()).toContain('destroy');
    expect(proxy.revoked).toEqual(proxy.issued);
    expect(readdirSync(s.dirs.depsCache)).toEqual([]);
  });

  it('refuses to prep when the plan has unsupported manifests', async () => {
    const f = fakeDriver();
    await expect(
      prepareDependencies({ snapshotDir: snapshot({ 'package.json': PKG }), store: store(), driver: f.driver, proxy: fakeProxy(), timeoutMs: 1000 }),
    ).rejects.toThrow(/lockfile/i);
    expect(f.calls).toEqual([]);
  });
});

describe('injectPreparedDependencies', () => {
  it('verifies the archive and copies node_modules into the workspace and Python deps to /vf-python', async () => {
    const s = store();
    const snap = snapshot({ 'package.json': PKG, 'package-lock.json': LOCK, 'requirements.txt': 'six==1.16.0\n' });
    const { entries } = await prepareDependencies({ snapshotDir: snap, store: s, driver: fakeDriver().driver, proxy: fakeProxy(), timeoutMs: 1000 });
    const f = fakeDriver();
    const judge = await f.driver.create({ role: 'judge', image: 'node:22-alpine' });
    const out = [];
    for (const e of entries) out.push(await injectPreparedDependencies({ driver: f.driver, handle: judge, entry: e, workspace: '/workspace' }));
    expect(out).toEqual([{ nodeModules: '/workspace/node_modules' }, { pythonPath: '/vf-python' }]);
    const dests = f.calls.filter((c) => c.op === 'copyIn').map((c) => c.args[2]);
    expect(dests).toEqual(['/workspace/node_modules', '/vf-python']);
  });

  it('refuses a tampered archive before copying anything in', async () => {
    const s = store();
    const { entries } = await prepareDependencies({
      snapshotDir: snapshot({ 'package.json': PKG, 'package-lock.json': LOCK }),
      store: s,
      driver: fakeDriver().driver,
      proxy: fakeProxy(),
      timeoutMs: 1000,
    });
    const e = entries[0]!;
    writeFileSync(e.archive, Buffer.concat([readFileSync(e.archive), Buffer.from('x')]));
    const f = fakeDriver();
    const judge = await f.driver.create({ role: 'judge', image: 'node:22-alpine' });
    await expect(injectPreparedDependencies({ driver: f.driver, handle: judge, entry: e, workspace: '/workspace' })).rejects.toThrow(/tamper|digest/i);
    expect(f.calls.filter((c) => c.op === 'copyIn')).toEqual([]);
  });
});

describe('evaluateDependencyGate (High-Risk dependency approval)', () => {
  const depPatch = ['diff --git a/package.json b/package.json', 'index 1..2 100644', '--- a/package.json', '+++ b/package.json', '@@ -1 +1 @@', '-"a": "1"', '+"a": "2"'].join('\n');

  it('is clear when no manifest or lockfile changed', () => {
    expect(evaluateDependencyGate(classifyPatch('diff --git a/src/x.ts b/src/x.ts\nindex 1..2 100644\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-a\n+b'))).toMatchObject({ status: 'clear', diffDigest: null });
  });

  it('halts pending approval with the package diff and its digest', () => {
    const g = evaluateDependencyGate(classifyPatch(depPatch));
    expect(g.status).toBe('pending_approval');
    expect(g.diffDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(g.changes).toEqual([{ file: 'package.json', ecosystem: 'node', added: ['"a": "2"'], removed: ['"a": "1"'], truncated: false }]);
  });

  it('is approved only by the digest of this exact package diff', () => {
    const g = evaluateDependencyGate(classifyPatch(depPatch));
    expect(evaluateDependencyGate(classifyPatch(depPatch), g.diffDigest!).status).toBe('approved');
    expect(evaluateDependencyGate(classifyPatch(depPatch.replace('"a": "2"', '"a": "3"')), g.diffDigest!).status).toBe('pending_approval');
    expect(evaluateDependencyGate(classifyPatch(depPatch), 'a'.repeat(64)).status).toBe('pending_approval');
  });
});
