import type { CanonicalDocument } from "@archflow/canonical-model";
import { seededIds, type WorkspaceEnv } from "../src/ids.ts";

/** Deterministic env: seeded ids and a clock that advances 1 s per call from a fixed instant. */
export function testEnv(
  seed = 1,
  start = Date.UTC(2026, 11, 15, 9, 0, 0),
): WorkspaceEnv & {
  advance(ms: number): void;
} {
  let t = start;
  return {
    id: seededIds(seed),
    now: () => {
      t += 1000;
      return new Date(t).toISOString();
    },
    advance(ms) {
      t += ms;
    },
  };
}

/** A small valid canonical document with `n` nodes in a chain. */
export function chainDoc(n = 3, name = "Chain"): CanonicalDocument {
  const nodes = Array.from({ length: n }, (_, i) => ({
    id: `n${i}`,
    label: `Node ${i}`,
    kind: "service" as const,
    x: 40 + (i % 25) * 180,
    y: 60 + Math.floor(i / 25) * 120,
    w: 140,
    h: 64,
  }));
  const edges = Array.from({ length: Math.max(0, n - 1) }, (_, i) => ({
    id: `e${i}`,
    from: `n${i}`,
    to: `n${i + 1}`,
  }));
  return {
    schema: "archflow/canonical@1",
    diagram: { id: "chain", name, nodes, edges },
  } as unknown as CanonicalDocument;
}
