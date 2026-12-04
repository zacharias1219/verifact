import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VfError } from '../errors.js';
import type { CommandRunner } from '../util/exec.js';

/** No hooks, fsmonitor, or line-ending conversion, whatever the host git configuration says. */
export const EXACT_BYTES = [
  '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'core.autocrlf=false', '-c', 'core.eol=lf', '-c', 'core.attributesFile=/dev/null',
] as const;

/** Highest-precedence attributes: no end-of-line, ident, filter, or encoding conversion for any path. */
export const NO_CONVERSION_ATTRIBUTES = '* -text -eol -ident -filter -working-tree-encoding\n';

/**
 * Apply `patch` to the plain directory `dir` (a copy of committed files, not a work tree) so that the result holds
 * exactly the bytes of the patch. A throwaway git directory carries the attribute override: neither a host nor a
 * committed attributes file can turn line endings or run a filter.
 */
export async function applyPatchExact(o: { runner: CommandRunner; dir: string; patch: string }): Promise<{ ok: true } | { ok: false; reason: string }> {
  const scratch = mkdtempSync(join(tmpdir(), 'vf-apply-'));
  try {
    const gitDir = join(scratch, 'git');
    const init = await o.runner('git', ['init', '--quiet', '--bare', '--template=', gitDir], { timeoutMs: 60_000 });
    if (init.code !== 0) throw new VfError(`git init failed: ${init.stderr.trim().split('\n')[0] ?? ''}`);
    mkdirSync(join(gitDir, 'info'), { recursive: true });
    writeFileSync(join(gitDir, 'info', 'attributes'), NO_CONVERSION_ATTRIBUTES);
    const patchFile = join(scratch, 'patch.diff');
    writeFileSync(patchFile, o.patch);
    const r = await o.runner('git', [...EXACT_BYTES, `--git-dir=${gitDir}`, `--work-tree=${o.dir}`, '-C', o.dir, 'apply', '--whitespace=nowarn', '--', patchFile], { timeoutMs: 120_000 });
    return r.code === 0 ? { ok: true } : { ok: false, reason: r.stderr.trim().split('\n')[0] ?? '' };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
