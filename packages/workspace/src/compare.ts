import { compareArchitectures, type Comparison } from "@archflow/architecture-intelligence";
import {
  validateCanonical,
  type CanonicalDocument,
  type CanonicalEdge,
  type CanonicalGroup,
  type CanonicalNode,
} from "@archflow/canonical-model";
import type { StoredVersion, VersionArtifacts } from "./versions.ts";

/**
 * Version comparison (Phase 6 contract section 6). Elements are paired by canonical id (versions
 * of one document keep their ids); the semantic view comes from the existing
 * `compareArchitectures` engine, which also pairs renamed or re-imported components.
 *
 * Pure layout (positions, sizes, anchors, waypoints, curvature, label placement, routing, group
 * frames) never makes an element "changed"; such elements are only counted in `layoutOnly`.
 */

type Node = CanonicalNode;
type Edge = CanonicalEdge;
type Group = CanonicalGroup;

export interface Changed<T> {
  before: T;
  after: T;
  /** Fields that differ, layout fields excluded. */
  fields: string[];
}

export interface HierarchyChange {
  kind: "node" | "group";
  id: string;
  label: string;
  /** `groupId` of a node, `parentId` of a group; null = top level. */
  beforeParentId: string | null;
  afterParentId: string | null;
}

export interface DocDiff {
  nodesAdded: Node[];
  nodesRemoved: Node[];
  nodesChanged: Array<Changed<Node>>;
  edgesAdded: Edge[];
  edgesRemoved: Edge[];
  edgesChanged: Array<Changed<Edge>>;
  groupsAdded: Group[];
  groupsRemoved: Group[];
  groupsChanged: Array<Changed<Group>>;
  scenarioChanged: boolean;
  storyChanged: boolean;
  presentationChanged: boolean;
  /** Diagram name, description or background. */
  diagramChanged: boolean;
  /** Nodes moved to another group and groups moved to another parent (also in `*Changed`). */
  hierarchy: HierarchyChange[];
  /** Elements present on both sides whose only differences are layout. */
  layoutOnly: number;
  /** Semantic comparison from `compareArchitectures` (matching by identity, not only by id). */
  semantic: Comparison;
  /** True when nothing but layout differs. */
  identical: boolean;
}

export interface ArtifactEntry {
  id: string;
  title: string;
  value: unknown;
}

export interface ArtifactDiff {
  kind: "requirements" | "adrs" | "list" | "none";
  added: ArtifactEntry[];
  removed: ArtifactEntry[];
  changed: Array<{ before: ArtifactEntry; after: ArtifactEntry; fields: string[] }>;
  unchanged: number;
}

export interface VersionDiff extends DocDiff {
  before: { id: string; createdAt: string; summary: string };
  after: { id: string; createdAt: string; summary: string };
  requirements: ArtifactDiff;
  adrs: ArtifactDiff;
}

const NODE_LAYOUT = new Set(["x", "y", "w", "h"]);
const EDGE_LAYOUT = new Set([
  "curve",
  "waypoints",
  "labelPos",
  "labelOffset",
  "fromAnchor",
  "toAnchor",
  "routing",
]);
const GROUP_LAYOUT = new Set(["frame"]);

function stable(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return (
      "{" +
      Object.keys(rec)
        .filter((k) => rec[k] !== undefined)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + stable(rec[k]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value) ?? "null";
}

/** Fields that differ between two records: [semantic, layout]. */
function fieldDiff(
  before: object,
  after: object,
  layout: ReadonlySet<string>,
): { fields: string[]; layoutFields: string[] } {
  const b = before as Record<string, unknown>;
  const a = after as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])].sort();
  const fields: string[] = [];
  const layoutFields: string[] = [];
  for (const k of keys) {
    if (stable(b[k]) === stable(a[k])) continue;
    (layout.has(k) ? layoutFields : fields).push(k);
  }
  return { fields, layoutFields };
}

function diffById<T extends { id: string }>(
  before: readonly T[],
  after: readonly T[],
  layout: ReadonlySet<string>,
): { added: T[]; removed: T[]; changed: Array<Changed<T>>; layoutOnly: number } {
  const afterById = new Map(after.map((x) => [x.id, x]));
  const beforeIds = new Set(before.map((x) => x.id));
  const removed: T[] = [];
  const changed: Array<Changed<T>> = [];
  let layoutOnly = 0;
  for (const b of before) {
    const a = afterById.get(b.id);
    if (!a) {
      removed.push(b);
      continue;
    }
    const { fields, layoutFields } = fieldDiff(b, a, layout);
    if (fields.length > 0) changed.push({ before: b, after: a, fields });
    else if (layoutFields.length > 0) layoutOnly++;
  }
  const added = after.filter((x) => !beforeIds.has(x.id));
  return { added, removed, changed, layoutOnly };
}

/** Apply schema defaults when valid so that omitted defaults are not reported as changes. */
function normalize(doc: CanonicalDocument): CanonicalDocument {
  const r = validateCanonical(doc);
  return r.ok ? r.value : doc;
}

/** Structural and semantic diff of two canonical documents; never mutates either. */
export function compareDocuments(
  beforeDoc: CanonicalDocument,
  afterDoc: CanonicalDocument,
): DocDiff {
  const before = normalize(beforeDoc);
  const after = normalize(afterDoc);
  const nodes = diffById(before.diagram.nodes, after.diagram.nodes, NODE_LAYOUT);
  const edges = diffById(before.diagram.edges, after.diagram.edges, EDGE_LAYOUT);
  const groups = diffById(before.diagram.groups ?? [], after.diagram.groups ?? [], GROUP_LAYOUT);

  const hierarchy: HierarchyChange[] = [];
  for (const c of nodes.changed) {
    if (c.fields.includes("groupId")) {
      hierarchy.push({
        kind: "node",
        id: c.after.id,
        label: c.after.label,
        beforeParentId: c.before.groupId ?? null,
        afterParentId: c.after.groupId ?? null,
      });
    }
  }
  for (const c of groups.changed) {
    if (c.fields.includes("parentId")) {
      hierarchy.push({
        kind: "group",
        id: c.after.id,
        label: c.after.label,
        beforeParentId: c.before.parentId ?? null,
        afterParentId: c.after.parentId ?? null,
      });
    }
  }

  const pick = (d: CanonicalDocument) => ({
    name: d.diagram.name,
    description: d.diagram.description,
    background: d.diagram.background,
  });
  const diff: Omit<DocDiff, "identical"> = {
    nodesAdded: nodes.added,
    nodesRemoved: nodes.removed,
    nodesChanged: nodes.changed,
    edgesAdded: edges.added,
    edgesRemoved: edges.removed,
    edgesChanged: edges.changed,
    groupsAdded: groups.added,
    groupsRemoved: groups.removed,
    groupsChanged: groups.changed,
    scenarioChanged: stable(before.scenario) !== stable(after.scenario),
    storyChanged: stable(before.story) !== stable(after.story),
    presentationChanged: stable(before.presentation) !== stable(after.presentation),
    diagramChanged: stable(pick(before)) !== stable(pick(after)),
    hierarchy,
    layoutOnly: nodes.layoutOnly + edges.layoutOnly + groups.layoutOnly,
    semantic: compareArchitectures(before, after),
  };
  const lists: ReadonlyArray<readonly unknown[]> = [
    diff.nodesAdded,
    diff.nodesRemoved,
    diff.nodesChanged,
    diff.edgesAdded,
    diff.edgesRemoved,
    diff.edgesChanged,
    diff.groupsAdded,
    diff.groupsRemoved,
    diff.groupsChanged,
  ];
  const identical =
    lists.every((list) => list.length === 0) &&
    !diff.scenarioChanged &&
    !diff.storyChanged &&
    !diff.presentationChanged &&
    !diff.diagramChanged;
  return { ...diff, identical };
}

// --- requirements and ADR artifacts -----------------------------------------------------------

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

function entriesOf(payload: unknown): { kind: ArtifactDiff["kind"]; items: unknown[] } {
  if (payload === undefined || payload === null) return { kind: "none", items: [] };
  if (Array.isArray(payload)) return { kind: "list", items: payload };
  if (isRecord(payload)) {
    if (Array.isArray(payload.requirements))
      return { kind: "requirements", items: payload.requirements };
    if (Array.isArray(payload.adrs)) return { kind: "adrs", items: payload.adrs };
  }
  return { kind: "none", items: [] };
}

const norm = (s: string): string => s.replace(/\s+/g, " ").trim().toLowerCase();

function toEntry(item: unknown, index: number): ArtifactEntry {
  const rec = isRecord(item) ? item : {};
  const text = [rec.title, rec.name, rec.description, rec.text].find(
    (t): t is string => typeof t === "string" && t.trim() !== "",
  );
  const title = text ? text.replace(/\s+/g, " ").trim().slice(0, 160) : `#${index + 1}`;
  const id = typeof rec.id === "string" && rec.id !== "" ? rec.id : "";
  return { id, title, value: item };
}

/**
 * Compare two requirements or ADR payloads (`{ requirements: [...] }`, `{ adrs: [...] }` or a
 * plain array). Entries are paired by `id`, then by title (case and whitespace insensitive).
 */
export function compareArtifacts(beforePayload: unknown, afterPayload: unknown): ArtifactDiff {
  const b = entriesOf(beforePayload);
  const a = entriesOf(afterPayload);
  const kind = b.kind !== "none" ? b.kind : a.kind;
  const before = b.items.map(toEntry);
  const after = a.items.map(toEntry);
  const used = new Set<number>();
  const pairs: Array<[ArtifactEntry, ArtifactEntry]> = [];
  const removed: ArtifactEntry[] = [];
  const unpaired: ArtifactEntry[] = [];
  for (const e of before) {
    const i = e.id ? after.findIndex((x, j) => !used.has(j) && x.id === e.id) : -1;
    if (i >= 0) {
      used.add(i);
      pairs.push([e, after[i]!]);
    } else unpaired.push(e);
  }
  for (const e of unpaired) {
    const i = after.findIndex((x, j) => !used.has(j) && norm(x.title) === norm(e.title));
    if (i >= 0) {
      used.add(i);
      pairs.push([e, after[i]!]);
    } else removed.push(e);
  }
  const changed: ArtifactDiff["changed"] = [];
  let unchanged = 0;
  for (const [x, y] of pairs) {
    const fields =
      isRecord(x.value) && isRecord(y.value)
        ? fieldDiff(x.value, y.value, new Set()).fields
        : stable(x.value) === stable(y.value)
          ? []
          : ["value"];
    if (fields.length > 0) changed.push({ before: x, after: y, fields });
    else unchanged++;
  }
  const added = after.filter((_, j) => !used.has(j));
  return { kind, added, removed, changed, unchanged };
}

/** Compare two versions (canonical content plus the requirements and ADRs captured with them). */
export function compareVersions(before: StoredVersion, after: StoredVersion): VersionDiff {
  const arts = (v: StoredVersion): VersionArtifacts => v.artifacts ?? {};
  return {
    ...compareDocuments(before.canonical, after.canonical),
    before: { id: before.id, createdAt: before.createdAt, summary: before.summary },
    after: { id: after.id, createdAt: after.createdAt, summary: after.summary },
    requirements: compareArtifacts(arts(before).requirements, arts(after).requirements),
    adrs: compareArtifacts(arts(before).adrs, arts(after).adrs),
  };
}
