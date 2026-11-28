import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { release } from 'node:os';
import { join } from 'node:path';
import type { CliContext } from '../cli/main.js';
import { loadSigningKey } from '../crypto/signer.js';
import type { SigningKeyPair } from '../crypto/signer.js';
import { VfError } from '../errors.js';
import { loadPolicy } from '../policy/policy.js';
import { verifyRecordBundle, writeSignedRecord } from '../records/record-bundle.js';
import { findGitRoot, resolveHostStore } from '../store/host-store.js';
import type { HostStorePaths } from '../store/host-store.js';
import type { CommandRunner } from '../util/exec.js';
import { STEP0_PROOFS, makeLiveProofEnv } from './step0-proofs.js';
import type { ProofDefinition } from './step0-proofs.js';

export { STEP0_PROOFS } from './step0-proofs.js';
export type { ProofDefinition, ProofOutcome } from './step0-proofs.js';

export type ProofStatus = 'pass' | 'fail' | 'error';
export type ProveVerdict = 'pass' | 'could_not_check';

export interface ProofResult {
  id: string;
  name: string;
  status: ProofStatus;
  detail: string;
  durationMs: number;
  evidence?: Record<string, unknown>;
}

export interface Preflight {
  ok: boolean;
  detail: string;
  info?: Record<string, unknown>;
}

export interface ProveOptions<E> {
  store: HostStorePaths;
  keys: SigningKeyPair;
  proofs: ProofDefinition<E>[];
  preflight: () => Promise<Preflight>;
  makeEnv: (proveId: string) => Promise<E & { dispose(): Promise<void> }>;
  out: (line: string) => void;
  now?: () => Date;
}

export interface ProveResult {
  exitCode: number;
  verdict: ProveVerdict;
  proveId: string;
  results: ProofResult[];
}

/** Runs every proof; the verdict is `pass` only if all of them pass. Always writes a signed record. */
export async function runProve<E>(o: ProveOptions<E>): Promise<ProveResult> {
  const startedAt = (o.now ?? (() => new Date()))();
  const proveId = `prove-${startedAt.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${randomBytes(3).toString('hex')}`;
  o.out(`VeriFact Step 0 proofs (${proveId})`);

  const results: ProofResult[] = [];
  const skipAll = (reason: string) => {
    for (const p of o.proofs) results.push({ id: p.id, name: p.name, status: 'error', detail: `not run: ${reason}`, durationMs: 0 });
  };

  const pre = await o.preflight().catch((e: unknown) => ({ ok: false, detail: (e as Error).message }) as Preflight);
  o.out(`${pre.ok ? 'PASS' : 'FAIL'}  preflight  ${pre.detail}`);
  if (!pre.ok) {
    skipAll(pre.detail);
  } else {
    let env: (E & { dispose(): Promise<void> }) | undefined;
    try {
      env = await o.makeEnv(proveId);
    } catch (e) {
      skipAll(`proof environment failed: ${(e as Error).message}`);
    }
    if (env) {
      try {
        for (const p of o.proofs) {
          const t0 = Date.now();
          try {
            const r = await p.run(env);
            results.push({ id: p.id, name: p.name, status: r.ok ? 'pass' : 'fail', detail: r.detail, durationMs: Date.now() - t0, ...(r.evidence ? { evidence: r.evidence } : {}) });
          } catch (e) {
            results.push({ id: p.id, name: p.name, status: 'error', detail: (e as Error).message, durationMs: Date.now() - t0 });
          }
        }
      } finally {
        await env.dispose().catch((e: unknown) => o.out(`WARN  cleanup  ${(e as Error).message}`));
      }
    }
  }

  for (const r of results) o.out(`${r.status.toUpperCase().padEnd(5)} ${r.id} ${r.name.padEnd(42)} ${r.detail}`);
  const allPass = results.length === o.proofs.length && results.length > 0 && results.every((r) => r.status === 'pass');
  const verdict: ProveVerdict = allPass ? 'pass' : 'could_not_check';

  const payload = {
    kind: 'verifact.step0-prove/v1',
    proveId,
    verdict,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    platform: { os: process.platform, release: release(), node: process.versions.node },
    preflight: { ok: pre.ok, detail: pre.detail, ...(pre.info ? { info: pre.info } : {}) },
    proofs: results.map((r) => ({ id: r.id, name: r.name, status: r.status, detail: r.detail, durationMs: r.durationMs })),
  };
  writeSignedRecord({
    recordsDir: o.store.dirs.records,
    taskId: proveId,
    payload: payload as unknown as Record<string, unknown>,
    artifacts: { 'proofs.json': `${JSON.stringify(results, null, 2)}\n` },
    ...o.keys,
  });
  const check = verifyRecordBundle({ recordsDir: o.store.dirs.records, taskId: proveId, publicKeyPem: o.keys.publicKeyPem });
  o.out(`Verdict: ${verdict} (${results.filter((r) => r.status === 'pass').length}/${o.proofs.length} proofs passed)`);
  o.out(`Record: ${proveId} (${join(o.store.dirs.records, proveId)})${check.ok ? ', signature verified' : ''}`);
  if (!check.ok) {
    o.out(`FAIL  record self-verification: ${check.reasons.join('; ')}`);
    return { exitCode: 1, verdict: 'could_not_check', proveId, results };
  }
  return { exitCode: verdict === 'pass' ? 0 : 1, verdict, proveId, results };
}

/** Docker must be reachable and run a Linux engine; otherwise nothing runs and the verdict is could_not_check. */
export async function dockerPreflight(runner: CommandRunner): Promise<Preflight> {
  const r = await runner('docker', ['version', '--format', '{{.Server.Version}}|{{.Server.Os}}'], { timeoutMs: 30_000 });
  const [version, os] = r.stdout.trim().split('|');
  if (r.code !== 0 || !version) return { ok: false, detail: `docker engine not reachable (${(r.stderr.trim().split('\n')[0] ?? '').slice(0, 160)})` };
  if (os !== 'linux') return { ok: false, detail: `docker engine ${version} runs ${os ?? 'unknown'} containers; Linux containers are required` };
  return { ok: true, detail: `docker engine ${version} (${os})`, info: { dockerServer: version, dockerOs: os } };
}

export async function proveCommand(ctx: CliContext): Promise<number> {
  const repo = await findGitRoot(ctx.cwd, ctx.runner);
  const store = resolveHostStore(repo, ctx);
  if (!existsSync(store.root)) throw new VfError(`no judge store for ${repo}; run \`vf init\` first`);
  const keys = await loadSigningKey(store, ctx);
  const policy = loadPolicy(store.policyFile);
  const r = await runProve({
    store,
    keys,
    proofs: STEP0_PROOFS,
    preflight: () => dockerPreflight(ctx.runner),
    makeEnv: (proveId) => makeLiveProofEnv({ proveId, runner: ctx.runner, store, policy }),
    out: ctx.out,
  });
  return r.exitCode;
}
