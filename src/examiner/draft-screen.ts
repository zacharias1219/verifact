/**
 * Early, readable screening of hidden test drafts (QA PR #4 defects Q, R, and U). Text-based and
 * deliberately narrow: a draft is refused only when every assertion checks an exec exit code or an empty output. The Judge's replay of
 * each exec is what decides at run time; this only spares the reviewer a test that could never count.
 */

/** Blank out strings, templates, regular expressions, and comments, so only code structure and emptiness remain. */
function maskLiterals(src: string): string {
  const s = src.replace(/\[\s*(['"])(code|signal|stderr|stdout)\1\s*\]/g, '.$2');
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    const next = s[i + 1];
    if (c === '/' && next === '/') {
      while (i < s.length && s[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && next === '*') {
      const end = s.indexOf('*/', i + 2);
      i = end === -1 ? s.length : end + 1;
      out += ' ';
    } else if (c === '"' || c === "'" || c === '`') {
      const start = ++i;
      for (; i < s.length && s[i] !== c; i++) if (s[i] === '\\') i++;
      out += i > start ? '"0"' : '""';
    } else if (c === '/' && /(^|[(,=:[!&|?{};+\-*%<>~^]|\breturn|\btypeof)\s*$/.test(out)) {
      let inClass = false;
      for (i++; i < s.length && (inClass || s[i] !== '/') && s[i] !== '\n'; i++) {
        if (s[i] === '\\') i++;
        else if (s[i] === '[') inClass = true;
        else if (s[i] === ']') inClass = false;
      }
      while (/[a-z]/.test(s[i + 1] ?? '')) i++;
      out += '"0"';
    } else out += c;
  }
  return out;
}

/** Index just past the parenthesis that closes the one at `open`, or -1. */
function closeParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')' && --depth === 0) return i + 1;
  }
  return -1;
}

function splitArgs(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if ('([{'.includes(s[i]!)) depth++;
    else if (')]}'.includes(s[i]!)) depth--;
    else if (s[i] === ',' && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out.map((a) => a.trim()).filter((a) => a !== '');
}

const LITERAL = /^(?:[\s\d.()!=<>&|?:+\-*%,"]|\b(?:true|false|null|undefined|Number|String|Boolean|typeof)\b)*$/;
const isLiteral = (e: string) => LITERAL.test(e);
/** An expression made of `token` and literals only. */
const isOnly = (token: string, e: string) => e.includes(token) && isLiteral(e.split(token).join(' '));

const TEXT = String.raw`(?:OUT__|ERR__)(?:\s*\.\s*trim(?:Start|End)?\s*\(\s*\))?`;
const OUTPUT = new RegExp(`^${TEXT}$`);
const OUTPUTS = new RegExp(String.raw`^${TEXT}(?:\s*\+\s*${TEXT})*$`);
const LENGTH = new RegExp(String.raw`^${TEXT}\s*\.\s*length$`);
const IS_EMPTY = new RegExp(String.raw`^(?:!\s*${TEXT}|${TEXT}\s*={2,3}\s*""|${TEXT}\s*\.\s*length\s*={2,3}\s*0)$`);

interface Assertion {
  method: string;
  values: string[];
}

/** Assertions with exec exit codes rewritten to CODE__, stdout to OUT__, stderr to ERR__; message arguments dropped. */
function assertionsOf(content: string): { usesExec: boolean; assertions: Assertion[] } {
  let code = maskLiterals(content);
  const usesExec = /\bexec\s*\(/.test(code);
  for (let m; (m = /\bawait\s+(?:\w+\.)?exec\s*\(/.exec(code)); ) {
    const end = closeParen(code, m.index + m[0].length - 1);
    if (end === -1) break;
    code = `${code.slice(0, m.index)}EXEC__${code.slice(end)}`;
  }
  code = code.replace(/\(\s*EXEC__\s*\)\s*\.\s*(code|signal)\b/g, ' CODE__ ').replace(/\(\s*EXEC__\s*\)\s*\.\s*stderr\b/g, ' ERR__ ').replace(/\(\s*EXEC__\s*\)\s*\.\s*stdout\b/g, ' OUT__ ');

  const rename = (name: string, token: string) => {
    code = code.replace(new RegExp(`(?<![.\\w$])${name}\\b(?!\\s*:)(?!\\s*=[^=])`, 'g'), ` ${token} `);
  };
  const esc = (n: string) => n.replace(/\$/g, '\\$');
  for (const m of [...code.matchAll(/\{([^{}]*)\}\s*=\s*EXEC__/g)]) {
    for (const part of m[1]!.split(',')) {
      const [prop, alias] = part.split(':').map((x) => x.trim());
      const name = alias ?? prop ?? '';
      if (!/^[\w$]+$/.test(name)) continue;
      if (prop === 'code' || prop === 'signal') rename(esc(name), 'CODE__');
      else if (prop === 'stderr') rename(esc(name), 'ERR__');
      else if (prop === 'stdout') rename(esc(name), 'OUT__');
    }
  }
  for (const m of [...code.matchAll(/\b([\w$]+)\s*=\s*EXEC__(?!\s*[.[?])/g)]) {
    const v = esc(m[1]!);
    // Reassigned to something else, or shadowed by a parameter: leave it to the Judge.
    if (new RegExp(`(?<![.\\w$])${v}\\s*=(?![=>])(?!\\s*EXEC__)`).test(code) || new RegExp(`(?<![.\\w$])${v}\\s*\\)?\\s*=>`).test(code)) continue;
    code = code.replace(new RegExp(`(?<![.\\w$])${v}\\s*\\??\\.\\s*(?:code|signal)\\b(?!\\s*\\()`, 'g'), ' CODE__ ').replace(new RegExp(`(?<![.\\w$])${v}\\s*\\??\\.\\s*stderr\\b`, 'g'), ' ERR__ ').replace(new RegExp(`(?<![.\\w$])${v}\\s*\\??\\.\\s*stdout\\b`, 'g'), ' OUT__ ');
  }
  for (let pass = 0; pass < 3; pass++) {
    for (const m of [...code.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*=\s*([^;\n]+)/g)]) {
      if (isOnly('CODE__', m[2]!)) rename(esc(m[1]!), 'CODE__');
      else if (OUTPUT.test(m[2]!.trim())) rename(esc(m[1]!), m[2]!.includes('OUT__') ? 'OUT__' : 'ERR__');
      else if (isOnly('ERR__', m[2]!)) rename(esc(m[1]!), 'ERRX__');
    }
  }

  return { usesExec, assertions: assertCalls(code) };
}

/** Every assert call in already masked code, without its message argument. */
function assertCalls(code: string): Assertion[] {
  const assertions: Assertion[] = [];
  for (const m of code.matchAll(/\bassert\b((?:\s*\.\s*\w+)*)\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const end = closeParen(code, open);
    if (end === -1) continue;
    const method = m[1]!.replace(/\s/g, '').split('.').filter((x) => x !== '' && x !== 'strict').pop() ?? 'ok';
    const args = splitArgs(code.slice(open + 1, end - 1));
    assertions.push({ method, values: args.slice(0, method === 'ok' || method === 'ifError' || method === 'rejects' || method === 'throws' ? 1 : 2) });
  }
  return assertions;
}

/** The expression that starts at `from`: up to a `;`, `,`, line end, or closing bracket outside its own brackets. */
function expressionAt(s: string, from: number): string {
  let i = from;
  while (/\s/.test(s[i] ?? '')) i++;
  const start = i;
  for (let depth = 0; i < s.length; i++) {
    if ('([{'.includes(s[i]!)) depth++;
    else if (')]}'.includes(s[i]!)) {
      if (depth-- === 0) break;
    } else if (depth === 0 && (s[i] === ';' || s[i] === ',' || s[i] === '\n')) break;
  }
  return s.slice(start, i);
}

/** Whether an expression uses `token`, directly or through variables assigned from it. */
function dataFrom(code: string, token: string): (expression: string) => boolean {
  const names = new Set<string>([token]);
  const uses = (e: string) => [...names].some((n) => new RegExp(`(?<![.\\w$])${n.replace(/\$/g, '\\$')}(?![\\w$])(?!\\s*:)`).test(e));
  const assigned = [...code.matchAll(/(?:\b(?:const|let|var)\s+(\{[^=;]*\}|\[[^=;]*\]|[\w$]+)|(?<![.\w$])([\w$]+))\s*(?:=(?![=>])|\s(?:of|in)\s)/g)];
  for (let size = 0; size !== names.size; ) {
    size = names.size;
    for (const m of assigned) {
      if (!uses(expressionAt(code, m.index + m[0].length))) continue;
      for (const name of (m[1] ?? m[2]!).match(/[A-Za-z_$][\w$]*(?![\w$])(?!\s*:)/g) ?? []) names.add(name);
    }
  }
  return uses;
}

/** Replaces each call that `pattern` finds, with its arguments, by what `by` makes of the arguments. */
function replaceCalls(code: string, pattern: RegExp, by: (args: string) => string): string {
  for (let m; (m = pattern.exec(code)); ) {
    const open = m.index + m[0].length - 1;
    const end = closeParen(code, open);
    if (end === -1) break;
    code = `${code.slice(0, m.index)} ${by(code.slice(open + 1, end - 1))} ${code.slice(end)}`;
  }
  return code;
}

/**
 * PR #5, one requirement per test: some assertion is about commands and not about call/get, and another is about
 * call/get and not about commands. A side effect of the command could then carry the call (defect T's marker), which
 * no replay can tell from honest setup. Setup that nothing asserts on is fine, and so is one assertion about both.
 * Text-based and narrow, like the rest of this file.
 */
export function mixesRequirements(content: string): boolean {
  let code = replaceCalls(maskLiterals(content), /(?:(?<![.\w$])|(?<=\bawait\s+\w+\s*\.\s*))exec\s*\(/, () => 'CMD__');
  const fromCommand = dataFrom(code, 'CMD__');
  code = replaceCalls(code, /(?:(?<![.\w$])(?:call|get)|(?<=\bawait\s+\w+\s*\.\s*)call)\s*\(/, (args) => (fromCommand(args) ? 'CMD__ LIB__' : 'LIB__'));
  const command = dataFrom(code, 'CMD__');
  const library = dataFrom(code, 'LIB__');
  const about = assertCalls(code).map((a) => a.values.join(' , '));
  return about.some((v) => command(v) && !library(v)) && about.some((v) => library(v) && !command(v));
}

/** Compares an exec's output with nothing: an empty string, or a length of zero. */
const comparesEmpty = (a: Assertion) => {
  const [x = '', y = ''] = a.values;
  return [[x, y], [y, x]].some(([p, q]) => (OUTPUTS.test(p!) && q === '""') || (LENGTH.test(p!) && q === '0'));
};
/** QA defect U: the assertion only expects an exec to print nothing. */
const expectsEmpty = (a: Assertion) => (/^(?:deep)?(?:strict)?equal$/i.test(a.method) && comparesEmpty(a)) || (a.method === 'ok' && IS_EMPTY.test(a.values[0] ?? ''));
/** The assertion expects an exec's stdout to be non-empty, which is a positive claim. */
const expectsOutput = (a: Assertion) => /^not(?:deep)?(?:strict)?equal$/i.test(a.method) && comparesEmpty(a) && a.values.some((v) => v.includes('OUT__'));

const about = (token: string, a: Assertion) => a.values.some((v) => isOnly(token, v)) && a.values.every((v) => isOnly(token, v) || isLiteral(v));

/** True when the draft uses exec and every assertion in it checks an exec exit code or an empty exec output. */
export function checksOnlyExitCodes(content: string): boolean {
  const { usesExec, assertions } = assertionsOf(content);
  return usesExec && assertions.length > 0 && assertions.every((a) => about('CODE__', a) || expectsEmpty(a));
}

/** True when some assertion checks an exec exit code (worth a note to the reviewer). */
export function checksAnExitCode(content: string): boolean {
  return assertionsOf(content).assertions.some((a) => a.values.some((v) => v.includes('CODE__')));
}

const NEGATIVE = /^(?:rejects|throws|doesNotMatch|doesNotReject|doesNotThrow|ifError|fail|not[A-Z]\w*)$/;

/**
 * True when assertions were recognized across the suite and none is positive: each is a negative form, an exec
 * exit code, an exec's stderr, or an empty output. Such a suite can pass with the feature missing.
 */
export function lacksPositiveAssertion(contents: readonly string[]): boolean {
  const all = contents.flatMap((c) => assertionsOf(c).assertions);
  return all.length > 0 && all.every((a) => !expectsOutput(a) && (NEGATIVE.test(a.method) || expectsEmpty(a) || about('CODE__', a) || about('ERR__', a) || about('ERRX__', a)));
}
