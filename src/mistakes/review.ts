import type { Ask } from '../controller/approval.js';
import type { Policy } from '../policy/policy.js';
import { checkRuns, listTaskRecords } from '../records/task-record.js';
import type { HostStorePaths } from '../store/host-store.js';
import { block, oneLine } from '../util/terminal.js';
import { approvePending, discardPending, listPending, loadStandingChecks, staleChecks } from './mistakes.js';

/** The review prompt for candidate checks (`vf run` and `vf inspect`). Without an explicit answer one stays pending. */
export async function reviewPendingChecks(o: { store: HostStorePaths; ask: Ask | null; out: (line: string) => void }): Promise<void> {
  for (const c of listPending(o.store)) {
    o.out('');
    o.out(`Candidate check ${c.id}: "${oneLine(c.requirementLabel)}" failed ${c.failures} times in ${c.sourceTaskId}.`);
    for (const line of block(c.content).replace(/\n$/, '').split('\n')) o.out(`    | ${line}`);
    if (!o.ask) {
      o.out('  pending: approve it from an interactive terminal');
      continue;
    }
    const a = (await o.ask('Add this candidate check to every later suite? [a]pprove, [d]iscard, [s]kip: '))?.trim().toLowerCase();
    if (a === 'a' || a === 'approve') {
      approvePending(o.store, c.id);
      o.out('  approved as a standing check');
    } else if (a === 'd' || a === 'discard') {
      discardPending(o.store, c.id);
      o.out('  discarded');
    }
  }
}

/** Flag configured and standing checks that have not caught a failure for `staleCheckThreshold` runs in a row. */
export function reportIdleChecks(o: {
  store: HostStorePaths;
  publicKeyPem: string;
  policy: Pick<Policy, 'staleCheckThreshold'>;
  visibleChecks: readonly { id: string; requirementLabel: string }[];
  out: (line: string) => void;
}): void {
  const active = [...o.visibleChecks, ...loadStandingChecks(o.store)].map((c) => ({ id: c.id, label: c.requirementLabel }));
  for (const s of staleChecks({ runs: checkRuns(listTaskRecords(o.store, o.publicKeyPem)), active, threshold: o.policy.staleCheckThreshold })) {
    o.out(`Idle check: "${oneLine(s.label)}" (${s.id}) has run ${s.idleRuns} times in a row without catching a failure. Review whether it still earns its place.`);
  }
}
