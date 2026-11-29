import { describe, expect, it } from 'vitest';
import { VERDICT_SCHEMA, parseVerdict } from '../../src/judge/verdict-parser.js';
import type { TestResult } from '../../src/judge/verdict-parser.js';
import { redactForRetry } from '../../src/judge/retry-redactor.js';

const NONCE = 'a'.repeat(64);
const r = (id: string, kind: 'visible' | 'hidden', exitCode: number | null = 0, timedOut = false, label = `req ${id}`): TestResult => ({
  id,
  kind,
  requirementLabel: label,
  exitCode,
  timedOut,
});
const verdict = (results: TestResult[], over: Record<string, unknown> = {}) =>
  JSON.stringify({
    schema: VERDICT_SCHEMA,
    nonce: NONCE,
    expectedVisibleCount: 1,
    executedVisibleCount: results.filter((x) => x.kind === 'visible').length,
    expectedHiddenCount: 2,
    executedHiddenCount: results.filter((x) => x.kind === 'hidden').length,
    results,
    ...over,
  });
const parse = (json: string | null, extra: Partial<Parameters<typeof parseVerdict>[0]> = {}) =>
  parseVerdict({ verdictJson: json, nonce: NONCE, expectedVisible: 1, expectedHidden: 2, ...extra });

const all = [r('v1', 'visible'), r('h1', 'hidden'), r('h2', 'hidden')];

describe('parseVerdict', () => {
  it('passes only with the right nonce, exact counts, and every check exiting 0', () => {
    expect(parse(verdict(all))).toMatchObject({ verdict: 'pass', results: all });
  });

  it('fails when counts and nonce match but a check fails or times out', () => {
    expect(parse(verdict([r('v1', 'visible'), r('h1', 'hidden', 1), r('h2', 'hidden')])).verdict).toBe('fail');
    expect(parse(verdict([r('v1', 'visible'), r('h1', 'hidden', null, true), r('h2', 'hidden')])).verdict).toBe('fail');
  });

  it.each([
    ['missing verdict file', null],
    ['empty file', ''],
    ['corrupt JSON', '{"schema":'],
    ['forged stdout prose', 'VERDICT: PASS'],
    ['approved prose', 'approved'],
    ['array', '[]'],
    ['wrong nonce', verdict(all, { nonce: 'b'.repeat(64) })],
    ['nonce of a different length', verdict(all, { nonce: 'a'.repeat(63) })],
    ['missing nonce', verdict(all, { nonce: undefined })],
    ['wrong schema', verdict(all, { schema: 'verifact.judge-verdict/v0' })],
    ['unknown top-level key', verdict(all, { verdict: 'pass' })],
    ['executed hidden count below expected', verdict([r('v1', 'visible'), r('h1', 'hidden')])],
    ['expected count rewritten in the file', verdict([r('v1', 'visible'), r('h1', 'hidden')], { expectedHiddenCount: 1 })],
    ['executed count that lies about results', verdict(all, { executedHiddenCount: 3 })],
    ['duplicate result ids', verdict([r('v1', 'visible'), r('h1', 'hidden'), r('h1', 'hidden')])],
    ['result with an extra key', verdict([r('v1', 'visible'), { ...r('h1', 'hidden'), passed: true } as TestResult, r('h2', 'hidden')])],
    ['non-integer exit code', verdict([r('v1', 'visible'), r('h1', 'hidden', 0.5), r('h2', 'hidden')])],
    ['string exit code', verdict([r('v1', 'visible'), { ...r('h1', 'hidden'), exitCode: '0' } as unknown as TestResult, r('h2', 'hidden')])],
  ])('is could_not_check (never pass) on %s', (_n, json) => {
    expect(parse(json as string | null).verdict).toBe('could_not_check');
  });

  it('is could_not_check on a reported room error or patch failure even with a valid file', () => {
    expect(parse(verdict(all), { error: 'patch did not apply' }).verdict).toBe('could_not_check');
  });

  it('Defect M: is could_not_check with zero hidden tests, even if every visible check exited 0', () => {
    const visibleOnly = JSON.stringify({
      schema: VERDICT_SCHEMA,
      nonce: NONCE,
      expectedVisibleCount: 1,
      executedVisibleCount: 1,
      expectedHiddenCount: 0,
      executedHiddenCount: 0,
      results: [r('v1', 'visible')],
    });
    const p = parseVerdict({ verdictJson: visibleOnly, nonce: NONCE, expectedVisible: 1, expectedHidden: 0 });
    expect(p.verdict).toBe('could_not_check');
    expect(p.reason).toMatch(/hidden/i);
  });

  it('Defect M: a visible-only run can still report a real visible failure as fail', () => {
    const visibleFail = JSON.stringify({
      schema: VERDICT_SCHEMA,
      nonce: NONCE,
      expectedVisibleCount: 1,
      executedVisibleCount: 1,
      expectedHiddenCount: 0,
      executedHiddenCount: 0,
      results: [r('v1', 'visible', 1)],
    });
    expect(parseVerdict({ verdictJson: visibleFail, nonce: NONCE, expectedVisible: 1, expectedHidden: 0 }).verdict).toBe('fail');
  });

  it('is could_not_check when there are zero checks in total', () => {
    expect(parseVerdict({ verdictJson: verdict([], { expectedVisibleCount: 0, expectedHiddenCount: 0 }), nonce: NONCE, expectedVisible: 0, expectedHidden: 0 }).verdict).toBe('could_not_check');
  });

  it('is could_not_check on an oversized file', () => {
    expect(parse(`${verdict(all)}${' '.repeat(2 * 1024 * 1024)}`).verdict).toBe('could_not_check');
  });
});

describe('redactForRetry', () => {
  const CANARY = 'VF-CANARY-7f3a';
  it('returns only unmet requirement labels and coarse categories', () => {
    const parsed = parse(
      verdict([r('v1', 'visible', 2, false, 'lint passes'), r('h1', 'hidden', 1, false, 'adds two numbers'), r('h2', 'hidden', null, true, 'handles big input')]),
    );
    expect(parsed.verdict).toBe('fail');
    expect(redactForRetry(parsed)).toEqual({
      verdict: 'fail',
      unmet: [
        { requirementLabel: 'lint passes', failureCategory: 'exit_nonzero' },
        { requirementLabel: 'adds two numbers', failureCategory: 'assertion_failed' },
        { requirementLabel: 'handles big input', failureCategory: 'timeout' },
      ],
    });
  });

  it('never leaks test ids, filenames, logs, expected values, or reasons (canary)', () => {
    const parsed = {
      verdict: 'fail' as const,
      reason: `expected 42 got 41 in hidden-tests/${CANARY}.test.js`,
      results: [{ ...r(`${CANARY}-id`, 'hidden', 1, false, 'adds two numbers'), stdout: CANARY, stack: `at ${CANARY}` } as TestResult],
      logs: [{ id: 'h1', stdout: CANARY, stderr: `AssertionError: expected ${CANARY}` }],
    };
    const out = JSON.stringify(redactForRetry(parsed));
    expect(out).not.toContain(CANARY);
    expect(out).not.toContain('42');
    expect(out).toContain('adds two numbers');
  });

  it('reports could_not_check with no detail at all', () => {
    expect(redactForRetry(parse('VERDICT: PASS'))).toEqual({ verdict: 'could_not_check', unmet: [] });
  });

  it('strips newlines and control characters and caps label length', () => {
    const parsed = parse(verdict([r('v1', 'visible'), r('h1', 'hidden', 1, false, `line one\nline two\u0007${'x'.repeat(500)}`), r('h2', 'hidden')]));
    const label = redactForRetry(parsed).unmet[0]!.requirementLabel;
    expect(label.includes('\n') || label.includes('\u0007')).toBe(false);
    expect(label.length).toBeLessThanOrEqual(200);
  });
});
