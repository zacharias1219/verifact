import { rmSync } from 'node:fs';
import { exportCommit } from '../git/snapshot.js';
import type { Snapshot } from '../git/snapshot.js';
import type { Policy } from '../policy/policy.js';
import type { CommandRunner } from '../util/exec.js';
import { scanTree } from './secret-scanner.js';
import type { Finding } from './secret-scanner.js';

export type PrecopyResult =
  | { verdict: 'ok'; snapshot: Snapshot; suppressed: number }
  | { verdict: 'could_not_check'; reason: string; findings: Finding[] };

/**
 * AC-3: export the committed files of `ref`, scan all of them, and only hand back a snapshot when nothing
 * is found. On any finding the export is deleted so nothing can be copied into a room.
 */
export async function prepareStartingSnapshot(o: {
  repo: string;
  ref: string;
  dest: string;
  runner: CommandRunner;
  policy: Pick<Policy, 'secretScanAllowlist'>;
}): Promise<PrecopyResult> {
  const snapshot = await exportCommit(o);
  const scan = scanTree(snapshot.dir, snapshot.files.map((f) => f.path), { allowlist: o.policy.secretScanAllowlist });
  if (scan.findings.length > 0) {
    rmSync(snapshot.dir, { recursive: true, force: true });
    return {
      verdict: 'could_not_check',
      reason: `pre-copy secret scan found ${scan.findings.length} issue(s) in committed files at ${snapshot.commit}`,
      findings: scan.findings,
    };
  }
  return { verdict: 'ok', snapshot, suppressed: scan.suppressed };
}
