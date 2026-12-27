import { describe, it, expect } from 'vitest';
import { canonicalHash, canonicalJson, hashExternalResult } from '../../src/index.js';

describe('canonical JSON (AIO-169)', () => {
  it('has one fixed form', () => {
    expect(canonicalJson({ b: [1, { d: null, c: true }], a: 'x\n"é' })).toBe(
      '{"a":"x\\n\\"é","b":[1,{"c":true,"d":null}]}',
    );
    expect(canonicalJson([-0, 0.1, 1e-7, 100])).toBe('[0,0.1,1e-7,100]');
    // UTF-16 order: the surrogate pair (D83D…) sorts before U+FB33.
    expect(canonicalJson({ '\ufb33': 1, '\u{1f600}': 2, B: 3, a: 4 })).toBe(
      '{"B":3,"a":4,"\u{1f600}":2,"\ufb33":1}',
    );
    // Pinned so that a change of format cannot pass unnoticed.
    expect(canonicalHash({ a: 1 }, 'test')).toBe(
      'b71462fa31d8dcb39028fc7a008514f9b43ace02aca561c45969cbc36ce38650',
    );
  });

  it('distinguishes values that look alike', () => {
    const values = [{}, [], null, '', '1', 1, { a: null }, 'é', 'e\u0301', [[1], 2], [1, [2]]];
    expect(new Set(values.map((v) => canonicalHash(v))).size).toBe(values.length);
    expect(canonicalHash(1, 'x')).not.toBe(canonicalHash(1, 'y'));
  });

  it('agrees with the existing result hash on every value it accepts', () => {
    for (const v of [{ b: 1, a: [true, null, 'é'] }, 'x', 1.5]) {
      expect(canonicalHash(v)).toBe(hashExternalResult(v));
    }
  });

  it('refuses whatever JSON would drop, coerce or lose', () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const decorated = Object.assign([1], { extra: 1 });
    const hidden = Object.defineProperty({}, 'a', { value: 1 });
    const bad = [
      undefined, { a: undefined }, [undefined], () => 1, Symbol('s'), 1n, NaN, Infinity,
      2 ** 53, 1e21, '\ud800', { '\ud800': 1 }, new Array(2), decorated, hidden, cycle,
      new Date(0), new Map(), new Uint8Array(1), { [Symbol('k')]: 1 },
      { get a() { return 1; } }, new (class Foo { a = 1; })(),
    ];
    for (const [i, value] of bad.entries()) {
      expect(() => canonicalJson(value), `case ${i}`).toThrow('not canonical JSON');
    }
  });

  it('never repeats the value in its error', () => {
    expect(() => canonicalJson({ hunter2: 1n })).toThrow(/^((?!hunter2).)*$/);
  });
});
