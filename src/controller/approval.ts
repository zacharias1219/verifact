import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { screenDrafts } from '../examiner/examiner-room.js';
import type { ApprovalDecision, HiddenTestDraft, RejectedDraft } from '../examiner/examiner-room.js';
import type { RiskResult } from '../risk/risk-classifier.js';
import { safePath } from '../util/tar.js';
import { block, oneLine } from '../util/terminal.js';

/** One question to the person at the terminal. Null: the input is closed. */
export type Ask = (question: string) => Promise<string | null>;

const MAX_TRIES = 10;
const answerIs = (a: string, ...words: string[]) => words.includes(a.trim().toLowerCase());

export interface SuiteReview {
  drafts: HiddenTestDraft[];
  rejected: RejectedDraft[];
  warnings: string[];
  standingIds: ReadonlySet<string>;
}

function showSuite(r: SuiteReview, drafts: readonly HiddenTestDraft[], out: (l: string) => void): void {
  out(`Hidden tests waiting for your approval: ${drafts.length}. Nothing is saved until you approve.`);
  drafts.forEach((d, i) => {
    out('');
    out(`--- ${i + 1}/${drafts.length} ${d.id}${r.standingIds.has(d.id) ? ' [standing check]' : ''}`);
    out(`    requirement: ${oneLine(d.requirementLabel)}`);
    out(`    file: ${oneLine(d.filename)}`);
    for (const line of block(d.content).replace(/\n$/, '').split('\n')) out(`    | ${line}`);
  });
  if (r.rejected.length > 0) {
    out('');
    out(`Rejected drafts, NOT part of the suite (${r.rejected.length}):`);
    for (const x of r.rejected) out(`  rejected ${oneLine(x.id)}: ${oneLine(x.reason)}`);
  }
  if (r.warnings.length > 0) {
    out('');
    out('Warnings from the Examiner screen:');
    for (const w of r.warnings) out(`  warning ${oneLine(w)}`);
  }
  out('');
}

/**
 * The mandatory approval gate (AC-4). Only an explicit "a" approves. "e" writes the drafts to `reviewDir` (inside the
 * judge store, outside the repository) and commits what the person left there. Everything else rejects.
 */
export async function reviewHiddenTests(r: SuiteReview & { ask: Ask; out: (l: string) => void; reviewDir: string }): Promise<ApprovalDecision> {
  let drafts: HiddenTestDraft[] = r.drafts;
  let edited = false;
  try {
    for (let tries = 0; tries < MAX_TRIES; tries++) {
      showSuite(r, drafts, r.out);
      const a = await r.ask('Approve these hidden tests? [a]pprove, [e]dit, [r]eject: ');
      if (a !== null && answerIs(a, 'a', 'approve')) return edited ? { action: 'approve_with_edits', tests: drafts } : { action: 'approve' };
      if (a === null || !answerIs(a, 'e', 'edit')) return { action: 'reject' };
      if (!existsSync(r.reviewDir)) writeReview(r.reviewDir, drafts);
      r.out(`Edit the test files under ${r.reviewDir} (remove an entry from drafts.json to drop a test).`);
      for (;;) {
        if ((await r.ask('Press Enter when you are done, or type r to reject: ')) === null) return { action: 'reject' };
        try {
          const screened = screenDrafts({ tests: readReview(r.reviewDir) });
          if (screened.rejected.length === 0) {
            drafts = screened.drafts;
            edited = true;
            break;
          }
          for (const x of screened.rejected) r.out(`  not accepted ${oneLine(x.id)}: ${oneLine(x.reason)}`);
        } catch (e) {
          r.out(`  not accepted: ${oneLine((e as Error).message)}`);
        }
        if (++tries >= MAX_TRIES) return { action: 'reject' };
      }
    }
    return { action: 'reject' };
  } finally {
    rmSync(r.reviewDir, { recursive: true, force: true });
  }
}

function writeReview(dir: string, drafts: readonly HiddenTestDraft[]): void {
  mkdirSync(join(dir, 'files'), { recursive: true, mode: 0o700 });
  for (const d of drafts) {
    const p = join(dir, 'files', ...safePath(d.filename).split('/'));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, d.content, { mode: 0o600 });
  }
  writeFileSync(join(dir, 'drafts.json'), `${JSON.stringify(drafts.map(({ id, requirementLabel, filename }) => ({ id, requirementLabel, filename })), null, 2)}\n`, { mode: 0o600 });
}

function readReview(dir: string): unknown[] {
  const index = JSON.parse(readFileSync(join(dir, 'drafts.json'), 'utf8')) as { filename?: unknown }[];
  if (!Array.isArray(index)) throw new Error('drafts.json must be a list');
  return index.map((d) => {
    const file = join(dir, 'files', ...safePath(String(d.filename)).split('/'));
    if (!lstatSync(file).isFile()) throw new Error(`${String(d.filename)} is not a file`);
    return { ...d, content: readFileSync(file, 'utf8') };
  });
}

/** AC-6: a High-risk patch reaches prep or the Judge only after the person types the word "approve". */
export async function reviewHighRisk(r: { risk: RiskResult; patch: string; ask: Ask | null; out: (l: string) => void }): Promise<boolean> {
  r.out('');
  r.out('HIGH-RISK patch. Reasons:');
  for (const reason of r.risk.reasons.slice(0, 40)) r.out(`  - ${oneLine(reason)}`);
  r.out(`Files (${r.risk.totals.files}, ${r.risk.totals.changedLines} changed lines):`);
  for (const f of r.risk.files) r.out(`  ${f.status.padEnd(8)} +${f.added} -${f.deleted} ${oneLine((f.newPath ?? f.oldPath)!)}`);
  for (const d of r.risk.dependencyChanges) {
    r.out(`Package diff of ${oneLine(d.file)} (${d.ecosystem}):`);
    for (const l of d.removed) r.out(`  - ${oneLine(l)}`);
    for (const l of d.added) r.out(`  + ${oneLine(l)}`);
    if (d.truncated) r.out('  (summary cut off: type "diff" to see all of it)');
  }
  if (r.risk.files.length === 0) r.out('The patch could not be read file by file: type "diff" to see it.');
  if (!r.ask) {
    r.out('No interactive terminal: the patch is not approved.');
    return false;
  }
  for (let tries = 0; tries < MAX_TRIES; tries++) {
    const a = await r.ask('Type "approve" to approve the Judge run of this High-Risk patch ("diff" shows it; anything else refuses): ');
    if (a !== null && answerIs(a, 'diff')) {
      r.out(block(r.patch));
      continue;
    }
    return a !== null && answerIs(a, 'approve');
  }
  return false;
}
