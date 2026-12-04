import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runJudge } from '../../src/judge/judge-room.js';
import type { JudgeDriver } from '../../src/judge/judge-room.js';
import type { RoomHandle } from '../../src/rooms/types.js';
import { runCommand } from '../../src/util/exec.js';
import { parseTar } from '../../src/util/tar.js';
import { cleanupTempDirs, makeTempDir } from '../helpers.js';

/**
 * The Judge must test the bytes of the patch. A host git configuration (Git for Windows ships `core.autocrlf=true`)
 * must not turn the patched files into CRLF files.
 */
const saved = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_NOSYSTEM };
function hostGitConfig(lines: string[]): void {
  const file = join(makeTempDir('vf-gitcfg-'), 'gitconfig');
  writeFileSync(file, `${lines.join('\n')}\n`);
  process.env.GIT_CONFIG_GLOBAL = file;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
}
beforeEach(() => hostGitConfig(['[core]', '\tautocrlf = true']));
afterEach(() => {
  for (const [k, v] of [['GIT_CONFIG_GLOBAL', saved.global], ['GIT_CONFIG_NOSYSTEM', saved.system]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  cleanupTempDirs();
});

const PATCH = [
  'diff --git a/src/old.js b/src/old.js',
  '--- a/src/old.js',
  '+++ b/src/old.js',
  '@@ -1,2 +1,2 @@',
  ' const a = 1;',
  '-module.exports = 0;',
  '+module.exports = a;',
  'diff --git a/src/new.js b/src/new.js',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/src/new.js',
  '@@ -0,0 +1,2 @@',
  '+const b = 2;',
  '+module.exports = b;',
  '',
].join('\n');

/** The files of the workspace archive the Judge would stream into its room. The room itself is never run. */
async function judgedFiles(): Promise<Map<string, string>> {
  const snap = makeTempDir('vf-snap-');
  mkdirSync(join(snap, 'src'));
  writeFileSync(join(snap, 'src', 'old.js'), 'const a = 1;\nmodule.exports = 0;\n');
  writeFileSync(join(snap, 'src', 'kept.js'), 'module.exports = 3;\n');
  const tars: Buffer[] = [];
  const driver = {
    kind: 'container',
    create: async () => ({ id: 'judge-1', role: 'judge', kind: 'container', destroyed: false }) as RoomHandle,
    copyInTar: async (_h: RoomHandle, tar: Buffer) => void tars.push(tar),
    run: async () => ({ exitCode: 1, stdout: '', stderr: 'stop here', timedOut: false }),
    destroy: async () => undefined,
  } as unknown as JudgeDriver;
  const out = await runJudge({ driver, runner: runCommand, snapshotDir: snap, patch: PATCH, visibleChecks: [{ id: 'v1', requirementLabel: 'x', command: ['true'] }], suite: null });
  expect(tars.length, out.reason).toBeGreaterThan(0);
  return new Map(parseTar(tars[0]!).filter((e) => e.type === 'file' && e.path.startsWith('workspace/')).map((e) => [e.path, e.data.toString('latin1')]));
}

describe('Judge git apply keeps the line endings of the patch', () => {
  it('under host core.autocrlf=true, an added file stays LF', async () => {
    const files = await judgedFiles();
    expect(files.get('workspace/src/new.js')).toBe('const b = 2;\nmodule.exports = b;\n');
  });

  it('under host core.autocrlf=true, a modified file stays LF', async () => {
    const files = await judgedFiles();
    expect(files.get('workspace/src/old.js')).toBe('const a = 1;\nmodule.exports = a;\n');
    expect(files.get('workspace/src/kept.js')).toBe('module.exports = 3;\n');
  });

  it('a host attributes file that asks for CRLF does not apply either', async () => {
    const attrs = join(makeTempDir('vf-attrs-'), 'attributes');
    writeFileSync(attrs, '* text eol=crlf\n');
    hostGitConfig(['[core]', `\tattributesFile = ${attrs.replace(/\\/g, '/')}`]);
    const files = await judgedFiles();
    expect(files.get('workspace/src/new.js')).toBe('const b = 2;\nmodule.exports = b;\n');
    expect(files.get('workspace/src/old.js')).toBe('const a = 1;\nmodule.exports = a;\n');
  });
});
