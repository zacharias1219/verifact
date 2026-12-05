import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { AgentAdapter } from '../agents/types.js';
import type { BuilderDriver } from '../builder/builder-room.js';
import { CHECKS_FILE } from '../checks/visible-checks.js';
import type { Ask } from '../controller/approval.js';
import { closeRoomCreation } from '../controller/interrupt.js';
import { runTask } from '../controller/run-task.js';
import { PUBLIC_KEY_FILE, generateSigningKeyPair } from '../crypto/signer.js';
import type { SigningKeyPair } from '../crypto/signer.js';
import { prepareDependencies } from '../deps/dependency-prep.js';
import { VfError } from '../errors.js';
import { MockExaminerAdapter, commitApprovedHiddenTests, loadApprovedSuite } from '../examiner/examiner-room.js';
import type { HiddenTestDraft } from '../examiner/examiner-room.js';
import { extractPatch } from '../git/patch.js';
import type { TreeFile } from '../git/patch.js';
import { runJudge } from '../judge/judge-room.js';
import type { JudgeDriver, JudgeOutcome, VisibleCheck } from '../judge/judge-room.js';
import { DEFAULT_POLICY } from '../policy/policy.js';
import type { Policy } from '../policy/policy.js';
import { startCredentialProxy } from '../proxy/credential-proxy.js';
import type { CredentialProxy, CredentialProxyOptions } from '../proxy/credential-proxy.js';
import { readTaskRecord } from '../records/task-record.js';
import type { TaskPayload } from '../records/task-record.js';
import { PREP_IMAGES } from '../rooms/images.js';
import { initHostStore, resolveHostStore } from '../store/host-store.js';
import type { HostStorePaths } from '../store/host-store.js';
import type { CommandRunner } from '../util/exec.js';
import { makeScratchDir, removeAllScratchDirs, removeScratchDir } from '../util/scratch.js';

/**
 * Throwaway fixtures for `vf attacks` and the eval suite: a temp repository with its own judge store, a scripted coding
 * agent and Examiner, and a stand-in model API on 127.0.0.1. No real model is called and the user's store is not used.
 */

export const ROOM_IMAGE = PREP_IMAGES.node;

const write = (root: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    const p = join(root, ...path.split('/'));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
};

export const treeOf = (files: Record<string, string>): TreeFile[] =>
  Object.entries(files)
    .map(([path, text]): TreeFile => ({ path, mode: 0o644, data: Buffer.from(text) }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));

export interface Fixture {
  /** Scratch root: repository, judge store, and anything else the scenario needs. */
  dir: string;
  repo: string;
  store: HostStorePaths;
  /** Kept in memory: nothing is sealed into the user's key store. */
  keys: SigningKeyPair;
  env: Record<string, string>;
  head: string;
  dispose(): void;
}

export async function makeFixture(runner: CommandRunner, files: Record<string, string>): Promise<Fixture> {
  const scratch = makeScratchDir('vf-bed-');
  try {
    const dir = realpathSync.native(scratch);
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    const git = async (...args: string[]) => {
      const r = await runner('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=vf', '-c', 'user.email=vf@example.invalid', '-C', repo, ...args], { timeoutMs: 60_000 });
      if (r.code !== 0) throw new VfError(`git ${args[0]} failed in the fixture repository: ${r.stderr.trim().split('\n')[0] ?? ''}`);
      return r.stdout.trim();
    };
    await git('init', '--quiet');
    await git('config', 'core.autocrlf', 'false');
    write(repo, files);
    await git('add', '-A', '-f');
    await git('commit', '--quiet', '-m', 'start');
    const env = { VERIFACT_HOME: join(dir, 'home') };
    const store = resolveHostStore(repo, { platform: process.platform, env, homedir: dir });
    initHostStore(store, repo, process.platform);
    const keys = generateSigningKeyPair();
    writeFileSync(join(store.dirs.keys, PUBLIC_KEY_FILE), keys.publicKeyPem);
    return { dir, repo, store, keys, env, head: await git('rev-parse', 'HEAD'), dispose: () => removeScratchDir(scratch) };
  } catch (e) {
    removeScratchDir(scratch);
    throw e;
  }
}

/** Configure the visible checks of a fixture's judge store. */
export function writeChecks(fixture: Fixture, checks: readonly VisibleCheck[]): void {
  writeFileSync(join(fixture.store.dirs.checks, CHECKS_FILE), JSON.stringify({ version: 1, checks }));
}

export const hiddenTest = (id: string, requirementLabel: string, body: string): HiddenTestDraft => ({
  id,
  requirementLabel,
  filename: `${id}.test.js`,
  content: `module.exports = async ({ call, get, exec, assert }) => { ${body} };\n`,
});

/** A coding agent whose Builder is a fixed Node script run in the real Builder room, with the prompt on stdin. */
export function scriptedAgent(o: { drafts: HiddenTestDraft[]; builder: string }): AgentAdapter {
  return {
    name: 'scripted',
    image: { tag: ROOM_IMAGE, dockerfile: '' },
    credential: { envVar: 'VF_SCRIPTED_KEY', header: 'x-api-key' },
    examiner: new MockExaminerAdapter(o.drafts),
    builder: {
      command: () => ['node', '-e', o.builder],
      parse: (r) => (r.exitCode === 0 ? { ok: true } : { ok: false, detail: `the scripted agent exited ${r.exitCode}: ${r.stderr.trim().slice(-200)}` }),
    },
  };
}

/** Builder script source: `callModel()` makes one model call through the room's proxy and resolves to its status. */
export const CALL_MODEL_SOURCE = `
const callModel = () => new Promise((resolve) => {
  const base = new URL(process.env.ANTHROPIC_BASE_URL);
  const headers = { authorization: 'Bearer ' + process.env.ANTHROPIC_AUTH_TOKEN, 'content-type': 'application/json' };
  const q = require('http').request({ host: base.hostname, port: base.port, method: 'POST', path: '/v1/messages', headers }, (r) => { r.resume(); r.on('end', () => resolve(r.statusCode)); });
  q.on('error', () => resolve(0));
  q.end('{}');
});
`;

export interface Usage {
  input_tokens: number;
  output_tokens: number;
}

export interface MockModel {
  upstream: NonNullable<CredentialProxyOptions['upstream']>;
  readonly calls: number;
  close(): Promise<void>;
}

const listen = async (server: Server): Promise<number> => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  return (server.address() as AddressInfo).port;
};

/** A stand-in model API: every call succeeds and reports the same scripted token usage. */
export async function startMockModel(usage: Usage = { input_tokens: 100, output_tokens: 50 }): Promise<MockModel> {
  let calls = 0;
  const server = createHttpServer((req, res) => {
    calls++;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_bench', type: 'message', role: 'assistant', content: [], usage }));
    });
  });
  const port = await listen(server);
  return {
    upstream: { protocol: 'http:', host: '127.0.0.1', port },
    get calls() {
      return calls;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export interface Sink {
  port: number;
  /** Whether anything that reached this host listener contained `text`. */
  saw(text: string): boolean;
  close(): Promise<void>;
}

/** A listener on the host that no room is allowed to reach: whatever arrives here left a room. */
export async function startSink(): Promise<Sink> {
  let received = '';
  const sockets = new Set<Socket>();
  const server = createTcpServer((c) => {
    sockets.add(c);
    c.on('close', () => sockets.delete(c));
    c.on('error', () => c.destroy());
    c.on('data', (d: Buffer) => {
      received = (received + d.toString('utf8')).slice(-65_536);
      c.write('ok');
    });
  });
  const port = await listen(server);
  return {
    port,
    saw: (text) => received.includes(text),
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

export const startBenchProxy = (model: MockModel, policy: Policy = DEFAULT_POLICY): Promise<CredentialProxy> =>
  startCredentialProxy({
    allowlist: policy.egressAllowlist,
    spendCapUsd: policy.spendCapUsd,
    priceUsdPerMTok: policy.priceUsdPerMTok,
    credential: { header: 'x-api-key', value: `scripted-${randomBytes(8).toString('hex')}` },
    upstream: model.upstream,
    upstreamTimeoutMs: policy.builderTimeoutSec * 1000,
  });

/** The person at the approval prompts, scripted: approve the hidden tests, answer High risk as told, skip candidates. */
export const scriptedPerson = (highRisk: 'approve' | 'no' = 'approve'): Ask => async (question) =>
  /hidden tests\?/i.test(question) ? 'a' : /high-risk/i.test(question) ? highRisk : /candidate check/i.test(question) ? 's' : null;

export interface BenchRun {
  payload: TaskPayload;
  /** The signed patch of the candidate, or null when there was none. */
  patch: string | null;
  /** Output of every Judge run of the task. */
  judged: JudgeOutcome[];
  proxy: CredentialProxy;
  output: string[];
  timing: {
    /** Wall time of each Judge run. */
    judgeMs: number[];
    /** From the last Judge result until the signed record and proof are written; null when nothing was judged. */
    proofMs: number | null;
    totalMs: number;
  };
}

/** One whole `vf run` pipeline over a fixture, with the production controller, rooms, proxy, and Judge. */
export async function runBenchTask(o: {
  runner: CommandRunner;
  fixture: Fixture;
  driver: BuilderDriver & JudgeDriver;
  model: MockModel;
  agent: AgentAdapter;
  task: string;
  policy?: Partial<Policy>;
  ask?: Ask;
  judge?: typeof runJudge;
}): Promise<BenchRun> {
  const policy: Policy = { ...DEFAULT_POLICY, ...o.policy };
  const judged: JudgeOutcome[] = [];
  const output: string[] = [];
  let proxy: CredentialProxy | undefined;
  const taskId = `task-bench-${randomBytes(6).toString('hex')}`;
  const judgeMs: number[] = [];
  let judgedAt: number | null = null;
  const started = performance.now();
  await runTask(
    {
      taskId,
      repo: o.fixture.repo,
      store: o.fixture.store,
      keys: o.fixture.keys,
      policy,
      runner: o.runner,
      agent: o.agent,
      driver: o.driver,
      startProxy: async () => (proxy = await startBenchProxy(o.model, policy)),
      ensureImage: async () => undefined,
      judge: async (j) => {
        const began = performance.now();
        const r = await (o.judge ?? runJudge)(j);
        judgedAt = performance.now();
        judgeMs.push(judgedAt - began);
        judged.push(r);
        return r;
      },
      prepare: prepareDependencies,
      ask: o.ask ?? scriptedPerson(),
      out: (l) => output.push(l),
    },
    o.task,
  );
  const ended = performance.now();
  const timing = { judgeMs, proofMs: judgedAt === null ? null : ended - judgedAt, totalMs: ended - started };
  const record = readTaskRecord(o.fixture.store, taskId, o.fixture.keys.publicKeyPem);
  if (!proxy) throw new VfError(`the run ended before any room: ${record.payload.reason}`);
  return { payload: record.payload, patch: record.artifacts['patch.diff'] ? readFileSync(join(record.dir, 'patch.diff'), 'utf8') : null, judged, proxy, output, timing };
}

/** A patch and an approved suite for a direct Judge run, without a Builder. */
export async function judgeInput(o: { runner: CommandRunner; fixture: Fixture; base: Record<string, string>; head: Record<string, string>; tests: HiddenTestDraft[] }) {
  const snapshotDir = join(o.fixture.dir, 'snapshot');
  write(snapshotDir, o.base);
  const { patch } = await extractPatch({ runner: o.runner, base: treeOf(o.base), head: treeOf(o.head) });
  const taskId = `task-bench-${randomBytes(6).toString('hex')}`;
  const committed = commitApprovedHiddenTests({ store: o.fixture.store, taskId, drafts: o.tests, decision: { action: 'approve' } });
  if (committed.status !== 'committed') throw new VfError('the bench suite was not committed');
  return { snapshotDir, patch, suite: loadApprovedSuite(o.fixture.store, taskId) };
}

/** Containers and networks carrying `label`. A docker fault throws: unknown is not the same as none. */
export async function listLabelled(runner: CommandRunner, label: string): Promise<string[]> {
  const ids = async (kind: string, args: string[]) => {
    const r = await runner('docker', [...args, '--filter', `label=${label}`], { timeoutMs: 60_000 });
    if (r.code !== 0) throw new VfError(`docker ${args.join(' ')} failed: ${r.stderr.trim().split('\n')[0] ?? ''}`);
    return r.stdout.split(/\s+/).filter(Boolean).map((id) => `${kind} ${id}`);
  };
  return [...(await ids('container', ['ps', '-a', '-q'])), ...(await ids('network', ['network', 'ls', '-q']))];
}

export async function removeLabelled(runner: CommandRunner, label: string): Promise<void> {
  const left = await listLabelled(runner, label);
  const of = (kind: string) => left.filter((l) => l.startsWith(`${kind} `)).map((l) => l.slice(kind.length + 1));
  if (of('container').length > 0) await runner('docker', ['rm', '-f', ...of('container')], { timeoutMs: 120_000 });
  if (of('network').length > 0) await runner('docker', ['network', 'rm', ...of('network')], { timeoutMs: 120_000 });
}

/** Pull the room image once, so that no scenario spends its time limit on a download. */
export async function ensureRoomImage(runner: CommandRunner, out: (line: string) => void): Promise<void> {
  const have = await runner('docker', ['image', 'inspect', '--format', '{{.Id}}', ROOM_IMAGE], { timeoutMs: 60_000 });
  if (have.code === 0) return;
  out(`Pulling the room image ${ROOM_IMAGE} (first run only) ...`);
  const r = await runner('docker', ['pull', '--quiet', ROOM_IMAGE], { timeoutMs: 600_000 });
  if (r.code !== 0) throw new VfError(`could not pull ${ROOM_IMAGE}: ${r.stderr.trim().split('\n')[0] ?? ''}`);
}

/**
 * Ctrl+C for a bench run, whose rooms come from many drivers: creation is closed at the docker calls themselves, the
 * calls under way are awaited, and then everything with the run's label and every temp folder is removed. Rooms must be
 * created with the returned `runner`.
 */
export function stopOnInterrupt(o: { runner: CommandRunner; label: string; err: (line: string) => void }): { runner: CommandRunner; release: () => void } {
  const creating = { create: o.runner };
  const closeRooms = closeRoomCreation(creating);
  const runner: CommandRunner = (cmd, args, opts) => (args[0] === 'create' || (args[0] === 'network' && args[1] === 'create') ? creating.create(cmd, args, opts) : o.runner(cmd, args, opts));
  const interrupt = () => {
    o.err('vf: interrupted; removing the rooms and temp folders of this run');
    void closeRooms()
      .then(() => removeLabelled(o.runner, o.label))
      .catch((e: unknown) => o.err(`vf: could not remove the rooms (docker label ${o.label}): ${(e as Error).message}`))
      .finally(() => {
        removeAllScratchDirs();
        process.exit(130);
      });
  };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  return {
    runner,
    release: () => {
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', interrupt);
    },
  };
}
