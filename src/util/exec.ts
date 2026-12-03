import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path';

type Env = Record<string, string | undefined>;

/**
 * Absolute path of a Windows system binary under %SystemRoot%\System32 (for example `whoami.exe` or
 * `WindowsPowerShell\v1.0\powershell.exe`) so PATH entries such as Git Bash's `whoami` cannot shadow it.
 * Falls back to the bare file name only when the System32 copy is absent.
 */
export function windowsSystemBinary(relative: string, env: Env = process.env): string {
  const configured = env.SystemRoot?.trim();
  const root = configured && isAbsolute(configured) ? configured : 'C:\\Windows';
  const full = join(root, 'System32', ...relative.split('\\'));
  return existsSync(full) ? full : win32.basename(relative);
}

export interface ExecResult {
  /** Process exit code, or null when it could not start or was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** Set when the process was killed for exceeding `timeoutMs`. */
  timedOut?: boolean;
  /** Raw stdout bytes, present when `binary: true` was requested. */
  stdoutBytes?: Buffer;
}

export interface ExecOptions {
  /** Stdin; a Buffer is written as raw bytes (e.g. a tar stream for `docker cp -`). */
  input?: string | Buffer;
  timeoutMs?: number;
  /** Per stream: past this many bytes the process is killed and the code is null. Default: no limit. */
  maxOutputBytes?: number;
  /** Also return raw stdout bytes (`stdoutBytes`) for binary output such as `git cat-file --batch`. */
  binary?: boolean;
  /**
   * Directories whose programs must never run (the target repo). Each one also covers its
   * enclosing git work tree. The process cwd is always treated as untrusted.
   */
  untrustedDirs?: string[];
}

export type CommandRunner = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

const WIN_SPAWNABLE = ['.COM', '.EXE', '.BAT', '.CMD'];
const SHELL_SAFE_ARG = /^[A-Za-z0-9._:=/\\-]+$/;

/**
 * Resolves a command to an absolute file using only absolute PATH entries that lie outside every
 * untrusted directory (and its git tree). Empty, ".", and relative PATH segments are ignored.
 * Returns null when no trusted copy exists: callers never fall back to cwd or bare-name search.
 */
export function resolveExecutable(
  cmd: string,
  opts: { platform: NodeJS.Platform; env: Env; untrustedDirs: string[] },
): string | null {
  const isWin = opts.platform === 'win32';
  const p = isWin ? win32 : posix;
  const untrusted = expandUntrusted(opts.untrustedDirs, opts.platform);
  const trusted = (file: string) => !untrusted.some((u) => isInside(realOrSelf(file), u, opts.platform));
  const exts = isWin ? windowsExtensions(cmd, opts.env) : [''];

  if (p.isAbsolute(cmd)) {
    for (const ext of exts) {
      const file = cmd + ext;
      if (isRunnableFile(file, isWin) && trusted(file)) return file;
    }
    return null;
  }
  if (cmd.includes('/') || cmd.includes('\\')) return null; // relative paths are never resolved
  const pathVar = (isWin ? (opts.env.Path ?? opts.env.PATH ?? opts.env.path) : opts.env.PATH) ?? '';
  for (const raw of pathVar.split(isWin ? ';' : ':')) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (dir === '' || !p.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const file = p.join(dir, cmd + ext);
      if (isRunnableFile(file, isWin) && trusted(file) && trusted(dir)) return file;
    }
  }
  return null;
}

/**
 * Streaming counterpart of `runCommand` with the same trust rules (absolute executable from trusted PATH,
 * trusted cwd, `NoDefaultCurrentDirectoryInExePath=1`). No shell: `.cmd`/`.bat` targets are refused.
 */
export function spawnTrusted(cmd: string, args: string[], opts: { untrustedDirs?: string[] } = {}): ChildProcess {
  const untrusted = [process.cwd(), ...(opts.untrustedDirs ?? [])];
  const resolved = resolveExecutable(cmd, { platform: process.platform, env: process.env, untrustedDirs: untrusted });
  if (!resolved) throw new Error(`command not found on trusted PATH: ${cmd}`);
  if (process.platform === 'win32' && /\.(bat|cmd)$/i.test(resolved)) throw new Error(`refusing to stream through a shell shim: ${resolved}`);
  const expanded = expandUntrusted(untrusted, process.platform);
  const cwd = [tmpdir(), homedir()].map((d) => realOrSelf(d)).find((d) => !expanded.some((u) => isInside(d, u, process.platform)));
  if (!cwd) throw new Error('no trusted working directory outside the target repository');
  return spawn(resolved, args, { shell: false, cwd, env: { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' }, windowsHide: true, stdio: 'pipe' });
}

/**
 * Spawns a resolved absolute executable with a trusted cwd (outside every untrusted directory)
 * and `NoDefaultCurrentDirectoryInExePath=1`, so neither libuv/CreateProcess nor cmd.exe searches
 * the current directory. Never throws; failures become a null/non-zero code.
 */
export const runCommand: CommandRunner = async (cmd, args, opts = {}) => {
  const untrusted = [process.cwd(), ...(opts.untrustedDirs ?? [])];
  const resolved = resolveExecutable(cmd, { platform: process.platform, env: process.env, untrustedDirs: untrusted });
  if (!resolved) return { code: null, stdout: '', stderr: `command not found on trusted PATH: ${cmd}` };
  const expanded = expandUntrusted(untrusted, process.platform);
  const cwd = [tmpdir(), homedir()].map((d) => realOrSelf(d)).find((d) => !expanded.some((u) => isInside(d, u, process.platform)));
  if (!cwd) return { code: null, stdout: '', stderr: 'no trusted working directory outside the target repository' };
  const env = { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' };
  const needsShell = process.platform === 'win32' && /\.(bat|cmd)$/i.test(resolved);
  if (needsShell && !args.every((a) => SHELL_SAFE_ARG.test(a))) {
    return { code: null, stdout: '', stderr: `refusing to pass shell-unsafe arguments to ${resolved}` };
  }
  return new Promise((done) => {
    // Windows npm shims (*.cmd) can only start through cmd.exe; arguments are restricted above.
    const child = needsShell
      ? spawn(`"${resolved}" ${args.join(' ')}`, { shell: windowsSystemBinary('cmd.exe'), cwd, env, windowsHide: true })
      : spawn(resolved, args, { shell: false, cwd, env, windowsHide: true });
    const out: Buffer[] = [];
    let stderr = '';
    let outBytes = 0;
    let errBytes = 0;
    const limit = opts.maxOutputBytes ?? Infinity;
    let settled = false;
    const finish = (r: Omit<ExecResult, 'stdout'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const bytes = Buffer.concat(out);
      done({ ...r, stdout: bytes.toString('utf8'), ...(opts.binary ? { stdoutBytes: bytes } : {}) });
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ code: null, stderr: `${stderr}\ntimed out after ${opts.timeoutMs}ms`, timedOut: true });
    }, opts.timeoutMs ?? 60_000);
    const overflow = () => {
      child.kill();
      finish({ code: null, stderr });
    };
    child.stdout.on('data', (d: Buffer) => {
      outBytes += d.length;
      if (outBytes > limit) return overflow();
      out.push(d);
    });
    child.stderr.setEncoding('utf8').on('data', (d: string) => {
      errBytes += Buffer.byteLength(d);
      if (errBytes > limit) return overflow();
      stderr += d;
    });
    child.on('error', (e) => finish({ code: null, stderr: e.message }));
    child.on('close', (code) => finish({ code, stderr }));
    child.stdin.on('error', () => undefined);
    child.stdin.end(opts.input ?? '');
  });
};

function windowsExtensions(cmd: string, env: Env): string[] {
  const allowed = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((e) => e.trim().toUpperCase())
    .filter((e) => WIN_SPAWNABLE.includes(e));
  const exts = allowed.length > 0 ? allowed : WIN_SPAWNABLE;
  return exts.some((e) => cmd.toUpperCase().endsWith(e)) ? [''] : exts;
}

function isRunnableFile(file: string, isWin: boolean): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (!isWin) accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Real paths of each untrusted dir plus its enclosing git work tree (found by walking up to `.git`). */
function expandUntrusted(dirs: string[], platform: NodeJS.Platform): string[] {
  const out: string[] = [];
  for (const d of dirs) {
    const real = realOrSelf(d);
    out.push(real);
    for (let cur = real; ; ) {
      if (existsSync(join(cur, '.git'))) {
        out.push(cur);
        break;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return out.map((d) => fold(d, platform));
}

function realOrSelf(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
}

function fold(p: string, platform: NodeJS.Platform): string {
  const n = resolve(p);
  return platform === 'win32' || platform === 'darwin' ? n.toLowerCase() : n;
}

function isInside(child: string, foldedParent: string, platform: NodeJS.Platform): boolean {
  const rel = relative(foldedParent, fold(child, platform));
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}
