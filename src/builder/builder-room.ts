import type { AgentAdapter } from '../agents/types.js';
import { injectPreparedDependencies } from '../deps/dependency-prep.js';
import type { CacheEntry } from '../deps/dependency-prep.js';
import { VfError } from '../errors.js';
import type { TreeFile } from '../git/patch.js';
import type { RoomDriver, RoomHandle } from '../rooms/types.js';
import { buildTar, parseTar } from '../util/tar.js';
import type { TarInput } from '../util/tar.js';

/** The unprivileged `node` user of the agent image. */
export const BUILDER_USER = '1000:1000';
const UID = 1000;
const MAX_WORKSPACE_KB = 512 * 1024;

export interface BuilderDriver extends RoomDriver {
  copyInTar(handle: RoomHandle, tar: Buffer, roomDest: string): Promise<void>;
  copyOutTar(handle: RoomHandle, roomSrc: string, maxBytes: number): Promise<Buffer>;
}

export interface BuilderProxy {
  port: number;
  issueToken(role: 'builder'): string;
  revokeToken(token: string): void;
}

export type BuilderResult =
  | { status: 'completed'; files: TreeFile[] }
  /** The agent's fault: counts as an attempt. Infrastructure faults throw instead. */
  | { status: 'failed' | 'timeout'; detail: string };

/**
 * One Builder attempt in a fresh room: tracked files in, the agent runs with model egress through the proxy only, every
 * process of its user is killed, and the workspace leaves as a byte stream that is parsed in memory.
 */
export async function runBuilderAttempt(o: {
  driver: BuilderDriver;
  proxy: BuilderProxy;
  agent: AgentAdapter;
  files: readonly TreeFile[];
  deps: readonly CacheEntry[];
  prompt: string;
  timeoutMs: number;
}): Promise<BuilderResult> {
  const token = o.proxy.issueToken('builder');
  let room: RoomHandle | undefined;
  try {
    room = await o.driver.create({ role: 'builder', image: o.agent.image.tag, egress: { proxyPort: o.proxy.port, token } });
    await o.driver.copyInTar(room, workspaceTar(o.files), '/');
    for (const entry of o.deps) await injectPreparedDependencies({ driver: o.driver, handle: room, entry, workspace: '/' });
    const r = await o.driver.run(room, o.agent.builder.command(), { user: BUILDER_USER, workdir: '/workspace', input: o.prompt, timeoutMs: o.timeoutMs });
    if (r.timedOut) return { status: 'timeout', detail: `the Builder did not finish within ${Math.round(o.timeoutMs / 1000)} s` };
    const said = o.agent.builder.parse(r);
    if (!said.ok) return { status: 'failed', detail: said.detail };
    await o.driver.run(room, ['sh', '-c', 'kill -9 -1 2>/dev/null; true'], { user: BUILDER_USER, timeoutMs: 30_000, keepOnTimeout: true });
    const size = await o.driver.run(room, ['sh', '-c', 'du -sk /workspace'], { timeoutMs: 60_000 });
    const kb = Number.parseInt(size.stdout, 10);
    if (size.exitCode !== 0 || !Number.isSafeInteger(kb)) throw new VfError('could not measure the Builder workspace');
    if (kb > MAX_WORKSPACE_KB) return { status: 'failed', detail: `the Builder workspace is too large (${Math.round(kb / 1024)} MB)` };
    const tar = await o.driver.copyOutTar(room, '/workspace', 2 * MAX_WORKSPACE_KB * 1024);
    try {
      return { status: 'completed', files: workspaceFiles(tar) };
    } catch (e) {
      return { status: 'failed', detail: `the Builder workspace cannot be accepted: ${(e as Error).message}` };
    }
  } finally {
    o.proxy.revokeToken(token);
    if (room) await o.driver.destroy(room);
  }
}

/** `/workspace` owned by the Builder user, with the committed modes. */
function workspaceTar(files: readonly TreeFile[]): Buffer {
  const dirs = new Set<string>(['workspace']);
  for (const f of files) {
    const parts = f.path.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(`workspace/${parts.slice(0, i).join('/')}`);
  }
  const items: TarInput[] = [
    ...[...dirs].map((path): TarInput => ({ path, type: 'dir', mode: 0o755, uid: UID })),
    ...files.map((f): TarInput => ({ path: `workspace/${f.path}`, type: 'file', mode: f.mode, uid: UID, data: f.data })),
  ];
  return buildTar(items.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)));
}

/** Regular files only; a link, a special file, or a name that is unsafe on a host throws. */
function workspaceFiles(tar: Buffer): TreeFile[] {
  return parseTar(tar)
    .filter((e) => e.type === 'file' && e.path.startsWith('workspace/'))
    .map((e): TreeFile => ({ path: e.path.slice('workspace/'.length), mode: (e.mode & 0o111) !== 0 ? 0o755 : 0o644, data: Buffer.from(e.data) }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}
