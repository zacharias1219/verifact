import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { VfError } from '../errors.js';
import type { RejectedDraft } from '../examiner/examiner-room.js';
import type { TestResult, Verdict } from '../judge/verdict-parser.js';
import type { RiskLevel } from '../risk/risk-classifier.js';
import type { HostStorePaths } from '../store/host-store.js';
import { RECORD_FILE, assertTaskId, verifyRecordBundle } from './record-bundle.js';

export const TASK_KIND = 'verifact.task/v1';

export type AttemptOutcome = 'judged' | 'builder_failed' | 'builder_timeout' | 'no_changes' | 'not_approved' | 'halted';

export interface AttemptRecord {
  n: number;
  outcome: AttemptOutcome;
  detail: string;
  durationMs: number;
  risk: RiskLevel | null;
  riskReasons: string[];
  approval: 'not_required' | 'approved' | 'rejected';
  patchSha256: string | null;
  verdict: Verdict | null;
  results: TestResult[];
}

export interface FileSummary {
  path: string;
  status: string;
  added: number;
  deleted: number;
}

export interface TaskPayload {
  kind: typeof TASK_KIND;
  taskId: string;
  task: string;
  repoId: string;
  createdAt: string;
  finishedAt: string;
  durationMs: number;
  startingCommit: string;
  snapshotSha256: string | null;
  agent: string;
  verdict: Verdict;
  reason: string;
  /** Risk of the candidate patch the verdict is about; null when there is none. */
  risk: RiskLevel | null;
  files: FileSummary[];
  patchSha256: string | null;
  suiteDigest: string | null;
  requirements: { id: string; label: string; standing: boolean }[];
  visibleChecks: { id: string; label: string }[];
  checksDigest: string;
  examiner: { warnings: string[]; rejected: RejectedDraft[]; decision: 'approve' | 'approve_with_edits' | 'reject' | null };
  secretFindings: { path: string; line: number; ruleId: string }[];
  attempts: AttemptRecord[];
  limits: { maxAttempts: number; builderTimeoutSec: number; judgeTimeoutSec: number; spendCapUsd: number };
  /** Estimated by the host proxy from the usage the model API reports, at the prices in policy.json. */
  /** `capReached` is about metered spend only; `unmetered` names a call whose cost is unknown (absent in older records). */
  cost: { spentUsd: number; requests: number; inputTokens: number; outputTokens: number; capReached: boolean; unmetered?: string | null };
  isolation: string[];
  checked: string[];
  unchecked: string[];
}

export interface TaskRecord {
  payload: TaskPayload;
  artifacts: Record<string, { sha256: string }>;
  dir: string;
}

/** A task record whose signature and every artifact digest verify. Anything else throws. */
export function readTaskRecord(store: HostStorePaths, taskId: string, publicKeyPem: string): TaskRecord {
  assertTaskId(taskId);
  const dir = join(store.dirs.records, taskId);
  if (!existsSync(dir)) throw new VfError(`no record for task ${taskId}`);
  const check = verifyRecordBundle({ recordsDir: store.dirs.records, taskId, publicKeyPem });
  if (!check.ok) throw new VfError(`record ${taskId} does not verify: ${check.reasons.join('; ')}`);
  const record = JSON.parse(readFileSync(join(dir, RECORD_FILE), 'utf8')) as { payload?: TaskPayload; artifacts: TaskRecord['artifacts'] };
  if (record.payload?.kind !== TASK_KIND || record.payload.taskId !== taskId) throw new VfError(`record ${taskId} is not a task record`);
  return { payload: record.payload, artifacts: record.artifacts, dir };
}

export type TaskListing = { taskId: string } & ({ ok: true; record: TaskRecord } | { ok: false; reason: string });

/** Every task record in the store, oldest first. Records that do not verify are listed as such, never trusted. */
export function listTaskRecords(store: HostStorePaths, publicKeyPem: string): TaskListing[] {
  if (!existsSync(store.dirs.records)) return [];
  const out: TaskListing[] = readdirSync(store.dirs.records)
    .filter((n) => n.startsWith('task-'))
    .sort()
    .map((taskId) => {
      try {
        return { taskId, ok: true as const, record: readTaskRecord(store, taskId, publicKeyPem) };
      } catch (e) {
        return { taskId, ok: false as const, reason: (e as Error).message };
      }
    });
  const when = (l: TaskListing) => (l.ok ? l.record.payload.createdAt : '');
  return out.sort((a, b) => (when(a) < when(b) ? -1 : when(a) > when(b) ? 1 : 0));
}

/** Every Judge run recorded in the store, oldest first. */
export function checkRuns(listings: readonly TaskListing[]): { results: TestResult[] }[] {
  return listings.flatMap((l) => (l.ok ? l.record.payload.attempts.filter((a) => a.results.length > 0).map((a) => ({ results: a.results })) : []));
}
