import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { windowsSystemBinary } from '../../src/util/exec.js';
import { cleanupTempDirs, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);

describe('windowsSystemBinary', () => {
  it('resolves to %SystemRoot%\\System32\\<name> when present (no PATH shadowing)', () => {
    const root = makeTempDir('vf-sysroot-');
    mkdirSync(join(root, 'System32'));
    writeFileSync(join(root, 'System32', 'whoami.exe'), '');
    expect(windowsSystemBinary('whoami.exe', { SystemRoot: root })).toBe(join(root, 'System32', 'whoami.exe'));
  });

  it('falls back to the bare name when the System32 binary is absent', () => {
    const root = makeTempDir('vf-sysroot-');
    expect(windowsSystemBinary('icacls.exe', { SystemRoot: root })).toBe('icacls.exe');
  });

  it('ignores a relative SystemRoot', () => {
    const r = windowsSystemBinary('whoami.exe', { SystemRoot: 'Windows' });
    expect(r.startsWith('Windows')).toBe(false);
    expect(r === 'whoami.exe' || /^C:\\Windows\\System32\\whoami\.exe$/i.test(r)).toBe(true);
  });

  it.runIf(process.platform === 'win32')('finds the real Windows binaries on this host', () => {
    for (const name of ['whoami.exe', 'icacls.exe', 'WindowsPowerShell\\v1.0\\powershell.exe']) {
      expect(windowsSystemBinary(name).toLowerCase()).toMatch(/\\system32\\/);
    }
  });
});
