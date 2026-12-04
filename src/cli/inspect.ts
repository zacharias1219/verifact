import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshotVisibleChecks } from '../checks/visible-checks.js';
import { keyIdOf, loadPublicKey } from '../crypto/signer.js';
import { reportIdleChecks, reviewPendingChecks } from '../mistakes/review.js';
import { loadPolicy } from '../policy/policy.js';
import { readTaskRecord } from '../records/task-record.js';
import { block } from '../util/terminal.js';
import type { CliContext } from './main.js';
import { openStore } from './store.js';

export async function inspectCommand(taskId: string, ctx: CliContext): Promise<number> {
  const { store } = await openStore(ctx);
  const publicKeyPem = loadPublicKey(store);
  const { dir } = readTaskRecord(store, taskId, publicKeyPem); // nothing is shown from a record that does not verify
  ctx.out(`Signature verified: record and artifact digests intact (key ${keyIdOf(publicKeyPem).slice(0, 16)})`);
  ctx.out(`Record: ${dir}`);
  ctx.out('');
  ctx.out(block(readFileSync(join(dir, 'proof.md'), 'utf8')));
  await reviewPendingChecks({ store, ask: ctx.ask ?? null, out: ctx.out });
  const stage = mkdtempSync(join(tmpdir(), 'vf-inspect-'));
  try {
    const { checks } = snapshotVisibleChecks(store.dirs.checks, join(stage, 'checks'));
    reportIdleChecks({ store, publicKeyPem, policy: loadPolicy(store.policyFile), visibleChecks: checks, out: ctx.out });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return 0;
}
