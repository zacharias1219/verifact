import { readFileSync } from 'node:fs';
import { VfError } from '../errors.js';

export interface Policy {
  version: 1;
  maxAttempts: number;
  builderTimeoutSec: number;
  judgeTimeoutSec: number;
  spendCapUsd: number;
  staleCheckThreshold: number;
}

export const DEFAULT_POLICY: Readonly<Policy> = Object.freeze({
  version: 1,
  maxAttempts: 3,
  builderTimeoutSec: 600,
  judgeTimeoutSec: 300,
  spendCapUsd: 2.5,
  staleCheckThreshold: 20,
});

const INTEGER_FIELDS = ['maxAttempts', 'builderTimeoutSec', 'judgeTimeoutSec', 'staleCheckThreshold'] as const;
const KNOWN_FIELDS = new Set<string>(Object.keys(DEFAULT_POLICY));

/** Strictly parses host policy.json. Unknown, missing, or out-of-range fields fail closed. */
export function parsePolicy(text: string): Policy {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new VfError('policy.json is not valid JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new VfError('policy.json must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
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
  if (typeof spend !== 'number' || !Number.isFinite(spend) || spend <= 0) {
    throw new VfError('policy.json field "spendCapUsd" must be a positive number');
  }
  return {
    version: 1,
    maxAttempts: obj.maxAttempts as number,
    builderTimeoutSec: obj.builderTimeoutSec as number,
    judgeTimeoutSec: obj.judgeTimeoutSec as number,
    spendCapUsd: spend,
    staleCheckThreshold: obj.staleCheckThreshold as number,
  };
}

export function loadPolicy(file: string): Policy {
  return parsePolicy(readFileSync(file, 'utf8'));
}
