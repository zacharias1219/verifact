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
    });
    expect(Object.isFrozen(DEFAULT_POLICY)).toBe(true);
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
