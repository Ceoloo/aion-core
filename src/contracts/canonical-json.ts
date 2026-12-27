import { createHash } from 'node:crypto';

/**
 * Canonical JSON V1 (AIO-169) — the one byte sequence a JSON value has.
 *
 * This is RFC 8785 (JCS) with a narrower input domain:
 *
 *  1. Values: null, booleans, finite numbers, strings, arrays, plain objects.
 *  2. No whitespace. Array order is kept. `null` is written, never dropped.
 *  3. Object keys are sorted by UTF-16 code unit, not by locale.
 *  4. Strings use JSON.stringify escaping. No Unicode normalisation: "é" as one
 *     code point and as two are different values.
 *  5. Numbers use the ECMAScript shortest form (`1`, `0.1`, `1e-7`); -0 is `0`.
 *  6. The result is encoded as UTF-8.
 *
 * Whatever JSON would drop, coerce or lose is refused instead, so two different
 * inputs cannot quietly share a hash: undefined, functions, symbols, bigint,
 * NaN, infinities, integers beyond ±(2^53 − 1), lone surrogates, sparse arrays,
 * accessors, hidden or symbol keys, and class instances such as Date or Map.
 *
 * `hashExternalResult` has an older, private serialiser that accepts those
 * inputs. It agrees with this one on every value accepted here and is left
 * alone, because stored `resultHash` values depend on it.
 */

export const CANONICAL_JSON_MAX_DEPTH = 64;

export class CanonicalJsonError extends TypeError {
  /** The message never contains the offending value. */
  constructor(problem: string) {
    super(`not canonical JSON: ${problem}`);
    this.name = 'CanonicalJsonError';
  }
}

function write(value: unknown, depth: number): string {
  if (depth > CANONICAL_JSON_MAX_DEPTH) {
    throw new CanonicalJsonError('nested too deeply');
  }
  if (value === null || typeof value === 'boolean') return String(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new CanonicalJsonError('non-finite number');
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new CanonicalJsonError('integer outside the safe range');
    }
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    if (/\p{Surrogate}/u.test(value)) {
      throw new CanonicalJsonError('lone surrogate in a string');
    }
    return JSON.stringify(value);
  }
  if (typeof value !== 'object') {
    throw new CanonicalJsonError(`unsupported type ${typeof value}`);
  }

  const isArray = Array.isArray(value);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (!isArray && prototype !== null && prototype !== Object.prototype) {
    throw new CanonicalJsonError('not a plain object');
  }
  const read = (key: string): string => {
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (!property || !('value' in property) || !property.enumerable) {
      throw new CanonicalJsonError('missing, hidden or computed property');
    }
    return write(property.value, depth + 1);
  };
  const keys = Reflect.ownKeys(value).filter((k) => !(isArray && k === 'length'));
  if (isArray) {
    if (keys.length !== value.length) {
      throw new CanonicalJsonError('sparse or decorated array');
    }
    return `[${Array.from(value, (_, i) => read(String(i))).join(',')}]`;
  }
  const names = keys.map((key) => {
    if (typeof key !== 'string') throw new CanonicalJsonError('symbol key');
    return key;
  });
  return `{${names
    .sort()
    .map((key) => `${write(key, depth + 1)}:${read(key)}`)
    .join(',')}}`;
}

/** Serialise per the rules above. Throws {@link CanonicalJsonError}. */
export function canonicalJson(value: unknown): string {
  return write(value, 0);
}

/** Lower-case SHA-256 hex of the canonical UTF-8 bytes, optionally tagged. */
export function canonicalHash(value: unknown, domain?: string): string {
  const prefix = domain === undefined ? '' : `${domain}\n`;
  return createHash('sha256')
    .update(prefix + canonicalJson(value), 'utf8')
    .digest('hex');
}
