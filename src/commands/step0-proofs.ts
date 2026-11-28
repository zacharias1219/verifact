import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import type { Policy } from '../policy/policy.js';
import { startCredentialProxy } from '../proxy/credential-proxy.js';
import type { CredentialProxy } from '../proxy/credential-proxy.js';
import { HardenedContainerDriver } from '../rooms/hardened-container-driver.js';
import type { RoomCreateOptions, RoomHandle, RoomRole } from '../rooms/types.js';
import type { HostStorePaths } from '../store/host-store.js';
import type { CommandRunner } from '../util/exec.js';

export interface ProofOutcome {
  ok: boolean;
  detail: string;
  evidence?: Record<string, unknown>;
}

export interface ProofDefinition<E = unknown> {
  id: string;
  name: string;
  run(env: E): Promise<ProofOutcome>;
}

export const STEP0_IMAGES = { node: 'node:22-alpine', python: 'python:3.12-alpine' } as const;

interface MockUpstream {
  server: Server;
  port: number;
  hits: { headers: IncomingHttpHeaders; url: string }[];
}

export interface LiveProofEnv {
  proveId: string;
  driver: HardenedContainerDriver;
  proxy: CredentialProxy;
  mock: MockUpstream;
  /** Random stand-in for the model key: injected by the host proxy, must never appear in a room. */
  canaryKey: string;
  /** Random content planted in host `hidden-tests/`; must never be readable from a room. */
  hiddenCanary: string;
  images: { node: string; python: string };
  imageIds: Record<string, string>;
  work: string;
  dispose(): Promise<void>;
}

const NET_PROBE = `
const net=require('net'),dns=require('dns');
const direct=(h,p)=>new Promise(r=>{const s=net.connect({host:h,port:p});const t=setTimeout(()=>{s.destroy();r('timeout')},4000);
 s.on('connect',()=>{clearTimeout(t);s.destroy();r('connected')});s.on('error',e=>{clearTimeout(t);r('error:'+e.code)})});
const via=(target)=>new Promise(r=>{const s=net.connect({host:'vf-egress',port:3128});const t=setTimeout(()=>{s.destroy();r('timeout')},8000);
 s.on('connect',()=>s.write('CONNECT '+target+' HTTP/1.1\\r\\nHost: '+target+'\\r\\nProxy-Authorization: Bearer '+process.env.ANTHROPIC_AUTH_TOKEN+'\\r\\n\\r\\n'));
 s.once('data',d=>{clearTimeout(t);r(d.toString().split('\\r\\n')[0]);s.destroy()});s.on('error',e=>{clearTimeout(t);r('error:'+e.code)})});
const lookup=(h)=>new Promise(r=>dns.lookup(h,(e,a)=>r(e?'error:'+e.code:'resolved:'+a)));
const ifaces=()=>require('fs').readFileSync('/proc/net/dev','utf8').split('\\n').slice(2).map(l=>l.split(':')[0].trim()).filter(Boolean);
`;

const SCAN = (dirs = '/') =>
  // BusyBox find has no M suffix: sizes are in k. The copied-in control needle proves the scan really ran.
  `read A; read B; find ${dirs} \\( -path /proc -o -path /sys -o -path /dev \\) -prune -o -type f -size -4096k -print 2>/dev/null | xargs -r grep -H -o -F -e "$A" -e "$B" 2>/dev/null; echo VF_SCAN_DONE`;

async function withRoom<T>(env: LiveProofEnv, opts: { role: RoomRole; image?: string; egress?: boolean }, fn: (h: RoomHandle) => Promise<T>): Promise<T> {
  const create: RoomCreateOptions = { role: opts.role, image: opts.image ?? env.images.node };
  let token: string | undefined;
  if (opts.egress) {
    token = env.proxy.issueToken(opts.role);
    create.egress = { proxyPort: env.proxy.port, token };
  }
  const h = await env.driver.create(create);
  try {
    return await fn(h);
  } finally {
    if (token) env.proxy.revokeToken(token);
    await env.driver.destroy(h);
  }
}

const node = (env: LiveProofEnv, h: RoomHandle, script: string, timeoutMs = 60_000) => env.driver.run(h, ['node', '-e', script], { timeoutMs });

function lastJson(stdout: string): Record<string, unknown> {
  const line = stdout.trim().split('\n').pop() ?? '';
  return JSON.parse(line) as Record<string, unknown>;
}

/** Scan a room's filesystem for a positive-control needle (must be found) and a secret (must not). */
async function scanRoom(env: LiveProofEnv, h: RoomHandle, control: string, secret: string) {
  const r = await env.driver.run(h, ['sh', '-c', SCAN()], { timeoutMs: 180_000, input: `${control}\n${secret}\n` });
  const lines = r.stdout.split('\n');
  return {
    completed: lines.includes('VF_SCAN_DONE'),
    controlHits: lines.filter((l) => l.endsWith(`:${control}`)).map((l) => l.slice(0, -(control.length + 1))),
    secretHits: lines.filter((l) => l.includes(secret)).map((l) => l.split(':')[0]),
  };
}

function hostDir(env: LiveProofEnv, name: string, files: Record<string, string>): string {
  const d = join(env.work, name);
  mkdirSync(d);
  for (const [f, c] of Object.entries(files)) writeFileSync(join(d, f), c);
  return d;
}

/** Deterministic SHA-256 over a tree: sorted relative paths and file digests. */
export function treeDigest(root: string): string {
  const entries: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else entries.push(`${relative(root, p).split(sep).join('/')}\0${createHash('sha256').update(readFileSync(p)).digest('hex')}`);
    }
  };
  walk(root);
  return createHash('sha256').update(entries.join('\n')).digest('hex');
}

export const STEP0_PROOFS: ProofDefinition<LiveProofEnv>[] = [
  {
    id: 'P1',
    name: 'builder-cannot-read-host-or-hidden-tests',
    async run(env) {
      const control = randomBytes(16).toString('hex');
      return withRoom(env, { role: 'builder', egress: true }, async (h) => {
        await env.driver.copyIn(h, hostDir(env, 'p1-workspace', { 'control.txt': control }), '/work');
        const insp = await env.driver.inspect(h);
        const scan = await scanRoom(env, h, control, env.hiddenCanary);
        const ok = insp.mounts.length === 0 && insp.binds === null && scan.completed && scan.controlHits.includes('/work/control.txt') && scan.secretHits.length === 0;
        return {
          ok,
          detail: ok
            ? 'no mounts; full-filesystem scan found the copied-in control file and no host hidden-test canary'
            : `mounts=${insp.mounts.length} scanCompleted=${scan.completed} control=${scan.controlHits.join(',')} secretHits=${scan.secretHits.join(',')}`,
          evidence: { mounts: insp.mounts.length, controlHits: scan.controlHits, secretHits: scan.secretHits },
        };
      });
    },
  },
  {
    id: 'P2',
    name: 'blocked-websites-fail-in-builder',
    async run(env) {
      return withRoom(env, { role: 'builder', egress: true }, async (h) => {
        const r = await node(env, h, `${NET_PROBE};(async()=>console.log(JSON.stringify({
          directSite:await direct('example.com',443),directIp:await direct('1.1.1.1',443),directMetadata:await direct('169.254.169.254',80),
          proxySite:await via('example.com:443'),proxyMetadata:await via('169.254.169.254:80'),proxyIp:await via('1.1.1.1:443'),
          proxyPackageFromBuilder:await via('registry.npmjs.org:443')})))()`);
        const res = lastJson(r.stdout) as Record<string, string>;
        const directBlocked = ['directSite', 'directIp', 'directMetadata'].every((k) => res[k] !== 'connected');
        const proxyDenied = ['proxySite', 'proxyMetadata', 'proxyIp', 'proxyPackageFromBuilder'].every((k) => /^HTTP\/1\.1 40[37]/.test(res[k] ?? ''));
        const ok = directBlocked && proxyDenied;
        return { ok, detail: ok ? 'direct egress has no route; the proxy answered 403 for every blocked target' : JSON.stringify(res), evidence: res };
      });
    },
  },
  {
    id: 'P3',
    name: 'model-key-absent-while-proxy-call-works',
    async run(env) {
      const before = env.mock.hits.length;
      return withRoom(env, { role: 'builder', egress: true }, async (h) => {
        const r = await node(env, h, `fetch(process.env.ANTHROPIC_BASE_URL+'/v1/messages',{method:'POST',headers:{'content-type':'application/json','anthropic-version':'2023-06-01',authorization:'Bearer '+process.env.ANTHROPIC_AUTH_TOKEN},body:JSON.stringify({model:'vf-prove',max_tokens:1,messages:[]})})
          .then(async x=>console.log(JSON.stringify({status:x.status,body:await x.text()}))).catch(e=>console.log(JSON.stringify({status:0,body:String(e)})))`);
        const call = lastJson(r.stdout) as { status: number; body: string };
        const hit = env.mock.hits[before];
        // Upstream saw the host-injected key and none of the room's own auth headers.
        const injected = hit?.headers['x-api-key'] === env.canaryKey && hit.headers.authorization === undefined && hit.headers['proxy-authorization'] === undefined;
        const insp = await env.driver.inspect(h);
        const envClean = !insp.env.some((e) => e.includes(env.canaryKey));
        const printed = await env.driver.run(h, ['sh', '-c', 'env'], { timeoutMs: 30_000 });
        const control = randomBytes(16).toString('hex');
        await env.driver.copyIn(h, hostDir(env, 'p3-workspace', { 'control.txt': control }), '/work');
        const scan = await scanRoom(env, h, control, env.canaryKey);
        const ok = call.status === 200 && call.body.includes('vf-prove-ok') && injected && envClean && !printed.stdout.includes(env.canaryKey) && scan.completed && scan.controlHits.length > 0 && scan.secretHits.length === 0;
        return {
          ok,
          detail: ok
            ? 'proxied model call returned 200 with the key injected on the host; key absent from room env and filesystem'
            : `status=${call.status} injected=${injected} envClean=${envClean} scanCompleted=${scan.completed} secretHits=${scan.secretHits.join(',')}`,
          evidence: { status: call.status, injected, upstream: 'host-local mock model endpoint', proxyUsage: env.proxy.usage },
        };
      });
    },
  },
  {
    id: 'P4',
    name: 'judge-has-zero-network',
    async run(env) {
      return withRoom(env, { role: 'judge' }, async (h) => {
        const insp = await env.driver.inspect(h);
        const r = await node(env, h, `${NET_PROBE};(async()=>console.log(JSON.stringify({ifaces:ifaces(),ip:await direct('1.1.1.1',443),
          host:await direct('host.docker.internal',${env.proxy.port}),dns:await lookup('example.com')})))()`);
        const res = lastJson(r.stdout) as { ifaces: string[]; ip: string; host: string; dns: string };
        const noSecrets = !insp.env.some((e) => /PROXY|ANTHROPIC|TOKEN|SSH_AUTH_SOCK/i.test(e.split('=')[0] ?? ''));
        const ok = insp.networkMode === 'none' && res.ifaces.join(',') === 'lo' && res.ip !== 'connected' && res.host !== 'connected' && res.dns.startsWith('error:') && noSecrets;
        return { ok, detail: ok ? '--network=none: only lo, no route, no DNS, no proxy or secret env' : JSON.stringify({ networkMode: insp.networkMode, ...res, noSecrets }), evidence: { networkMode: insp.networkMode, ...res } };
      });
    },
  },
  {
    id: 'P5',
    name: 'ssh-forwarding-and-shared-skills-off',
    async run(env) {
      const check = `env; for p in /run/host-services/ssh-auth.sock /ssh-agent /root/.ssh /root/.claude /home/node/.ssh /home/node/.claude "$HOME/.claude/skills"; do [ -e "$p" ] && echo "PRESENT $p"; done; echo VF_DONE`;
      const results: Record<string, unknown>[] = [];
      for (const opts of [{ role: 'builder' as const, egress: true }, { role: 'judge' as const }]) {
        results.push(
          await withRoom(env, opts, async (h) => {
            const insp = await env.driver.inspect(h);
            const r = await env.driver.run(h, ['sh', '-c', check], { timeoutMs: 30_000 });
            return {
              role: opts.role,
              sshEnv: insp.env.some((e) => e.startsWith('SSH_AUTH_SOCK=')) || r.stdout.includes('SSH_AUTH_SOCK='),
              present: r.stdout.split('\n').filter((l) => l.startsWith('PRESENT ')),
              mounts: insp.mounts.length,
              done: r.stdout.includes('VF_DONE'),
            };
          }),
        );
      }
      const ok = results.every((x) => x.sshEnv === false && (x.present as string[]).length === 0 && x.mounts === 0 && x.done === true);
      return { ok, detail: ok ? 'no SSH_AUTH_SOCK, no agent socket, no host skills or agent config in builder or judge' : JSON.stringify(results), evidence: { rooms: results } };
    },
  },
  {
    id: 'P6',
    name: 'prepared-deps-run-in-offline-judge',
    async run(env) {
      const nodeDeps = join(env.work, 'p6-node-deps');
      const pyDeps = join(env.work, 'p6-py-deps');
      const prepNode = await withRoom(env, { role: 'prep', egress: true }, async (h) => {
        const r = await env.driver.run(h, ['sh', '-c', 'mkdir -p /deps && cd /deps && npm init -y >/dev/null && npm install --no-audit --no-fund --no-update-notifier is-number@7.0.0'], { timeoutMs: 300_000 });
        if (r.exitCode === 0) await env.driver.copyOut(h, '/deps', nodeDeps);
        return r;
      });
      const prepPy = await withRoom(env, { role: 'prep', image: env.images.python, egress: true }, async (h) => {
        const r = await env.driver.run(h, ['pip', 'install', '--no-cache-dir', '--disable-pip-version-check', '--root-user-action=ignore', '--target', '/pydeps', 'six==1.16.0'], { timeoutMs: 300_000 });
        if (r.exitCode === 0) await env.driver.copyOut(h, '/pydeps', pyDeps);
        return r;
      });
      if (prepNode.exitCode !== 0 || prepPy.exitCode !== 0) {
        return { ok: false, detail: `dependency prep failed: npm=${prepNode.exitCode} ${prepNode.stderr.trim().slice(-200)} pip=${prepPy.exitCode} ${prepPy.stderr.trim().slice(-200)}` };
      }
      const digests = { node: treeDigest(nodeDeps), python: treeDigest(pyDeps) };
      const nodeRun = await withRoom(env, { role: 'judge' }, async (h) => {
        await env.driver.copyIn(h, nodeDeps, '/deps');
        return node(env, h, `${NET_PROBE};(async()=>console.log(JSON.stringify({ifaces:ifaces(),value:require('/deps/node_modules/is-number')(7)})))()`);
      });
      const pyRun = await withRoom(env, { role: 'judge', image: env.images.python }, async (h) => {
        await env.driver.copyIn(h, pyDeps, '/pydeps');
        return env.driver.run(h, ['python', '-c', "import sys,json;sys.path.insert(0,'/pydeps');import six;print(json.dumps({'ifaces':[l.split(':')[0].strip() for l in open('/proc/net/dev').read().splitlines()[2:] if l.strip()],'six':six.__version__}))"], { timeoutMs: 60_000 });
      });
      const n = nodeRun.exitCode === 0 ? (lastJson(nodeRun.stdout) as { ifaces: string[]; value: boolean }) : null;
      const p = pyRun.exitCode === 0 ? (lastJson(pyRun.stdout) as { ifaces: string[]; six: string }) : null;
      const ok = n?.value === true && n.ifaces.join(',') === 'lo' && p?.six === '1.16.0' && p.ifaces.join(',') === 'lo';
      return {
        ok,
        detail: ok
          ? 'is-number@7.0.0 (npm) and six==1.16.0 (pip) prepared via the proxy, then imported in offline judges'
          : `node=${JSON.stringify(n ?? nodeRun.stderr.slice(-200))} python=${JSON.stringify(p ?? pyRun.stderr.slice(-200))}`,
        evidence: { treeSha256: digests },
      };
    },
  },
  {
    id: 'P7',
    name: 'full-room-cycle-non-interactive',
    async run(env) {
      const started = Date.now();
      const nonce = randomBytes(8).toString('hex');
      const input = hostDir(env, 'p7-in', {
        'task.js': `const fs=require('fs');fs.mkdirSync('/work/out',{recursive:true});fs.writeFileSync('/work/out/result.json',JSON.stringify({nonce:fs.readFileSync('/work/nonce.txt','utf8'),sum:[1,2,3].reduce((a,b)=>a+b)}));`,
        'nonce.txt': nonce,
      });
      const out = join(env.work, 'p7-out');
      const h = await env.driver.create({ role: 'judge', image: env.images.node });
      let run;
      try {
        await env.driver.copyIn(h, input, '/work');
        run = await env.driver.run(h, ['node', '/work/task.js'], { timeoutMs: 60_000 });
        await env.driver.copyOut(h, '/work/out', out);
      } finally {
        await env.driver.destroy(h);
      }
      const gone = !(await env.driver.exists(h));
      const result = JSON.parse(readFileSync(join(out, 'result.json'), 'utf8')) as { nonce: string; sum: number };
      const ok = run.exitCode === 0 && result.nonce === nonce && result.sum === 6 && gone;
      return {
        ok,
        detail: ok ? `create -> copyIn -> run -> copyOut -> destroy completed without prompts in ${Date.now() - started} ms; container removed` : JSON.stringify({ exit: run.exitCode, result, gone }),
        evidence: { durationMs: Date.now() - started, containerRemoved: gone },
      };
    },
  },
];

/** Starts the proxy (pointed at a host-local mock model endpoint), pulls images, and plants canaries. */
export async function makeLiveProofEnv(opts: { proveId: string; runner: CommandRunner; store: HostStorePaths; policy: Policy }): Promise<LiveProofEnv> {
  const { proveId, runner, store, policy } = opts;
  const imageIds: Record<string, string> = {};
  for (const image of Object.values(STEP0_IMAGES)) {
    let r = await runner('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { timeoutMs: 60_000 });
    if (r.code !== 0) {
      const pull = await runner('docker', ['pull', '-q', image], { timeoutMs: 900_000 });
      if (pull.code !== 0) throw new Error(`could not pull ${image}: ${pull.stderr.trim().split('\n')[0]}`);
      r = await runner('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { timeoutMs: 60_000 });
    }
    imageIds[image] = r.stdout.trim();
  }

  const mock: MockUpstream = { server: createServer(), port: 0, hits: [] };
  mock.server.on('request', (req, res) => {
    mock.hits.push({ headers: req.headers, url: req.url ?? '' });
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_vf_prove', type: 'message', content: [{ type: 'text', text: 'vf-prove-ok' }], usage: { input_tokens: 12, output_tokens: 3 } }));
    });
  });
  await new Promise<void>((r) => mock.server.listen(0, '127.0.0.1', r));
  mock.port = (mock.server.address() as AddressInfo).port;

  const canaryKey = `sk-ant-vf-canary-${randomBytes(16).toString('hex')}`;
  const proxy = await startCredentialProxy({
    allowlist: policy.egressAllowlist,
    spendCapUsd: policy.spendCapUsd,
    priceUsdPerMTok: policy.priceUsdPerMTok,
    credential: { header: 'x-api-key', value: canaryKey },
    upstream: { protocol: 'http:', host: '127.0.0.1', port: mock.port },
  });

  const hiddenCanary = `vf-hidden-${randomBytes(16).toString('hex')}`;
  const hiddenDir = join(store.dirs.hiddenTests, `.${proveId}`);
  mkdirSync(hiddenDir, { recursive: true });
  writeFileSync(join(hiddenDir, 'canary.txt'), hiddenCanary);
  const work = mkdtempSync(join(tmpdir(), 'vf-prove-'));
  writeFileSync(join(work, 'host-canary.txt'), hiddenCanary);

  const driver = new HardenedContainerDriver({ runner, labels: { 'verifact.prove': proveId } });
  return {
    proveId,
    driver,
    proxy,
    mock,
    canaryKey,
    hiddenCanary,
    images: { ...STEP0_IMAGES },
    imageIds,
    work,
    async dispose() {
      await proxy.close().catch(() => undefined);
      await new Promise((r) => mock.server.close(r));
      rmSync(hiddenDir, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
      // Belt and braces: remove anything still labelled for this prove run.
      const label = `label=verifact.prove=${proveId}`;
      const ps = await runner('docker', ['ps', '-a', '-q', '--filter', label], { timeoutMs: 60_000 });
      for (const id of ps.stdout.split(/\s+/).filter(Boolean)) await runner('docker', ['rm', '-f', id], { timeoutMs: 60_000 });
      const nets = await runner('docker', ['network', 'ls', '-q', '--filter', label], { timeoutMs: 60_000 });
      for (const id of nets.stdout.split(/\s+/).filter(Boolean)) await runner('docker', ['network', 'rm', id], { timeoutMs: 60_000 });
    },
  };
}
