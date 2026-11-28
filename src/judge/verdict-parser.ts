import { timingSafeEqual } from 'node:crypto';

export const VERDICT_SCHEMA = 'verifact.judge-verdict/v1';

export type Verdict = 'pass' | 'fail' | 'could_not_check';

export interface TestResult {
  id: string;
  kind: 'visible' | 'hidden';
  requirementLabel: string;
  exitCode: number | null;
  timedOut: boolean;
}

export interface ParsedVerdict {
  verdict: Verdict;
  reason: string;
  results: TestResult[];
}

const MAX_BYTES = 1024 * 1024;
const TOP_KEYS = ['executedHiddenCount', 'executedVisibleCount', 'expectedHiddenCount', 'expectedVisibleCount', 'nonce', 'results', 'schema'];
const RESULT_KEYS = ['exitCode', 'id', 'kind', 'requirementLabel', 'timedOut'];

/**
 * Strict AC-5 parser. Reads only the guard-written `verdict.json` (stdout and stderr are never consulted).
 * `pass` needs the exact per-run nonce, exact expected and executed counts, more than zero checks, and every
 * check exiting 0 without a timeout. Anything malformed or inconsistent is `could_not_check`, never `pass`.
 */
export function parseVerdict(input: { verdictJson: string | null; nonce: string; expectedVisible: number; expectedHidden: number; error?: string }): ParsedVerdict {
  const cnc = (reason: string): ParsedVerdict => ({ verdict: 'could_not_check', reason, results: [] });
  if (input.error) return cnc(input.error);
  const raw = input.verdictJson;
  if (raw === null || raw === '') return cnc('judge produced no verdict.json');
  if (Buffer.byteLength(raw) > MAX_BYTES) return cnc('verdict.json is too large');
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return cnc('verdict.json is not valid JSON');
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return cnc('verdict.json is not an object');
  const o = v as Record<string, unknown>;
  if (Object.keys(o).sort().join(',') !== TOP_KEYS.join(',')) return cnc('verdict.json has unexpected or missing fields');
  if (o.schema !== VERDICT_SCHEMA) return cnc('verdict.json has an unknown schema');
  if (typeof o.nonce !== 'string' || !sameSecret(o.nonce, input.nonce)) return cnc('verdict.json nonce does not match this run');
  const ints = ['expectedVisibleCount', 'executedVisibleCount', 'expectedHiddenCount', 'executedHiddenCount'] as const;
  for (const k of ints) if (!Number.isSafeInteger(o[k]) || (o[k] as number) < 0) return cnc(`verdict.json ${k} is invalid`);
  if (o.expectedVisibleCount !== input.expectedVisible || o.expectedHiddenCount !== input.expectedHidden) return cnc('verdict.json expected counts do not match the approved suite');
  if (o.executedVisibleCount !== input.expectedVisible || o.executedHiddenCount !== input.expectedHidden) return cnc('not every expected check was executed');
  if (!Array.isArray(o.results)) return cnc('verdict.json results is not an array');

  const results: TestResult[] = [];
  const ids = new Set<string>();
  for (const item of o.results as unknown[]) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return cnc('verdict.json has a malformed result');
    const r = item as Record<string, unknown>;
    if (Object.keys(r).sort().join(',') !== RESULT_KEYS.join(',')) return cnc('verdict.json result has unexpected or missing fields');
    if (typeof r.id !== 'string' || r.id === '' || ids.has(r.id)) return cnc('verdict.json result ids are missing or duplicated');
    if (r.kind !== 'visible' && r.kind !== 'hidden') return cnc('verdict.json result kind is invalid');
    if (typeof r.requirementLabel !== 'string') return cnc('verdict.json result label is invalid');
    if (!(r.exitCode === null || (Number.isSafeInteger(r.exitCode) && (r.exitCode as number) >= 0))) return cnc('verdict.json exit code is invalid');
    if (typeof r.timedOut !== 'boolean') return cnc('verdict.json timedOut is invalid');
    ids.add(r.id);
    results.push({ id: r.id, kind: r.kind, requirementLabel: r.requirementLabel, exitCode: r.exitCode as number | null, timedOut: r.timedOut });
  }
  const visible = results.filter((r) => r.kind === 'visible').length;
  const hidden = results.length - visible;
  if (visible !== o.executedVisibleCount || hidden !== o.executedHiddenCount) return cnc('verdict.json results disagree with its counts');
  if (results.length === 0) return cnc('no checks ran');

  const failed = results.filter((r) => r.timedOut || r.exitCode !== 0);
  // QA PR #4 defect M: visible checks pass on an exit code the code under test can forge. They may fail a
  // run, but a pass needs at least one hidden test vouched for by the harness's token-bound report.
  if (hidden === 0) {
    return failed.length > 0
      ? { verdict: 'fail', reason: `${failed.length} of ${results.length} visible checks failed`, results }
      : cnc('no hidden tests ran: visible exit codes alone cannot vouch for a pass');
  }
  return failed.length === 0
    ? { verdict: 'pass', reason: `all ${results.length} checks passed`, results }
    : { verdict: 'fail', reason: `${failed.length} of ${results.length} checks failed`, results };
}

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}
