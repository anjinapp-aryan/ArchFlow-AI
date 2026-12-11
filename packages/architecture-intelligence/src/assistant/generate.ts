import { getService, layoutAws } from "@archflow/aws-architecture";
import {
  CANONICAL_SCHEMA_ID,
  CANONICAL_SCHEMA_MINOR,
  CONFIG_LIMITS,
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
import { checkAwsDocument, formatAwsIssue } from "./aws.ts";

/**
 * Proposal -> canonical document. A proposal is untrusted model output: `sanitizeProposal`
 * re-validates it against the closed schema, removes dangling or duplicate references and
 * recomputes requirement coverage from the components' own requirement links (the model's
 * coverage claims are never trusted on their own). `proposalToDocument` then maps it to a
 * canonical document with the existing layered layout and runs the canonical validator.
 *
 * AWS proposals (a boundary with a `kind` or a component with a `service`) are additionally
 * checked by `checkAwsDocument` in strict mode: unknown service ids, hierarchy errors and the
 * placements the AWS prompt forbids reject the proposal. They map to a minor-6 document laid out
 * by `layoutAws` instead of the layered layout. Proposals without AWS fields are unaffected.
 */

/** Schema minor of documents from proposals without AWS fields (unchanged since Phase 5). */
const PLAIN_PROPOSAL_MINOR = 5;

/** True when a proposal uses AWS typing (typed boundaries or service ids). */
export function isAwsProposal(p: Pick<ArchitectureProposal, "boundaries" | "components">): boolean {
  return p.boundaries.some((b) => b.kind !== undefined) || p.components.some((c) => c.service);
}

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
    ...(b.kind !== undefined ? { kind: b.kind } : {}),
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
    // the catalogue decides the generic kind of an AWS service
    const entry = c.service !== undefined ? getService(c.service) : undefined;
    if (entry && entry.kind !== c.kind)
      issues.push(`component ${c.id}: kind ${c.kind} replaced by ${entry.kind} (${c.service})`);
    const out: ArchitectureProposal["components"][number] = {
      id: c.id,
      label: cleanAssistantText(c.label, LIMITS.maxLabelLength) || c.id,
      kind: entry?.kind ?? c.kind,
      responsibility: cleanAssistantText(c.responsibility),
      requirementIds,
      rationale: cleanAssistantText(c.rationale),
    };
    if (c.technology !== undefined) out.technology = cleanAssistantText(c.technology, 100);
    if (boundaryId !== undefined) out.boundaryId = boundaryId;
    if (c.service !== undefined) out.service = c.service;
    if (c.config !== undefined)
      out.config = Object.fromEntries(
        Object.entries(c.config).map(([k, v]) => [
          k,
          cleanAssistantText(v, CONFIG_LIMITS.maxValue),
        ]),
      );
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
    if (r.step !== undefined) out.step = r.step;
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

  // AWS: the hierarchy and the prompt's placement rules, on the mapped (not yet laid out) diagram
  if (!errors.length && isAwsProposal({ boundaries, components })) {
    const m = mapProposal({ ...src, boundaries, components, relationships });
    const aws = checkAwsDocument(skeleton(src.id, m), true);
    for (const e of aws.errors.slice(0, 10)) errors.push(formatAwsIssue(e));
    // geometry is assigned later by the AWS layout: frame warnings mean nothing here
    for (const w of aws.warnings
      .filter((x) => x.code !== "aws.typed_group_without_frame")
      .slice(0, 10))
      issues.push(formatAwsIssue(w));
  }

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

interface Mapped {
  nodes: CanonicalNode[];
  edges: CanonicalEdge[];
  groups: CanonicalGroup[];
}

/**
 * Components -> nodes, relationships -> connectors, boundaries -> groups (no geometry yet). AWS
 * fields (service, config, step, kind) are copied when present.
 */
function mapProposal(proposal: ArchitectureProposal): Mapped {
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
    if (c.service !== undefined) node.service = c.service;
    if (c.config !== undefined && Object.keys(c.config).length) node.config = { ...c.config };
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
    if (r.step !== undefined) e.step = r.step;
    return e;
  });

  const groups: CanonicalGroup[] = proposal.boundaries.map((b) => ({
    id: b.id,
    label: b.label,
    ...(b.parentId ? { parentId: b.parentId } : {}),
    ...(b.kind ? { kind: b.kind } : {}),
  }));
  return { nodes, edges, groups };
}

/** A document around mapped elements, for checks that need no geometry. */
function skeleton(id: string, m: Mapped): CanonicalDocument {
  return {
    schema: CANONICAL_SCHEMA_ID,
    schemaMinor: CANONICAL_SCHEMA_MINOR,
    diagram: { id: `ai-${id}`.slice(0, LIMITS.maxIdLength), name: "proposal", ...m },
  };
}

function documentName(proposal: ArchitectureProposal, opts: { name?: string }): string {
  return (
    cleanAssistantText(opts.name ?? proposal.name, LIMITS.maxLabelLength) || "Proposed architecture"
  );
}

/**
 * AWS proposal -> minor-6 document: a deterministic seed grid (so nothing overlaps even before
 * the AWS layout runs), then `layoutAws` for the reference-style geometry, the canonical
 * validator and the strict AWS checks. AWS errors fail the mapping; nothing is drawn silently.
 */
function awsDocument(
  proposal: ArchitectureProposal,
  opts: { name?: string },
  nodes: CanonicalNode[],
  edges: CanonicalEdge[],
  groups: CanonicalGroup[],
  warnings: string[],
): Result<{ document: CanonicalDocument; warnings: string[] }> {
  const cols = Math.max(1, Math.ceil(Math.sqrt(nodes.length)));
  nodes.forEach((n, i) => {
    n.x = 40 + (i % cols) * 200;
    n.y = 40 + Math.floor(i / cols) * 140;
  });
  const seeded: CanonicalDocument = {
    schema: CANONICAL_SCHEMA_ID,
    schemaMinor: CANONICAL_SCHEMA_MINOR,
    diagram: {
      id: `ai-${proposal.id}`.slice(0, LIMITS.maxIdLength),
      name: documentName(proposal, opts),
      description: cleanAssistantText(proposal.overview, 2000),
      nodes,
      edges,
      groups,
    },
  };
  let document: CanonicalDocument;
  try {
    document = layoutAws(seeded);
  } catch (e) {
    return {
      ok: false,
      errors: [
        `the AWS layout failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300),
      ],
    };
  }
  const extent = Math.max(
    0,
    ...document.diagram.nodes.flatMap((n) => [
      Math.abs(n.x),
      Math.abs(n.y),
      Math.abs(n.x + n.w),
      Math.abs(n.y + n.h),
    ]),
    ...document.diagram.groups.flatMap((g) =>
      g.frame
        ? [
            Math.abs(g.frame.x),
            Math.abs(g.frame.y),
            Math.abs(g.frame.x + g.frame.w),
            Math.abs(g.frame.y + g.frame.h),
          ]
        : [],
    ),
  );
  if (extent > LIMITS.maxCoordinate)
    return { ok: false, errors: ["the architecture is too large to draw"] };
  const v = validateCanonical(document);
  if (!v.ok)
    return {
      ok: false,
      errors: v.errors.slice(0, 10).map((e) => `${e.code} ${e.path}: ${e.message}`),
    };
  document = v.value;
  const aws = checkAwsDocument(document, true);
  if (aws.errors.length) return { ok: false, errors: aws.errors.slice(0, 10).map(formatAwsIssue) };
  for (const w of v.warnings.slice(0, 10)) warnings.push(`${w.code}: ${w.message}`);
  for (const w of aws.warnings.slice(0, 10)) {
    const text = formatAwsIssue(w);
    if (!warnings.includes(text)) warnings.push(text);
  }
  return { ok: true, document, warnings };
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

  const aws = isAwsProposal(proposal);
  // drop boundaries that end up empty (keep ancestors of used ones; typed AWS containers stay)
  const used = new Set(proposal.components.flatMap((c) => (c.boundaryId ? [c.boundaryId] : [])));
  for (const b of proposal.boundaries) if (b.kind !== undefined) used.add(b.id);
  const parent = new Map(proposal.boundaries.map((b) => [b.id, b.parentId]));
  for (const id of [...used])
    for (let c = parent.get(id); c !== undefined; c = parent.get(c)) used.add(c);
  const boundaries = proposal.boundaries.filter((b) => used.has(b.id));
  if (boundaries.length !== proposal.boundaries.length) warnings.push("empty boundaries omitted");

  const { nodes, edges, groups } = mapProposal({ ...proposal, boundaries });
  if (aws) return awsDocument(proposal, opts, nodes, edges, groups, warnings);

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
    schemaMinor: PLAIN_PROPOSAL_MINOR,
    diagram: {
      id: `ai-${proposal.id}`.slice(0, LIMITS.maxIdLength),
      name: documentName(proposal, opts),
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
