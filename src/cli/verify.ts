import { existsSync } from 'node:fs';
import { VfError } from '../errors.js';
import { keyIdOf, loadPublicKey } from '../crypto/signer.js';
import { assertTaskId, verifyRecordBundle } from '../records/record-bundle.js';
import { findGitRoot, resolveHostStore } from '../store/host-store.js';
import type { CliContext } from './main.js';

export async function verifyCommand(taskId: string, ctx: CliContext): Promise<number> {
  assertTaskId(taskId);
  const repo = await findGitRoot(ctx.cwd, ctx.runner);
  const store = resolveHostStore(repo, ctx);
  if (!existsSync(store.root)) throw new VfError(`no judge store for ${repo}; run \`vf init\` first`);
  const publicKeyPem = loadPublicKey(store);
  const result = verifyRecordBundle({ recordsDir: store.dirs.records, taskId, publicKeyPem });
  if (result.ok) {
    ctx.out(`VERIFIED ${taskId}: signature and artifact digests intact (key ${keyIdOf(publicKeyPem).slice(0, 16)})`);
    return 0;
  }
  ctx.err(`FAILED ${taskId}: record bundle did not verify`);
  for (const r of result.reasons) ctx.err(`  - ${r}`);
  return 1;
}
