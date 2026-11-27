import { resolveKeyMode } from '../crypto/key-seal.js';
import { ensureSigningKeys } from '../crypto/signer.js';
import { findGitRoot, initHostStore, resolveHostStore } from '../store/host-store.js';
import type { CliContext } from './main.js';

export async function initCommand(ctx: CliContext): Promise<number> {
  const repo = await findGitRoot(ctx.cwd, ctx.runner);
  const store = resolveHostStore(repo, ctx);
  resolveKeyMode(ctx.platform, ctx.env); // fail closed before creating anything
  initHostStore(store, repo, ctx.platform);
  const keys = await ensureSigningKeys(store, ctx);
  ctx.out(keys.created ? `VeriFact initialized for ${repo}` : `VeriFact already initialized for ${repo} (existing key kept)`);
  ctx.out(`  Judge store: ${store.root}`);
  ctx.out(`  Repo id: ${store.repoId}`);
  ctx.out(`  Key mode: ${keys.mode}`);
  ctx.out(`  Key id: ${keys.keyId}`);
  ctx.out(`  Policy: ${store.policyFile}`);
  return 0;
}
