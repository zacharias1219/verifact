import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY, parsePolicy } from '../../src/policy/policy.js';

describe('policy engine', () => {
  it('ships the frozen spec defaults', () => {
    expect(DEFAULT_POLICY).toEqual({
      version: 1,
      maxAttempts: 3,
      builderTimeoutSec: 600,
      judgeTimeoutSec: 300,
      spendCapUsd: 2.5,
      staleCheckThreshold: 20,
      egressAllowlist: {
        model: ['api.anthropic.com'],
        packages: ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org'],
      },
      priceUsdPerMTok: { input: 15, output: 75 },
      secretScanAllowlist: [],
      riskHighGlobs: [],
    });
    expect(Object.isFrozen(DEFAULT_POLICY)).toBe(true);
    expect(Object.isFrozen(DEFAULT_POLICY.egressAllowlist.model)).toBe(true);
  });

  it('upgrades a PR #1 policy.json (no egress or price fields) with the defaults', () => {
    const legacy = { version: 1, maxAttempts: 2, builderTimeoutSec: 600, judgeTimeoutSec: 300, spendCapUsd: 1, staleCheckThreshold: 20 };
    const p = parsePolicy(JSON.stringify(legacy));
    expect(p.maxAttempts).toBe(2);
    expect(p.egressAllowlist).toEqual(DEFAULT_POLICY.egressAllowlist);
    expect(p.priceUsdPerMTok).toEqual(DEFAULT_POLICY.priceUsdPerMTok);
  });

  it('accepts secret-scan allowlist digests and High-risk globs (PR #3)', () => {
    const p = parsePolicy(JSON.stringify({ ...DEFAULT_POLICY, secretScanAllowlist: ['A'.repeat(64)], riskHighGlobs: ['src/feature/**', '*.graphql'] }));
    expect(p.secretScanAllowlist).toEqual(['a'.repeat(64)]);
    expect(p.riskHighGlobs).toEqual(['src/feature/**', '*.graphql']);
  });

  it.each([
    ['non-digest allowlist entry', { secretScanAllowlist: ['sk-ant-whatever'] }],
    ['allowlist not an array', { secretScanAllowlist: 'x' }],
    ['glob not an array', { riskHighGlobs: 'src/**' }],
    ['glob with traversal', { riskHighGlobs: ['../**'] }],
    ['empty glob', { riskHighGlobs: [''] }],
    ['glob with backslash', { riskHighGlobs: ['src\\**'] }],
  ])('fails closed on %s', (_n, patch) => {
    expect(() => parsePolicy(JSON.stringify({ ...DEFAULT_POLICY, ...patch }))).toThrow(/policy/i);
  });

  it('accepts a custom allowlist and normalizes host case', () => {
    const p = parsePolicy(JSON.stringify({ ...DEFAULT_POLICY, egressAllowlist: { model: ['API.Anthropic.com'], packages: [] } }));
    expect(p.egressAllowlist).toEqual({ model: ['api.anthropic.com'], packages: [] });
  });

  it.each([
    ['raw IPv4', '1.2.3.4'],
    ['raw IPv6', '::1'],
    ['metadata IP', '169.254.169.254'],
    ['localhost', 'localhost'],
    ['wildcard', '*.npmjs.org'],
    ['host with port', 'registry.npmjs.org:443'],
    ['URL', 'https://pypi.org'],
    ['single label', 'intranet'],
    ['empty label', 'a..b.com'],
    ['dot localhost', 'evil.localhost'],
  ])('rejects allowlist entry %s', (_n, host) => {
    expect(() => parsePolicy(JSON.stringify({ ...DEFAULT_POLICY, egressAllowlist: { model: [host], packages: [] } }))).toThrow(/policy/i);
  });

  it.each([
    ['allowlist not an object', { egressAllowlist: [] }],
    ['allowlist unknown key', { egressAllowlist: { model: [], packages: [], judge: ['x.com'] } }],
    ['allowlist entry not a string', { egressAllowlist: { model: [1], packages: [] } }],
    ['zero price', { priceUsdPerMTok: { input: 0, output: 75 } }],
    ['missing price', { priceUsdPerMTok: { input: 15 } }],
    ['extra price key', { priceUsdPerMTok: { input: 15, output: 75, cache: 1 } }],
  ])('fails closed on %s', (_n, patch) => {
    expect(() => parsePolicy(JSON.stringify({ ...DEFAULT_POLICY, ...patch }))).toThrow(/policy/i);
  });

  it('round-trips the default policy', () => {
    expect(parsePolicy(JSON.stringify(DEFAULT_POLICY))).toEqual(DEFAULT_POLICY);
  });

  it('accepts stricter user values', () => {
    const p = parsePolicy(JSON.stringify({ ...DEFAULT_POLICY, maxAttempts: 1, spendCapUsd: 0.5 }));
    expect(p.maxAttempts).toBe(1);
    expect(p.spendCapUsd).toBe(0.5);
  });

  it.each([
    ['invalid JSON', '{not json'],
    ['array', '[]'],
    ['null', 'null'],
    ['missing field', JSON.stringify({ ...DEFAULT_POLICY, maxAttempts: undefined })],
    ['unknown field', JSON.stringify({ ...DEFAULT_POLICY, skipJudge: true })],
    ['wrong version', JSON.stringify({ ...DEFAULT_POLICY, version: 2 })],
    ['zero attempts', JSON.stringify({ ...DEFAULT_POLICY, maxAttempts: 0 })],
    ['fractional attempts', JSON.stringify({ ...DEFAULT_POLICY, maxAttempts: 1.5 })],
    ['string timeout', JSON.stringify({ ...DEFAULT_POLICY, judgeTimeoutSec: '300' })],
    ['negative spend', JSON.stringify({ ...DEFAULT_POLICY, spendCapUsd: -1 })],
    ['zero spend', JSON.stringify({ ...DEFAULT_POLICY, spendCapUsd: 0 })],
    ['zero stale threshold', JSON.stringify({ ...DEFAULT_POLICY, staleCheckThreshold: 0 })],
  ])('fails closed on %s', (_name, text) => {
    expect(() => parsePolicy(text)).toThrow(/policy/i);
  });
});
