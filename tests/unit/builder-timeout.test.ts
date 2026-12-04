import { createServer, request } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runTask } from '../../src/controller/run-task.js';
import { startCredentialProxy } from '../../src/proxy/credential-proxy.js';
import type { CredentialProxy, CredentialProxyOptions } from '../../src/proxy/credential-proxy.js';
import { readTaskRecord } from '../../src/records/task-record.js';
import { fakes } from '../controller-fakes.js';
import type { Fakes } from '../controller-fakes.js';
import { cleanupTempDirs } from '../helpers.js';

/** PR #10 finding N2: a Builder time limit reached during a model call was reported as the spend cap. */
vi.setConfig({ testTimeout: 120_000 });

type Mode = 'hang' | 'answer' | 'no-usage' | 'expensive';
let upstream: Server;
let mode: Mode;
let reached: () => void;
let hit: Promise<void>;
let proxy: CredentialProxy | undefined;

beforeEach(async () => {
  mode = 'hang';
  hit = new Promise((r) => (reached = r));
  upstream = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      reached();
      if (mode === 'hang') return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(mode === 'no-usage' ? { id: 'm' } : { id: 'm', usage: { input_tokens: mode === 'expensive' ? 1_000_000 : 100, output_tokens: 0 } }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
});

afterEach(async () => {
  await proxy?.close();
  proxy = undefined;
  upstream.closeAllConnections();
  await new Promise((r) => upstream.close(r));
  cleanupTempDirs();
});

async function start(extra: Partial<CredentialProxyOptions> = {}): Promise<CredentialProxy> {
  proxy = await startCredentialProxy({
    allowlist: { model: ['api.anthropic.com'], packages: [] },
    spendCapUsd: 2.5,
    priceUsdPerMTok: { input: 15, output: 75 },
    credential: { header: 'x-api-key', value: 'host-only' },
    upstream: { protocol: 'http:', host: '127.0.0.1', port: (upstream.address() as AddressInfo).port },
    ...extra,
  });
  return proxy;
}

/** One model call with a room token; the returned request can be destroyed, as a removed room would end it. */
function modelCall(p: { port: number }, token: string) {
  const req = request({ host: '127.0.0.1', port: p.port, method: 'POST', path: '/v1/messages', headers: { authorization: `Bearer ${token}` } });
  const ended = new Promise<number>((resolve) => {
    req.on('response', (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', () => resolve(0));
    req.on('close', () => resolve(0));
  });
  req.end('{"model":"m","messages":[]}');
  return { req, ended };
}

describe('N2: the proxy tells an unmetered call apart from a reached spend cap', () => {
  it('a room that goes away mid-call: closed for good, with that cause, and no spend', async () => {
    const p = await start();
    const call = modelCall(p, p.issueToken('builder'));
    await hit;
    call.req.destroy();
    await vi.waitFor(() => expect(p.capExceeded).toBe(true));
    expect(p.unmetered).toMatch(/room went away/i);
    expect(p.spentUsd).toBe(0);
  });

  it('a model call past the upstream time limit: the cause says it timed out', async () => {
    const p = await start({ upstreamTimeoutMs: 100 });
    expect(await modelCall(p, p.issueToken('builder')).ended).toBe(502);
    expect(p.capExceeded).toBe(true);
    expect(p.unmetered).toMatch(/timed out/i);
  });

  it('an answer without usage numbers is unmetered too', async () => {
    mode = 'no-usage';
    const p = await start();
    await modelCall(p, p.issueToken('builder')).ended;
    await vi.waitFor(() => expect(p.capExceeded).toBe(true));
    expect(p.unmetered).toMatch(/no usage/i);
  });

  it('control: metered spend past the cap is the cap, not an unmetered call', async () => {
    mode = 'expensive';
    const p = await start();
    await modelCall(p, p.issueToken('builder')).ended;
    await vi.waitFor(() => expect(p.capExceeded).toBe(true));
    expect(p.unmetered).toBeNull();
    expect(p.spentUsd).toBeGreaterThan(2.5);
  });
});

/** Real controller and real proxy: the fake Builder room makes a model call and is then cut off by its time limit. */
async function runTimingOut(f: Fakes) {
  const run = f.deps.driver.run.bind(f.deps.driver);
  let live: CredentialProxy;
  f.deps.startProxy = async () => (live = await start());
  f.deps.driver.run = async (h, cmd, o) => {
    if (h.role !== 'builder' || cmd[0] !== 'claude') return run(h, cmd, o);
    const call = modelCall(live, live.issueToken('builder'));
    await hit;
    call.req.destroy();
    await vi.waitFor(() => expect(live.capExceeded).toBe(true));
    return { exitCode: null, stdout: '', stderr: '', timedOut: true };
  };
  const result = await runTask(f.deps, 'Make add() add');
  return { result, payload: readTaskRecord(f.deps.store, f.deps.taskId, f.deps.keys.publicKeyPem).payload, dir: result.recordDir };
}

describe('N2: vf run reports a Builder timeout as a timeout', () => {
  it('names the timeout and the unmetered call, claims no spend cap, and still makes no further model call', async () => {
    const f = fakes();
    const { result, payload } = await runTimingOut(f);
    expect(result.verdict).toBe('could_not_check');
    expect(payload.attempts.map((a) => a.outcome)).toEqual(['builder_timeout']);
    expect(payload.reason).toMatch(/attempt 1 timed out/i);
    expect(payload.reason).toMatch(/did not finish within 600 s/);
    expect(payload.reason).toMatch(/could not be metered/);
    expect(payload.reason).not.toMatch(/spend cap \$2\.5 reached/);
    expect(payload.cost).toMatchObject({ capReached: false, spentUsd: 0 });
    expect(payload.cost.unmetered).toMatch(/room went away/i);
  });

  it('the proof page says the spend may be higher and not that the cap was reached', async () => {
    const { dir } = await runTimingOut(fakes());
    const { readFileSync } = await import('node:fs');
    const proof = readFileSync(`${dir}/proof.md`, 'utf8');
    expect(proof).toMatch(/could not be metered/);
    expect(proof).not.toMatch(/cap reached/);
  });

  it('control: a spend cap really reached is still reported as the cap', async () => {
    const f = fakes({ builder: ['timeout'], spendPerAttempt: 3 });
    await runTask(f.deps, 'Make add() add');
    const { payload } = readTaskRecord(f.deps.store, f.deps.taskId, f.deps.keys.publicKeyPem);
    expect(payload.reason).toMatch(/spend cap \$2\.5 reached/);
    expect(payload.reason).toMatch(/attempt 1 timed out/i);
    expect(payload.cost.capReached).toBe(true);
  });
});
