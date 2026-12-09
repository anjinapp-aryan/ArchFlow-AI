import {
  cmp,
  edgeEvidence,
  interactionOf,
  nameOf,
  nodeEvidence,
  SUPPORT_ROLES,
} from "../graph-utils.ts";
import type { Evidence, ValidationRule } from "../types.ts";
import { facts, sorted, type RuleFinding } from "./common.ts";

/** `ref.dangling_edge`: a connector whose source or target component does not exist. */
export const danglingEdge: ValidationRule = {
  id: "ref.dangling_edge",
  category: "reference",
  severity: "error",
  title: "Relationship points at a missing component",
  description:
    "Reports edges whose `from` or `to` is not a node id. Only checks ids, so it cannot fire on a well-formed document.",
  run(ctx) {
    const ids = new Set(ctx.doc.diagram.nodes.map((n) => n.id));
    return [...ctx.doc.diagram.edges]
      .sort((a, b) => cmp(a.id, b.id))
      .filter((e) => !ids.has(e.from) || !ids.has(e.to))
      .map((e): RuleFinding => {
        const missing = sorted([e.from, e.to].filter((id) => !ids.has(id)));
        return {
          severity: "error",
          title: this.title,
          nodeIds: [],
          edgeIds: [e.id],
          evidence: [edgeEvidence(e, `${e.from} -> ${e.to}: ${missing.join(", ")} not found`)],
          explanation: `Relationship ${e.id} refers to ${missing.join(" and ")}, which ${missing.length > 1 ? "are" : "is"} not in the diagram.`,
          remediation: "Add the missing component or remove the relationship.",
          confidence: "high",
        };
      });
  },
};

/** `structure.orphan_component`: a component nothing connects to. */
export const orphanComponent: ValidationRule = {
  id: "structure.orphan_component",
  category: "structure",
  severity: "warning",
  title: "Component has no relationships",
  description:
    "Reports components with no connector at all, only in diagrams that have connectors. Skips network/security/configuration plumbing, which is often drawn standalone.",
  run(ctx) {
    const f = facts(ctx);
    if (f.edges.length === 0 || f.node.size < 2) return [];
    const touched = new Set(f.edges.flatMap((e) => [e.from, e.to]));
    return [...f.node.values()]
      .filter((n) => !touched.has(n.id) && !SUPPORT_ROLES.has(f.comp.get(n.id)!.role))
      .sort((a, b) => cmp(a.id, b.id))
      .map((n): RuleFinding => ({
        severity: "warning",
        title: this.title,
        nodeIds: [n.id],
        edgeIds: [],
        evidence: [nodeEvidence(n, `${nameOf(n, n.id)} has no inbound or outbound relationship`)],
        explanation: `${nameOf(n, n.id)} is not connected to anything, so it takes no part in any flow.`,
        remediation:
          "Connect it to the components that use it, or remove it if it is not part of the architecture.",
        confidence: n.provenance ? "medium" : "high",
      }));
  },
};

/** `structure.self_or_invalid_relationship`: self loops and return paths with no request. */
export const selfOrInvalid: ValidationRule = {
  id: "structure.self_or_invalid_relationship",
  category: "structure",
  severity: "warning",
  title: "Self-referencing or invalid relationship",
  description:
    "Reports connectors from a component to itself, and explicit `response` connectors with no request in the opposite direction. Does not judge direction or labels.",
  run(ctx) {
    const f = facts(ctx);
    const requests = new Set(
      f.edges
        .filter((e) => ["sync_request", "async_message"].includes(interactionOf(e)))
        .map((e) => `${e.from}\u0000${e.to}`),
    );
    const out: RuleFinding[] = [];
    for (const e of f.edges) {
      if (e.from === e.to) {
        const n = f.node.get(e.from);
        out.push({
          severity: "warning",
          title: this.title,
          nodeIds: [e.from],
          edgeIds: [e.id],
          evidence: [edgeEvidence(e, `${nameOf(n, e.from)} -> ${nameOf(n, e.from)}`)],
          explanation: `${nameOf(n, e.from)} has a relationship to itself, which carries no architectural meaning and cannot be animated as a flow.`,
          remediation: "Remove the self-loop, or model the internal step as a separate component.",
          confidence: "high",
        });
      } else if (interactionOf(e) === "response" && !requests.has(`${e.to}\u0000${e.from}`)) {
        out.push({
          severity: "info",
          title: this.title,
          nodeIds: sorted([e.from, e.to]),
          edgeIds: [e.id],
          evidence: [
            edgeEvidence(
              e,
              `response ${nameOf(f.node.get(e.from), e.from)} -> ${nameOf(f.node.get(e.to), e.to)} has no matching request`,
            ),
          ],
          explanation: "A response connector exists without any request in the opposite direction.",
          remediation: "Add the request it answers, or change the connector's interaction.",
          confidence: "medium",
        });
      }
    }
    return out;
  },
};

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

/** `structure.duplicate_identity`: the same source resource, or the same name and kind, twice. */
export const duplicateIdentity: ValidationRule = {
  id: "structure.duplicate_identity",
  category: "structure",
  severity: "warning",
  title: "Duplicate component",
  description:
    "Reports components that share a source identity (`provenance.format` + `ref`), a warning, and components that share a non-empty label and kind, info only (replicas are sometimes drawn deliberately).",
  run(ctx) {
    const f = facts(ctx);
    const nodes = [...f.node.values()].sort((a, b) => cmp(a.id, b.id));
    const byRef = new Map<string, string[]>();
    const byLabel = new Map<string, string[]>();
    for (const n of nodes) {
      if (n.provenance) {
        const k = `${n.provenance.format}\u0000${n.provenance.ref}`;
        (byRef.get(k) ?? byRef.set(k, []).get(k)!).push(n.id);
      }
      if (norm(n.label) !== "") {
        const k = `${n.kind ?? "service"}\u0000${norm(n.label)}`;
        (byLabel.get(k) ?? byLabel.set(k, []).get(k)!).push(n.id);
      }
    }
    const out: RuleFinding[] = [];
    const reported = new Set<string>();
    for (const ids of byRef.values()) {
      if (ids.length < 2) continue;
      const n0 = f.node.get(ids[0]!)!;
      ids.forEach((id) => reported.add(id));
      out.push({
        severity: "warning",
        title: this.title,
        nodeIds: ids,
        edgeIds: [],
        evidence: ids.map((id) =>
          nodeEvidence(f.node.get(id)!, `${id} comes from ${n0.provenance!.ref}`),
        ),
        explanation: `${ids.length} components come from the same source resource ${n0.provenance!.ref}.`,
        remediation:
          "Merge them into one component, or give the source resources distinct identities.",
        confidence: "high",
      });
    }
    for (const ids of byLabel.values()) {
      if (ids.length < 2 || ids.every((id) => reported.has(id))) continue;
      const n0 = f.node.get(ids[0]!)!;
      const evidence: Evidence[] = ids.map((id) =>
        nodeEvidence(f.node.get(id)!, `${id} is "${n0.label}" (${n0.kind ?? "service"})`),
      );
      out.push({
        severity: "info",
        title: this.title,
        nodeIds: ids,
        edgeIds: [],
        evidence,
        explanation: `${ids.length} components share the name "${n0.label}" and kind ${n0.kind ?? "service"}; readers cannot tell them apart.`,
        remediation:
          'If they are replicas, say so in the label (e.g. "API (2)"); otherwise rename them.',
        confidence: "medium",
      });
    }
    return out;
  },
};
