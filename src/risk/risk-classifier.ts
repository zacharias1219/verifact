import { createHash } from 'node:crypto';
import { canonicalize } from '../crypto/canonical-json.js';
import { VfError } from '../errors.js';

export type RiskLevel = 'Low' | 'Normal' | 'High';

export interface DiffFile {
  oldPath: string | null;
  newPath: string | null;
  status: 'added' | 'deleted' | 'modified' | 'renamed' | 'copied';
  added: number;
  deleted: number;
  binary: boolean;
  oldMode: string | null;
  newMode: string | null;
  /** Trimmed added/removed hunk lines (first 500 each), kept for the dependency diff summary only. */
  addedLines: string[];
  removedLines: string[];
  /** True when the display lists above were capped. */
  truncated: boolean;
  /** Every diff line of this file, untrimmed (headers, modes, hunks, binary patch data): the approval digest input. */
  raw: string[];
}

export interface DependencyChange {
  file: string;
  ecosystem: 'node' | 'python';
  /** Display summary, capped at 500 lines each; never the approval basis. */
  added: string[];
  removed: string[];
  truncated: boolean;
}

export interface RiskResult {
  level: RiskLevel;
  reasons: string[];
  files: DiffFile[];
  totals: { files: number; changedLines: number };
  /** Non-empty whenever a dependency manifest or lockfile changed: shown to the human approver. */
  dependencyChanges: DependencyChange[];
  /**
   * SHA-256 over the full raw diff of every dependency file. Null when there are no dependency changes or
   * when the change cannot be bound to content (a binary lockfile diff without patch data): unapprovable.
   */
  dependencyDigest: string | null;
}

export interface RiskOptions {
  /** Extra globs from host `policy.json` `riskHighGlobs` (escalate only). */
  highGlobs?: readonly string[];
  maxFiles?: number;
  maxChangedLines?: number;
}

const MAX_KEPT_LINES = 500;

const NODE_DEPS = /^(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?)$/;
const PY_DEPS = /^(pyproject\.toml|requirements[^/]*\.txt|constraints[^/]*\.txt|uv\.lock|poetry\.lock|pipfile|pipfile\.lock|setup\.py|setup\.cfg)$/;

/** Built-in High rules on a lowercased path. Order matters only for the reason text. */
const HIGH_RULES: { why: string; test: (p: string, base: string) => boolean }[] = [
  { why: 'dependency manifest or lockfile', test: (_p, b) => NODE_DEPS.test(b) || PY_DEPS.test(b) || /^\.(npmrc|pypirc|yarnrc(\.yml)?)$/.test(b) },
  {
    why: 'build, CI, Docker, or script file',
    test: (p, b) =>
      /^(dockerfile.*|.*\.dockerfile|docker-compose.*|compose\.ya?ml|makefile|cmakelists\.txt|\.gitlab-ci\.yml|\.gitattributes|\.gitmodules)$/.test(b) ||
      /\.(ps1|psm1|sh|bash|zsh|bat|cmd)$/.test(b) ||
      /^(tsconfig.*\.json|(vitest|jest|vite|webpack|rollup|babel)\.config\..*|eslint\.config\..*|\.eslintrc.*)$/.test(b) ||
      /(^|\/)(\.github|\.husky|\.circleci)\//.test(p),
  },
  { why: 'judge, check, or factory path', test: (p) => /(^|\/)(checks|hidden-tests|pending-checks|\.factory|\.git|\.githooks)(\/|$)/.test(p) },
  {
    why: 'auth, crypto, proxy, payments, or database path',
    test: (p, b) =>
      /\.(sql|prisma)$/.test(b) ||
      /(^|[\s/._-])(auth\w*|oauth\w*|login|logout|sign-?in|sign-?up|session|sessions|passw(or)?d\w*|credentials?|secrets?|crypto\w*|cipher|signer|signing|keys?|keystore|proxy|proxies|payments?|billing|invoices?|checkout|stripe|subscriptions?|database|db|schema|migrations?)([\s/._-]|$)/.test(p),
  },
];

const DOC_BASENAME = /^(.*\.(md|markdown|txt)|licen[sc]e(\..*)?|copying(\..*)?|notice(\..*)?|changelog.*|authors(\..*)?)$/;

/** Parse a git unified diff (`git diff --binary` style). Throws on anything it cannot attribute. */
export function parseUnifiedDiff(text: string): DiffFile[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const files: DiffFile[] = [];
  let cur: DiffFile | undefined;
  let oldLeft = 0;
  let newLeft = 0;
  let inBinaryPatch = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (cur && !(line.startsWith('diff --git ') && oldLeft <= 0 && newLeft <= 0)) cur.raw.push(line);
    if (oldLeft > 0 || newLeft > 0) {
      const c = line[0];
      if (c === ' ' || (line === '' && i < lines.length - 1)) {
        oldLeft--;
        newLeft--;
      } else if (c === '-') {
        oldLeft--;
        cur!.deleted++;
        if (!keep(cur!.removedLines, line.slice(1))) cur!.truncated = true;
      } else if (c === '+') {
        newLeft--;
        cur!.added++;
        if (!keep(cur!.addedLines, line.slice(1))) cur!.truncated = true;
      } else if (c === '\\') {
        /* no newline at end of file */
      } else {
        throw new VfError(`unparseable diff: hunk ended early near line ${i + 1}`);
      }
      continue;
    }
    if (line.startsWith('diff --git ')) {
      inBinaryPatch = false;
      const [a, b] = splitGitHeader(line.slice('diff --git '.length));
      cur = { oldPath: a, newPath: b, status: 'modified', added: 0, deleted: 0, binary: false, oldMode: null, newMode: null, addedLines: [], removedLines: [], truncated: false, raw: [line] };
      files.push(cur);
      continue;
    }
    if (line === '' || line.startsWith('\\')) continue;
    if (!cur) throw new VfError(`unparseable diff: content before any "diff --git" header at line ${i + 1}`);
    if (inBinaryPatch) continue;
    let m: RegExpExecArray | null;
    if ((m = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line))) {
      oldLeft = m[1] === undefined ? 1 : Number(m[1]);
      newLeft = m[2] === undefined ? 1 : Number(m[2]);
    } else if ((m = /^old mode (\d{6})$/.exec(line))) cur.oldMode = m[1]!;
    else if ((m = /^new mode (\d{6})$/.exec(line))) cur.newMode = m[1]!;
    else if ((m = /^new file mode (\d{6})$/.exec(line))) {
      cur.status = 'added';
      cur.newMode = m[1]!;
      cur.oldPath = null;
    } else if ((m = /^deleted file mode (\d{6})$/.exec(line))) {
      cur.status = 'deleted';
      cur.oldMode = m[1]!;
      cur.newPath = null;
    } else if ((m = /^rename from (.+)$/.exec(line))) {
      cur.status = 'renamed';
      cur.oldPath = unquote(m[1]!);
    } else if ((m = /^rename to (.+)$/.exec(line))) cur.newPath = unquote(m[1]!);
    else if ((m = /^copy from (.+)$/.exec(line))) {
      cur.status = 'copied';
      cur.oldPath = unquote(m[1]!);
    } else if ((m = /^copy to (.+)$/.exec(line))) cur.newPath = unquote(m[1]!);
    // Git ends these two lines with a tab when the path holds a space; a tab that is part of a name is C-quoted.
    else if ((m = /^--- (.+?)\t?$/.exec(line))) cur.oldPath = m[1] === '/dev/null' ? null : stripPrefix(unquote(m[1]!), 'a/');
    else if ((m = /^\+\+\+ (.+?)\t?$/.exec(line))) cur.newPath = m[1] === '/dev/null' ? null : stripPrefix(unquote(m[1]!), 'b/');
    else if (/^Binary files .* differ$/.test(line)) cur.binary = true;
    else if (line === 'GIT binary patch') {
      cur.binary = true;
      inBinaryPatch = true;
    } else if (/^(index |similarity index |dissimilarity index )/.test(line)) {
      /* metadata */
    } else {
      throw new VfError(`unparseable diff: unexpected line ${i + 1}`);
    }
  }
  if (oldLeft > 0 || newLeft > 0) throw new VfError('unparseable diff: truncated hunk');
  for (const f of files) if (f.oldPath === null && f.newPath === null) throw new VfError('unparseable diff: file without a path');
  return files;
}

/** Deterministic Low / Normal / High classification of a Builder patch (AC-6). */
export function classifyPatch(diff: string, opts: RiskOptions = {}): RiskResult {
  const maxFiles = opts.maxFiles ?? 40;
  const maxLines = opts.maxChangedLines ?? 1500;
  let files: DiffFile[];
  try {
    files = parseUnifiedDiff(diff);
  } catch (e) {
    return { level: 'High', reasons: [(e as Error).message], files: [], totals: { files: 0, changedLines: 0 }, dependencyChanges: [], dependencyDigest: null };
  }
  const custom = (opts.highGlobs ?? []).map((g) => ({ g, re: globToRegExp(g) }));
  const reasons: string[] = [];
  let allDocs = true;
  for (const f of files) {
    const paths = [f.oldPath, f.newPath].filter((p): p is string => p !== null);
    for (const p of new Set(paths)) {
      // eslint-disable-next-line no-control-regex
      if (/[\\\x00-\x1f\x7f]/.test(p)) reasons.push(`path contains a backslash or control character: ${JSON.stringify(p)}`);
      // Treat backslashes as separators so `src\auth` still matches the auth rule.
      const lower = p.toLowerCase().replace(/\\/g, '/');
      const base = lower.split('/').pop() ?? lower;
      for (const r of HIGH_RULES) if (r.test(lower, base)) reasons.push(`${r.why}: ${p}`);
      for (const c of custom) if (c.re.test(lower) || (!c.g.includes('/') && c.re.test(base))) reasons.push(`policy riskHighGlobs "${c.g}": ${p}`);
      if (!DOC_BASENAME.test(base)) allDocs = false;
    }
    if (f.binary) reasons.push(`binary change: ${f.newPath ?? f.oldPath}`);
    const modes = [f.oldMode, f.newMode];
    if (modes.includes('120000')) reasons.push(`symlink mode: ${f.newPath ?? f.oldPath}`);
    if (modes.includes('160000')) reasons.push(`submodule (gitlink) change: ${f.newPath ?? f.oldPath}`);
    if (f.newMode === '100755' && f.oldMode !== '100755') reasons.push(`executable mode: ${f.newPath ?? f.oldPath}`);
    else if (f.oldMode === '100755' && f.newMode !== null && f.newMode !== '100755') reasons.push(`executable mode change: ${f.newPath ?? f.oldPath}`);
  }
  const changedLines = files.reduce((n, f) => n + f.added + f.deleted, 0);
  if (files.length > maxFiles) reasons.push(`patch touches ${files.length} files (> ${maxFiles})`);
  if (changedLines > maxLines) reasons.push(`patch changes ${changedLines} lines (> ${maxLines})`);

  const dependencyChanges: DependencyChange[] = [];
  const depFiles: DiffFile[] = [];
  for (const f of files) {
    const base = (f.newPath ?? f.oldPath ?? '').toLowerCase().replace(/\\/g, '/').split('/').pop() ?? '';
    const oldBase = (f.oldPath ?? '').toLowerCase().replace(/\\/g, '/').split('/').pop() ?? '';
    const eco = NODE_DEPS.test(base) || NODE_DEPS.test(oldBase) ? 'node' : PY_DEPS.test(base) || PY_DEPS.test(oldBase) ? 'python' : null;
    if (eco) {
      dependencyChanges.push({ file: (f.newPath ?? f.oldPath)!, ecosystem: eco, added: f.addedLines, removed: f.removedLines, truncated: f.truncated });
      depFiles.push(f);
    }
  }
  // A binary dependency diff without patch data cannot be bound to its content: leave it unapprovable.
  const unbindable = depFiles.some((f) => f.binary && !f.raw.includes('GIT binary patch'));
  const dependencyDigest =
    depFiles.length === 0 || unbindable
      ? null
      : createHash('sha256')
          .update(canonicalize(depFiles.map((f) => ({ oldPath: f.oldPath, newPath: f.newPath, raw: f.raw }))))
          .digest('hex');

  const level: RiskLevel = reasons.length > 0 ? 'High' : allDocs ? 'Low' : 'Normal';
  return { level, reasons, files, totals: { files: files.length, changedLines }, dependencyChanges, dependencyDigest };
}

/** Adds a trimmed display line; returns false when the display cap dropped it. */
function keep(list: string[], s: string): boolean {
  const t = s.trim();
  if (t === '') return true;
  if (list.length >= MAX_KEPT_LINES) return false;
  list.push(t);
  return true;
}

function stripPrefix(p: string, prefix: string): string {
  if (!p.startsWith(prefix)) throw new VfError(`unparseable diff: path ${JSON.stringify(p)} lacks ${prefix}`);
  return p.slice(prefix.length);
}

/** `a/<old> b/<new>`, either side optionally C-quoted. */
function splitGitHeader(rest: string): [string, string] {
  const tokens: string[] = [];
  let s = rest;
  while (s.length > 0 && tokens.length < 2) {
    if (s.startsWith('"')) {
      const end = findQuoteEnd(s);
      tokens.push(unquote(s.slice(0, end + 1)));
      s = s.slice(end + 1).replace(/^ /, '');
    } else if (tokens.length === 0 && !rest.includes('"')) {
      // Unquoted with possible spaces: split where both halves name the same path, else at the only " b/".
      const candidates = [...s.matchAll(/ b\//g)].map((m) => m.index!);
      const same = candidates.find((i) => s.slice(2, i) === s.slice(i + 3));
      const at = same ?? (candidates.length === 1 ? candidates[0] : undefined);
      if (at === undefined) throw new VfError('unparseable diff: ambiguous "diff --git" header');
      tokens.push(s.slice(0, at), s.slice(at + 1));
      s = '';
    } else {
      const sp = s.indexOf(' ');
      tokens.push(sp === -1 ? s : s.slice(0, sp));
      s = sp === -1 ? '' : s.slice(sp + 1);
    }
  }
  if (tokens.length !== 2 || s !== '') throw new VfError('unparseable diff: malformed "diff --git" header');
  return [stripPrefix(tokens[0]!, 'a/'), stripPrefix(tokens[1]!, 'b/')];
}

function findQuoteEnd(s: string): number {
  for (let i = 1; i < s.length; i++) {
    if (s[i] === '\\') i++;
    else if (s[i] === '"') return i;
  }
  throw new VfError('unparseable diff: unterminated quoted path');
}

/** Git C-style quoting: `"a/x\303\251 y"` -> `a/xé y`. Unquoted input is returned as is. */
function unquote(s: string): string {
  if (!s.startsWith('"')) return s;
  if (!s.endsWith('"') || s.length < 2) throw new VfError('unparseable diff: bad quoted path');
  const body = s.slice(1, -1);
  const bytes: number[] = [];
  const esc: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '\\': 92, '"': 34 };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const next = body[i + 1] ?? '';
    if (/[0-7]/.test(next)) {
      bytes.push(Number.parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else if (next in esc) {
      bytes.push(esc[next]!);
      i += 1;
    } else {
      throw new VfError('unparseable diff: bad escape in quoted path');
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** Minimal glob: `**`, `*`, `?`, `{a,b}`; case-insensitive. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        const slash = glob[i + 2] === '/';
        re += slash ? '(?:.*/)?' : '.*';
        i += slash ? 2 : 1;
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      if (end === -1) throw new VfError(`invalid glob ${glob}`);
      re += `(?:${glob
        .slice(i + 1, end)
        .split(',')
        .map((p) => p.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*'))
        .join('|')})`;
      i = end;
    } else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}
