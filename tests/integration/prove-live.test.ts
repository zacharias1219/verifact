import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { main } from '../../src/cli/main.js';
import type { CliContext } from '../../src/cli/main.js';
import { resolveHostStore } from '../../src/store/host-store.js';
import { runCommand } from '../../src/util/exec.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);

/**
 * Live Step 0 proofs against a real Docker Linux engine. Opt-in (pulls images, uses the npm and
 * PyPI registries through the proxy): `VF_LIVE_DOCKER=1 npm test -- prove-live`.
 */
describe.runIf(process.env.VF_LIVE_DOCKER === '1')('vf prove (live Docker)', () => {
  it('passes all 7 proofs and writes a signed record that vf verify accepts', async () => {
    const repo = makeGitRepo();
    const out: string[] = [];
    const ctx: CliContext = {
      cwd: repo,
      env: { ...process.env, VERIFACT_HOME: makeTempDir('vf-home-'), VERIFACT_KEY_MODE: 'acl' },
      platform: process.platform,
      homedir: homedir(),
      nodeVersion: process.versions.node,
      runner: runCommand,
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    };
    expect(await main(['init'], ctx)).toBe(0);
    const code = await main(['prove'], ctx);
    const text = out.join('\n');
    expect(code, text).toBe(0);
    const proveId = /Record: (prove-\S+)/.exec(text)![1]!;
    expect(await main(['verify', proveId], ctx)).toBe(0);
    const store = resolveHostStore(repo, ctx);
    const rec = JSON.parse(readFileSync(join(store.dirs.records, proveId, 'record.json'), 'utf8'));
    expect(rec.payload.proofs.map((p: { status: string }) => p.status)).toEqual(Array(7).fill('pass'));
    // No leftovers: every managed container and network was removed.
    const left = await runCommand('docker', ['ps', '-a', '-q', '--filter', `label=verifact.prove=${proveId}`]);
    expect(left.stdout.trim()).toBe('');
    const nets = await runCommand('docker', ['network', 'ls', '-q', '--filter', `label=verifact.prove=${proveId}`]);
    expect(nets.stdout.trim()).toBe('');
  }, 900_000);
});
