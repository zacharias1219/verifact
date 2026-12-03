import { VfError } from '../errors.js';

export const ROOM_ROLES = ['examiner', 'prep', 'builder', 'judge'] as const;
export type RoomRole = (typeof ROOM_ROLES)[number];

export interface RoomEgress {
  /** Host credential proxy port (listening on host loopback). */
  proxyPort: number;
  /** Ephemeral per-room session token issued by the proxy; never a real model key. */
  token: string;
}

export interface RoomCreateOptions {
  role: RoomRole;
  /** Container image (container driver) or agent/kit name (sbx driver). */
  image: string;
  /** Extra env; must pass `validateRoomEnv`. */
  env?: Record<string, string>;
  /** Omit for an offline room. Forbidden for `judge`. */
  egress?: RoomEgress;
}

export interface RoomHandle {
  readonly id: string;
  readonly role: RoomRole;
  readonly kind: 'container' | 'sbx';
  /** Internal network (container driver, rooms with egress). */
  readonly network?: string;
  /** Egress relay container (container driver, rooms with egress). */
  readonly gate?: string;
  destroyed: boolean;
}

export interface RoomRunOptions {
  timeoutMs: number;
  user?: string;
  workdir?: string;
  env?: Record<string, string>;
  input?: string;
  /** Private temp dir for this process (`TMPDIR`): an absolute room path, set only by VeriFact itself. */
  tmpdir?: string;
  /** Per stream: past this many bytes the run is cut off with a null exit code. */
  maxOutputBytes?: number;
  /**
   * Keep the room on a run timeout (default: destroy it). Only for callers such as the Judge that
   * clean up the timed-out process themselves and must keep running further checks.
   */
  keepOnTimeout?: boolean;
}

export interface RoomExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** The 5-method room contract every isolation backend implements. */
export interface RoomDriver {
  readonly kind: 'container' | 'sbx';
  create(opts: RoomCreateOptions): Promise<RoomHandle>;
  copyIn(handle: RoomHandle, hostPath: string, roomDest: string): Promise<void>;
  run(handle: RoomHandle, cmd: string[], opts: RoomRunOptions): Promise<RoomExecResult>;
  copyOut(handle: RoomHandle, roomSrc: string, hostDest: string): Promise<void>;
  destroy(handle: RoomHandle): Promise<void>;
}

/** Caller-supplied env keys a room may receive. Proxy and credential variables are set only by the driver. */
export const ROOM_ENV_ALLOWLIST = new Set(['LANG', 'LC_ALL', 'TZ', 'CI', 'NODE_ENV', 'VF_TASK_ID', 'VF_ROOM_ROLE']);

export function validateRoomEnv(env: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (!ROOM_ENV_ALLOWLIST.has(k)) throw new VfError(`room env "${k}" is not allowlisted`);
    if (typeof v !== 'string' || /[\r\n\0]/.test(v) || v.length > 4096) throw new VfError(`room env "${k}" has an invalid value`);
    out[k] = v;
  }
  return out;
}

export function assertLive(handle: RoomHandle): void {
  if (handle.destroyed) throw new VfError(`room ${handle.id} is destroyed`);
}
