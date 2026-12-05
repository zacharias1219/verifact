import { randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, connect, isIP } from 'node:net';
import type { AddressInfo, LookupFunction, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { VfError } from '../errors.js';
import type { EgressAllowlist } from '../policy/policy.js';
import type { RoomRole } from '../rooms/types.js';

type ProxyRole = Exclude<RoomRole, 'judge'>;

export interface CredentialProxyOptions {
  allowlist: EgressAllowlist;
  spendCapUsd: number;
  priceUsdPerMTok: { input: number; output: number };
  /** Host-side model credential, e.g. `{ header: 'x-api-key', value: <ANTHROPIC_API_KEY> }`. Never sent to rooms. */
  credential: { header: string; value: string } | null;
  /** Model API origin. Default `https://api.anthropic.com:443` (must be in `allowlist.model`). Host-trusted override for local proofs. */
  upstream?: { protocol: 'https:' | 'http:'; host: string; port: number };
  listenHost?: string;
  /** DNS resolver for CONNECT targets and the default upstream (returns every address). */
  lookup?: (host: string) => Promise<string[]>;
  /** Test seam: address predicate (default `isForbiddenAddress`). */
  addressGuard?: (ip: string) => boolean;
  /** Ports CONNECT may reach (default `[443]`). */
  tunnelPorts?: number[];
  /** Upstream idle timeout per model call (default 600 s, the builder timeout); expiry fails closed. */
  upstreamTimeoutMs?: number;
}

export interface ProxyEvent {
  kind: 'allow' | 'deny';
  role: ProxyRole | 'unauthenticated';
  target: string;
  reason: string;
}

export interface CredentialProxy {
  readonly host: string;
  readonly port: number;
  readonly spentUsd: number;
  readonly capExceeded: boolean;
  /** Set when a call may have been billed but could not be metered: the first such cause. `capExceeded` is then true as well. */
  readonly unmetered: string | null;
  readonly usage: { requests: number; inputTokens: number; outputTokens: number };
  readonly events: readonly ProxyEvent[];
  /** Ephemeral per-room session token (256-bit). Judge rooms never get one. */
  issueToken(role: RoomRole): string;
  revokeToken(token: string): void;
  close(): Promise<void>;
}

// ---------- address guard ----------

const BLOCKED = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) BLOCKED.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 96], ['::1', 128], ['64:ff9b::', 96], ['100::', 64], ['2001:db8::', 32], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) BLOCKED.addSubnet(net, bits, 'ipv6');

/** True for anything that is not a public unicast address: loopback, private, link-local (cloud metadata), CGNAT, multicast, reserved. */
export function isForbiddenAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return BLOCKED.check(ip, 'ipv4');
  if (family !== 6) return true;
  const lower = ip.toLowerCase();
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (dotted) return isForbiddenAddress(dotted[1]!);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex) {
    const hi = Number.parseInt(hex[1]!, 16);
    const lo = Number.parseInt(hex[2]!, 16);
    return isForbiddenAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (lower.startsWith('::ffff:')) return true;
  return BLOCKED.check(ip, 'ipv6');
}

const defaultLookup = async (host: string): Promise<string[]> => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address);

// ---------- proxy ----------

const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authorization', 'proxy-authenticate', 'proxy-connection', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'host', 'authorization', 'x-api-key', 'accept-encoding',
]);
const MAX_METER_BYTES = 16 * 1024 * 1024;

export async function startCredentialProxy(o: CredentialProxyOptions): Promise<CredentialProxy> {
  const tokens = new Map<string, ProxyRole>();
  const events: ProxyEvent[] = [];
  const usage = { requests: 0, inputTokens: 0, outputTokens: 0 };
  const guard = o.addressGuard ?? isForbiddenAddress;
  const lookup = o.lookup ?? defaultLookup;
  const tunnelPorts = o.tunnelPorts ?? [443];
  const sockets = new Set<Socket | Duplex>();
  let spentUsd = 0;
  let capExceeded = false;
  let unmeteredCause: string | null = null;
  let modelQueue: Promise<void> = Promise.resolve();

  const note = (e: ProxyEvent) => {
    if (events.length < 1000) events.push(e);
  };
  const roleOf = (h: IncomingHttpHeaders): ProxyRole | undefined => {
    for (const t of candidateTokens(h)) {
      const role = tokens.get(t);
      if (role) return role;
    }
    return undefined;
  };
  /** A call may have been billed but cannot be metered: close the budget for good, and keep why. */
  const closeUnmetered = (cause: string) => {
    capExceeded = true;
    unmeteredCause ??= cause;
  };
  const charge = (u: Usage | null, ok: boolean) => {
    if (!ok) return; // error responses carry no billable usage
    if (!u) {
      closeUnmetered('a successful model response carried no usage numbers'); // fail closed
      return;
    }
    const input = u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens;
    usage.inputTokens += input;
    usage.outputTokens += u.output_tokens;
    spentUsd += (input * o.priceUsdPerMTok.input + u.output_tokens * o.priceUsdPerMTok.output) / 1e6;
    if (spentUsd > o.spendCapUsd) capExceeded = true;
  };

  const server = createServer();
  server.on('connection', (s: Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    const target = req.url ?? '';
    const role = roleOf(req.headers);
    const deny = (status: number, reason: string) => {
      note({ kind: 'deny', role: role ?? 'unauthenticated', target, reason });
      req.resume();
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ error: { type: 'verifact_proxy', message: reason } }));
    };
    if (!role) return deny(407, 'missing or invalid session token');
    if (!target.startsWith('/')) return deny(403, 'absolute-form proxying is not allowed');
    if (role === 'prep') return deny(403, 'prep rooms may not call the model API');
    const route = modelRoute(req.method, target);
    if (!route) return deny(403, 'only POST /v1/messages and /v1/messages/count_tokens may use the host credential');
    if (!o.credential) return deny(503, 'no model credential configured on the host');
    if (capExceeded || spentUsd >= o.spendCapUsd) return deny(402, `spend cap $${o.spendCapUsd} reached`);
    const up = o.upstream ?? { protocol: 'https:' as const, host: 'api.anthropic.com', port: 443 };
    if (!o.upstream && !o.allowlist.model.includes(up.host)) return deny(403, `${up.host} is not in the model allowlist`);

    const forward = async (): Promise<void> => {
      if (req.destroyed || res.writableEnded) return; // room gave up while queued
      // Re-check after waiting in the queue: earlier calls may have spent the budget.
      if (capExceeded || spentUsd >= o.spendCapUsd) return deny(402, `spend cap $${o.spendCapUsd} reached`);
      let pinned: LookupFunction | undefined;
      if (!o.upstream) {
        const addrs = await lookup(up.host).catch(() => [] as string[]);
        if (addrs.length === 0 || addrs.some(guard)) return deny(403, `${up.host} resolves to a forbidden address`);
        const family = isIP(addrs[0]!);
        pinned = (_h, _opts, cb) => cb(null, addrs[0]!, family);
      }
      const headers: OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(req.headers)) if (!HOP_HEADERS.has(k) && v !== undefined) headers[k] = v;
      headers.host = up.port === 443 || up.port === 80 ? up.host : `${up.host}:${up.port}`;
      headers['accept-encoding'] = 'identity';
      headers[o.credential!.header.toLowerCase()] = o.credential!.value;
      usage.requests++;
      note({ kind: 'allow', role, target: `${up.host}${target}`, reason: route === 'messages' ? 'model relay' : 'token count relay' });
      const billable = route === 'messages';
      const send = up.protocol === 'https:' ? httpsRequest : httpRequest;

      await new Promise<void>((done) => {
        let settled = false;
        let complete = false;
        let idle = false;
        const settle = () => {
          if (!settled) {
            settled = true;
            done();
          }
        };
        const unmetered = (cause: string) => {
          if (billable) closeUnmetered(idle ? 'the model call timed out' : cause);
        };
        const upstreamReq = send(
          { host: up.host, port: up.port, method: 'POST', path: target, headers, servername: up.host, ...(pinned ? { lookup: pinned } : {}) },
          (upRes) => {
            const outHeaders: OutgoingHttpHeaders = {};
            for (const [k, v] of Object.entries(upRes.headers)) if (!HOP_HEADERS.has(k) && v !== undefined) outHeaders[k] = v;
            res.writeHead(upRes.statusCode ?? 502, outHeaders);
            const ok = (upRes.statusCode ?? 500) < 400;
            const meter = new UsageMeter(String(upRes.headers['content-type'] ?? ''));
            const dropped = () => {
              if (complete) return;
              complete = true;
              if (ok) unmetered('the model response ended early');
              res.destroy(); // end the room's request instead of leaving it hanging
              settle();
            };
            upRes.on('data', (d: Buffer) => meter.push(d));
            upRes.on('end', () => {
              if (complete) return;
              complete = true;
              if (billable) charge(meter.finish(), ok);
              settle();
            });
            upRes.on('aborted', dropped);
            upRes.on('error', dropped);
            upRes.on('close', () => {
              if (!upRes.complete) dropped();
            });
            upRes.pipe(res);
          },
        );
        upstreamReq.on('error', () => {
          if (complete) return;
          complete = true;
          unmetered('the connection to the model failed'); // the request may have reached upstream: billing unknown
          if (!res.headersSent) {
            res.writeHead(502, { 'content-type': 'application/json', connection: 'close' });
            res.end(JSON.stringify({ error: { type: 'verifact_proxy', message: 'upstream connection failed' } }));
          } else {
            res.destroy();
          }
          settle();
        });
        // A silent upstream must not wedge the serialized queue.
        upstreamReq.setTimeout(o.upstreamTimeoutMs ?? 600_000, () => {
          idle = true;
          upstreamReq.destroy(new Error('upstream idle timeout'));
        });
        res.on('close', () => {
          if (complete) return;
          complete = true; // room disconnected mid-call: stop upstream, billing unknown
          unmetered('the room went away before the model answered');
          upstreamReq.destroy();
          settle();
        });
        req.pipe(upstreamReq);
      });
    };

    // At most one model call in flight per proxy, so a burst can overshoot the cap by one call at most.
    modelQueue = modelQueue.then(forward, forward).catch(() => undefined);
  });

  server.on('connect', (req: IncomingMessage, client: Duplex, head: Buffer) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => client.destroy());
    const target = req.url ?? '';
    const role = roleOf(req.headers);
    const deny = (status: 403 | 407 | 502, reason: string) => {
      note({ kind: 'deny', role: role ?? 'unauthenticated', target, reason });
      const text = status === 403 ? 'Forbidden' : status === 407 ? 'Proxy Authentication Required' : 'Bad Gateway';
      client.end(`HTTP/1.1 ${status} ${text}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    };
    if (!role) return deny(407, 'missing or invalid session token');
    if (role !== 'prep') return deny(403, `${role} rooms may not open tunnels`);
    const m = /^([a-z0-9.-]+):(\d{1,5})$/i.exec(target);
    if (!m) return deny(403, 'malformed CONNECT target');
    const host = m[1]!.toLowerCase();
    const port = Number(m[2]);
    if (isIP(host) !== 0) return deny(403, 'raw IP destinations are not allowed');
    if (!tunnelPorts.includes(port)) return deny(403, `port ${port} is not allowed`);
    if (!o.allowlist.packages.includes(host)) return deny(403, `${host} is not in the package allowlist`);
    void (async () => {
      const addrs = await lookup(host).catch(() => [] as string[]);
      if (addrs.length === 0 || addrs.some(guard)) return deny(403, `${host} resolves to a forbidden address`);
      const upstream = connect({ host: addrs[0]!, port, timeout: 15_000 });
      sockets.add(upstream);
      upstream.on('close', () => sockets.delete(upstream));
      upstream.once('connect', () => {
        upstream.setTimeout(0);
        note({ kind: 'allow', role, target: `${host}:${port}`, reason: 'package tunnel' });
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
      upstream.on('error', () => {
        if (client.writable) deny(502, 'tunnel upstream failed');
        upstream.destroy();
      });
    })();
  });

  const listenHost = o.listenHost ?? '127.0.0.1';
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, listenHost, () => resolve());
  });
  const { port } = server.address() as AddressInfo;

  return {
    host: listenHost,
    port,
    get spentUsd() {
      return spentUsd;
    },
    get capExceeded() {
      return capExceeded;
    },
    get unmetered() {
      return unmeteredCause;
    },
    get usage() {
      return { ...usage };
    },
    get events() {
      return events;
    },
    issueToken(role: RoomRole): string {
      if (role === 'judge') throw new VfError('judge rooms are offline and never receive a proxy session token');
      const t = randomBytes(32).toString('hex');
      tokens.set(t, role);
      return t;
    },
    revokeToken(token: string) {
      tokens.delete(token);
    },
    close: () =>
      new Promise<void>((resolve) => {
        tokens.clear();
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

const MODEL_PATHS: Record<string, 'messages' | 'count_tokens'> = {
  '/v1/messages': 'messages',
  '/v1/messages/count_tokens': 'count_tokens',
};

/**
 * Only `POST /v1/messages` and `POST /v1/messages/count_tokens` (optional simple query such as
 * `?beta=true`) may carry the host credential. Any `..`, percent-encoded dot, backslash, fragment,
 * or other path is refused before anything is sent upstream.
 */
function modelRoute(method: string | undefined, target: string): 'messages' | 'count_tokens' | null {
  if (method !== 'POST') return null;
  if (target.includes('..') || /%2e/i.test(target) || target.includes('\\') || target.includes('#')) return null;
  const q = target.indexOf('?');
  const path = q === -1 ? target : target.slice(0, q);
  const query = q === -1 ? '' : target.slice(q + 1);
  if (!/^[A-Za-z0-9_.=&-]*$/.test(query)) return null;
  return MODEL_PATHS[path] ?? null;
}

function candidateTokens(h: IncomingHttpHeaders): string[] {
  const out: string[] = [];
  const bearer = (v: string | undefined) => /^Bearer\s+(\S+)$/i.exec(v ?? '')?.[1];
  const pa = h['proxy-authorization'];
  const b = bearer(pa);
  if (b) out.push(b);
  const basic = /^Basic\s+(\S+)$/i.exec(pa ?? '')?.[1];
  if (basic) {
    const decoded = Buffer.from(basic, 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    if (i >= 0) out.push(decoded.slice(i + 1));
  }
  const a = bearer(h.authorization);
  if (a) out.push(a);
  const k = h['x-api-key'];
  if (typeof k === 'string') out.push(k);
  return out.filter((t) => /^[0-9a-f]{64}$/.test(t));
}

// ---------- usage metering ----------

interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
}

const USAGE_FIELDS = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'] as const;

/** Extracts Anthropic `usage` from a JSON body or an SSE stream (cumulative fields: max wins). */
class UsageMeter {
  private readonly sse: boolean;
  private buf = '';
  private size = 0;
  private overflow = false;
  private found: Usage | null = null;

  constructor(contentType: string) {
    this.sse = contentType.includes('text/event-stream');
  }

  push(chunk: Buffer): void {
    this.size += chunk.length;
    if (this.size > MAX_METER_BYTES && !this.sse) {
      this.overflow = true;
      return;
    }
    this.buf += chunk.toString('utf8');
    if (this.sse) {
      const lines = this.buf.split('\n');
      this.buf = lines.pop() ?? '';
      for (const line of lines) this.sseLine(line);
    }
  }

  finish(): Usage | null {
    if (this.sse) {
      if (this.buf) this.sseLine(this.buf);
      return this.found;
    }
    if (this.overflow) return null;
    try {
      const body: unknown = JSON.parse(this.buf);
      this.merge((body as { usage?: unknown }).usage);
    } catch {
      return null;
    }
    return this.found;
  }

  private sseLine(line: string): void {
    const m = /^data:\s*(.*)$/.exec(line.trim());
    if (!m) return;
    try {
      const ev = JSON.parse(m[1]!) as { type?: string; usage?: unknown; message?: { usage?: unknown } };
      this.merge(ev.message?.usage);
      this.merge(ev.usage);
    } catch {
      /* non-JSON keepalive */
    }
  }

  private merge(u: unknown): void {
    if (typeof u !== 'object' || u === null) return;
    const rec = u as Record<string, unknown>;
    const next: Usage = this.found ?? { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    let any = false;
    for (const f of USAGE_FIELDS) {
      const v = rec[f];
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        next[f] = Math.max(next[f], v);
        any = true;
      }
    }
    if (any) this.found = next;
  }
}
