import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CliContext } from '../../src/cli/main.js';
import { main } from '../../src/cli/main.js';
import { claudeCodeAgent } from '../../src/agents/claude-code.js';
import { MockExaminerAdapter } from '../../src/examiner/examiner-room.js';
import { runCommand } from '../../src/util/exec.js';
import type { CommandRunner, ExecResult } from '../../src/util/exec.js';
import { commitRepo, draft } from '../controller-fakes.js';
import { cleanupTempDirs, makeTempDir } from '../helpers.js';

/**
 * PR #10 finding N3: Ctrl+C during `vf run` ended the process without running any `finally`, and the temp export of the
 * committed files stayed in the OS temp folder. This drives the installed command's own signal handler; only docker is
 * scripted.
 */
vi.setConfig({ testTimeout: 120_000 });

afterEach(() => {
  vi.restoreAllMocks();
  cleanupTempDirs();
});

const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });

async function interruptedRun(o: { removalFails?: boolean } = {}) {
  const repo = commitRepo();
  const env = { VERIFACT_HOME: makeTempDir('vf-home-'), VERIFACT_KEY_MODE: 'acl', ANTHROPIC_API_KEY: 'placeholder' };
  const drafts = [draft('h1', 'adds two numbers')];
  let exportDir = '';
  let building!: () => void;
  let release!: (r: ExecResult) => void;
  const builderStarted = new Promise<void>((r) => (building = r));
  const builderEnds = new Promise<ExecResult>((r) => (release = r));
  const docker = async (args: string[]): Promise<ExecResult> => {
    if (args[0] === 'version') return ok('29.0.0|linux');
    // The first copy into the Examiner room comes from the temp export of the committed files.
    if (args[0] === 'cp' && args[2]?.endsWith(':/workspace')) exportDir = args[1]!;
    if (args[0] === 'exec' && args.includes('claude')) {
      building();
      return builderEnds;
    }
    if (args[0] === 'exec') return ok(JSON.stringify({ tests: drafts }));
    if (args[0] === 'ps' && o.removalFails) throw new Error('docker daemon gone');
    return ok();
  };
  const runner: CommandRunner = (cmd, args, opts) => (cmd === 'docker' ? docker(args) : runCommand(cmd, args, opts));
  const lines: string[] = [];
  const ctx: CliContext = {
    cwd: repo,
    env,
    platform: process.platform,
    homedir: homedir(),
    nodeVersion: process.versions.node,
    runner,
    out: (l) => lines.push(l),
    err: (l) => lines.push(l),
    ask: async () => 'a',
    services: { agent: { ...claudeCodeAgent, examiner: new MockExaminerAdapter(drafts) } },
  };
  expect(await main(['init'], ctx), lines.join('\n')).toBe(0);

  let exited!: (code: number) => void;
  const exit = new Promise<number>((r) => (exited = r));
  vi.spyOn(process, 'exit').mockImplementation(((code: number) => exited(code)) as unknown as typeof process.exit);
  const before = new Set(process.listeners('SIGINT'));
  const run = main(['run', 'Make add() add'], ctx);
  await Promise.race([builderStarted, run.then(() => Promise.reject(new Error(`ended before the Builder:\n${lines.join('\n')}`)))]);
  const handler = process.listeners('SIGINT').find((l) => !before.has(l));
  expect(handler, 'vf run registers a SIGINT handler').toBeDefined();

  expect(exportDir, 'the export was seen').not.toBe('');
  const stage = dirname(exportDir);
  expect(basename(stage)).toMatch(/^vf-run-/);
  expect(existsSync(exportDir), 'control: the export exists while the run is working').toBe(true);

  (handler as (s: string) => void)('SIGINT');
  const code = await exit;
  const left = { stage: existsSync(stage), export: existsSync(exportDir) };
  // In a real interrupt the process is gone now. Here the run is still waiting: let it end.
  release({ code: 1, stdout: '', stderr: 'interrupted' });
  await run;
  return { code, left, text: lines.join('\n') };
}

describe('N3: Ctrl+C during vf run', () => {
  it('removes the temp export of the committed files before the process ends', async () => {
    const r = await interruptedRun();
    expect(r.code).toBe(130);
    expect(r.left, r.text).toEqual({ stage: false, export: false });
  });

  it('removes it also when removing the rooms fails, and says so', async () => {
    const r = await interruptedRun({ removalFails: true });
    expect(r.code).toBe(130);
    expect(r.left, r.text).toEqual({ stage: false, export: false });
    expect(r.text).toMatch(/could not remove the rooms.*docker daemon gone/i);
  });
});
