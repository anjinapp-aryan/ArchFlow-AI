import {
  CANONICAL_SCHEMA_ID,
  CANONICAL_SCHEMA_MINOR,
  LIMITS,
  PROVENANCE_LIMITS,
  validateCanonical,
  type CanonicalDocument,
  type CanonicalEdge,
  type CanonicalGroup,
  type CanonicalNode,
} from "@archflow/canonical-model";
import {
  applyRoutes,
  layoutGraph,
  type LayoutResult,
  type RankDir,
} from "@archflow/diagram-importers";
import {
  ArchitectureProposalSchema,
  type ArchitectureProposal,
  type RequirementsSpec,
} from "./contracts.ts";
import { cleanAssistantText, uniqueById } from "./requirements.ts";

/**
 * Proposal -> canonical document. A proposal is untrusted model output: `sanitizeProposal`
 * re-validates it against the closed schema, removes dangling or duplicate references and
 * recomputes requirement coverage from the components' own requirement links (the model's
 * coverage claims are never trusted on their own). `proposalToDocument` then maps it to a
 * canonical document with the existing layered layout and runs the canonical validator.
 */

type Result<T> = ({ ok: true } & T) | { ok: false; errors: string[] };

export function sanitizeProposal(
  p: ArchitectureProposal,
  spec?: RequirementsSpec,
): Result<{ proposal: ArchitectureProposal; issues: string[] }> {
  const parsed = ArchitectureProposalSchema.safeParse(p);
  if (!parsed.success)
    return {
      ok: false,
      errors: parsed.error.issues
        .slice(0, 10)
        .map((i) => `${i.path.map(String).join("/") || "proposal"}: ${i.message}`),
    };
  const src = parsed.data;
  const issues: string[] = [];
  const errors: string[] = [];

  // boundaries
  const boundaries = uniqueById(src.boundaries, "boundary", issues).map((b) => ({
    id: b.id,
    label: cleanAssistantText(b.label, LIMITS.maxLabelLength) || b.id,
    ...(b.parentId !== undefined ? { parentId: b.parentId } : {}),
  }));
  const boundaryIds = new Set(boundaries.map((b) => b.id));
  for (const b of boundaries) {
    if (b.parentId === undefined) continue;
    if (b.parentId === b.id || !boundaryIds.has(b.parentId)) {
      issues.push(`boundary ${b.id}: unknown parent removed`);
      delete (b as { parentId?: string }).parentId;
    }
  }
  const parentOf = new Map(boundaries.filter((b) => b.parentId).map((b) => [b.id, b.parentId!]));
  for (const b of boundaries) {
    const seen = new Set<string>([b.id]);
    for (let cur = parentOf.get(b.id); cur !== undefined; cur = parentOf.get(cur)) {
      if (seen.has(cur)) {
        issues.push(`boundary ${b.id}: parent cycle broken`);
        delete (b as { parentId?: string }).parentId;
        parentOf.delete(b.id);
        break;
      }
      seen.add(cur);
    }
  }

  // components
  const validReq = spec ? new Set(spec.requirements.map((r) => r.id)) : undefined;
  const components = uniqueById(src.components, "component", issues).map((c) => {
    const requirementIds = [...new Set(c.requirementIds)].filter(
      (id) => !validReq || validReq.has(id),
    );
    if (requirementIds.length !== new Set(c.requirementIds).size)
      issues.push(`component ${c.id}: unknown requirement ids dropped`);
    let boundaryId = c.boundaryId;
    if (boundaryId !== undefined && !boundaryIds.has(boundaryId)) {
      issues.push(`component ${c.id}: unknown boundary "${boundaryId}" removed`);
      boundaryId = undefined;
    }
    const out: ArchitectureProposal["components"][number] = {
      id: c.id,
      label: cleanAssistantText(c.label, LIMITS.maxLabelLength) || c.id,
      kind: c.kind,
      responsibility: cleanAssistantText(c.responsibility),
      requirementIds,
      rationale: cleanAssistantText(c.rationale),
    };
    if (c.technology !== undefined) out.technology = cleanAssistantText(c.technology, 100);
    if (boundaryId !== undefined) out.boundaryId = boundaryId;
    return out;
  });
  if (components.length === 0) errors.push("the proposal has no components");
  const compIds = new Set(components.map((c) => c.id));
  for (const b of boundaries)
    if (compIds.has(b.id)) errors.push(`id "${b.id}" is used by both a boundary and a component`);

  // relationships
  const seenRel = new Set<string>();
  const relationships: ArchitectureProposal["relationships"] = [];
  for (const r of uniqueById(src.relationships, "relationship", issues)) {
    if (!compIds.has(r.from) || !compIds.has(r.to)) {
      issues.push(`relationship ${r.id}: dangling end; dropped`);
      continue;
    }
    if (r.from === r.to) {
      issues.push(`relationship ${r.id}: self loop; dropped`);
      continue;
    }
    const key = `${r.from}>${r.to}>${r.interaction}>${r.label ?? ""}`;
    if (seenRel.has(key)) {
      issues.push(`relationship ${r.id}: duplicate of an earlier one; dropped`);
      continue;
    }
    seenRel.add(key);
    const out: ArchitectureProposal["relationships"][number] = {
      id: r.id,
      from: r.from,
      to: r.to,
      interaction: r.interaction,
    };
    if (r.label !== undefined) out.label = cleanAssistantText(r.label, LIMITS.maxLabelLength);
    if (r.protocol !== undefined) out.protocol = cleanAssistantText(r.protocol, 100);
    if (r.rationale !== undefined) out.rationale = cleanAssistantText(r.rationale);
    relationships.push(out);
  }
  const relIds = new Set(relationships.map((r) => r.id));
  const touched = new Set(relationships.flatMap((r) => [r.from, r.to]));
  if (components.length > 1)
    for (const c of components)
      if (!touched.has(c.id)) issues.push(`component ${c.id} has no relationships`);

  // flows
  const flows = uniqueById(src.flows, "flow", issues).flatMap((f) => {
    const ids = f.relationshipIds.filter((id) => relIds.has(id));
    if (ids.length !== f.relationshipIds.length)
      issues.push(`flow ${f.id}: unknown relationships dropped`);
    if (ids.length === 0) {
      issues.push(`flow ${f.id}: no valid relationships; dropped`);
      return [];
    }
    return [
      {
        ...f,
        name: cleanAssistantText(f.name, 160) || f.id,
        relationshipIds: ids,
        description: cleanAssistantText(f.description),
      },
    ];
  });

  // coverage: recomputed from the components' own links
  const claimed = new Map(src.coverage.map((c) => [c.requirementId, c]));
  const reqOrder = spec
    ? spec.requirements.map((r) => r.id)
    : [...new Set([...components.flatMap((c) => c.requirementIds), ...claimed.keys()])];
  const coverage: ArchitectureProposal["coverage"] = reqOrder.map((requirementId) => {
    const componentIds = components
      .filter((c) => c.requirementIds.includes(requirementId))
      .map((c) => c.id);
    const model = claimed.get(requirementId);
    const status: "covered" | "partial" | "not_covered" =
      componentIds.length === 0
        ? "not_covered"
        : model?.status === "partial"
          ? "partial"
          : "covered";
    if (model && model.status !== status)
      issues.push(`coverage of ${requirementId} corrected from ${model.status} to ${status}`);
    const out: ArchitectureProposal["coverage"][number] = { requirementId, status, componentIds };
    if (model?.note) out.note = cleanAssistantText(model.note);
    return out;
  });
  if (spec)
    for (const r of spec.requirements)
      if (
        r.priority === "must" &&
        coverage.find((c) => c.requirementId === r.id)?.status === "not_covered"
      )
        issues.push(`must requirement ${r.id} is not covered by any component`);

  if (errors.length) return { ok: false, errors };
  const list = (xs: string[]): string[] =>
    xs.map((x) => cleanAssistantText(x)).filter((x) => x !== "");
  const text = (s: string): string => cleanAssistantText(s);
  const proposal: ArchitectureProposal = {
    ...src,
    name: cleanAssistantText(src.name, 160) || src.id,
    overview: text(src.overview),
    styleRationale: text(src.styleRationale),
    boundaries,
    components,
    relationships,
    flows,
    coverage,
    assumptions: list(src.assumptions),
    limitations: list(src.limitations),
    advantages: list(src.advantages),
    disadvantages: list(src.disadvantages),
    costDrivers: list(src.costDrivers),
    scalability: text(src.scalability),
    reliability: text(src.reliability),
    security: text(src.security),
    operationalComplexity: text(src.operationalComplexity),
    dataStorage: text(src.dataStorage),
    communication: text(src.communication),
  };
  return { ok: true, proposal, issues };
}

function layoutExtent(r: LayoutResult): number {
  let m = 0;
  const box = (b: { x: number; y: number; w: number; h: number }) => {
    m = Math.max(m, Math.abs(b.x), Math.abs(b.y), Math.abs(b.x + b.w), Math.abs(b.y + b.h));
  };
  for (const b of r.nodes.values()) box(b);
  for (const b of r.groups.values()) box(b);
  for (const e of r.edges.values())
    for (const pt of e.waypoints) m = Math.max(m, Math.abs(pt.x), Math.abs(pt.y));
  return m;
}

const prov =
  (max = PROVENANCE_LIMITS.maxText) =>
  (s: string | undefined): string | undefined => {
    const t = cleanAssistantText(s ?? "", max);
    return t === "" ? undefined : t;
  };

/**
 * Maps a proposal to a canonical document: components -> nodes (provenance format `text`,
 * `inferred: true`, evidence = the rationale), relationships -> connectors (asynchronous
 * messages and events are dashed), boundaries -> groups. Geometry comes from the shared layered
 * layout (dagre ranks, groups framed around their members, connectors routed orthogonally), so
 * nodes never overlap. The result is validated by the canonical validator.
 */
export function proposalToDocument(
  p: ArchitectureProposal,
  opts: { name?: string } = {},
): Result<{ document: CanonicalDocument; warnings: string[] }> {
  const s = sanitizeProposal(p);
  if (!s.ok) return s;
  const proposal = s.proposal;
  const warnings = [...s.issues];

  // drop boundaries that end up empty (keep ancestors of used ones)
  const used = new Set(proposal.components.flatMap((c) => (c.boundaryId ? [c.boundaryId] : [])));
  const parent = new Map(proposal.boundaries.map((b) => [b.id, b.parentId]));
  for (const id of [...used])
    for (let c = parent.get(id); c !== undefined; c = parent.get(c)) used.add(c);
  const boundaries = proposal.boundaries.filter((b) => used.has(b.id));
  if (boundaries.length !== proposal.boundaries.length) warnings.push("empty boundaries omitted");

  const nodes: CanonicalNode[] = proposal.components.map((c) => {
    const attrs: Record<string, string> = { style: proposal.style };
    if (c.technology) attrs.technology = c.technology.slice(0, PROVENANCE_LIMITS.maxText);
    if (c.requirementIds.length)
      attrs.requirements = c.requirementIds.join(",").slice(0, PROVENANCE_LIMITS.maxText);
    const evidence = prov()(c.rationale);
    const node: CanonicalNode = {
      id: c.id,
      label: c.label,
      kind: c.kind,
      x: 0,
      y: 0,
      w: 120,
      h: 60,
      provenance: {
        format: "text",
        ref: c.id,
        type: "ai_proposal",
        inferred: true,
        ...(evidence ? { evidence } : {}),
        attrs,
      },
    };
    if (c.technology) node.subtitle = c.technology;
    if (c.boundaryId) node.groupId = c.boundaryId;
    return node;
  });

  const edges: CanonicalEdge[] = proposal.relationships.map((r) => {
    const async = r.interaction === "async_message" || r.interaction === "event";
    const label = r.label ?? r.protocol;
    const attrs: Record<string, string> = { interaction: r.interaction };
    if (r.protocol) attrs.protocol = r.protocol;
    const evidence = prov()(r.rationale);
    const e: CanonicalEdge = {
      id: r.id,
      from: r.from,
      to: r.to,
      direction: "forward",
      arrowHead: "triangle",
      stroke: async ? "dashed" : r.interaction === "replication" ? "dotted" : "solid",
      routing: "orthogonal",
      provenance: {
        format: "text",
        ref: r.id,
        type: "ai_proposal",
        inferred: true,
        ...(evidence ? { evidence } : {}),
        attrs,
      },
    };
    if (label)
      e.label =
        r.label && r.protocol && r.label !== r.protocol
          ? `${r.label} (${r.protocol})`.slice(0, LIMITS.maxLabelLength)
          : label;
    if (async) e.interaction = "async_message";
    else if (r.interaction === "sync_request") e.interaction = "sync_request";
    return e;
  });

  const groups: CanonicalGroup[] = boundaries.map((b) => ({
    id: b.id,
    label: b.label,
    ...(b.parentId ? { parentId: b.parentId } : {}),
  }));

  const lay = (dir: RankDir) =>
    layoutGraph(
      nodes.map((n) => ({
        id: n.id,
        label: n.label,
        kind: n.kind,
        ...(n.groupId ? { group: n.groupId } : {}),
      })),
      groups.map((g) => ({
        id: g.id,
        label: g.label,
        ...(g.parentId ? { parent: g.parentId } : {}),
      })),
      edges.map((e) => ({
        id: e.id,
        from: e.from,
        to: e.to,
        ...(e.label ? { label: e.label } : {}),
        ...(e.interaction ? { interaction: e.interaction } : {}),
        arrowStart: false,
        arrowEnd: true,
      })),
      dir,
    );
  let placed = lay("LR");
  if (layoutExtent(placed) > LIMITS.maxCoordinate) {
    const other = lay("TB");
    if (layoutExtent(other) < layoutExtent(placed)) placed = other;
  }
  if (layoutExtent(placed) > LIMITS.maxCoordinate)
    return { ok: false, errors: ["the architecture is too large to draw"] };
  for (const n of nodes) Object.assign(n, placed.nodes.get(n.id)!);
  applyRoutes(edges, placed.edges);
  for (const g of groups) {
    const r = placed.groups.get(g.id);
    if (r) g.frame = r;
  }
  if (placed.labelConflicts > 0) warnings.push("some connector labels may touch other elements");

  const document: CanonicalDocument = {
    schema: CANONICAL_SCHEMA_ID,
    schemaMinor: CANONICAL_SCHEMA_MINOR,
    diagram: {
      id: `ai-${proposal.id}`.slice(0, LIMITS.maxIdLength),
      name:
        cleanAssistantText(opts.name ?? proposal.name, LIMITS.maxLabelLength) ||
        "Proposed architecture",
      description: cleanAssistantText(proposal.overview, 2000),
      nodes,
      edges,
      groups,
    },
  };
  const v = validateCanonical(document);
  if (!v.ok)
    return {
      ok: false,
      errors: v.errors.slice(0, 10).map((e) => `${e.code} ${e.path}: ${e.message}`),
    };
  for (const w of v.warnings.slice(0, 10)) warnings.push(`${w.code}: ${w.message}`);
  return { ok: true, document, warnings };
}
