import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { injectPreparedDependencies, prepareDependencies } from '../../src/deps/dependency-prep.js';
import { DEFAULT_POLICY } from '../../src/policy/policy.js';
import { startCredentialProxy } from '../../src/proxy/credential-proxy.js';
import { HardenedContainerDriver } from '../../src/rooms/hardened-container-driver.js';
import { PREP_IMAGES } from '../../src/rooms/images.js';
import type { RoomDriver } from '../../src/rooms/types.js';
import { initHostStore, resolveHostStore } from '../../src/store/host-store.js';
import { runCommand } from '../../src/util/exec.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';
import { liveLabels } from '../live-rooms.js';

afterEach(cleanupTempDirs);

/**
 * Live: prepare Node and Python deps in a prep room through the proxy, cache them, then use them in
 * offline judges. Opt-in: `VF_LIVE_DOCKER=1 npx vitest run tests/integration/deps-live.test.ts`.
 */
describe.runIf(process.env.VF_LIVE_DOCKER === '1')('dependency prep (live Docker)', () => {
  it('prepares, caches, reuses, and runs Node and Python deps inside --network=none judges', async () => {
    const repo = makeGitRepo();
    const store = resolveHostStore(repo, { platform: process.platform, env: { VERIFACT_HOME: makeTempDir('vf-home-') }, homedir: makeTempDir() });
    initHostStore(store, repo, process.platform);
    const proxy = await startCredentialProxy({ allowlist: DEFAULT_POLICY.egressAllowlist, spendCapUsd: 1, priceUsdPerMTok: DEFAULT_POLICY.priceUsdPerMTok, credential: null });
    const label = `deps-live-${Date.now()}`;
    const driver = new HardenedContainerDriver({ runner: runCommand, labels: liveLabels(label) });
    try {
      // Fixture lockfile generated inside a prep room (no npm run on the host).
      const pkgDir = makeTempDir('vf-pkg-');
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0', dependencies: { 'is-number': '7.0.0' } }));
      const token = proxy.issueToken('prep');
      const lockRoom = await driver.create({ role: 'prep', image: PREP_IMAGES.node, egress: { proxyPort: proxy.port, token } });
      const lockOut = join(makeTempDir(), 'lock');
      try {
        await driver.copyIn(lockRoom, pkgDir, '/fixture');
        const r = await driver.run(lockRoom, ['sh', '-c', 'cd /fixture && npm install --package-lock-only --ignore-scripts --no-audit --no-fund'], { timeoutMs: 300_000 });
        expect(r.exitCode, r.stderr).toBe(0);
        await driver.copyOut(lockRoom, '/fixture', lockOut);
      } finally {
        proxy.revokeToken(token);
        await driver.destroy(lockRoom);
      }

      const snap = makeTempDir('vf-snap-');
      mkdirSync(join(snap, 'src'));
      for (const f of ['package.json', 'package-lock.json']) writeFileSync(join(snap, f), readFileSync(join(lockOut, f)));
      writeFileSync(join(snap, 'requirements.txt'), 'six==1.16.0\n');
      writeFileSync(join(snap, 'src', 'index.js'), "process.stdout.write(String(require('is-number')(7)));\n");

      let creates = 0;
      const counting: RoomDriver = { ...driver, kind: driver.kind, create: (o) => (creates++, driver.create(o)), copyIn: driver.copyIn.bind(driver), run: driver.run.bind(driver), copyOut: driver.copyOut.bind(driver), destroy: driver.destroy.bind(driver) };
      const first = await prepareDependencies({ snapshotDir: snap, store, driver: counting, proxy, timeoutMs: 300_000 });
      expect(first.built).toHaveLength(2);
      expect(creates).toBe(2);
      const second = await prepareDependencies({ snapshotDir: snap, store, driver: counting, proxy, timeoutMs: 300_000 });
      expect(second.reused).toHaveLength(2);
      expect(creates).toBe(2);

      const nodeEntry = second.entries.find((e) => e.ecosystem === 'node')!;
      const pyEntry = second.entries.find((e) => e.ecosystem === 'python')!;

      const judge = await driver.create({ role: 'judge', image: PREP_IMAGES.node });
      try {
        expect((await driver.inspect(judge)).networkMode).toBe('none');
        await driver.copyIn(judge, snap, '/workspace');
        await injectPreparedDependencies({ driver, handle: judge, entry: nodeEntry, workspace: '/workspace' });
        const r = await driver.run(judge, ['node', '/workspace/src/index.js'], { timeoutMs: 60_000 });
        expect(r.stdout.trim(), r.stderr).toBe('true');
      } finally {
        await driver.destroy(judge);
      }

      const pyJudge = await driver.create({ role: 'judge', image: PREP_IMAGES.python });
      try {
        const { pythonPath } = await injectPreparedDependencies({ driver, handle: pyJudge, entry: pyEntry, workspace: '/workspace' });
        const r = await driver.run(pyJudge, ['python', '-c', `import sys; sys.path.insert(0, '${pythonPath}'); import six; print(six.__version__)`], { timeoutMs: 60_000 });
        expect(r.stdout.trim(), r.stderr).toBe('1.16.0');
      } finally {
        await driver.destroy(pyJudge);
      }
    } finally {
      await proxy.close();
      const left = await runCommand('docker', ['ps', '-a', '-q', '--filter', `label=verifact.test=${label}`]);
      for (const id of left.stdout.split(/\s+/).filter(Boolean)) await runCommand('docker', ['rm', '-f', id]);
      expect(left.stdout.trim()).toBe('');
    }
  }, 900_000);
});
