import { describe, expect, it } from 'vitest';
import { canonicalize } from '../../src/crypto/canonical-json.js';

describe('canonicalize', () => {
  it('sorts object keys recursively and emits no whitespace', () => {
    const a = canonicalize({ b: 1, a: { d: [3, { z: true, y: null }], c: 'x' } });
    expect(a).toBe('{"a":{"c":"x","d":[3,{"y":null,"z":true}]},"b":1}');
  });

  it('is deterministic regardless of key insertion order', () => {
    expect(canonicalize({ x: 1, y: 2 })).toBe(canonicalize({ y: 2, x: 1 }));
  });

  it('sorts keys by UTF-16 code unit order', () => {
    expect(canonicalize({ b: 1, B: 2, a: 3, é: 4 })).toBe('{"B":2,"a":3,"b":1,"é":4}');
  });

  it('escapes strings using JSON rules', () => {
    expect(canonicalize({ s: 'line\n"quote"\\' })).toBe('{"s":"line\\n\\"quote\\"\\\\"}');
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['undefined', undefined],
    ['function', () => 1],
    ['bigint', 1n],
    ['symbol', Symbol('s')],
    ['Date', new Date(0)],
    ['Map', new Map()],
  ])('rejects non-JSON value %s (fail closed)', (_name, value) => {
    expect(() => canonicalize({ v: value })).toThrow();
  });

  it('rejects undefined inside arrays', () => {
    expect(() => canonicalize([1, undefined])).toThrow();
  });

  it('rejects sparse array holes instead of emitting invalid JSON (QA strike 1 repro)', () => {
    // eslint-disable-next-line no-sparse-arrays
    expect(() => canonicalize([1, , 3])).toThrow(TypeError);
    // eslint-disable-next-line no-sparse-arrays
    expect(() => canonicalize({ checks: [, 'a'] })).toThrow(TypeError);
    expect(() => canonicalize(new Array(2))).toThrow(TypeError);
  });

  it('rejects cyclic structures', () => {
    const o: Record<string, unknown> = {};
    o.self = o;
    expect(() => canonicalize(o)).toThrow();
  });
});
