import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Temp folders that hold copies of the target repository. Each is removed in its owner's `finally`; the list also lets
 * an interrupt remove them, because `process.exit` runs no `finally`.
 */
const live = new Set<string>();

/** Windows refuses a removal while a child process still holds the folder: retry for about 5 s. */
const REMOVE = { recursive: true, force: true, maxRetries: 10, retryDelay: 100 } as const;

export function makeScratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  live.add(dir);
  return dir;
}

export function removeScratchDir(dir: string): void {
  rmSync(dir, REMOVE);
  live.delete(dir);
}

/** Removes every scratch folder that is still live. Returns those that could not be removed. */
export function removeAllScratchDirs(): string[] {
  const left: string[] = [];
  for (const dir of [...live]) {
    try {
      removeScratchDir(dir);
    } catch {
      left.push(dir);
    }
  }
  return left;
}
