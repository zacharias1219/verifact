import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPublicKey, sha256Hex } from '../crypto/signer.js';
import { VfError } from '../errors.js';
import { readTaskRecord } from '../records/task-record.js';
import { oneLine } from '../util/terminal.js';
import type { CliContext } from './main.js';
import { openStore } from './store.js';

/**
 * Apply a vetted patch to the working tree: only from a record that verifies and says `pass`, and only onto the commit
 * the verdict was about. Nothing is committed, merged, or pushed, and no hook runs. The host's line-ending settings
 * apply, so the files look like the rest of the work tree.
 */
export async function applyCommand(taskId: string, ctx: CliContext): Promise<number> {
  const { repo, store } = await openStore(ctx);
  const { payload, artifacts, dir } = readTaskRecord(store, taskId, loadPublicKey(store));
  if (payload.verdict !== 'pass') throw new VfError(`task ${taskId} cannot be applied: its verdict is ${payload.verdict}, not pass`);
  const signed = artifacts['patch.diff']?.sha256;
  if (!signed || signed !== payload.patchSha256) throw new VfError(`task ${taskId} cannot be applied: the record signs no patch for its verdict`);
  // Read once and check the bytes that are applied, not the file as it may be a moment later.
  const patch = readFileSync(join(dir, 'patch.diff'));
  if (sha256Hex(patch) !== signed) throw new VfError(`record ${taskId} does not verify: patch.diff changed while it was read`);

  const git = (args: string[]) => ctx.runner('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', repo, ...args], { timeoutMs: 120_000 });
  const head = (await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).stdout.trim();
  if (head !== payload.startingCommit) {
    throw new VfError(`HEAD is ${head.slice(0, 12) || 'unknown'}, but task ${taskId} was verified on ${payload.startingCommit.slice(0, 12)}; check that commit out, or run the task again`);
  }
  const stage = mkdtempSync(join(tmpdir(), 'vf-apply-'));
  try {
    const file = join(stage, 'patch.diff');
    writeFileSync(file, patch);
    for (const args of [['apply', '--check', '--whitespace=nowarn', '--', file], ['apply', '--whitespace=nowarn', '--', file]]) {
      const r = await git(args);
      if (r.code !== 0) throw new VfError(`the patch does not apply to the working tree, which was left unchanged: ${oneLine(r.stderr.trim().split('\n')[0] ?? '')}`);
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  ctx.out(`Applied task ${taskId} to ${repo}:`);
  for (const f of payload.files) ctx.out(`  ${f.status.padEnd(8)} ${oneLine(f.path)}`);
  ctx.out('Nothing was committed, merged, or pushed. Review the change before you commit it.');
  return 0;
}
