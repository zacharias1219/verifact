import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { VfError } from '../errors.js';

export interface EgressAllowlist {
  /** Model API hosts the credential proxy may call on behalf of builder/examiner rooms. */
  model: string[];
  /** Package registry hosts prep rooms may tunnel to (CONNECT :443). */
  packages: string[];
}

export interface Policy {
  version: 1;
  maxAttempts: number;
  builderTimeoutSec: number;
  judgeTimeoutSec: number;
  spendCapUsd: number;
  staleCheckThreshold: number;
  egressAllowlist: EgressAllowlist;
  /**
   * Price used to estimate reported spend from response token usage. The default is a deliberately
   * high estimate; set your model's list prices here. Cache tokens are billed at the input rate.
   */
  priceUsdPerMTok: { input: number; output: number };
  /** SHA-256 digests of secret-scanner findings the user explicitly accepted (e.g. test fixtures). */
  secretScanAllowlist: string[];
  /** Extra path globs that escalate a patch to High risk. Cannot downgrade built-in High paths. */
  riskHighGlobs: string[];
}

const DEFAULT_EGRESS: EgressAllowlist = Object.freeze({
  model: Object.freeze(['api.anthropic.com']) as unknown as string[],
  packages: Object.freeze(['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org']) as unknown as string[],
});
const DEFAULT_PRICE = Object.freeze({ input: 15, output: 75 });

export const DEFAULT_POLICY: Readonly<Policy> = Object.freeze({
  version: 1,
  maxAttempts: 3,
  builderTimeoutSec: 600,
  judgeTimeoutSec: 300,
  spendCapUsd: 2.5,
  staleCheckThreshold: 20,
  egressAllowlist: DEFAULT_EGRESS,
  priceUsdPerMTok: DEFAULT_PRICE,
  secretScanAllowlist: Object.freeze([]) as unknown as string[],
  riskHighGlobs: Object.freeze([]) as unknown as string[],
});

const INTEGER_FIELDS = ['maxAttempts', 'builderTimeoutSec', 'judgeTimeoutSec', 'staleCheckThreshold'] as const;
const KNOWN_FIELDS = new Set<string>(Object.keys(DEFAULT_POLICY));
const HOST_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Plain DNS hostname with at least two labels; no IPs, ports, wildcards, schemes, or localhost. */
export function isAllowlistableHost(host: string): boolean {
  if (host.length > 253 || isIP(host) !== 0) return false;
  const labels = host.split('.');
  if (labels.length < 2 || !labels.every((l) => HOST_LABEL.test(l))) return false;
  return !(host === 'localhost' || host.endsWith('.localhost'));
}

/**
 * Strictly parses host policy.json. Unknown or out-of-range fields fail closed. Fields added
 * after PR #1 (`egressAllowlist`, `priceUsdPerMTok`) take their defaults when absent.
 */
export function parsePolicy(text: string): Policy {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new VfError('policy.json is not valid JSON');
  }
  if (!isPlainObject(raw)) throw new VfError('policy.json must be a JSON object');
  const obj = raw;
  for (const key of Object.keys(obj)) {
    if (!KNOWN_FIELDS.has(key)) throw new VfError(`policy.json has unknown field "${key}"`);
  }
  if (obj.version !== 1) throw new VfError('policy.json version must be 1');
  for (const f of INTEGER_FIELDS) {
    const v = obj[f];
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) {
      throw new VfError(`policy.json field "${f}" must be a positive integer`);
    }
  }
  const spend = obj.spendCapUsd;
  if (!isPositive(spend)) throw new VfError('policy.json field "spendCapUsd" must be a positive number');
  return {
    version: 1,
    maxAttempts: obj.maxAttempts as number,
    builderTimeoutSec: obj.builderTimeoutSec as number,
    judgeTimeoutSec: obj.judgeTimeoutSec as number,
    spendCapUsd: spend,
    staleCheckThreshold: obj.staleCheckThreshold as number,
    egressAllowlist: obj.egressAllowlist === undefined ? copyEgress(DEFAULT_EGRESS) : parseEgress(obj.egressAllowlist),
    priceUsdPerMTok: obj.priceUsdPerMTok === undefined ? { ...DEFAULT_PRICE } : parsePrice(obj.priceUsdPerMTok),
    secretScanAllowlist: obj.secretScanAllowlist === undefined ? [] : parseDigests(obj.secretScanAllowlist),
    riskHighGlobs: obj.riskHighGlobs === undefined ? [] : parseGlobs(obj.riskHighGlobs),
  };
}

function parseDigests(v: unknown): string[] {
  if (!Array.isArray(v)) throw new VfError('policy.json field "secretScanAllowlist" must be an array of SHA-256 digests');
  return v.map((d: unknown) => {
    if (typeof d !== 'string' || !/^[0-9a-f]{64}$/i.test(d)) throw new VfError('policy.json secretScanAllowlist entries must be 64-hex SHA-256 digests');
    return d.toLowerCase();
  });
}

function parseGlobs(v: unknown): string[] {
  if (!Array.isArray(v)) throw new VfError('policy.json field "riskHighGlobs" must be an array of path globs');
  return v.map((g: unknown) => {
    if (typeof g !== 'string' || !/^[A-Za-z0-9._*?/{},@+-]+$/.test(g) || g.split('/').includes('..') || g.startsWith('/')) {
      throw new VfError(`policy.json riskHighGlobs entry ${JSON.stringify(g)} must be a relative POSIX glob without ".."`);
    }
    return g;
  });
}

function parseEgress(v: unknown): EgressAllowlist {
  if (!isPlainObject(v)) throw new VfError('policy.json field "egressAllowlist" must be an object');
  for (const k of Object.keys(v)) {
    if (k !== 'model' && k !== 'packages') throw new VfError(`policy.json egressAllowlist has unknown key "${k}"`);
  }
  const list = (name: 'model' | 'packages'): string[] => {
    const arr = v[name];
    if (!Array.isArray(arr)) throw new VfError(`policy.json egressAllowlist.${name} must be an array of hostnames`);
    return arr.map((h: unknown) => {
      if (typeof h !== 'string') throw new VfError(`policy.json egressAllowlist.${name} entries must be strings`);
      const host = h.trim().toLowerCase();
      if (!isAllowlistableHost(host)) {
        throw new VfError(`policy.json egressAllowlist.${name} entry "${h}" must be a plain DNS hostname (no IPs, ports, wildcards, or localhost)`);
      }
      return host;
    });
  };
  return { model: list('model'), packages: list('packages') };
}

function parsePrice(v: unknown): { input: number; output: number } {
  if (!isPlainObject(v)) throw new VfError('policy.json field "priceUsdPerMTok" must be an object');
  const keys = Object.keys(v).sort();
  if (keys.join(',') !== 'input,output') throw new VfError('policy.json priceUsdPerMTok must have exactly "input" and "output"');
  if (!isPositive(v.input) || !isPositive(v.output)) throw new VfError('policy.json priceUsdPerMTok values must be positive numbers');
  return { input: v.input, output: v.output };
}

function copyEgress(e: EgressAllowlist): EgressAllowlist {
  return { model: [...e.model], packages: [...e.packages] };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isPositive(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

export function loadPolicy(file: string): Policy {
  return parsePolicy(readFileSync(file, 'utf8'));
}
