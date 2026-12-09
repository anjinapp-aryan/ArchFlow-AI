import type { CanonicalEdge, CanonicalNode } from "@archflow/canonical-model";
import { buildGraph, cmp, interactionOf, isDependencyEdge, type Graph } from "../graph-utils.ts";
import type { ComponentInfo, Finding, RuleContext } from "../types.ts";

export type RuleFinding = Omit<Finding, "id" | "ruleId" | "category">;

/** Derived lookups shared by all rules; computed once per insight. */
export interface Facts {
  node: Map<string, CanonicalNode>;
  comp: Map<string, ComponentInfo>;
  /** Edges whose endpoints both exist, sorted by id. */
  edges: CanonicalEdge[];
  /** Dependency graph (sync + async, no self loops). */
  deps: Graph;
}

const cache = new WeakMap<object, Facts>();

export function facts(ctx: RuleContext): Facts {
  const hit = cache.get(ctx.insight);
  if (hit) return hit;
  const node = new Map(ctx.doc.diagram.nodes.map((n) => [n.id, n]));
  const edges = ctx.doc.diagram.edges
    .filter((e) => node.has(e.from) && node.has(e.to))
    .sort((a, b) => cmp(a.id, b.id));
  const f: Facts = {
    node,
    comp: new Map(ctx.insight.components.map((c) => [c.id, c])),
    edges,
    deps: buildGraph(
      [...node.keys()],
      edges
        .filter((e) => e.from !== e.to && isDependencyEdge(e))
        .map((e) => [e.from, e.to] as const),
    ),
  };
  cache.set(ctx.insight, f);
  return f;
}

export const isSync = (e: CanonicalEdge) => interactionOf(e) === "sync_request";

export const sorted = (ids: Iterable<string>) => [...new Set(ids)].sort(cmp);

/** Stateful-store roles (data that must survive). */
export const STORE_ROLES = new Set(["data_store", "cache", "queue", "storage"]);
