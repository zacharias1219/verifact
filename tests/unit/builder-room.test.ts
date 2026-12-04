import { describe, expect, it } from 'vitest';
import { CLAUDE_CODE_VERSION, claudeCodeAgent } from '../../src/agents/claude-code.js';
import { ensureAgentImage, selectAgent } from '../../src/agents/types.js';
import { runBuilderAttempt } from '../../src/builder/builder-room.js';
import type { BuilderDriver } from '../../src/builder/builder-room.js';
import type { TreeFile } from '../../src/git/patch.js';
import { HardenedContainerDriver } from '../../src/rooms/hardened-container-driver.js';
import type { RoomCreateOptions, RoomExecResult, RoomHandle, RoomRunOptions } from '../../src/rooms/types.js';
import type { CommandRunner } from '../../src/util/exec.js';
import { buildTar, parseTar } from '../../src/util/tar.js';
import type { TarInput } from '../../src/util/tar.js';

const ok = (stdout = ''): RoomExecResult => ({ exitCode: 0, stdout, stderr: '', timedOut: false });
const claudeOk = ok(JSON.stringify({ type: 'result', is_error: false, result: 'done' }));

function fakeDriver(o: { agent?: RoomExecResult; exported?: TarInput[]; exportBytes?: Buffer; createFails?: boolean; size?: string } = {}) {
  const log: { op: string; args?: unknown }[] = [];
  const tars: Buffer[] = [];
  const exported: TarInput[] = o.exported ?? [
    { path: 'workspace', type: 'dir', mode: 0o755 },
    { path: 'workspace/src', type: 'dir', mode: 0o755 },
    { path: 'workspace/src/a.js', type: 'file', mode: 0o644, data: Buffer.from('2\n') },
    { path: 'workspace/run.sh', type: 'file', mode: 0o755, data: Buffer.from('x\n') },
  ];
  const driver: BuilderDriver = {
    kind: 'container',
    async create(c: RoomCreateOptions) {
      log.push({ op: 'create', args: c });
      if (o.createFails) throw new Error('docker create failed: no daemon');
      return { id: 'b-1', role: 'builder', kind: 'container', destroyed: false } as RoomHandle;
    },
    async copyIn(_h, _host, dest) {
      log.push({ op: 'copyIn', args: dest });
    },
    async copyInTar(_h, tar, dest) {
      tars.push(tar);
      log.push({ op: 'copyInTar', args: dest });
    },
    async run(_h, cmd: string[], r: RoomRunOptions) {
      log.push({ op: 'run', args: { cmd, ...r } });
      if (cmd[0] === 'claude') return o.agent ?? claudeOk;
      if (cmd.join(' ').includes('du -sk')) return ok(o.size ?? '12\t/workspace\n');
      return ok();
    },
    async copyOut() {
      throw new Error('not used');
    },
    async copyOutTar(_h, src) {
      log.push({ op: 'copyOutTar', args: src });
      return o.exportBytes ?? buildTar(exported);
    },
    async destroy(h) {
      log.push({ op: 'destroy' });
      h.destroyed = true;
    },
  };
  return { driver, log, tars };
}

const TOKEN = 'a'.repeat(64);
function fakeProxy() {
  const revoked: string[] = [];
  return { port: 4321, issueToken: () => TOKEN, revokeToken: (t: string) => void revoked.push(t), revoked };
}

const FILES: TreeFile[] = [
  { path: 'src/a.js', mode: 0o644, data: Buffer.from('1\n') },
  { path: 'run.sh', mode: 0o755, data: Buffer.from('x\n') },
];
const attempt = (d: ReturnType<typeof fakeDriver>, p = fakeProxy()) =>
  runBuilderAttempt({ driver: d.driver, proxy: p, agent: claudeCodeAgent, files: FILES, deps: [], prompt: 'Fix the thing', timeoutMs: 600_000 });

describe('runBuilderAttempt', () => {
  it('runs the agent as an unprivileged user in a proxy-only room, kills it, then exports the workspace', async () => {
    const d = fakeDriver();
    const p = fakeProxy();
    const r = await attempt(d, p);
    expect(r.status).toBe('completed');
    if (r.status !== 'completed') return;
    expect(r.files.map((f) => [f.path, f.mode, f.data.toString()])).toEqual([['run.sh', 0o755, 'x\n'], ['src/a.js', 0o644, '2\n']]);
    expect(d.log[0]).toEqual({ op: 'create', args: { role: 'builder', image: claudeCodeAgent.image.tag, egress: { proxyPort: 4321, token: TOKEN } } });
    const sent = parseTar(d.tars[0]!);
    expect(sent.map((e) => [e.path, e.mode, e.uid])).toEqual([['workspace', 0o755, 1000], ['workspace/run.sh', 0o755, 1000], ['workspace/src', 0o755, 1000], ['workspace/src/a.js', 0o644, 1000]]);
    const runs = d.log.filter((l) => l.op === 'run').map((l) => l.args as RoomRunOptions & { cmd: string[] });
    expect(runs[0]).toMatchObject({ user: '1000:1000', workdir: '/workspace', input: 'Fix the thing', timeoutMs: 600_000 });
    expect(runs[0]!.cmd).toEqual(['claude', '-p', '--output-format', 'json', '--dangerously-skip-permissions', '--disallowedTools', 'WebSearch,WebFetch']);
    const ops = d.log.map((l) => (l.op === 'run' ? (l.args as { cmd: string[] }).cmd.join(' ') : l.op));
    expect(ops.findIndex((s) => s.includes('kill -9 -1'))).toBeLessThan(ops.indexOf('copyOutTar'));
    expect(ops.at(-1)).toBe('destroy');
    expect(p.revoked).toEqual([TOKEN]);
  });

  it('a Builder that times out is a timeout and nothing is exported', async () => {
    const d = fakeDriver({ agent: { exitCode: null, stdout: '', stderr: '', timedOut: true } });
    const p = fakeProxy();
    expect((await attempt(d, p)).status).toBe('timeout');
    expect(d.log.some((l) => l.op === 'copyOutTar')).toBe(false);
    expect(p.revoked).toEqual([TOKEN]);
    expect(d.log.at(-1)!.op).toBe('destroy');
  });

  it.each([
    ['a non-zero exit', { exitCode: 1, stdout: '', stderr: 'API Error: 402', timedOut: false }],
    ['an error result', ok(JSON.stringify({ type: 'result', is_error: true, result: 'overloaded' }))],
    ['output that is not JSON', ok('all done, trust me')],
  ])('%s is a failed attempt with nothing exported', async (_n, agent) => {
    const d = fakeDriver({ agent });
    expect((await attempt(d)).status).toBe('failed');
    expect(d.log.some((l) => l.op === 'copyOutTar')).toBe(false);
  });

  it('a workspace with a link or an oversized tree is a failed attempt', async () => {
    const link = buildTar([{ path: 'workspace/x', type: 'file', mode: 0o644, data: Buffer.from('') }]);
    link.write('2', 156, 'latin1');
    link.write('        ', 148, 'latin1');
    link.write(`${[...link.subarray(0, 512)].reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    const r = await attempt(fakeDriver({ exportBytes: link }));
    expect(r).toMatchObject({ status: 'failed', detail: expect.stringMatching(/only files and directories/) });
    expect(await attempt(fakeDriver({ size: `${2 * 1024 * 1024}\t/workspace\n` }))).toMatchObject({ status: 'failed', detail: expect.stringMatching(/too large/) });
  });

  it('a room that cannot be created is an infrastructure fault, not a Builder attempt', async () => {
    const p = fakeProxy();
    await expect(attempt(fakeDriver({ createFails: true }), p)).rejects.toThrow(/docker create failed/);
    expect(p.revoked).toEqual([TOKEN]);
  });
});

describe('HardenedContainerDriver.copyOutTar', () => {
  const handle = () => ({ id: 'vf-builder-1', role: 'builder', kind: 'container', destroyed: false }) as RoomHandle;

  it('streams a room tree to the host as bytes, never onto the host filesystem', async () => {
    const calls: string[][] = [];
    const runner: CommandRunner = async (_c, args, o) => {
      calls.push(args);
      expect(o?.binary).toBe(true);
      expect(o?.maxOutputBytes).toBe(1000);
      return { code: 0, stdout: '', stderr: '', stdoutBytes: Buffer.from('tar') };
    };
    expect((await new HardenedContainerDriver({ runner }).copyOutTar(handle(), '/workspace', 1000)).toString()).toBe('tar');
    expect(calls).toEqual([['cp', 'vf-builder-1:/workspace', '-']]);
  });

  it('fails closed when docker cp fails or is cut off', async () => {
    const runner: CommandRunner = async () => ({ code: null, stdout: '', stderr: 'boom' });
    await expect(new HardenedContainerDriver({ runner }).copyOutTar(handle(), '/workspace', 1000)).rejects.toThrow(/docker cp/);
  });
});

describe('Claude Code adapter', () => {
  it('pins the CLI version in a Dockerfile that needs no build context', () => {
    expect(claudeCodeAgent.image.dockerfile).toContain(`@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}`);
    expect(claudeCodeAgent.image.dockerfile).toMatch(/\bbash\b/); // the Bash tool needs it on Alpine
    expect(claudeCodeAgent.image.dockerfile).not.toMatch(/^(COPY|ADD) /m);
    expect(claudeCodeAgent.image.tag).toContain(CLAUDE_CODE_VERSION);
  });

  it('keeps the model key on the host: only its variable name and header are known to the adapter', () => {
    expect(claudeCodeAgent.credential).toEqual({ envVar: 'ANTHROPIC_API_KEY', header: 'x-api-key' });
    expect(claudeCodeAgent.builder.command().join(' ')).not.toMatch(/key|token/i);
  });

  it('is selected by name, and Codex has an interface slot but no adapter yet', () => {
    expect(selectAgent('claude-code', [claudeCodeAgent])).toBe(claudeCodeAgent);
    expect(() => selectAgent('codex', [claudeCodeAgent])).toThrow(/no "codex" adapter/);
  });

  function docker(label: string | null, buildCode = 0) {
    const calls: { args: string[]; input?: string }[] = [];
    const runner: CommandRunner = async (_c, args, o) => {
      calls.push({ args, ...(typeof o?.input === 'string' ? { input: o.input } : {}) });
      if (args[0] === 'image') return label === null ? { code: 1, stdout: '', stderr: 'No such image' } : { code: 0, stdout: `${label}\n`, stderr: '' };
      return { code: buildCode, stdout: '', stderr: buildCode ? 'network unreachable' : '' };
    };
    return { runner, calls };
  }

  it('builds the image once, from standard input, and reuses it while the Dockerfile is unchanged', async () => {
    const first = docker(null);
    const lines: string[] = [];
    await ensureAgentImage({ runner: first.runner, image: claudeCodeAgent.image, out: (l) => lines.push(l) });
    const build = first.calls[1]!;
    expect(build.args[0]).toBe('build');
    expect(build.args.at(-1)).toBe('-');
    expect(build.input).toBe(claudeCodeAgent.image.dockerfile);
    const digest = build.args[build.args.indexOf('--label') + 1]!.split('=')[1]!;
    expect(lines.join('\n')).toMatch(/building/i);
    const again = docker(digest);
    await ensureAgentImage({ runner: again.runner, image: claudeCodeAgent.image, out: () => undefined });
    expect(again.calls).toHaveLength(1);
    const stale = docker('0'.repeat(64));
    await ensureAgentImage({ runner: stale.runner, image: claudeCodeAgent.image, out: () => undefined });
    expect(stale.calls).toHaveLength(2);
  });

  it('a failed build fails closed', async () => {
    await expect(ensureAgentImage({ runner: docker(null, 1).runner, image: claudeCodeAgent.image, out: () => undefined })).rejects.toThrow(/network unreachable/);
  });
});
