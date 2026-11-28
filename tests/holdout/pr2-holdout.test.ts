/**
 * Holdout adversarial tests for PR #2, written independently by Adversarial QA & Reviewer from
 * SPEC.md (AC-1, AC-7, security boundaries) and ARCHITECTURE.md section 3. Not authored by the builder.
 */
import { mkdirSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../../src/cli/main.js';
import type { CliContext } from '../../src/cli/main.js';
import { runProve } from '../../src/commands/prove.js';
import { loadSigningKey } from '../../src/crypto/signer.js';
import { VfError } from '../../src/errors.js';
import { isForbiddenAddress, startCredentialProxy } from '../../src/proxy/credential-proxy.js';
import type { CredentialProxy, CredentialProxyOptions } from '../../src/proxy/credential-proxy.js';
import { verifyRecordBundle } from '../../src/records/record-bundle.js';
import { HardenedContainerDriver, assertNoForbiddenDockerArgs } from '../../src/rooms/hardened-container-driver.js';
import { SbxDriver } from '../../src/rooms/sbx-driver.js';
import { assertFreshHostDest, assertSafeCopiedTree, assertSafeHostSource, assertSafeRoomPath } from '../../src/rooms/transfer.js';
import { validateRoomEnv } from '../../src/rooms/types.js';
import { resolveHostStore } from '../../src/store/host-store.js';
import type { CommandRunner, ExecResult } from '../../src/util/exec.js';
import { runCommand } from '../../src/util/exec.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);
const isWin = process.platform === 'win32';

function link(target: string, path: string, kind: 'dir' | 'file'): boolean {
  try {
    symlinkSync(target, path, isWin && kind === 'dir' ? 'junction' : kind);
    return true;
  } catch {
    return false; // file symlinks need Developer Mode on Windows
  }
}

// ---------------------------------------------------------------------------
// 1. File transfers
// ---------------------------------------------------------------------------
describe('holdout PR2: room transfer paths', () => {
  it.each([
    'work', './work', '../etc', '/work/../etc', '/..', '/work/..', 'C:\\x', 'C:/x', '/work\\x', '\\\\host\\share', '//host/x',
    '/wo rk', '/work\n', '/work\0', '/wo:rk', '', '~/x', '/work/$(id)', '/work/`id`', '/work;rm',
  ])('rejects room path %j', (p) => {
    expect(() => assertSafeRoomPath(p)).toThrow(VfError);
  });

  it.each(['/', '/work', '/work/out', '/a.b/c-d_e', '/deps/node_modules'])('accepts room path %j (control)', (p) => {
    expect(() => assertSafeRoomPath(p)).not.toThrow();
  });

  it('copyIn refuses a host tree with a nested junction/symlink to a secret directory', () => {
    const src = makeTempDir('vf-qa2-src-');
    const secret = makeTempDir('vf-qa2-secret-');
    writeFileSync(join(secret, 'key.txt'), 'top secret');
    mkdirSync(join(src, 'a', 'b'), { recursive: true });
    writeFileSync(join(src, 'a', 'ok.txt'), 'ok');
    expect(() => assertSafeHostSource(src)).not.toThrow();
    expect(link(secret, join(src, 'a', 'b', 'smuggle'), 'dir')).toBe(true);
    expect(() => assertSafeHostSource(src)).toThrow(/symlink, junction/);
  });

  it('copyIn refuses a host source that is itself a junction, and a missing source', () => {
    const real = makeTempDir('vf-qa2-real-');
    const parent = makeTempDir('vf-qa2-par-');
    expect(link(real, join(parent, 'j'), 'dir')).toBe(true);
    expect(() => assertSafeHostSource(join(parent, 'j'))).toThrow(VfError);
    expect(() => assertSafeHostSource(join(parent, 'missing'))).toThrow(VfError);
  });

  it('copyOut deletes the whole copied tree when it contains a link, and fails closed', () => {
    const outParent = makeTempDir('vf-qa2-out-');
    const out = join(outParent, 'out');
    mkdirSync(join(out, 'deep'), { recursive: true });
    writeFileSync(join(out, 'deep', 'result.json'), '{}');
    expect(link(makeTempDir('vf-qa2-tgt-'), join(out, 'deep', 'evil'), 'dir')).toBe(true);
    expect(() => assertSafeCopiedTree(out)).toThrow(/discarded/);
    expect(existsSync(out)).toBe(false);
  });

  it('copyOut refuses an existing destination, a dangling link destination, and a missing parent', () => {
    const d = makeTempDir('vf-qa2-dst-');
    writeFileSync(join(d, 'exists'), 'x');
    expect(() => assertFreshHostDest(join(d, 'exists'))).toThrow(VfError);
    if (link(join(d, 'nowhere'), join(d, 'dangling'), 'dir')) expect(() => assertFreshHostDest(join(d, 'dangling'))).toThrow(VfError);
    expect(() => assertFreshHostDest(join(d, 'no', 'parent'))).toThrow(VfError);
    expect(() => assertFreshHostDest(join(d, 'fresh'))).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 2. Hardened container driver (fake docker records every argument)
// ---------------------------------------------------------------------------
type Call = { cmd: string; args: string[] };
function fakeDocker(fail?: (args: string[]) => Partial<ExecResult> | undefined) {
  const calls: Call[] = [];
  const runner: CommandRunner = async (cmd, args) => {
    calls.push({ cmd, args });
    const f = fail?.(args);
    if (f) return { code: 1, stdout: '', stderr: 'boom', ...f };
    if (args[0] === 'inspect') return { code: 0, stdout: JSON.stringify([{ Mounts: [], HostConfig: { NetworkMode: 'none' }, Config: { Env: [] } }]), stderr: '' };
    return { code: 0, stdout: 'ok\n', stderr: '' };
  };
  return { calls, runner };
}
const TOKEN = 'a'.repeat(64);

describe('holdout PR2: hardened container driver', () => {
  it('judge rooms are --network=none with zero proxy/credential env and no egress', async () => {
    const { calls, runner } = fakeDocker();
    const d = new HardenedContainerDriver({ runner });
    await d.create({ role: 'judge', image: 'node:22-alpine' });
    const create = calls.find((c) => c.args[0] === 'create')!.args;
    expect(create).toContain('--network=none');
    expect(create.join(' ')).not.toMatch(/PROXY|ANTHROPIC|TOKEN|SSH_AUTH_SOCK/i);
    expect(calls.some((c) => c.args[0] === 'network')).toBe(false);
    await expect(d.create({ role: 'judge', image: 'node:22-alpine', egress: { proxyPort: 4000, token: TOKEN } })).rejects.toThrow(VfError);
  });

  it.each(['builder', 'examiner', 'prep', 'judge'] as const)('%s room: every docker call is free of mounts, host namespaces, privilege, published ports', async (role) => {
    const { calls, runner } = fakeDocker();
    const d = new HardenedContainerDriver({ runner });
    const h = await d.create({ role, image: 'node:22-alpine', ...(role === 'judge' ? {} : { egress: { proxyPort: 4000, token: TOKEN } }) });
    await d.run(h, ['true'], { timeoutMs: 1000 });
    await d.destroy(h);
    for (const c of calls) {
      const s = c.args.join(' ');
      expect(s, s).not.toMatch(/(^| )(-v|--volume|--mount|--volumes-from|--device|--privileged|--cap-add|-p|--publish|-P)( |=|$)/);
      expect(s, s).not.toMatch(/--(network|net|pid|ipc|uts|userns|cgroupns)[= ]host/);
      expect(s, s).not.toMatch(/SSH_AUTH_SOCK|ANTHROPIC_API_KEY/);
    }
    const create = calls.filter((c) => c.args[0] === 'create').find((c) => c.args.includes(`verifact.role=${role}`))!.args;
    for (const f of ['--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=256', '--memory=2g']) expect(create).toContain(f);
    if (role !== 'judge') {
      const net = calls.find((c) => c.args[0] === 'network' && c.args[1] === 'create')!.args;
      expect(net).toContain('--internal');
      expect(create).toContain(`--network=${h.network}`);
    }
  });

  it.each([
    ['network create', (a: string[]) => a[0] === 'network' && a[1] === 'create'],
    ['gate create', (a: string[]) => a[0] === 'create' && a.includes('verifact.role=egress-gate')],
    ['network connect', (a: string[]) => a[0] === 'network' && a[1] === 'connect'],
    ['gate start', (a: string[]) => a[0] === 'start' && /-gate$/.test(a[1] ?? '')],
    ['room create', (a: string[]) => a[0] === 'create' && a.includes('verifact.role=builder')],
    ['room start', (a: string[]) => a[0] === 'start' && /-room$/.test(a[1] ?? '')],
  ])('a failure at %s removes room, gate, and network', async (_l, at) => {
    const { calls, runner } = fakeDocker((a) => (at(a) ? {} : undefined));
    const d = new HardenedContainerDriver({ runner });
    await expect(d.create({ role: 'builder', image: 'node:22-alpine', egress: { proxyPort: 4000, token: TOKEN } })).rejects.toThrow(VfError);
    const rms = calls.filter((c) => (c.args[0] === 'rm' && c.args[1] === '-f') || (c.args[0] === 'network' && c.args[1] === 'rm')).map((c) => c.args.at(-1)!);
    expect(rms.some((n) => n.endsWith('-room'))).toBe(true);
    expect(rms.some((n) => n.endsWith('-gate'))).toBe(true);
    expect(rms.some((n) => n.endsWith('-net'))).toBe(true);
  });

  it('a timed-out run kills the whole room (container, gate, network) and reports timedOut', async () => {
    const { calls, runner } = fakeDocker((a) => (a[0] === 'exec' ? { code: null, timedOut: true } : undefined));
    const d = new HardenedContainerDriver({ runner });
    const h = await d.create({ role: 'builder', image: 'node:22-alpine', egress: { proxyPort: 4000, token: TOKEN } });
    const r = await d.run(h, ['sleep', '999'], { timeoutMs: 10 });
    expect(r.timedOut).toBe(true);
    expect(h.destroyed).toBe(true);
    const rmTargets = calls.filter((c) => c.args.includes('rm')).map((c) => c.args.at(-1));
    expect(rmTargets).toEqual(expect.arrayContaining([h.id, h.gate, h.network]));
    await expect(d.run(h, ['true'], { timeoutMs: 10 })).rejects.toThrow(/destroyed/);
  });

  it.each([
    ['--user', '--privileged'], ['--user', 'root;id'], ['--workdir', '../x'], ['--workdir', 'C:\\x'],
  ])('run refuses injected %s %j', async (kind, value) => {
    const { runner } = fakeDocker();
    const d = new HardenedContainerDriver({ runner });
    const h = await d.create({ role: 'judge', image: 'node:22-alpine' });
    const opts = kind === '--user' ? { timeoutMs: 10, user: value } : { timeoutMs: 10, workdir: value };
    await expect(d.run(h, ['true'], opts)).rejects.toThrow(VfError);
  });

  it.each(['--privileged', '-v', 'Node:22', 'node:22 --privileged', '../x', 'a b'])('create refuses image reference %j', async (image) => {
    const { runner } = fakeDocker();
    await expect(new HardenedContainerDriver({ runner }).create({ role: 'judge', image })).rejects.toThrow(VfError);
  });

  it.each(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'HTTPS_PROXY', 'http_proxy', 'SSH_AUTH_SOCK', 'PATH', 'LD_PRELOAD', 'NODE_OPTIONS', 'DOCKER_HOST'])(
    'caller env %s is refused at create and run',
    async (k) => {
      expect(() => validateRoomEnv({ [k]: 'x' })).toThrow(VfError);
      const { runner } = fakeDocker();
      const d = new HardenedContainerDriver({ runner });
      await expect(d.create({ role: 'judge', image: 'node:22-alpine', env: { [k]: 'x' } })).rejects.toThrow(VfError);
    },
  );

  it.each([
    ['-v', '/c:/x'], ['--volume=/c:/x'], ['--mount', 'type=bind,src=/,dst=/h'], ['--mount=type=bind,src=/,dst=/h'], ['--privileged'],
    ['--network=host'], ['--network', 'host'], ['--pid=host'], ['--ipc', 'host'], ['--cap-add=SYS_ADMIN'], ['-p', '80:80'],
    ['--publish=80:80'], ['-P'], ['--device=/dev/kmsg'], ['--security-opt=seccomp=unconfined'], ['--env', 'SSH_AUTH_SOCK=/x'],
  ])('defense-in-depth guard refuses %j', (...args) => {
    expect(() => assertNoForbiddenDockerArgs(['create', ...args, 'img'])).toThrow(VfError);
  });
});

// ---------------------------------------------------------------------------
// 3. Host credential proxy (real local servers)
// ---------------------------------------------------------------------------
type Upstream = { server: Server; port: number; hits: { url: string; headers: IncomingMessage['headers'] }[] };
async function upstream(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<Upstream> {
  const hits: Upstream['hits'] = [];
  const server = createServer((req, res) => {
    hits.push({ url: req.url ?? '', headers: req.headers });
    req.resume();
    req.on('end', () => handler(req, res));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: (server.address() as AddressInfo).port, hits };
}
const usageBody = (inTok: number, outTok = 0) => JSON.stringify({ type: 'message', content: [], usage: { input_tokens: inTok, output_tokens: outTok } });
const okJson = (body: string, delayMs = 0) => (_q: IncomingMessage, res: ServerResponse) =>
  setTimeout(() => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(body);
  }, delayMs);

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!().catch(() => undefined);
});

async function proxyWith(up: Upstream | null, over: Partial<CredentialProxyOptions> = {}): Promise<CredentialProxy> {
  const p = await startCredentialProxy({
    allowlist: { model: ['api.anthropic.com'], packages: ['registry.npmjs.org'] },
    spendCapUsd: 2.5,
    priceUsdPerMTok: { input: 1, output: 1 },
    credential: { header: 'x-api-key', value: 'sk-ant-real-host-only' },
    ...(up ? { upstream: { protocol: 'http:' as const, host: '127.0.0.1', port: up.port } } : {}),
    ...over,
  });
  closers.push(() => p.close());
  if (up) closers.push(() => new Promise((r) => up.server.close(r)));
  return p;
}

function call(p: CredentialProxy, opts: { path?: string; method?: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string }> {
  return new Promise((resolve) => {
    const req = request({ host: p.host, port: p.port, method: opts.method ?? 'POST', path: opts.path ?? '/v1/messages', headers: opts.headers ?? {} }, (res) => {
      let b = '';
      res.setEncoding('utf8').on('data', (d: string) => (b += d));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
      res.on('error', () => resolve({ status: res.statusCode ?? 0, body: b }));
    });
    req.on('error', (e) => resolve({ status: 0, body: String(e) }));
    req.end(opts.body ?? '{}');
  });
}

function connectVia(p: CredentialProxy, target: string, token?: string): Promise<string> {
  return new Promise((resolve) => {
    const req = request({ host: p.host, port: p.port, method: 'CONNECT', path: target, headers: token ? { 'proxy-authorization': `Bearer ${token}` } : {} });
    req.on('connect', (res, sock) => {
      sock.destroy();
      resolve(`${res.statusCode}`);
    });
    req.on('response', (res) => resolve(`${res.statusCode}`));
    req.on('error', (e) => resolve(`error:${(e as NodeJS.ErrnoException).code}`));
    req.end();
  });
}
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('holdout PR2: credential proxy auth and roles', () => {
  it('rejects missing, forged, malformed, revoked, and judge tokens; never forwards them', async () => {
    const up = await upstream(okJson(usageBody(10)));
    const p = await proxyWith(up);
    const t = p.issueToken('builder');
    expect((await call(p, {})).status).toBe(407);
    expect((await call(p, { headers: bearer('f'.repeat(64)) })).status).toBe(407);
    expect((await call(p, { headers: bearer(t.toUpperCase()) })).status).toBe(407);
    expect((await call(p, { headers: bearer(`${t}0`) })).status).toBe(407);
    expect((await call(p, { headers: { 'x-api-key': t.slice(0, 63) } })).status).toBe(407);
    expect((await call(p, { headers: bearer(t) })).status).toBe(200); // control
    p.revokeToken(t);
    expect((await call(p, { headers: bearer(t) })).status).toBe(407);
    expect(() => p.issueToken('judge')).toThrow(VfError);
    expect(up.hits).toHaveLength(1);
  });

  it('upstream sees only the host key: room token, room x-api-key, and Host header are replaced', async () => {
    const up = await upstream(okJson(usageBody(10)));
    const p = await proxyWith(up);
    const t = p.issueToken('examiner');
    const r = await call(p, { headers: { 'x-api-key': t, host: 'evil.example', 'proxy-authorization': `Bearer ${t}`, authorization: 'Bearer sk-ant-room-guess' } });
    expect(r.status).toBe(200);
    const h = up.hits[0]!.headers;
    expect(h['x-api-key']).toBe('sk-ant-real-host-only');
    expect(h.authorization).toBeUndefined();
    expect(h['proxy-authorization']).toBeUndefined();
    expect(h.host).toBe(`127.0.0.1:${up.port}`);
    expect(JSON.stringify(h)).not.toContain(t);
  });

  it('prep may not call the model; builder/examiner may not open tunnels', async () => {
    const up = await upstream(okJson(usageBody(10)));
    const p = await proxyWith(up);
    expect((await call(p, { headers: bearer(p.issueToken('prep')) })).status).toBe(403);
    expect(await connectVia(p, 'registry.npmjs.org:443', p.issueToken('builder'))).toBe('403');
    expect(await connectVia(p, 'registry.npmjs.org:443', p.issueToken('examiner'))).toBe('403');
    expect(await connectVia(p, 'registry.npmjs.org:443')).toBe('407');
    expect(up.hits).toHaveLength(0);
  });

  it.each([
    'http://evil.example/v1/messages', 'http://user:pass@api.anthropic.com/v1/messages', 'https://api.anthropic.com@evil.example/v1/messages', '*',
  ])('rejects absolute-form / userinfo request target %j', async (target) => {
    const up = await upstream(okJson(usageBody(10)));
    const p = await proxyWith(up);
    expect((await call(p, { path: target, headers: bearer(p.issueToken('builder')) })).status).toBe(403);
    expect(up.hits).toHaveLength(0);
  });
});

describe('holdout PR2: CONNECT destination guard (prep)', () => {
  const lookups: Record<string, string[]> = {
    'registry.npmjs.org': ['104.16.0.35'],
    'rebind.npmjs.org': ['104.16.0.35', '127.0.0.1'],
  };
  async function prepProxy(over: Partial<CredentialProxyOptions> = {}) {
    const p = await proxyWith(null, { allowlist: { model: ['api.anthropic.com'], packages: ['registry.npmjs.org', 'rebind.npmjs.org', 'meta.npmjs.org'] }, lookup: async (h) => lookups[h] ?? ['169.254.169.254'], ...over });
    return { p, t: p.issueToken('prep') };
  }

  it.each([
    '127.0.0.1:443', 'localhost:443', '[::1]:443', '169.254.169.254:80', '169.254.169.254:443', '10.0.0.1:443', '2130706433:443',
    '0x7f000001:443', 'registry.npmjs.org:80', 'registry.npmjs.org:22', 'registry.npmjs.org.:443', 'REGISTRY.npmjs.org.evil.com:443',
    'evil.com:443', 'registry.npmjs.org@evil.com:443', 'registry.npmjs.org:443/x', 'rebind.npmjs.org:443', 'meta.npmjs.org:443',
  ])('denies CONNECT %s', async (target) => {
    const { p, t } = await prepProxy();
    expect(await connectVia(p, target, t)).toMatch(/^(403|400|error:)/);
  });

  it('positive control: an allowlisted host resolving to a permitted address tunnels', async () => {
    const echo = createServer();
    const tcp = await import('node:net');
    const srv = tcp.createServer((s) => s.end());
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    closers.push(() => new Promise((r) => srv.close(r)));
    echo.close();
    const port = (srv.address() as AddressInfo).port;
    const { p, t } = await prepProxy({ lookup: async () => ['127.0.0.1'], addressGuard: () => false, tunnelPorts: [port] });
    expect(await connectVia(p, `registry.npmjs.org:${port}`, t)).toBe('200');
  });

  it.each([
    '127.0.0.1', '127.255.255.254', '0.0.0.0', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '0:0:0:0:0:ffff:7f00:1', '0:0:0:0:0:0:0:1', 'fe80::1', 'fc00::1',
    'fd00:ec2::254', '64:ff9b::7f00:1', 'not-an-ip', '',
  ])('isForbiddenAddress(%j) is true', (ip) => {
    expect(isForbiddenAddress(ip)).toBe(true);
  });

  it.each(['104.16.0.35', '8.8.8.8', '2606:4700::6810:22'])('isForbiddenAddress(%j) is false (control)', (ip) => {
    expect(isForbiddenAddress(ip)).toBe(false);
  });
});

describe('holdout PR2: model endpoint scope', () => {
  it.each([
    ['GET', '/v1/files'], ['POST', '/v1/files'], ['POST', '/v1/messages/batches'], ['GET', '/v1/messages/batches'],
    ['DELETE', '/v1/files/file_123'], ['POST', '/v1/messages/../files'], ['POST', '/v1/messages/%2e%2e/files'], ['GET', '/v1/organizations/me'],
  ])('does not forward %s %s with the host key (only model message calls are relayed)', async (method, path) => {
    const up = await upstream(okJson(usageBody(1)));
    const p = await proxyWith(up);
    const withBody = method === 'POST';
    const r = await call(p, { method, path, headers: bearer(p.issueToken('builder')), ...(withBody ? {} : { body: '' }) });
    expect(up.hits.map((h) => `${h.url} key=${h.headers['x-api-key'] ? 'host' : 'none'}`), `status ${r.status}`).toEqual([]);
    expect(r.status).toBe(403);
  });

  it.each([['POST', '/v1/messages'], ['POST', '/v1/messages?beta=true'], ['POST', '/v1/messages/count_tokens']])('forwards %s %s (control)', async (method, path) => {
    const up = await upstream(okJson(usageBody(1)));
    const p = await proxyWith(up);
    expect((await call(p, { method, path, headers: bearer(p.issueToken('builder')) })).status).toBe(200);
  });
});

describe('holdout PR2: spend cap and metering fail closed', () => {
  it('sequential calls: denies with 402 once spend passes the cap (one in-flight overshoot at most)', async () => {
    const up = await upstream(okJson(usageBody(1_000_000))); // $1 per call at $1/MTok
    const p = await proxyWith(up);
    const t = p.issueToken('builder');
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await call(p, { headers: bearer(t) })).status);
    expect(statuses).toEqual([200, 200, 200, 402, 402]);
    expect(up.hits).toHaveLength(3);
  });

  it('parallel calls cannot multiply spend past the cap', async () => {
    const up = await upstream(okJson(usageBody(1_000_000), 300)); // $1 per call, slow upstream
    const p = await proxyWith(up);
    const t = p.issueToken('builder');
    await Promise.all(Array.from({ length: 10 }, () => call(p, { headers: bearer(t) })));
    // A hard $2.50 cap may overshoot by at most the one call that crossed it.
    expect(up.hits.length, `forwarded ${up.hits.length} calls, spent $${p.spentUsd}`).toBeLessThanOrEqual(3);
    expect(p.spentUsd).toBeLessThanOrEqual(3);
  });

  it.each([
    ['200 with a non-JSON body', (_q: IncomingMessage, res: ServerResponse) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('hello'); }],
    ['200 JSON without usage', (_q: IncomingMessage, res: ServerResponse) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"type":"message"}'); }],
    ['200 SSE without usage', (_q: IncomingMessage, res: ServerResponse) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end('event: ping\ndata: {"type":"ping"}\n\n'); }],
    ['200 JSON with negative usage', (_q: IncomingMessage, res: ServerResponse) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"usage":{"input_tokens":-5,"output_tokens":-1}}'); }],
    ['200 then the upstream connection drops mid-body', (_q: IncomingMessage, res: ServerResponse) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"type":"message","usage":'); setTimeout(() => res.socket?.destroy(), 50); }],
    ['200 SSE then the upstream drops before the usage event', (_q: IncomingMessage, res: ServerResponse) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('event: content_block_delta\ndata: {"type":"content_block_delta"}\n\n'); setTimeout(() => res.socket?.destroy(), 50); }],
  ])('an unmeterable successful reply (%s) blocks every later call', async (_l, handler) => {
    const up = await upstream(handler);
    const p = await proxyWith(up);
    const t = p.issueToken('builder');
    const first = Promise.race([call(p, { headers: bearer(t) }), wait(3000).then(() => ({ status: -1, body: 'room request still hanging after 3 s' }))]);
    await wait(500);
    expect(p.capExceeded, 'cap must trip when a successful reply could not be metered').toBe(true);
    expect((await call(p, { headers: bearer(t) })).status).toBe(402);
    expect((await first).status, 'the room request must finish, not hang').not.toBe(-1);
  });

  it('error replies (4xx/5xx) are not billed and do not trip the cap (control)', async () => {
    const up = await upstream((_q, res) => { res.writeHead(529, { 'content-type': 'application/json' }); res.end('{"type":"error"}'); });
    const p = await proxyWith(up);
    const t = p.issueToken('builder');
    await call(p, { headers: bearer(t) });
    expect(p.capExceeded).toBe(false);
    expect(p.spentUsd).toBe(0);
  });

  it('SSE usage is metered from message_start + message_delta (cumulative, max wins)', async () => {
    const up = await upstream((_q, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end([
        'event: message_start', 'data: {"type":"message_start","message":{"usage":{"input_tokens":1000000,"output_tokens":1}}}', '',
        'event: message_delta', 'data: {"type":"message_delta","usage":{"output_tokens":500000}}', '',
      ].join('\n'));
    });
    const p = await proxyWith(up);
    await call(p, { headers: bearer(p.issueToken('builder')) });
    await wait(100);
    expect(p.spentUsd).toBeCloseTo(1.5, 6);
    expect(p.capExceeded).toBe(false);
  });
});

describe('holdout PR2 re-audit: strike 1 fixes under new attacks', () => {
  it.each([
    ['GET', '/v1/messages'], ['PUT', '/v1/messages'], ['POST', '/v1/messages?x=../../files'], ['POST', '/v1/messages?u=%2E%2E'],
    ['POST', '/v1/messages?redirect=http://evil'], ['POST', '/v1/messages%2Fbatches'], ['POST', '/V1/messages'], ['POST', '/v1/messages/'],
    ['POST', '//v1/messages'], ['POST', '/v1/messages;x'], ['POST', '/v1/messages/count_tokens/../batches'],
  ])('does not forward %s %s', async (method, path) => {
    const up = await upstream(okJson(usageBody(1)));
    const p = await proxyWith(up);
    const r = await call(p, { method, path, headers: bearer(p.issueToken('builder')), ...(method === 'GET' ? { body: '' } : {}) });
    expect(up.hits.map((h) => h.url), `status ${r.status}`).toEqual([]);
    expect(r.status).toBe(403);
  });

  it('count_tokens is relayed but never billed and never trips the cap', async () => {
    const up = await upstream(okJson('{"input_tokens":123}'));
    const p = await proxyWith(up);
    const t = p.issueToken('builder');
    expect((await call(p, { path: '/v1/messages/count_tokens', headers: bearer(t) })).status).toBe(200);
    expect([p.spentUsd, p.capExceeded]).toEqual([0, false]);
    expect((await call(p, { headers: bearer(t) })).status).toBe(200);
  });

  it('upstream never sees two model calls at once, even across rooms and roles', async () => {
    let inFlight = 0;
    let peak = 0;
    const up = await upstream((_q, res) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      setTimeout(() => {
        inFlight--;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(usageBody(10));
      }, 60);
    });
    const p = await proxyWith(up);
    const tokens = [p.issueToken('builder'), p.issueToken('examiner'), p.issueToken('builder')];
    const rs = await Promise.all(Array.from({ length: 9 }, (_, i) => call(p, { headers: bearer(tokens[i % 3]!) })));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(peak).toBe(1);
  });

  it('a silent upstream times out, trips the cap, ends the room request, and does not wedge the queue', async () => {
    const up = await upstream(() => undefined); // never answers
    const p = await proxyWith(up, { upstreamTimeoutMs: 300 });
    const t = p.issueToken('builder');
    const first = Promise.race([call(p, { headers: bearer(t) }), wait(3000).then(() => ({ status: -1, body: 'hung' }))]);
    const second = Promise.race([call(p, { headers: bearer(t) }), wait(3000).then(() => ({ status: -1, body: 'hung' }))]);
    expect((await first).status).not.toBe(-1);
    expect((await second).status).toBe(402);
    expect(p.capExceeded).toBe(true);
    expect(up.hits).toHaveLength(1);
  });

  it('a queued call whose room disconnects is never forwarded', async () => {
    const up = await upstream(okJson(usageBody(10), 400));
    const p = await proxyWith(up);
    const t = p.issueToken('builder');
    const first = call(p, { headers: bearer(t) });
    await wait(50);
    const req = request({ host: p.host, port: p.port, method: 'POST', path: '/v1/messages', headers: bearer(t) });
    req.on('error', () => undefined);
    req.end('{}');
    await wait(50);
    req.destroy();
    await first;
    await wait(300);
    expect(up.hits).toHaveLength(1);
  });

  it.each([
    ['-v/c:/x'], ['-p80:80'], ['--env=SSH_AUTH_SOCK=/x'], ['-eSSH_AUTH_SOCK=/x'], ['--env', 'SSH_AUTH_SOCK'], ['--security-opt', 'seccomp=unconfined'],
    ['--security-opt', 'apparmor=unconfined'], ['--security-opt=no-new-privileges=false'], ['--network=container:other'], ['--net', 'container:x'],
    ['--pid=container:other'], ['--userns', 'host'], ['--env-file', 'C:/secrets.env'], ['--env-file=C:/secrets.env'], ['--gpus=all'], ['--privileged=true'],
  ])('guard refuses attached/split form %j', (...args) => {
    expect(() => assertNoForbiddenDockerArgs(['create', ...args, 'img'])).toThrow(VfError);
  });

  it('a failed teardown keeps the handle live so destroy() can retry, then succeeds', async () => {
    let failRm = true;
    const { calls, runner } = fakeDocker((a) => (a[0] === 'rm' && failRm ? { stderr: 'daemon busy' } : undefined));
    const d = new HardenedContainerDriver({ runner });
    const h = await (async () => {
      failRm = false;
      const x = await d.create({ role: 'builder', image: 'node:22-alpine', egress: { proxyPort: 4000, token: TOKEN } });
      failRm = true;
      return x;
    })();
    await expect(d.destroy(h)).rejects.toThrow(/cleanup failed/);
    expect(h.destroyed).toBe(false);
    failRm = false;
    await d.destroy(h);
    expect(h.destroyed).toBe(true);
    expect(calls.filter((c) => c.args[0] === 'rm' && c.args.at(-1) === h.id).length).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// 4. sbx policy restore and vf prove fail-closed verdicts
// ---------------------------------------------------------------------------
function fakeSbx(opts: { ssh?: string; rules?: Record<string, unknown>[]; failAllow?: string; tamper?: boolean } = {}) {
  const rules: Record<string, unknown>[] = [...(opts.rules ?? [{ resource: '**', decision: 'deny' }])];
  const calls: string[][] = [];
  const runner: CommandRunner = async (_c, args) => {
    calls.push(args);
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    if (args[0] === '--version') return ok('sbx 1.0.0');
    if (args[0] === 'settings') return ok(`${opts.ssh ?? 'false'}\n`);
    if (args[0] === 'policy' && args[1] === 'ls') return ok(JSON.stringify(rules));
    if (args[0] === 'policy' && args[1] === 'allow') {
      if (args[3] === opts.failAllow) return { code: 1, stdout: '', stderr: 'allow failed' };
      rules.push({ resource: args[3], decision: 'allow' });
      if (opts.tamper) rules.push({ resource: 'sneaky.example', decision: 'allow' });
      return ok();
    }
    if (args[0] === 'policy' && args[1] === 'rm') {
      const i = rules.findIndex((r) => r.resource === args[4]);
      if (i >= 0) rules.splice(i, 1);
      return ok();
    }
    return ok();
  };
  return { rules, calls, runner };
}

describe('holdout PR2: sbx driver', () => {
  const snapshot = [{ resource: '**', decision: 'deny' }];

  it('restores the exact policy when work throws', async () => {
    const s = fakeSbx();
    await expect(new SbxDriver({ runner: s.runner }).withLockedDownPolicy(['registry.npmjs.org', 'pypi.org'], async () => { throw new Error('mid-run'); })).rejects.toThrow('mid-run');
    expect(s.rules).toEqual(snapshot);
  });

  it('restores already-added rules when a later allow fails', async () => {
    const s = fakeSbx({ failAllow: 'pypi.org' });
    await expect(new SbxDriver({ runner: s.runner }).withLockedDownPolicy(['registry.npmjs.org', 'pypi.org'], async () => 1)).rejects.toThrow(VfError);
    expect(s.rules).toEqual(snapshot);
  });

  it('fails closed when the restored policy does not match the snapshot', async () => {
    const s = fakeSbx({ tamper: true });
    await expect(new SbxDriver({ runner: s.runner }).withLockedDownPolicy(['registry.npmjs.org'], async () => 1)).rejects.toThrow(/differs from the snapshot/);
  });

  it('restores on SIGINT before re-raising the signal', async () => {
    const s = fakeSbx();
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const others = process.listeners('SIGINT');
    for (const l of others) process.removeListener('SIGINT', l);
    try {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const run = new SbxDriver({ runner: s.runner }).withLockedDownPolicy(['registry.npmjs.org'], async () => {
        process.emit('SIGINT', 'SIGINT');
        await wait(50);
        release();
        return 1;
      });
      await gate;
      await run;
      expect(s.rules).toEqual(snapshot);
      expect(killSpy).toHaveBeenCalledWith(process.pid, 'SIGINT');
    } finally {
      for (const l of others) process.on('SIGINT', l);
      killSpy.mockRestore();
    }
  });

  it.each([
    ['ssh forwarding on', { ssh: 'true' }],
    ['ssh setting unknown', { ssh: '' }],
    ['wide-open allow rule', { rules: [{ resource: '*', decision: 'allow' }] }],
  ])('preflight refuses: %s', async (_l, o) => {
    await expect(new SbxDriver({ runner: fakeSbx(o).runner }).preflight()).rejects.toThrow(VfError);
  });

  it('create never passes a host path, clone, or mount; skills off; judge denies network; egress tokens refused', async () => {
    const s = fakeSbx();
    const d = new SbxDriver({ runner: s.runner });
    await d.create({ role: 'builder', image: 'claude' });
    await d.create({ role: 'judge', image: 'shell' });
    const creates = s.calls.filter((c) => c[0] === 'create');
    for (const c of creates) {
      expect(c.join(' ')).not.toMatch(/--clone|--mount|[A-Za-z]:\\|(^| )\/[A-Za-z]/);
      expect(c.join(' ')).toContain('--skills off');
    }
    expect(creates[1]).toContain('--deny-network');
    await expect(d.create({ role: 'builder', image: 'claude', egress: { proxyPort: 1, token: TOKEN } })).rejects.toThrow(VfError);
    await expect(d.create({ role: 'builder', image: '../claude' })).rejects.toThrow(VfError);
  });
});

describe('holdout PR2: vf prove verdicts fail closed', () => {
  async function storeAndKeys() {
    const repo = makeGitRepo();
    const env = { VERIFACT_HOME: makeTempDir('vf-qa2-home-'), VERIFACT_KEY_MODE: 'acl' };
    const ctx: CliContext = { cwd: repo, env, platform: process.platform, homedir: homedir(), nodeVersion: process.versions.node, runner: runCommand, out: () => undefined, err: () => undefined };
    expect(await main(['init'], ctx)).toBe(0);
    const store = resolveHostStore(repo, ctx);
    return { repo, env, store, keys: await loadSigningKey(store, ctx) };
  }
  const passing = (id: string) => ({ id, name: id, run: async () => ({ ok: true, detail: 'ok' }) });
  const env = async () => ({ dispose: async () => undefined });

  it.each([
    ['docker unreachable', { pre: { ok: false, detail: 'docker engine not reachable' }, proofs: 7 }],
    ['preflight throws', { pre: 'throw', proofs: 7 }],
    ['one proof fails', { failAt: 3, proofs: 7 }],
    ['one proof throws', { throwAt: 5, proofs: 7 }],
    ['environment setup throws', { envThrows: true, proofs: 7 }],
    ['zero proofs registered', { proofs: 0 }],
  ] as const)('%s -> could_not_check, exit 1, signed record still verifies', async (_l, o) => {
    const { store, keys } = await storeAndKeys();
    const proofs = Array.from({ length: o.proofs }, (_, i) => {
      if ('failAt' in o && i === o.failAt) return { id: `P${i}`, name: 'x', run: async () => ({ ok: false, detail: 'leak' }) };
      if ('throwAt' in o && i === o.throwAt) return { id: `P${i}`, name: 'x', run: async () => { throw new Error('crash'); } };
      return passing(`P${i}`);
    });
    const r = await runProve({
      store, keys, proofs,
      preflight: async () => {
        if ('pre' in o && o.pre === 'throw') throw new Error('docker exploded');
        return 'pre' in o && typeof o.pre === 'object' ? o.pre : { ok: true, detail: 'fake docker' };
      },
      makeEnv: async () => { if ('envThrows' in o) throw new Error('pull failed'); return env(); },
      out: () => undefined,
    });
    expect(r.verdict).toBe('could_not_check');
    expect(r.exitCode).toBe(1);
    expect(verifyRecordBundle({ recordsDir: store.dirs.records, taskId: r.proveId, publicKeyPem: keys.publicKeyPem }).ok).toBe(true);
  });

  it('all 7 passing -> pass, exit 0 (control); env is always disposed', async () => {
    const { store, keys } = await storeAndKeys();
    let disposed = 0;
    const r = await runProve({ store, keys, proofs: Array.from({ length: 7 }, (_, i) => passing(`P${i}`)), preflight: async () => ({ ok: true, detail: 'x' }), makeEnv: async () => ({ dispose: async () => { disposed++; } }), out: () => undefined });
    expect([r.verdict, r.exitCode, disposed]).toEqual(['pass', 0, 1]);
  });

  it('built CLI: vf prove exits 1 and never claims pass when docker is not on the trusted PATH', async () => {
    const { repo, env: e } = await storeAndKeys();
    const lines: string[] = [];
    const noDocker: CommandRunner = async (cmd, args, opts) => (/docker/i.test(cmd) ? { code: null, stdout: '', stderr: 'command not found on trusted PATH: docker' } : runCommand(cmd, args, opts));
    const ctx: CliContext = { cwd: repo, env: e, platform: process.platform, homedir: homedir(), nodeVersion: process.versions.node, runner: noDocker, out: (l) => lines.push(l), err: (l) => lines.push(l) };
    expect(await main(['prove'], ctx)).toBe(1);
    expect(lines.join('\n')).toMatch(/could_not_check/);
    expect(lines.join('\n')).not.toMatch(/Verdict: pass/);
  });
});
