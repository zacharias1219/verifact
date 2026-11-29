import type { TestResult, Verdict } from './verdict-parser.js';

export type FailureCategory = 'assertion_failed' | 'timeout' | 'exit_nonzero';

export interface RetryHint {
  verdict: Verdict;
  /** Only the human-approved requirement label and a coarse category per unmet check. */
  unmet: { requirementLabel: string; failureCategory: FailureCategory }[];
}

const MAX_LABEL = 200;

/**
 * AC-7: what a failed Judge run may tell the Builder. Never test ids, filenames, sources, expected or
 * actual values, stack traces, logs, or the verdict reason. `could_not_check` carries no detail at all.
 */
export function redactForRetry(v: { verdict: Verdict; results: readonly TestResult[] }): RetryHint {
  if (v.verdict !== 'fail') return { verdict: v.verdict, unmet: [] };
  const seen = new Set<string>();
  const unmet: RetryHint['unmet'] = [];
  for (const r of v.results) {
    if (!r.timedOut && r.exitCode === 0) continue;
    const failureCategory: FailureCategory = r.timedOut ? 'timeout' : r.exitCode === 1 ? 'assertion_failed' : 'exit_nonzero';
    // eslint-disable-next-line no-control-regex
    const requirementLabel = String(r.requirementLabel).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, MAX_LABEL);
    const key = `${requirementLabel}\0${failureCategory}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unmet.push({ requirementLabel, failureCategory });
  }
  return { verdict: 'fail', unmet };
}
