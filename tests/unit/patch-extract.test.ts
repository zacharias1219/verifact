import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyPatchExact } from '../../src/git/apply.js';
import { extractPatch } from '../../src/git/patch.js';
import type { TreeFile } from '../../src/git/patch.js';
import { classifyPatch } from '../../src/risk/risk-classifier.js';
import { runCommand } from '../../src/util/exec.js';
import { cleanupTempDirs, makeTempDir } from '../helpers.js';

const saved = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_NOSYSTEM };
afterEach(() => {
  for (const [k, v] of [['GIT_CONFIG_GLOBAL', saved.global], ['GIT_CONFIG_NOSYSTEM', saved.system]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  cleanupTempDirs();
});

const file = (path: string, text: string | Buffer, mode: 0o644 | 0o755 = 0o644): TreeFile => ({ path, mode, data: Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8') });
const extract = (base: TreeFile[], head: TreeFile[]) => extractPatch({ runner: runCommand, base, head });

/** Applies the patch to a plain copy of `base` and returns the resulting contents of `paths`. */
async function applied(base: TreeFile[], patch: string, paths: string[]): Promise<(Buffer | null)[]> {
  const dir = makeTempDir('vf-applied-');
  for (const f of base) {
    mkdirSync(dirname(join(dir, ...f.path.split('/'))), { recursive: true });
    writeFileSync(join(dir, ...f.path.split('/')), f.data);
  }
  const r = await applyPatchExact({ runner: runCommand, dir, patch });
  expect(r, patch).toEqual({ ok: true });
  return paths.map((p) => {
    try {
      return readFileSync(join(dir, ...p.split('/')));
    } catch {
      return null;
    }
  });
}

const BASE = [
  file('.gitignore', 'dist/\n*.log\n'),
  file('src/a.js', 'module.exports = 1;\n'),
  file('src/gone.js', 'module.exports = 2;\n'),
  file('win.txt', 'one\r\ntwo\r\n'),
  file('tail.txt', 'no newline'),
  file('kept.log', 'tracked although ignored\n'),
  file('bin.dat', Buffer.from([0, 1, 2, 3, 255, 0])),
];

describe('extractPatch', () => {
  it('turns added, modified, and deleted files into a patch that reproduces the Builder bytes exactly', async () => {
    const cfg = join(makeTempDir(), 'gitconfig');
    writeFileSync(cfg, '[core]\n\tautocrlf = true\n[diff]\n\tnoprefix = true\n\tmnemonicprefix = true\n');
    process.env.GIT_CONFIG_GLOBAL = cfg;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    const head = [
      file('.gitignore', 'dist/\n*.log\n'),
      file('src/a.js', 'module.exports = 3;\n'),
      file('src/new ü.js', 'module.exports = 4;\n'),
      file('win.txt', 'one\r\nthree\r\n'),
      file('tail.txt', 'still no newline'),
      file('kept.log', 'changed\n'),
      file('bin.dat', Buffer.from([0, 9, 9, 9])),
      file('run.sh', '#!/bin/sh\n', 0o755),
    ];
    const { patch } = await extract(BASE, head);
    const paths = [...head.map((f) => f.path), 'src/gone.js'];
    const out = await applied(BASE, patch, paths);
    head.forEach((f, i) => expect(out[i]?.equals(f.data), f.path).toBe(true));
    expect(out.at(-1)).toBeNull();
    const risk = classifyPatch(patch);
    expect(risk.files.map((f) => [f.newPath ?? f.oldPath, f.status]).sort()).toEqual(
      [['bin.dat', 'modified'], ['kept.log', 'modified'], ['run.sh', 'added'], ['src/a.js', 'modified'], ['src/gone.js', 'deleted'], ['src/new ü.js', 'added'], ['tail.txt', 'modified'], ['win.txt', 'modified']],
    );
    expect(risk.files.find((f) => f.newPath === 'run.sh')?.newMode).toBe('100755');
  });

  it('is empty for identical trees', async () => {
    expect((await extract(BASE, BASE)).patch).toBe('');
  });

  it('leaves out new tool and build files, judged by the ignore rules of the starting commit only', async () => {
    const head = [
      file('.gitignore', 'dist/\n*.log\nsrc/hidden.js\n'),
      ...BASE.slice(1),
      file('dist/out.js', 'built\n'),
      file('debug.log', 'noise\n'),
      file('node_modules/x/index.js', 'x\n'),
      file('src/__pycache__/m.cpython-312.pyc', Buffer.from([0, 1])),
      file('.claude/settings.local.json', '{}\n'),
      file('.git/HEAD', 'ref: refs/heads/main\n'),
      file('sub/.GIT/config', '[core]\n'),
      file('src/hidden.js', 'module.exports = 5;\n'),
    ];
    const { patch, excluded } = await extract(BASE, head);
    const touched = classifyPatch(patch).files.map((f) => f.newPath).sort();
    // A rule the Builder adds cannot hide its own new file from review.
    expect(touched).toEqual(['.gitignore', 'src/hidden.js']);
    expect([...excluded].sort()).toEqual(['.claude/settings.local.json', 'debug.log', 'dist/out.js', 'node_modules/x/index.js', 'src/__pycache__/m.cpython-312.pyc']);
  });

  it('refuses a text change that is not valid UTF-8 instead of corrupting it', async () => {
    await expect(extract(BASE, [...BASE, file('latin1.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]))])).rejects.toThrow(/UTF-8/);
  });
});
