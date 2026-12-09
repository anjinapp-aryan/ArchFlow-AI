import {
  buildGraph,
  edgeEvidence,
  interactionOf,
  nameOf,
  nodeEvidence,
  stronglyConnected,
} from "../graph-utils.ts";
import type { ComponentRole, ValidationRule } from "../types.ts";
import { facts, isSync, sorted, type RuleFinding } from "./common.ts";

/**
 * Fan-in / fan-out threshold: a component with this many distinct direct dependents (fan-in) or
 * dependencies (fan-out) is reported. 8 is roughly where a component stops fitting in one
 * person's head and a change to it touches a large share of a typical diagram.
 */
export const FAN_THRESHOLD = 8;

/** `dependency.cycle`: synchronous dependency cycles (warning); cycles through async messages (info). */
export const dependencyCycle: ValidationRule = {
  id: "dependency.cycle",
  category: "dependency",
  severity: "warning",
  title: "Circular dependency",
  description:
    "Finds strongly connected components of the request graph. Cycles made only of synchronous requests are warnings (deadlock / cascading-failure risk); cycles that need an asynchronous message are info only, because event loops are often intentional. Self-loops are reported by structure.self_or_invalid_relationship instead.",
  run(ctx) {
    const f = facts(ctx);
    const depEdges = f.edges.filter(
      (e) => e.from !== e.to && ["sync_request", "async_message"].includes(interactionOf(e)),
    );
    const syncEdges = depEdges.filter(isSync);
    const out: RuleFinding[] = [];
    const syncGraph = buildGraph(
      f.node.keys(),
      syncEdges.map((e) => [e.from, e.to] as const),
    );
    const syncCycles = stronglyConnected(syncGraph).filter((c) => c.length > 1);
    const inSyncCycle = new Map<string, number>();
    syncCycles.forEach((c, i) => c.forEach((v) => inSyncCycle.set(v, i)));
    for (const c of syncCycles) {
      const set = new Set(c);
      const edges = syncEdges.filter((e) => set.has(e.from) && set.has(e.to));
      out.push({
        severity: "warning",
        title: this.title,
        nodeIds: c,
        edgeIds: sorted(edges.map((e) => e.id)),
        evidence: edges.map((e) =>
          edgeEvidence(
            e,
            `${nameOf(f.node.get(e.from), e.from)} -> ${nameOf(f.node.get(e.to), e.to)} (sync)`,
          ),
        ),
        explanation: `${c.length} components call each other synchronously in a cycle (${c.map((id) => nameOf(f.node.get(id), id)).join(", ")}); a slow or failed member can block all of them.`,
        remediation:
          "Break the cycle: move the shared logic into a new component, invert one dependency, or make one call asynchronous.",
        confidence: "high",
      });
    }
    for (const c of stronglyConnected(f.deps).filter((c) => c.length > 1)) {
      const first = inSyncCycle.get(c[0]!);
      if (first !== undefined && c.every((v) => inSyncCycle.get(v) === first)) continue;
      const set = new Set(c);
      const edges = depEdges.filter((e) => set.has(e.from) && set.has(e.to));
      out.push({
        severity: "info",
        title: "Circular dependency through asynchronous messages",
        nodeIds: c,
        edgeIds: sorted(edges.map((e) => e.id)),
        evidence: edges.map((e) =>
          edgeEvidence(
            e,
            `${nameOf(f.node.get(e.from), e.from)} -> ${nameOf(f.node.get(e.to), e.to)} (${interactionOf(e) === "sync_request" ? "sync" : "async"})`,
          ),
        ),
        explanation: `${c.length} components form a loop that includes asynchronous messages; usually intentional, but check that it cannot amplify messages endlessly.`,
        remediation:
          "Confirm the loop terminates (idempotency keys, hop limits) or document why it is safe.",
        confidence: "medium",
      });
    }
    return out;
  },
};

const FAN_IN_EXEMPT: ReadonlySet<ComponentRole> = new Set([
  "queue",
  "load_balancer",
  "gateway",
  "network",
  "security",
  "configuration",
]);
const FAN_OUT_EXEMPT: ReadonlySet<ComponentRole> = new Set([
  "gateway",
  "load_balancer",
  "queue",
  "network",
  "security",
  "configuration",
]);

function fanRule(direction: "in" | "out"): ValidationRule {
  const id = direction === "in" ? "coupling.excessive_fan_in" : "coupling.excessive_fan_out";
  const exempt = direction === "in" ? FAN_IN_EXEMPT : FAN_OUT_EXEMPT;
  const title = direction === "in" ? "Too many dependents" : "Too many dependencies";
  return {
    id,
    category: "coupling",
    severity: "warning",
    title,
    description: `Reports components with at least ${FAN_THRESHOLD} distinct direct ${direction === "in" ? "dependents" : "dependencies"}. Skips ${[...exempt].join(", ")}, whose job is to ${direction === "in" ? "receive" : "distribute"} traffic.`,
    run(ctx) {
      const f = facts(ctx);
      const out: RuleFinding[] = [];
      for (const [nid, n] of [...f.node].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        if (exempt.has(f.comp.get(nid)!.role)) continue;
        const peers = (direction === "in" ? f.deps.in : f.deps.out).get(nid) ?? [];
        if (peers.length < FAN_THRESHOLD) continue;
        const edges = f.edges.filter(
          (e) => e.from !== e.to && (direction === "in" ? e.to === nid : e.from === nid),
        );
        out.push({
          severity: "warning",
          title,
          nodeIds: [nid],
          edgeIds: sorted(edges.map((e) => e.id)),
          evidence: [
            nodeEvidence(
              n,
              `${nameOf(n, nid)} ${direction === "in" ? "is used by" : "uses"} ${peers.length} components: ${peers.map((p) => nameOf(f.node.get(p), p)).join(", ")}`,
            ),
          ],
          explanation:
            direction === "in"
              ? `${nameOf(n, nid)} has ${peers.length} direct dependents (threshold ${FAN_THRESHOLD}); a change or outage there affects all of them.`
              : `${nameOf(n, nid)} depends directly on ${peers.length} components (threshold ${FAN_THRESHOLD}); it is tightly coupled and fails when any of them does.`,
          remediation:
            direction === "in"
              ? "Split responsibilities, put a stable interface or cache in front, or give each consumer its own copy of the data."
              : "Group related calls behind a facade, move work to asynchronous events, or split the component.",
          confidence: "high",
        });
      }
      return out;
    },
  };
}

export const excessiveFanIn = fanRule("in");
export const excessiveFanOut = fanRule("out");
