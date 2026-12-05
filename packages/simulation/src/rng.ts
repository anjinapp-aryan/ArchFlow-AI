/**
 * Seeded random streams. Each concern draws from its own stream, so changing one setting (a
 * mitigation, a retry policy) does not change the arrivals or the keys of a run with the same
 * seed: two runs stay comparable. The state is a plain number per stream, so snapshots hold it.
 */

export const STREAMS = [
  "traffic",
  "data",
  "network",
  "service",
  "failure",
  "retry",
  "cache",
] as const;
export type Stream = (typeof STREAMS)[number];
export type RngState = Record<Stream, number>;

const mix = (n: number): number => {
  let x = n >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
};

export function createRng(seed: number): RngState {
  return Object.fromEntries(
    STREAMS.map((s, i) => [s, mix((seed >>> 0) + Math.imul(i + 1, 0x9e3779b9))]),
  ) as RngState;
}

/** Next value in [0, 1) of `stream` (mulberry32). */
export function random(state: RngState, stream: Stream): number {
  const a = (state[stream] + 0x6d2b79f5) >>> 0;
  state[stream] = a;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
