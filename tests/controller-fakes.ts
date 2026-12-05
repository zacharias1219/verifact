import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { claudeCodeAgent } from '../src/agents/claude-code.js';
import type { AgentAdapter } from '../src/agents/types.js';
import type { BuilderDriver } from '../src/builder/builder-room.js';
import type { RunTaskDeps, TaskProxy } from '../src/controller/run-task.js';
import { generateSigningKeyPair, PUBLIC_KEY_FILE } from '../src/crypto/signer.js';
import type { prepareDependencies } from '../src/deps/dependency-prep.js';
import { MockExaminerAdapter } from '../src/examiner/examiner-room.js';
import type { HiddenTestDraft } from '../src/examiner/examiner-room.js';
import type { JudgeDriver, JudgeOutcome, runJudge } from '../src/judge/judge-room.js';
import type { TestResult, Verdict } from '../src/judge/verdict-parser.js';
import { DEFAULT_POLICY } from '../src/policy/policy.js';
import type { Policy } from '../src/policy/policy.js';
import type { RoomCreateOptions, RoomHandle, RoomRunOptions } from '../src/rooms/types.js';
import { initHostStore, resolveHostStore } from '../src/store/host-store.js';
import { runCommand } from '../src/util/exec.js';
import { buildTar, parseTar } from '../src/util/tar.js';
import { makeGitRepo, makeTempDir } from './helpers.js';

export const ADD_TEST = "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 2, 3), 5); /* VF-HIDDEN-SOURCE */ };\n";
export const draft = (id: string, label: string, content = ADD_TEST): HiddenTestDraft => ({ id, requirementLabel: label, filename: `${id}.test.js`, content });

export const REPO_FILES: Record<string, string> = {
  'src/add.js': 'module.exports = (a, b) => a - b;\n',
  'README.md': '# demo\n',
  '.gitignore': '.env\n',
};

export function commitRepo(files: Record<string, string> = REPO_FILES): string {
  const repo = makeGitRepo();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', ...a]);
  git('add', '-A', '-f');
  git('commit', '--quiet', '-m', 'start');
  return repo;
}

/** What one Builder attempt does to the workspace it was given (path -> new text, or null to delete). */
export type BuilderStep = Record<string, string | null> | 'timeout' | 'fail' | 'infra';

export interface JudgeStep {
  verdict: Verdict;
  reason?: string;
  results?: TestResult[];
}

export const failed = (id: string, label: string, exitCode: number | null = 1, timedOut = false): TestResult => ({ id, kind: 'hidden', requirementLabel: label, exitCode, timedOut });
export const FAIL_H1: JudgeStep = { verdict: 'fail', reason: 'SECRET-REASON 1 of 1 checks failed', results: [failed('h1', 'adds two numbers')] };
export const PASS_H1: JudgeStep = { verdict: 'pass', reason: 'all 1 checks passed', results: [failed('h1', 'adds two numbers', 0)] };

export const GOOD: BuilderStep = { 'src/add.js': 'module.exports = (a, b) => a + b;\n' };
export const WRONG: BuilderStep = { 'src/add.js': 'module.exports = (a, b) => a * b;\n' };

export interface Fakes {
  repo: string;
  deps: RunTaskDeps;
  output: string[];
  asked: string[];
  rooms: RoomCreateOptions[];
  destroyed: number;
  prompts: string[];
  /** Workspace each Builder attempt received. */
  given: Record<string, string>[];
  judged: Parameters<typeof runJudge>[0][];
  prepared: { files: Record<string, string> }[];
  proxy: { spentUsd: number; capExceeded: boolean; closed: boolean; tokens: Set<string> };
  text(): string;
}

export function fakes(o: {
  files?: Record<string, string>;
  builder?: BuilderStep[];
  judge?: JudgeStep[];
  drafts?: HiddenTestDraft[];
  /** Answers by question; default approves everything. `null` models a closed or non-interactive input. */
  ask?: ((question: string) => string | null | Promise<string | null>) | null;
  policy?: Partial<Policy>;
  spendPerAttempt?: number;
  spendAtExaminer?: number;
  taskId?: string;
  repo?: string;
  store?: RunTaskDeps['store'];
  keys?: RunTaskDeps['keys'];
} = {}): Fakes {
  const repo = o.repo ?? commitRepo(o.files);
  const store = o.store ?? resolveHostStore(repo, { platform: process.platform, env: { VERIFACT_HOME: makeTempDir('vf-home-') }, homedir: makeTempDir() });
  if (!o.store) initHostStore(store, repo, process.platform);
  const keys = o.keys ?? generateSigningKeyPair();
  writeFileSync(join(store.dirs.keys, PUBLIC_KEY_FILE), keys.publicKeyPem);
  const drafts = o.drafts ?? [draft('h1', 'adds two numbers')];
  const agent: AgentAdapter = { ...claudeCodeAgent, examiner: new MockExaminerAdapter(drafts) };
  const builder = [...(o.builder ?? [GOOD])];
  const judge = [...(o.judge ?? [PASS_H1])];
  const state: Fakes = {
    repo,
    output: [],
    asked: [],
    rooms: [],
    destroyed: 0,
    prompts: [],
    given: [],
    judged: [],
    prepared: [],
    proxy: { spentUsd: 0, capExceeded: false, closed: false, tokens: new Set() },
    text: () => state.output.join('\n'),
  } as unknown as Fakes;

  let workspace: Record<string, { mode: number; data: Buffer }> = {};
  let step: BuilderStep = {};
  const driver: BuilderDriver & JudgeDriver = {
    kind: 'container',
    async create(c: RoomCreateOptions) {
      if (c.role === 'builder') {
        step = builder.length > 1 ? builder.shift()! : builder[0]!;
        if (step === 'infra') throw new Error('docker create failed: daemon gone');
      }
      state.rooms.push(c);
      return { id: `r${state.rooms.length}`, role: c.role, kind: 'container', destroyed: false } as RoomHandle;
    },
    async copyIn() {},
    async copyInTar(_h, tar) {
      workspace = Object.fromEntries(parseTar(tar).filter((e) => e.type === 'file').map((e) => [e.path.slice('workspace/'.length), { mode: e.mode, data: Buffer.from(e.data) }]));
      state.given.push(Object.fromEntries(Object.entries(workspace).map(([p, f]) => [p, f.data.toString()])));
    },
    async run(h: RoomHandle, cmd: string[], r: RoomRunOptions) {
      const done = (stdout = '') => ({ exitCode: 0, stdout, stderr: '', timedOut: false });
      if (h.role === 'examiner') {
        state.proxy.spentUsd += o.spendAtExaminer ?? 0;
        return done(JSON.stringify({ tests: drafts }));
      }
      if (cmd[0] === 'claude') {
        state.prompts.push(String(r.input));
        state.proxy.spentUsd += o.spendPerAttempt ?? 0.01;
        if (step === 'timeout') return { exitCode: null, stdout: '', stderr: '', timedOut: true };
        if (step === 'fail') return { exitCode: 1, stdout: '', stderr: 'API Error', timedOut: false };
        for (const [p, text] of Object.entries(step as Record<string, string | null>)) {
          if (text === null) delete workspace[p];
          else workspace[p] = { mode: workspace[p]?.mode ?? 0o644, data: Buffer.from(text) };
        }
        return done(JSON.stringify({ type: 'result', is_error: false, result: 'done' }));
      }
      return done(cmd.join(' ').includes('du -sk') ? '4\t/workspace' : '');
    },
    async copyOutTar() {
      return buildTar(Object.entries(workspace).map(([p, f]) => ({ path: `workspace/${p}`, type: 'file' as const, mode: f.mode, data: f.data })));
    },
    async copyOut() {},
    spawnExec() {
      throw new Error('the fake judge never spawns');
    },
    async destroy(h) {
      state.destroyed++;
      h.destroyed = true;
    },
  };

  const proxy: TaskProxy = {
    port: 4000,
    issueToken: () => {
      const t = String(state.proxy.tokens.size).padStart(64, 'a');
      state.proxy.tokens.add(t);
      return t;
    },
    revokeToken: (t) => void state.proxy.tokens.delete(t),
    get spentUsd() {
      return state.proxy.spentUsd;
    },
    get capExceeded() {
      return state.proxy.capExceeded;
    },
    unmetered: null,
    get usage() {
      return { requests: state.prompts.length, inputTokens: 100, outputTokens: 50 };
    },
    close: async () => void (state.proxy.closed = true),
  };

  const ask = o.ask === undefined ? (q: string) => (/approve the .*high-risk/i.test(q) ? 'approve' : 'a') : o.ask;
  state.deps = {
    taskId: o.taskId ?? 'task-test-0000',
    repo,
    store,
    keys,
    policy: { ...DEFAULT_POLICY, ...o.policy } as Policy,
    runner: runCommand,
    agent,
    driver,
    startProxy: async () => proxy,
    ensureImage: async () => undefined,
    judge: (async (j) => {
      state.judged.push(j);
      const s = judge.length > 1 ? judge.shift()! : judge[0]!;
      return { verdict: s.verdict, reason: s.reason ?? s.verdict, results: s.results ?? [], nonce: 'n', logs: [{ id: 'h1', exitCode: 1, timedOut: false, stdout: 'SECRET-LOG', stderr: '' }], replays: [] } as JudgeOutcome;
    }) as typeof runJudge,
    prepare: (async (p) => {
      const { readdirSync, readFileSync, statSync } = await import('node:fs');
      const files: Record<string, string> = {};
      const walk = (rel: string) => {
        for (const n of readdirSync(join(p.snapshotDir, rel))) {
          const r = rel ? `${rel}/${n}` : n;
          if (statSync(join(p.snapshotDir, r)).isDirectory()) walk(r);
          else files[r] = readFileSync(join(p.snapshotDir, r), 'utf8');
        }
      };
      walk('');
      state.prepared.push({ files });
      return { entries: [], built: [], reused: [] };
    }) as typeof prepareDependencies,
    ask: ask === null ? null : async (q: string) => {
      state.asked.push(q);
      return ask(q);
    },
    out: (l) => state.output.push(l),
  };
  return state;
}
