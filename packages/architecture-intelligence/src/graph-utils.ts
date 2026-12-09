import type { CanonicalEdge, CanonicalNode, Interaction } from "@archflow/canonical-model";
import type { ComponentRole, Evidence } from "./types.ts";

/**
 * Small deterministic graph helpers used by understanding, patterns and validation. Nodes are
 * string ids; adjacency lists are kept sorted so every traversal visits in the same order.
 * Nothing here recurses (diagrams are bounded at 500 nodes, but iterative code keeps stack use
 * flat regardless).
 */

export interface Graph {
  /** All node ids, sorted. */
  nodes: string[];
  /** Distinct successors per node, sorted. */
  out: Map<string, string[]>;
  /** Distinct predecessors per node, sorted. */
  in: Map<string, string[]>;
}

/** Builds a graph from `[from, to]` pairs; pairs that mention unknown nodes are ignored. */
export function buildGraph(
  nodeIds: Iterable<string>,
  pairs: Iterable<readonly [string, string]>,
): Graph {
  const nodes = [...new Set(nodeIds)].sort();
  const known = new Set(nodes);
  const outSets = new Map<string, Set<string>>();
  const inSets = new Map<string, Set<string>>();
  for (const id of nodes) {
    outSets.set(id, new Set());
    inSets.set(id, new Set());
  }
  for (const [a, b] of pairs) {
    if (!known.has(a) || !known.has(b)) continue;
    outSets.get(a)!.add(b);
    inSets.get(b)!.add(a);
  }
  const sorted = (m: Map<string, Set<string>>) =>
    new Map([...m].map(([k, s]) => [k, [...s].sort()] as [string, string[]]));
  return { nodes, out: sorted(outSets), in: sorted(inSets) };
}

/**
 * Strongly connected components (Tarjan, iterative). Each component is sorted; components are
 * returned sorted by their first id. Includes singletons.
 */
export function stronglyConnected(g: Graph): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const result: string[][] = [];
  let counter = 0;
  for (const root of g.nodes) {
    if (index.has(root)) continue;
    const work: { v: string; i: number }[] = [{ v: root, i: 0 }];
    index.set(root, counter);
    low.set(root, counter);
    counter++;
    stack.push(root);
    onStack.add(root);
    while (work.length > 0) {
      const frame = work[work.length - 1]!;
      const succ = g.out.get(frame.v) ?? [];
      if (frame.i < succ.length) {
        const w = succ[frame.i++]!;
        if (!index.has(w)) {
          index.set(w, counter);
          low.set(w, counter);
          counter++;
          stack.push(w);
          onStack.add(w);
          work.push({ v: w, i: 0 });
        } else if (onStack.has(w)) {
          low.set(frame.v, Math.min(low.get(frame.v)!, index.get(w)!));
        }
        continue;
      }
      work.pop();
      if (work.length > 0) {
        const parent = work[work.length - 1]!.v;
        low.set(parent, Math.min(low.get(parent)!, low.get(frame.v)!));
      }
      if (low.get(frame.v) === index.get(frame.v)) {
        const comp: string[] = [];
        let w: string;
        do {
          w = stack.pop()!;
          onStack.delete(w);
          comp.push(w);
        } while (w !== frame.v);
        result.push(comp.sort());
      }
    }
  }
  return result.sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0));
}

/** Ids reachable from `starts` (excluding the starts themselves unless reached again), skipping `blocked`. */
export function reachable(g: Graph, starts: Iterable<string>, blocked?: string): Set<string> {
  const seen = new Set<string>();
  const queue: string[] = [];
  for (const s of starts) {
    if (s === blocked || !g.out.has(s)) continue;
    queue.push(s);
  }
  const startSet = new Set(queue);
  for (let qi = 0; qi < queue.length; qi++) {
    for (const w of g.out.get(queue[qi]!) ?? []) {
      if (w === blocked || seen.has(w)) continue;
      seen.add(w);
      if (!startSet.has(w)) queue.push(w);
    }
  }
  return seen;
}

/**
 * Longest downstream chain per node, in edges, with cycles cut: every strongly connected
 * component is collapsed to one step, so a cycle never inflates the depth.
 */
export function longestDepth(
  g: Graph,
  sccs: string[][] = stronglyConnected(g),
): Map<string, number> {
  const compOf = new Map<string, number>();
  sccs.forEach((c, i) => c.forEach((v) => compOf.set(v, i)));
  const compOut: Set<number>[] = sccs.map(() => new Set());
  for (const v of g.nodes) {
    const cv = compOf.get(v)!;
    for (const w of g.out.get(v) ?? []) {
      const cw = compOf.get(w)!;
      if (cw !== cv) compOut[cv]!.add(cw);
    }
  }
  const depth = new Array<number>(sccs.length).fill(-1);
  for (let start = 0; start < sccs.length; start++) {
    if (depth[start] !== -1) continue;
    // Iterative post-order DFS on the condensation (a DAG).
    const work: { c: number; succ: number[]; i: number }[] = [
      { c: start, succ: [...compOut[start]!].sort((a, b) => a - b), i: 0 },
    ];
    const entered = new Set<number>([start]);
    while (work.length > 0) {
      const f = work[work.length - 1]!;
      if (f.i < f.succ.length) {
        const n = f.succ[f.i++]!;
        if (depth[n] === -1 && !entered.has(n)) {
          entered.add(n);
          work.push({ c: n, succ: [...compOut[n]!].sort((a, b) => a - b), i: 0 });
        }
        continue;
      }
      let d = 0;
      for (const n of f.succ) d = Math.max(d, 1 + depth[n]!);
      depth[f.c] = d;
      work.pop();
    }
  }
  return new Map(g.nodes.map((v) => [v, depth[compOf.get(v)!]!]));
}

/** Plain string comparison (locale-independent, so output order never depends on the host). */
export function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// --- document helpers (shared by understanding, patterns and rules) --------------------------

/**
 * Effective connector semantics. Same rule as canonical `edgeInteraction`, but tolerant of
 * documents that were not passed through the schema (missing `stroke` = solid).
 */
export function interactionOf(e: Pick<CanonicalEdge, "interaction" | "stroke">): Interaction {
  if (e.interaction !== undefined) return e.interaction;
  return e.stroke === "dashed" || e.stroke === "dotted" ? "async_message" : "sync_request";
}

/** True for edges that carry a dependency (requests and messages; not probes or return paths). */
export function isDependencyEdge(e: Pick<CanonicalEdge, "interaction" | "stroke">): boolean {
  const i = interactionOf(e);
  return i === "sync_request" || i === "async_message";
}

/** A standard provenance attribute (see diagram-importers infra/graph.ts), or undefined. */
export function attr(
  el: { provenance?: CanonicalNode["provenance"] },
  key: string,
): string | undefined {
  const v = el.provenance?.attrs?.[key];
  return v === undefined ? undefined : v.trim();
}

export function attrIs(
  el: { provenance?: CanonicalNode["provenance"] },
  key: string,
  value: string,
): boolean {
  return attr(el, key)?.toLowerCase() === value;
}

/** Declared replica count, or undefined when not stated or not a number. */
export function replicasOf(el: { provenance?: CanonicalNode["provenance"] }): number | undefined {
  const v = attr(el, "replicas");
  if (v === undefined || !/^\d+$/.test(v)) return undefined;
  return Number(v);
}

/** Evidence about a single node, carrying its source location when the importer recorded one. */
export function nodeEvidence(n: CanonicalNode, text: string, inferred = false): Evidence {
  const ev: Evidence = { text, nodeIds: [n.id], inferred };
  if (n.provenance) {
    ev.refs = [n.provenance.ref];
    if (n.provenance.file !== undefined) ev.file = n.provenance.file;
    if (n.provenance.line !== undefined) ev.line = n.provenance.line;
  }
  return ev;
}

/** Evidence about a single edge, carrying its source location when the importer recorded one. */
export function edgeEvidence(e: CanonicalEdge, text: string): Evidence {
  const ev: Evidence = {
    text,
    nodeIds: e.from === e.to ? [e.from] : [e.from, e.to].sort(cmp),
    edgeIds: [e.id],
    inferred: e.provenance?.inferred === true,
  };
  if (e.provenance) {
    ev.refs = [e.provenance.ref];
    if (e.provenance.file !== undefined) ev.file = e.provenance.file;
    if (e.provenance.line !== undefined) ev.line = e.provenance.line;
  }
  return ev;
}

/** Display name of a node for messages. */
export function nameOf(n: CanonicalNode | undefined, fallback: string): string {
  const l = n?.label.trim();
  return l ? l : fallback;
}

/** Roles whose components are infrastructure plumbing rather than parts of a request path. */
export const SUPPORT_ROLES: ReadonlySet<ComponentRole> = new Set([
  "network",
  "security",
  "configuration",
]);
