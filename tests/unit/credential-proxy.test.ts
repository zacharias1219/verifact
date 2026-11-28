import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import { connect, createServer as createTcpServer } from 'node:net';
import type { AddressInfo, Server as TcpServer, Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isForbiddenAddress, startCredentialProxy } from '../../src/proxy/credential-proxy.js';
import type { CredentialProxy, CredentialProxyOptions } from '../../src/proxy/credential-proxy.js';

const REAL_KEY = 'sk-ant-real-host-only-key';

interface Upstream {
  server: Server;
  port: number;
  hits: { method: string; url: string; headers: IncomingHttpHeaders; body: string }[];
  reply: { status: number; type: string; body: string };
}

async function startUpstream(): Promise<Upstream> {
  const up: Upstream = {
    server: createServer(),
    port: 0,
    hits: [],
    reply: { status: 200, type: 'application/json', body: JSON.stringify({ id: 'msg_1', usage: { input_tokens: 1000, output_tokens: 500 } }) },
  };
  up.server.on('request', (req, res) => {
    let body = '';
    req.on('data', (d: Buffer) => (body += d.toString()));
    req.on('end', () => {
      up.hits.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      res.writeHead(up.reply.status, { 'content-type': up.reply.type });
      res.end(up.reply.body);
    });
  });
  await new Promise<void>((r) => up.server.listen(0, '127.0.0.1', r));
  up.port = (up.server.address() as AddressInfo).port;
  return up;
}

function send(port: number, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string }) {
  return new Promise<{ status: number; body: string; headers: IncomingHttpHeaders }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: opts.method ?? 'POST', path: opts.path ?? '/v1/messages', headers: opts.headers ?? {} }, (res) => {
      let body = '';
      res.on('data', (d: Buffer) => (body += d.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on('error', reject);
    req.end(opts.body ?? '{"model":"m","messages":[]}');
  });
}

/** Raw CONNECT; resolves with the status line and an open socket for tunnel checks. */
function connectVia(port: number, target: string, auth?: string) {
  return new Promise<{ status: string; socket: Socket }>((resolve, reject) => {
    const s = connect(port, '127.0.0.1', () => {
      s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ''}\r\n`);
    });
    s.once('data', (d: Buffer) => resolve({ status: d.toString().split('\r\n')[0] ?? '', socket: s }));
    s.on('error', reject);
  });
}

describe('credential proxy', () => {
  let up: Upstream;
  let proxy: CredentialProxy;
  const base = (): CredentialProxyOptions => ({
    allowlist: { model: ['api.anthropic.com'], packages: ['registry.npmjs.org'] },
    spendCapUsd: 2.5,
    priceUsdPerMTok: { input: 15, output: 75 },
    credential: { header: 'x-api-key', value: REAL_KEY },
    upstream: { protocol: 'http:', host: '127.0.0.1', port: up.port },
  });

  beforeEach(async () => {
    up = await startUpstream();
  });
  afterEach(async () => {
    await proxy?.close();
    await new Promise((r) => up.server.close(r));
  });

  it('listens on loopback only', async () => {
    proxy = await startCredentialProxy(base());
    expect(proxy.host).toBe('127.0.0.1');
    expect(proxy.port).toBeGreaterThan(0);
  });

  it('rejects requests without a valid session token (407) and never reaches upstream', async () => {
    proxy = await startCredentialProxy(base());
    expect((await send(proxy.port, {})).status).toBe(407);
    expect((await send(proxy.port, { headers: { authorization: 'Bearer nope' } })).status).toBe(407);
    expect((await send(proxy.port, { headers: { 'x-api-key': REAL_KEY } })).status).toBe(407);
    const t = proxy.issueToken('builder');
    proxy.revokeToken(t);
    expect((await send(proxy.port, { headers: { authorization: `Bearer ${t}` } })).status).toBe(407);
    expect(up.hits).toHaveLength(0);
  });

  it('injects the host credential and strips the room session token before forwarding', async () => {
    proxy = await startCredentialProxy(base());
    const token = proxy.issueToken('builder');
    const r = await send(proxy.port, { headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' } });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).id).toBe('msg_1');
    expect(up.hits).toHaveLength(1);
    const h = up.hits[0]!.headers;
    expect(h['x-api-key']).toBe(REAL_KEY);
    expect(h.authorization).toBeUndefined();
    expect(h['proxy-authorization']).toBeUndefined();
    expect(h['anthropic-version']).toBe('2023-06-01');
    expect(JSON.stringify(h)).not.toContain(token);
    expect(up.hits[0]!.url).toBe('/v1/messages');
    expect(r.body).not.toContain(REAL_KEY);
  });

  it('accepts the session token as x-api-key or Basic proxy auth (examiner role)', async () => {
    proxy = await startCredentialProxy(base());
    const token = proxy.issueToken('examiner');
    expect((await send(proxy.port, { headers: { 'x-api-key': token } })).status).toBe(200);
    const basic = `Basic ${Buffer.from(`vf:${token}`).toString('base64')}`;
    expect((await send(proxy.port, { headers: { 'proxy-authorization': basic } })).status).toBe(200);
    expect(up.hits.every((x) => x.headers['x-api-key'] === REAL_KEY)).toBe(true);
  });

  it('meters JSON usage into estimated spend', async () => {
    proxy = await startCredentialProxy(base());
    await send(proxy.port, { headers: { authorization: `Bearer ${proxy.issueToken('builder')}` } });
    expect(proxy.usage).toMatchObject({ requests: 1, inputTokens: 1000, outputTokens: 500 });
    expect(proxy.spentUsd).toBeCloseTo(0.0525, 10);
  });

  it('meters streamed (SSE) usage and passes the stream through unchanged', async () => {
    up.reply = {
      status: 200,
      type: 'text/event-stream',
      body: [
        'event: message_start',
        'data: {"type":"message_start","message":{"usage":{"input_tokens":2000,"cache_read_input_tokens":1000,"output_tokens":1}}}',
        '',
        'event: content_block_delta',
        'data: {"type":"content_block_delta","delta":{"text":"hi"}}',
        '',
        'event: message_delta',
        'data: {"type":"message_delta","usage":{"output_tokens":400}}',
        '',
        '',
      ].join('\n'),
    };
    proxy = await startCredentialProxy(base());
    const r = await send(proxy.port, { headers: { authorization: `Bearer ${proxy.issueToken('builder')}` } });
    expect(r.body).toBe(up.reply.body);
    expect(proxy.usage).toMatchObject({ inputTokens: 3000, outputTokens: 400 });
    expect(proxy.spentUsd).toBeCloseTo((3000 * 15 + 400 * 75) / 1e6, 10);
  });

  it('fails closed once reported spend exceeds the cap (402, upstream not called)', async () => {
    proxy = await startCredentialProxy({ ...base(), spendCapUsd: 0.05 });
    const token = proxy.issueToken('builder');
    expect((await send(proxy.port, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    expect(proxy.capExceeded).toBe(true);
    const r = await send(proxy.port, { headers: { authorization: `Bearer ${token}` } });
    expect(r.status).toBe(402);
    expect(up.hits).toHaveLength(1);
  });

  it('counts an unparseable model response as cap exceeded (cannot meter = fail closed)', async () => {
    up.reply = { status: 200, type: 'application/json', body: 'not json' };
    proxy = await startCredentialProxy(base());
    await send(proxy.port, { headers: { authorization: `Bearer ${proxy.issueToken('builder')}` } });
    expect(proxy.capExceeded).toBe(true);
  });

  it('returns 503 when no host credential is configured', async () => {
    proxy = await startCredentialProxy({ ...base(), credential: null });
    expect((await send(proxy.port, { headers: { authorization: `Bearer ${proxy.issueToken('builder')}` } })).status).toBe(503);
    expect(up.hits).toHaveLength(0);
  });

  it('never issues a token to a judge room', async () => {
    proxy = await startCredentialProxy(base());
    expect(() => proxy.issueToken('judge')).toThrow(/judge/i);
  });

  it('refuses model calls from prep rooms and absolute-form HTTP proxying from anyone', async () => {
    proxy = await startCredentialProxy(base());
    expect((await send(proxy.port, { headers: { authorization: `Bearer ${proxy.issueToken('prep')}` } })).status).toBe(403);
    const b = proxy.issueToken('builder');
    const abs = await send(proxy.port, { method: 'GET', path: 'http://example.com/', headers: { 'proxy-authorization': `Bearer ${b}` } });
    expect(abs.status).toBe(403);
    expect(up.hits).toHaveLength(0);
  });

  describe('CONNECT tunnels', () => {
    it.each([
      ['builder role (model traffic must use the injecting relay)', 'builder', 'registry.npmjs.org:443'],
      ['non-allowlisted domain', 'prep', 'example.com:443'],
      ['model host from a prep room', 'prep', 'api.anthropic.com:443'],
      ['raw IPv4', 'prep', '1.1.1.1:443'],
      ['raw IPv6', 'prep', '[2606:4700::1111]:443'],
      ['cloud metadata', 'prep', '169.254.169.254:80'],
      ['loopback name', 'prep', 'localhost:443'],
      ['allowlisted host on a non-TLS port', 'prep', 'registry.npmjs.org:80'],
      ['malformed target', 'prep', 'registry.npmjs.org'],
    ] as const)('denies %s', async (_n, role, target) => {
      proxy = await startCredentialProxy(base());
      const t = proxy.issueToken(role);
      const { status, socket } = await connectVia(proxy.port, target, `Bearer ${t}`);
      socket.destroy();
      expect(status).toMatch(/^HTTP\/1\.1 403/);
    });

    it('denies CONNECT without a token', async () => {
      proxy = await startCredentialProxy(base());
      const { status, socket } = await connectVia(proxy.port, 'registry.npmjs.org:443');
      socket.destroy();
      expect(status).toMatch(/^HTTP\/1\.1 407/);
    });

    it.each([
      ['private LAN', ['10.0.0.5']],
      ['loopback', ['127.0.0.1']],
      ['metadata', ['169.254.169.254']],
      ['mixed public and private (DNS rebinding)', ['93.184.216.34', '192.168.1.10']],
      ['IPv4-mapped IPv6 loopback', ['::ffff:127.0.0.1']],
    ])('denies an allowlisted host that resolves to %s', async (_n, addrs) => {
      proxy = await startCredentialProxy({ ...base(), lookup: async () => addrs });
      const { status, socket } = await connectVia(proxy.port, 'registry.npmjs.org:443', `Bearer ${proxy.issueToken('prep')}`);
      socket.destroy();
      expect(status).toMatch(/^HTTP\/1\.1 403/);
    });

    it('tunnels an allowlisted host for a prep room to the validated address', async () => {
      let echo: TcpServer | undefined;
      try {
        echo = createTcpServer((c) => c.pipe(c));
        await new Promise<void>((r) => echo!.listen(0, '127.0.0.1', r));
        const echoPort = (echo.address() as AddressInfo).port;
        proxy = await startCredentialProxy({
          ...base(),
          lookup: async () => ['127.0.0.1'],
          // Test seam: allow loopback only for this tunnel and pretend the TLS port is the echo port.
          addressGuard: () => false,
          tunnelPorts: [echoPort],
        });
        const { status, socket } = await connectVia(proxy.port, `registry.npmjs.org:${echoPort}`, `Bearer ${proxy.issueToken('prep')}`);
        expect(status).toMatch(/^HTTP\/1\.1 200/);
        const echoed = await new Promise<string>((r) => {
          socket.once('data', (d: Buffer) => r(d.toString()));
          socket.write('ping');
        });
        socket.destroy();
        expect(echoed).toBe('ping');
        expect(proxy.usage.requests).toBe(0);
      } finally {
        await new Promise((r) => echo?.close(r));
      }
    });
  });
});

describe('isForbiddenAddress', () => {
  it.each([
    '127.0.0.1', '127.8.9.10', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.169.254',
    '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fc00::1', 'fd12::1',
    '::ffff:10.0.0.1', '::ffff:127.0.0.1', 'not-an-ip',
  ])('forbids %s', (ip) => {
    expect(isForbiddenAddress(ip)).toBe(true);
  });

  it.each(['93.184.216.34', '1.1.1.1', '8.8.8.8', '172.32.0.1', '2606:4700::1111'])('allows public %s', (ip) => {
    expect(isForbiddenAddress(ip)).toBe(false);
  });
});
