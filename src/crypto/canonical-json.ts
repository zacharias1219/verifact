/**
 * Deterministic JSON: object keys sorted by UTF-16 code units, no whitespace,
 * JSON string/number encoding. Fails closed on anything that is not plain JSON data.
 */
export function canonicalize(value: unknown): string {
  return encode(value, new Set());
}

function encode(value: unknown, seen: Set<object>): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'string':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('canonical JSON: non-finite number');
      return JSON.stringify(value);
    case 'object':
      break;
    default:
      throw new TypeError(`canonical JSON: unsupported type ${typeof value}`);
  }
  const obj = value as object;
  if (seen.has(obj)) throw new TypeError('canonical JSON: cyclic structure');
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      // Explicit index loop: Array.prototype.map skips holes and join() renders them as "", emitting invalid JSON.
      const items: string[] = [];
      for (let i = 0; i < obj.length; i++) {
        if (!(i in obj)) throw new TypeError('canonical JSON: sparse array hole');
        items.push(encode((obj as unknown[])[i], seen));
      }
      return `[${items.join(',')}]`;
    }
    const proto = Object.getPrototypeOf(obj) as unknown;
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError('canonical JSON: only plain objects are allowed');
    }
    const rec = obj as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${encode(rec[k], seen)}`).join(',')}}`;
  } finally {
    seen.delete(obj);
  }
}
