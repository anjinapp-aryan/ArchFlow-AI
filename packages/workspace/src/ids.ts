import { WorkspaceError } from "./provider.ts";

/**
 * Record ids (contract 10.3): `prefix + "_" + 22` Crockford base32 characters encoding 110 random
 * bits from `crypto.getRandomValues`. Prefixes: `p` project, `d` document, `v` version,
 * `a` artifact, `w` reserved.
 */
export const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const ID_PATTERN = /^[pdvaw]_[0-9A-HJKMNP-TV-Z]{22}$/;
export type IdPrefix = "p" | "d" | "v" | "a" | "w";

const ID_CHARS = 22;
const RANDOM_BYTES = 14; // 112 bits; the top 110 are used

/** Fills a byte array with random bytes. */
export type RandomSource = (bytes: Uint8Array<ArrayBuffer>) => void;

const cryptoRandom: RandomSource = (bytes) => {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (!c?.getRandomValues)
    throw new WorkspaceError("unavailable", "crypto.getRandomValues missing");
  c.getRandomValues(bytes);
};

/** Encode the first 110 bits of `bytes` as 22 Crockford characters (5 bits each, MSB first). */
export function encodeId(bytes: Uint8Array): string {
  if (bytes.length < RANDOM_BYTES) throw new WorkspaceError("invalid", "id needs 14 random bytes");
  let out = "";
  let acc = 0;
  let bits = 0;
  let i = 0;
  while (out.length < ID_CHARS) {
    if (bits < 5) {
      acc = ((acc << 8) | bytes[i++]!) & 0xffff; // never more than 12 live bits + 8 new
      bits += 8;
    }
    bits -= 5;
    out += CROCKFORD[(acc >>> bits) & 31];
  }
  return out;
}

export function newId(prefix: IdPrefix, random: RandomSource = cryptoRandom): string {
  const bytes = new Uint8Array(RANDOM_BYTES);
  random(bytes);
  return `${prefix}_${encodeId(bytes)}`;
}

export function isId(value: unknown, prefix?: IdPrefix): value is string {
  return (
    typeof value === "string" &&
    ID_PATTERN.test(value) &&
    (prefix === undefined || value.startsWith(prefix + "_"))
  );
}

/** Throws `WorkspaceError("invalid")` unless `value` is an id (with that prefix). */
export function assertId(value: unknown, prefix?: IdPrefix): asserts value is string {
  if (!isId(value, prefix))
    throw new WorkspaceError(
      "invalid",
      `invalid ${prefix ? `"${prefix}_" ` : ""}id: ${JSON.stringify(String(value)).slice(0, 60)}`,
    );
}

/**
 * Deterministic random source for tests (sfc32 seeded from `seed`). Never use it for real ids.
 */
export function seededRandom(seed: number): RandomSource {
  let a = 0x9e3779b9 ^ seed;
  let b = 0x243f6a88 ^ (seed * 31);
  let c = 0xb7e15162;
  let d = 1;
  const next = (): number => {
    a >>>= 0;
    b >>>= 0;
    c >>>= 0;
    d >>>= 0;
    const t = (a + b + d) >>> 0;
    d = (d + 1) >>> 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) >>> 0;
    c = ((c << 21) | (c >>> 11)) >>> 0;
    c = (c + t) >>> 0;
    return t;
  };
  for (let i = 0; i < 12; i++) next();
  return (bytes) => {
    for (let i = 0; i < bytes.length; i++) bytes[i] = next() & 0xff;
  };
}

/** Id factory: `(prefix) => id`. */
export type IdFactory = (prefix: IdPrefix) => string;

export const randomIds: IdFactory = (prefix) => newId(prefix);

/** Deterministic id factory for tests. */
export const seededIds = (seed: number): IdFactory => {
  const random = seededRandom(seed);
  return (prefix) => newId(prefix, random);
};

/**
 * Time and id sources used by the record modules. Injected in tests for deterministic records;
 * production uses the wall clock (ISO 8601 UTC) and `crypto.getRandomValues`.
 */
export interface WorkspaceEnv {
  now(): string;
  id: IdFactory;
}

export const defaultEnv: WorkspaceEnv = {
  now: () => new Date().toISOString(),
  id: randomIds,
};
