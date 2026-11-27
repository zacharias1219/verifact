import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeRepoId,
  findGitRoot,
  initHostStore,
  resolveHostBase,
  resolveHostStore,
  STORE_SUBDIRS,
} from '../../src/store/host-store.js';
import { DEFAULT_POLICY } from '../../src/policy/policy.js';
import { runCommand } from '../../src/util/exec.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);

const hostCtx = (env: Record<string, string | undefined>, homedir = makeTempDir('vf-home-')) => ({
  platform: process.platform,
  env,
  homedir,
});

describe('resolveHostBase', () => {
  it('uses %LOCALAPPDATA%\\VeriFact on Windows', () => {
    const base = resolveHostBase({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, homedir: 'C:\\Users\\u' });
    expect(base).toBe(win32.join('C:\\Users\\u\\AppData\\Local', 'VeriFact'));
  });

  it('fails closed on Windows when LOCALAPPDATA is missing or relative', () => {
    expect(() => resolveHostBase({ platform: 'win32', env: {}, homedir: 'C:\\Users\\u' })).toThrow(/LOCALAPPDATA/);
    expect(() => resolveHostBase({ platform: 'win32', env: { LOCALAPPDATA: 'rel\\path' }, homedir: 'C:\\Users\\u' })).toThrow(/LOCALAPPDATA/);
  });

  it('uses ~/Library/Application Support/VeriFact on macOS', () => {
    const base = resolveHostBase({ platform: 'darwin', env: {}, homedir: '/Users/u' });
    expect(base).toBe(posix.join('/Users/u', 'Library', 'Application Support', 'VeriFact'));
  });

  it('fails closed on unsupported platforms without VERIFACT_HOME', () => {
    expect(() => resolveHostBase({ platform: 'linux', env: {}, homedir: '/home/u' })).toThrow(/unsupported platform/i);
  });

  it('honours an absolute VERIFACT_HOME and rejects a relative one', () => {
    expect(resolveHostBase({ platform: 'darwin', env: { VERIFACT_HOME: '/opt/vf' }, homedir: '/Users/u' })).toBe('/opt/vf');
    expect(() => resolveHostBase({ platform: 'darwin', env: { VERIFACT_HOME: 'vf' }, homedir: '/Users/u' })).toThrow(/VERIFACT_HOME/);
  });
});

describe('computeRepoId', () => {
  it('is <slug>-<12 hex chars of sha256(canonical path)>', () => {
    const repo = makeGitRepo('My Cool_Repo');
    const id = computeRepoId(repo, process.platform);
    expect(id).toMatch(/^my-cool-repo-[0-9a-f]{12}$/);
    expect(computeRepoId(repo, process.platform)).toBe(id);
  });

  it('differs for repos with the same name at different paths', () => {
    expect(computeRepoId(makeGitRepo('same'), process.platform)).not.toBe(computeRepoId(makeGitRepo('same'), process.platform));
  });

  it.runIf(process.platform === 'win32')('is case-insensitive on Windows', () => {
    const repo = makeGitRepo('casey');
    expect(computeRepoId(repo.toUpperCase(), 'win32')).toBe(computeRepoId(repo, 'win32'));
  });
});

describe('findGitRoot', () => {
  it('returns the repository top level from a subdirectory', async () => {
    const repo = makeGitRepo();
    const sub = join(repo, 'a', 'b');
    mkdirSync(sub, { recursive: true });
    const root = await findGitRoot(sub, runCommand);
    expect(computeRepoId(root, process.platform)).toBe(computeRepoId(repo, process.platform));
  });

  it('fails closed outside a git repository', async () => {
    await expect(findGitRoot(makeTempDir(), runCommand)).rejects.toThrow(/not inside a git repository/i);
  });
});

describe('resolveHostStore', () => {
  it('places the store under <base>/projects/<repo-id> outside the repo', () => {
    const repo = makeGitRepo();
    const home = makeTempDir('vf-store-');
    const store = resolveHostStore(repo, hostCtx({ VERIFACT_HOME: home }));
    expect(store.root).toBe(join(home, 'projects', computeRepoId(repo, process.platform)));
    expect(store.policyFile).toBe(join(store.root, 'policy.json'));
    expect(store.dirs.keys).toBe(join(store.root, 'keys'));
  });

  it('rejects VERIFACT_HOME inside the target repository', () => {
    const repo = makeGitRepo();
    expect(() => resolveHostStore(repo, hostCtx({ VERIFACT_HOME: join(repo, '.vf') }))).toThrow(/inside the target repository/i);
  });

  it('rejects VERIFACT_HOME inside the target repository with different casing or dot segments', () => {
    const repo = makeGitRepo();
    const sneaky = join(repo, 'x', '..', 'judge');
    expect(() => resolveHostStore(repo, hostCtx({ VERIFACT_HOME: sneaky }))).toThrow(/inside the target repository/i);
    if (process.platform === 'win32') {
      expect(() => resolveHostStore(repo, hostCtx({ VERIFACT_HOME: join(repo.toUpperCase(), 'judge') }))).toThrow(/inside the target repository/i);
    }
  });

  it('rejects VERIFACT_HOME inside any other git repository tree', () => {
    const repo = makeGitRepo();
    const other = makeGitRepo('other');
    expect(() => resolveHostStore(repo, hostCtx({ VERIFACT_HOME: join(other, 'state') }))).toThrow(/git repository tree/i);
  });

  it('rejects VERIFACT_HOME that symlink-resolves inside the repository', () => {
    const repo = makeGitRepo();
    const target = join(repo, 'hidden');
    mkdirSync(target);
    const link = join(makeTempDir('vf-link-'), 'home');
    symlinkSync(target, link, 'junction');
    expect(() => resolveHostStore(repo, hostCtx({ VERIFACT_HOME: link }))).toThrow(/inside the target repository|git repository tree/i);
  });

  it.runIf(process.platform === 'win32')('rejects a default LOCALAPPDATA base that sits inside the repository', () => {
    const repo = makeGitRepo();
    expect(() => resolveHostStore(repo, hostCtx({ LOCALAPPDATA: join(repo, 'appdata') }))).toThrow(/inside the target repository/i);
  });

  it.runIf(process.platform === 'darwin')('rejects a default home base that sits inside the repository', () => {
    const repo = makeGitRepo();
    expect(() => resolveHostStore(repo, hostCtx({}, repo))).toThrow(/inside the target repository/i);
  });
});

describe('initHostStore', () => {
  it('creates every judge subdirectory and a default policy.json', () => {
    const repo = makeGitRepo();
    const store = resolveHostStore(repo, hostCtx({ VERIFACT_HOME: makeTempDir('vf-store-') }));
    initHostStore(store, repo, process.platform);
    expect(STORE_SUBDIRS).toEqual(['checks', 'hidden-tests', 'pending-checks', 'records', 'deps-cache', 'keys']);
    for (const name of STORE_SUBDIRS) {
      expect(statSync(join(store.root, name)).isDirectory()).toBe(true);
    }
    expect(JSON.parse(readFileSync(store.policyFile, 'utf8'))).toEqual(DEFAULT_POLICY);
    if (process.platform !== 'win32') {
      expect(statSync(store.root).mode & 0o077).toBe(0);
    }
  });

  it('keeps an existing valid policy.json on re-init', () => {
    const repo = makeGitRepo();
    const store = resolveHostStore(repo, hostCtx({ VERIFACT_HOME: makeTempDir('vf-store-') }));
    initHostStore(store, repo, process.platform);
    writeFileSync(store.policyFile, JSON.stringify({ ...DEFAULT_POLICY, maxAttempts: 2 }));
    initHostStore(store, repo, process.platform);
    expect(JSON.parse(readFileSync(store.policyFile, 'utf8')).maxAttempts).toBe(2);
  });

  it('fails closed when an existing policy.json is invalid', () => {
    const repo = makeGitRepo();
    const store = resolveHostStore(repo, hostCtx({ VERIFACT_HOME: makeTempDir('vf-store-') }));
    initHostStore(store, repo, process.platform);
    writeFileSync(store.policyFile, '{"version":1,"skipJudge":true}');
    expect(() => initHostStore(store, repo, process.platform)).toThrow(/policy/i);
  });

  it('rejects a pre-existing subdirectory that is a junction into the repository', () => {
    const repo = makeGitRepo();
    const store = resolveHostStore(repo, hostCtx({ VERIFACT_HOME: makeTempDir('vf-store-') }));
    mkdirSync(store.root, { recursive: true });
    const inside = join(repo, 'leak');
    mkdirSync(inside);
    symlinkSync(inside, join(store.root, 'hidden-tests'), 'junction');
    expect(() => initHostStore(store, repo, process.platform)).toThrow(/inside the target repository/i);
  });
});
