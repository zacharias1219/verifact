import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, join, win32 } from 'node:path';

/**
 * Absolute path of a Windows system binary under %SystemRoot%\System32 (for example `whoami.exe` or
 * `WindowsPowerShell\v1.0\powershell.exe`) so PATH entries such as Git Bash's `whoami` cannot shadow it.
 * Falls back to the bare file name only when the System32 copy is absent.
 */
export function windowsSystemBinary(relative: string, env: Record<string, string | undefined> = process.env): string {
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
}

export interface ExecOptions {
  input?: string;
  timeoutMs?: number;
  /**
   * Run through the OS shell. Only for fixed command strings with no user input
   * (Windows npm shims such as `claude.cmd` cannot start without a shell).
   */
  shell?: boolean;
}

export type CommandRunner = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;

/** Spawns a process without a shell by default and never throws; failures become a null/non-zero code. */
export const runCommand: CommandRunner = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    const useShell = opts.shell === true;
    const child = useShell
      ? spawn([cmd, ...args].join(' '), { shell: true, windowsHide: true })
      : spawn(cmd, args, { shell: false, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (r: ExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ code: null, stdout, stderr: `${stderr}\ntimed out after ${opts.timeoutMs}ms` });
    }, opts.timeoutMs ?? 60_000);
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.on('error', (e) => finish({ code: null, stdout, stderr: e.message }));
    child.on('close', (code) => finish({ code, stdout, stderr }));
    child.stdin.on('error', () => undefined);
    child.stdin.end(opts.input ?? '');
  });
