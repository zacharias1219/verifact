/**
 * Text that came from a model, a room, or a repository is data. Before it reaches a terminal or a proof page, every
 * control, bidirectional, and invisible character is written out, so nothing can move the cursor, clear a line, or
 * reorder what the person reads before approving.
 */
const RANGES: readonly (readonly [number, number])[] = [
  [0x00, 0x08], [0x0b, 0x1f], [0x7f, 0x9f], [0xad, 0xad], [0x61c, 0x61c], [0x180e, 0x180e], [0x200b, 0x200f],
  [0x2028, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff], [0xfff9, 0xfffb],
];
const hex = (n: number) => n.toString(16).padStart(4, '0');
const HIDDEN = new RegExp(`[${RANGES.map(([a, b]) => `\\u${hex(a)}-\\u${hex(b)}`).join('')}]`, 'g');

const visible = (s: string) => s.replace(HIDDEN, (c) => `\\u${hex(c.charCodeAt(0))}`);

/** One line: line breaks and tabs are written out too. */
export function oneLine(text: string, max = 500): string {
  const s = visible(text).replace(/\n/g, '\\n').replace(/\t/g, ' ');
  return s.length > max ? `${s.slice(0, max)}... (${s.length - max} more characters)` : s;
}

/** A block that keeps its line breaks and tabs. */
export function block(text: string): string {
  return visible(text.replace(/\r\n/g, '\n'));
}
