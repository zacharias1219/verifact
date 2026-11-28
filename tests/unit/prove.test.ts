import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { STEP0_PROOFS, runProve } from '../../src/commands/prove.js';
import type { ProofDefinition } from '../../src/commands/prove.js';
import { generateSigningKeyPair } from '../../src/crypto/signer.js';
import { verifyRecordBundle } from '../../src/records/record-bundle.js';
import { initHostStore, resolveHostStore } from '../../src/store/host-store.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);

const keys = generateSigningKeyPair();

function setupStore() {
  const repo = makeGitRepo();
  const store = resolveHostStore(repo, { platform: process.platform, env: { VERIFACT_HOME: makeTempDir('vf-home-') }, homedir: makeTempDir() });
  initHostStore(store, repo, process.platform);
  return store;
}

const fakeProofs = (outcome: Record<string, 'pass' | 'fail' | 'throw'>): ProofDefinition[] =>
  STEP0_PROOFS.map((p) => ({
    id: p.id,
    name: p.name,
    run: async () => {
      const o = outcome[p.id] ?? 'pass';
      if (o === 'throw') throw new Error(`${p.id} exploded`);
      return { ok: o === 'pass', detail: `${p.id} ${o}` };
    },
  }));

const env = { dispose: async () => undefined };

describe('Step 0 proof suite definition', () => {
  it('defines exactly the 7 AC-1 proofs in order', () => {
    expect(STEP0_PROOFS.map((p) => p.id)).toEqual(['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7']);
    expect(STEP0_PROOFS.map((p) => p.name)).toEqual([
      'builder-cannot-read-host-or-hidden-tests',
      'blocked-websites-fail-in-builder',
      'model-key-absent-while-proxy-call-works',
      'judge-has-zero-network',
      'ssh-forwarding-and-shared-skills-off',
      'prepared-deps-run-in-offline-judge',
      'full-room-cycle-non-interactive',
    ]);
  });
});

describe('runProve', () => {
  it('passes only when all 7 proofs pass, and writes a signed record that verifies', async () => {
    const store = setupStore();
    const lines: string[] = [];
    const r = await runProve({
      store,
      keys,
      proofs: fakeProofs({}),
      preflight: async () => ({ ok: true, detail: 'docker 29 linux', info: { dockerServer: '29.0.0' } }),
      makeEnv: async () => env,
      out: (l) => lines.push(l),
    });
    expect(r.exitCode).toBe(0);
    expect(r.verdict).toBe('pass');
    expect(r.proveId).toMatch(/^prove-\d{8}T\d{6}Z-[0-9a-f]{6}$/);
    expect(verifyRecordBundle({ recordsDir: store.dirs.records, taskId: r.proveId, publicKeyPem: keys.publicKeyPem })).toEqual({ ok: true, reasons: [] });
    const rec = JSON.parse(readFileSync(join(store.dirs.records, r.proveId, 'record.json'), 'utf8'));
    expect(rec.payload.kind).toBe('verifact.step0-prove/v1');
    expect(rec.payload.verdict).toBe('pass');
    expect(rec.payload.proofs).toHaveLength(7);
    expect(rec.payload.proofs.every((p: { status: string }) => p.status === 'pass')).toBe(true);
    expect(lines.join('\n')).toMatch(/Verdict: pass/);
  });

  it.each([
    ['a failed proof', { P4: 'fail' as const }, 'fail'],
    ['a proof that throws', { P6: 'throw' as const }, 'error'],
  ])('is could_not_check with exit 1 on %s', async (_n, outcome, status) => {
    const store = setupStore();
    const r = await runProve({ store, keys, proofs: fakeProofs(outcome), preflight: async () => ({ ok: true, detail: 'ok' }), makeEnv: async () => env, out: () => undefined });
    expect(r.exitCode).toBe(1);
    expect(r.verdict).toBe('could_not_check');
    const failed = r.results.find((x) => x.status !== 'pass')!;
    expect(failed.status).toBe(status);
    expect(r.results.filter((x) => x.status === 'pass')).toHaveLength(6);
    const rec = JSON.parse(readFileSync(join(store.dirs.records, r.proveId, 'record.json'), 'utf8'));
    expect(rec.payload.verdict).toBe('could_not_check');
  });

  it('never runs proofs and fails closed when Docker is unreachable, still writing a signed record', async () => {
    const store = setupStore();
    let ran = 0;
    let envMade = false;
    const proofs = fakeProofs({}).map((p) => ({ ...p, run: async () => (ran++, { ok: true, detail: 'x' }) }));
    const r = await runProve({
      store,
      keys,
      proofs,
      preflight: async () => ({ ok: false, detail: 'docker engine not reachable' }),
      makeEnv: async () => ((envMade = true), env),
      out: () => undefined,
    });
    expect(ran).toBe(0);
    expect(envMade).toBe(false);
    expect(r.exitCode).toBe(1);
    expect(r.verdict).toBe('could_not_check');
    expect(r.results.every((x) => x.status === 'error' && /docker engine not reachable/.test(x.detail))).toBe(true);
    expect(verifyRecordBundle({ recordsDir: store.dirs.records, taskId: r.proveId, publicKeyPem: keys.publicKeyPem }).ok).toBe(true);
  });

  it('always disposes the proof environment, even when a proof throws', async () => {
    const store = setupStore();
    let disposed = false;
    await runProve({
      store,
      keys,
      proofs: fakeProofs({ P1: 'throw' }),
      preflight: async () => ({ ok: true, detail: 'ok' }),
      makeEnv: async () => ({ dispose: async () => void (disposed = true) }),
      out: () => undefined,
    });
    expect(disposed).toBe(true);
  });

  it('is could_not_check when the environment cannot be prepared', async () => {
    const store = setupStore();
    const r = await runProve({
      store,
      keys,
      proofs: fakeProofs({}),
      preflight: async () => ({ ok: true, detail: 'ok' }),
      makeEnv: async () => {
        throw new Error('image pull failed');
      },
      out: () => undefined,
    });
    expect(r.exitCode).toBe(1);
    expect(r.results.every((x) => x.status === 'error' && /image pull failed/.test(x.detail))).toBe(true);
  });
});
