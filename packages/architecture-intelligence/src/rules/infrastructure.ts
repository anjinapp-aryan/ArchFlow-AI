import { attr, cmp, nameOf, nodeEvidence, replicasOf } from "../graph-utils.ts";
import type { ValidationRule } from "../types.ts";
import { facts, type RuleFinding } from "./common.ts";

/**
 * `infrastructure.inconsistency`: configuration that contradicts the rest of the architecture.
 * Only evidence-backed checks:
 * - a component others depend on declares replicas=0 (nothing serves those requests);
 * - a component others depend on states healthcheck=false, or states none, while at least one
 *   component of the same source format and type declares healthcheck=true (so the format
 *   supports it and the team uses it elsewhere).
 * Hand-drawn diagrams state none of these attributes and get no finding.
 */
export const infrastructureInconsistency: ValidationRule = {
  id: "infrastructure.inconsistency",
  category: "infrastructure",
  severity: "warning",
  title: "Inconsistent infrastructure configuration",
  description:
    "Reports depended-upon components that declare replicas=0, and depended-upon components without a health check when peers of the same source type declare one. Never guesses missing attributes otherwise.",
  run(ctx) {
    const f = facts(ctx);
    const out: RuleFinding[] = [];
    const nodes = [...f.node.values()].sort((a, b) => cmp(a.id, b.id));
    const withHealth = new Map<string, string[]>();
    for (const n of nodes) {
      if (!n.provenance || attr(n, "healthcheck")?.toLowerCase() !== "true") continue;
      const k = `${n.provenance.format}\u0000${n.provenance.type ?? ""}`;
      (withHealth.get(k) ?? withHealth.set(k, []).get(k)!).push(n.id);
    }
    for (const n of nodes) {
      const dependents = f.deps.in.get(n.id) ?? [];
      if (dependents.length === 0 || !n.provenance) continue;
      const name = nameOf(n, n.id);
      if (replicasOf(n) === 0) {
        out.push({
          severity: "warning",
          title: this.title,
          nodeIds: [n.id],
          edgeIds: [],
          evidence: [
            nodeEvidence(n, `${name} declares replicas=0`),
            nodeEvidence(
              n,
              `${dependents.length} component(s) depend on it: ${dependents.map((d) => nameOf(f.node.get(d), d)).join(", ")}`,
            ),
          ],
          explanation: `${name} is scaled to zero instances but other components depend on it, so their requests have nothing to serve them.`,
          remediation: "Scale it to at least one instance, or remove the dependencies on it.",
          confidence: "high",
        });
        continue;
      }
      const health = attr(n, "healthcheck")?.toLowerCase();
      if (health === "true") continue;
      const peers = (
        withHealth.get(`${n.provenance.format}\u0000${n.provenance.type ?? ""}`) ?? []
      ).filter((p) => p !== n.id);
      if (peers.length === 0) continue;
      out.push({
        severity: "info",
        title: this.title,
        nodeIds: [n.id],
        edgeIds: [],
        evidence: [
          nodeEvidence(
            n,
            `${name} ${health === "false" ? "declares healthcheck=false" : "declares no health check"}`,
          ),
          nodeEvidence(
            f.node.get(peers[0]!)!,
            `${peers.length} other ${n.provenance.type ?? n.provenance.format} component(s) declare one, e.g. ${nameOf(f.node.get(peers[0]!), peers[0]!)}`,
          ),
        ],
        explanation: `${dependents.length} component(s) depend on ${name}, which has no health check although its peers do; failures there are detected late and traffic keeps flowing to a broken instance.`,
        remediation:
          "Add a health check (Compose healthcheck, readiness/liveness probe) like its peers.",
        confidence: health === "false" ? "high" : "medium",
      });
    }
    return out;
  },
};
