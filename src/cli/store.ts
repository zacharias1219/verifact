import { existsSync } from 'node:fs';
import { VfError } from '../errors.js';
import { findGitRoot, resolveHostStore } from '../store/host-store.js';
import type { HostStorePaths } from '../store/host-store.js';
import type { CliContext } from './main.js';

/** The repository the command was started in, and its judge store, which must already exist. */
export async function openStore(ctx: CliContext): Promise<{ repo: string; store: HostStorePaths }> {
  const repo = await findGitRoot(ctx.cwd, ctx.runner);
  const store = resolveHostStore(repo, ctx);
  if (!existsSync(store.root)) throw new VfError(`no judge store for ${repo}; run \`vf init\` first`);
  return { repo, store };
}
