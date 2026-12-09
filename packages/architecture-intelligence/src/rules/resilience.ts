import type { CanonicalNode } from "@archflow/canonical-model";
import { attr, attrIs, nameOf, nodeEvidence, reachable, replicasOf } from "../graph-utils.ts";
import type { ComponentRole, Evidence, ValidationRule } from "../types.ts";
import { facts, type RuleFinding } from "./common.ts";

/**
 * Structural single point of failure: removing the component makes at least this many other
 * components unreachable from every entry point. Small enough to flag a gateway in front of a
 * handful of services, large enough that a simple linear chain (A -> B -> C) stays silent.
 */
export const SPOF_MIN_CUT = 4;

/** Managed cloud services that are redundant by construction (no replica count to declare). */
const MANAGED =
  /^aws_(lb|alb|elb|api_gateway|apigatewayv2|sqs|sns|cloudfront|route53|s3|dynamodb|lambda|kinesis|eventbridge)|^google_(pubsub|storage|cloud_run|cloudfunctions|compute_forwarding_rule)|^azurerm_(servicebus|storage|function_app|lb|application_gateway)|^Service$|^Ingress$/;

const STATEFUL: ReadonlySet<ComponentRole> = new Set(["data_store", "cache", "queue"]);
const NEVER_SPOF: ReadonlySet<ComponentRole> = new Set([
  "client",
  "external",
  "network",
  "security",
  "configuration",
]);

/** True when the source states redundancy (replicas >= 2, multi-AZ, autoscaling min >= 2). */
function statedRedundant(n: CanonicalNode): boolean {
  if ((replicasOf(n) ?? 0) >= 2) return true;
  if (attrIs(n, "multi_az", "true")) return true;
  // importers write `min_replicas` (autoscaling minimum); `min_size` kept for hand-made attrs
  const min = attr(n, "min_replicas") ?? attr(n, "min_size");
  return min !== undefined && /^\d+$/.test(min) && Number(min) >= 2;
}

export const singlePointOfFailure: ValidationRule = {
  id: "resilience.single_point_of_failure",
  category: "resilience",
  severity: "warning",
  title: "Single point of failure",
  description: `Two checks. (1) Stated: a data store, cache or queue whose source declares replicas=1 or multi_az=false (warning). (2) Structural: a component without stated redundancy whose removal cuts at least ${SPOF_MIN_CUT} components off from every entry point. Structural findings are info with low confidence when the source cannot state redundancy (hand-drawn diagrams), and skip clients, externals, plumbing and managed cloud services that are redundant by construction.`,
  run(ctx) {
    const f = facts(ctx);
    const out: RuleFinding[] = [];
    const stated = new Set<string>();
    for (const [id, n] of [...f.node].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const role = f.comp.get(id)!.role;
      if (!STATEFUL.has(role)) continue;
      const ev: Evidence[] = [];
      if (replicasOf(n) === 1) ev.push(nodeEvidence(n, `${nameOf(n, id)} declares replicas=1`));
      if (attrIs(n, "multi_az", "false"))
        ev.push(nodeEvidence(n, `${nameOf(n, id)} declares multi_az=false`));
      if (ev.length === 0 || (replicasOf(n) ?? 0) >= 2 || attrIs(n, "multi_az", "true")) continue;
      stated.add(id);
      out.push({
        severity: "warning",
        title: this.title,
        nodeIds: [id],
        edgeIds: [],
        evidence: ev,
        explanation: `${nameOf(n, id)} is a ${role.replace("_", " ")} with a single instance; if it fails, everything that depends on it fails and its data may be unavailable.`,
        remediation:
          "Run it with a standby or replicas across availability zones (e.g. multi_az = true, replicas >= 2).",
        confidence: "high",
      });
    }

    const entries = ctx.insight.entryPoints;
    if (entries.length === 0) return out;
    const base = reachable(f.deps, entries);
    for (const e of entries) base.delete(e);
    if (base.size < SPOF_MIN_CUT) return out;
    for (const [id, n] of [...f.node].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (stated.has(id) || entries.includes(id) || !base.has(id)) continue;
      const role = f.comp.get(id)!.role;
      if (NEVER_SPOF.has(role) || statedRedundant(n) || MANAGED.test(n.provenance?.type ?? ""))
        continue;
      if ((f.deps.out.get(id) ?? []).length === 0) continue;
      const after = reachable(f.deps, entries, id);
      const lost = [...base].filter((v) => v !== id && !after.has(v)).sort();
      if (lost.length < SPOF_MIN_CUT) continue;
      const declaredSingle = replicasOf(n) === 1;
      out.push({
        severity: declaredSingle ? "warning" : "info",
        title: this.title,
        nodeIds: [id],
        edgeIds: [],
        evidence: [
          nodeEvidence(
            n,
            `every path from the entry points to ${lost.length} components (${lost
              .slice(0, 6)
              .map((v) => nameOf(f.node.get(v), v))
              .join(", ")}${lost.length > 6 ? ", ..." : ""}) passes through ${nameOf(n, id)}`,
          ),
          ...(declaredSingle ? [nodeEvidence(n, `${nameOf(n, id)} declares replicas=1`)] : []),
        ],
        explanation: `${nameOf(n, id)} sits on every path to ${lost.length} components${declaredSingle ? " and runs a single instance" : " and no redundancy is stated"}; if it fails they become unreachable.`,
        remediation: "Run several instances behind a load balancer, or add an alternative path.",
        confidence: declaredSingle ? "high" : n.provenance ? "medium" : "low",
      });
    }
    return out;
  },
};
