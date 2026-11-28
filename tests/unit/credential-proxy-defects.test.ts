import { createServer, request } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { startCredentialProxy } from '../../src/proxy/credential-proxy.js';
import type { CredentialProxy, CredentialProxyOptions } from '../../src/proxy/credential-proxy.js';

/** Repro tests for QA PR #2 strike 1 defects C, D, and E. */

const REAL_KEY = 'sk-ant-real-host-only-key';
type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let upstream: Server | undefined;
let proxy: CredentialProxy | undefined;
const hits: { method: string; url: string; key: string | undefined }[] = [];

afterEach(async () => {
  await proxy?.close();
  proxy = undefined;
  await new Promise((r) => (upstream ? upstream.close(r) : r(undefined)));
  upstream = undefined;
  hits.length = 0;
});

const usageReply = (input: number, output = 0): Handler => (req, res) => {
  req.resume();
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg', usage: { input_tokens: input, output_tokens: output } }));
  });
};

async function start(handler: Handler, over: Partial<CredentialProxyOptions> = {}) {
  upstream = createServer((req, res) => {
    hits.push({ method: req.method ?? '', url: req.url ?? '', key: req.headers['x-api-key'] as string | undefined });
    handler(req, res);
  });
  await new Promise<void>((r) => upstream!.listen(0, '127.0.0.1', r));
  const port = (upstream.address() as AddressInfo).port;
  proxy = await startCredentialProxy({
    allowlist: { model: ['api.anthropic.com'], packages: [] },
    spendCapUsd: 2.5,
    priceUsdPerMTok: { input: 15, output: 75 },
    credential: { header: 'x-api-key', value: REAL_KEY },
    upstream: { protocol: 'http:', host: '127.0.0.1', port },
    ...over,
  });
  return { proxy, token: proxy.issueToken('builder') };
}

/** Raw HTTP so odd request-targets (`..`, backslashes, `%2e`) reach the proxy byte-for-byte. */
function raw(port: number, method: string, target: string, token: string) {
  return new Promise<string>((resolve, reject) => {
    const s = connect(port, '127.0.0.1', () => {
      s.write(`${method} ${target} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`);
    });
    let buf = '';
    s.on('data', (d: Buffer) => (buf += d.toString()));
    s.on('end', () => resolve(buf.split('\r\n')[0] ?? ''));
    s.on('error', reject);
  });
}

/** Resolves when the room-side response finishes in any way (end, abort, error); never hangs silently. */
function call(port: number, token: string, path = '/v1/messages') {
  return new Promise<{ status: number; outcome: 'ended' | 'aborted' }>((resolve) => {
    const req = request({ host: '127.0.0.1', port, method: 'POST', path, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode ?? 0, outcome: 'ended' }));
      res.on('aborted', () => resolve({ status: res.statusCode ?? 0, outcome: 'aborted' }));
      res.on('error', () => resolve({ status: res.statusCode ?? 0, outcome: 'aborted' }));
    });
    req.on('error', () => resolve({ status: 0, outcome: 'aborted' }));
    req.end('{"model":"m","messages":[]}');
  });
}

const within = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`room request still hanging after ${ms} ms`)), ms))]);

describe('Defect C: host key only for model message endpoints', () => {
  it.each([
    ['GET', '/v1/files'],
    ['POST', '/v1/files'],
    ['POST', '/v1/messages/batches'],
    ['DELETE', '/v1/files/file_123'],
    ['GET', '/v1/organizations/me'],
    ['POST', '/v1/messages/../files'],
    ['POST', '/v1/messages/%2e%2e/files'],
    ['POST', '/v1/messages/%2E%2E/files'],
    ['POST', '/v1/%2e%2e/v1/files'],
    ['POST', '/v1\\messages'],
    ['POST', '/v1/messages/'],
    ['POST', '//v1/messages'],
    ['POST', '/v1/messages#frag'],
    ['GET', '/v1/messages'],
    ['PUT', '/v1/messages'],
    ['POST', '/v1/complete'],
    ['POST', '/v1/messages/count_tokens/../../files'],
    ['POST', '/v1/messages?x=/../files'],
  ])('refuses %s %s with 403 and never contacts upstream', async (method, target) => {
    const { proxy: p, token } = await start(usageReply(1));
    const status = await raw(p.port, method, target, token);
    expect(status).toMatch(/^HTTP\/1\.1 403/);
    expect(hits).toEqual([]);
  });

  it.each([['/v1/messages'], ['/v1/messages?beta=true'], ['/v1/messages/count_tokens'], ['/v1/messages/count_tokens?beta=true']])(
    'forwards POST %s with the host key',
    async (target) => {
      const { proxy: p, token } = await start(usageReply(1));
      expect(await raw(p.port, 'POST', target, token)).toMatch(/^HTTP\/1\.1 200/);
      expect(hits).toEqual([{ method: 'POST', url: target, key: REAL_KEY }]);
    },
  );

  it('does not bill or trip the cap on count_tokens (its reply has no usage block)', async () => {
    const { proxy: p, token } = await start((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ input_tokens: 42 }));
      });
    });
    expect((await call(p.port, token, '/v1/messages/count_tokens')).status).toBe(200);
    expect(p.capExceeded).toBe(false);
    expect(p.spentUsd).toBe(0);
    expect((await call(p.port, token)).status).toBe(200);
  });
});

describe('Defect D: concurrent calls cannot multiply spend past the cap', () => {
  it('10 parallel $1 calls against a $2.50 cap forward at most 3 and spend at most $3', async () => {
    // input price $1,000,000/MTok makes every input token cost $1.
    const slow: Handler = (req, res) => {
      req.resume();
      req.on('end', () =>
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ usage: { input_tokens: 1, output_tokens: 0 } }));
        }, 150),
      );
    };
    const { proxy: p, token } = await start(slow, { priceUsdPerMTok: { input: 1_000_000, output: 1 } });
    const results = await within(Promise.all(Array.from({ length: 10 }, () => call(p.port, token))), 15_000);
    expect(hits.length, `forwarded ${hits.length} calls, spent $${p.spentUsd}`).toBeLessThanOrEqual(3);
    expect(p.spentUsd).toBeLessThanOrEqual(3);
    expect(results.filter((r) => r.status === 200)).toHaveLength(hits.length);
    expect(results.filter((r) => r.status === 402)).toHaveLength(10 - hits.length);
    expect(p.capExceeded).toBe(true);
  });

  it('serializes model calls: never more than one upstream call in flight', async () => {
    let inFlight = 0;
    let peak = 0;
    const tracking: Handler = (req, res) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      req.resume();
      req.on('end', () =>
        setTimeout(() => {
          inFlight--;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ usage: { input_tokens: 10, output_tokens: 1 } }));
        }, 50),
      );
    };
    const { proxy: p, token } = await start(tracking);
    const results = await within(Promise.all(Array.from({ length: 5 }, () => call(p.port, token))), 15_000);
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(peak).toBe(1);
    expect(hits).toHaveLength(5);
  });
});

describe('Defect E: a dropped successful reply trips the cap and ends the room request', () => {
  const dropAfter = (type: string, partial: string): Handler => (req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': type });
      res.write(partial);
      setTimeout(() => res.socket?.destroy(), 50);
    });
  };

  it.each([
    ['JSON mid-body', 'application/json', '{"id":"msg","usa'],
    ['SSE before the usage event', 'text/event-stream', 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"hi"}}\n\n'],
  ])('%s', async (_n, type, partial) => {
    const { proxy: p, token } = await start(dropAfter(type, partial));
    const first = await within(call(p.port, token), 5_000);
    expect(first.outcome).toBe('aborted');
    expect(p.capExceeded, 'cap must trip when a successful reply could not be metered').toBe(true);
    const next = await within(call(p.port, token), 5_000);
    expect(next.status).toBe(402);
    expect(hits).toHaveLength(1);
  });

  it('trips the cap when the upstream connection fails after the request was sent', async () => {
    const { proxy: p, token } = await start((req) => {
      req.resume();
      req.on('end', () => req.socket.destroy());
    });
    const first = await within(call(p.port, token), 5_000);
    expect(first.status === 502 || first.outcome === 'aborted').toBe(true);
    expect(p.capExceeded).toBe(true);
    expect((await within(call(p.port, token), 5_000)).status).toBe(402);
  });

  it('a silent upstream cannot wedge the serialized queue: idle timeout ends the call and trips the cap', async () => {
    const { proxy: p, token } = await start((req) => req.resume(), { upstreamTimeoutMs: 200 });
    const first = await within(call(p.port, token), 5_000);
    expect(first.status === 502 || first.outcome === 'aborted').toBe(true);
    expect(p.capExceeded).toBe(true);
    expect((await within(call(p.port, token), 5_000)).status).toBe(402);
  });

  it('does not trip the cap for a complete error reply', async () => {
    const { proxy: p, token } = await start((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(529, { 'content-type': 'application/json' });
        res.end('{"type":"error","error":{"type":"overloaded_error"}}');
      });
    });
    expect((await call(p.port, token)).status).toBe(529);
    expect(p.capExceeded).toBe(false);
  });
});
