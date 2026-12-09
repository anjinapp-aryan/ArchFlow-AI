import type {
  CanonicalDocument,
  CanonicalEdge,
  CanonicalGroup,
  CanonicalNode,
  Provenance,
} from "@archflow/canonical-model";
import type {
  Change,
  ChangeCategory,
  ChangeFocus,
  ChangeKind,
  ChangeTarget,
  Comparison,
  FieldChange,
} from "./types.ts";

/**
 * Architecture version comparison (Phase 4). Matches the components of two canonical documents by
 * stable semantic identity, never by position, then reports what changed in components,
 * relationships and boundaries. Layout (coordinates, sizes, anchors, waypoints, label
 * positions) and styling (stroke, routing, arrow heads) are never changes.
 *
 * Component matching, in order (each step only sees what earlier steps left unmatched):
 * 1. `provenance.format` + `provenance.ref` equal and unique on both sides (kind may change).
 * 2. Identical canonical id with the same kind, unless both carry provenance of the same format
 *    with different refs (importer ids can be reused for different resources).
 * 3. Unique label (case and whitespace insensitive) with the same kind (and the same
 *    `provenance.type` when both state one). Duplicate labels are not paired by label.
 * 4. Structure: same kind, same `provenance.type`, and the same set of matched neighbours
 *    (direction aware), or Jaccard >= 0.6 of them plus an equal stated type or image. A
 *    candidate is accepted only when it is the unique best choice in both directions; ties are
 *    reported as removed + added with `ambiguous: true` and `candidates`. Repeated until stable,
 *    because each new match can reveal neighbours for the next.
 *
 * `candidates` lists the counterpart ids considered: after-ids on a removed change, before-ids on
 * an added change. Pure, deterministic, inputs never mutated.
 */

const RENAME_JACCARD = 0.6;
const MAX_STRUCTURE_ROUNDS = 8;

const TARGET_ORDER: Record<ChangeTarget, number> = { component: 0, relationship: 1, boundary: 2 };
const KIND_ORDER: Record<ChangeKind, number> = { added: 0, removed: 1, modified: 2, renamed: 3 };
const CATEGORY_PRIORITY: ChangeCategory[] = [
  "api",
  "configuration",
  "infrastructure",
  "dependency",
  "relationship",
  "component",
];
const INFRA_ATTRS = new Set(["replicas", "instance_type", "engine", "image", "version"]);

type Match = NonNullable<Change["match"]>;

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normLabel(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

function provKey(p: Provenance | undefined): string | undefined {
  return p ? `${p.format}:${p.ref}` : undefined;
}

/** Keys that occur exactly once, mapped to their element. */
function uniqueBy<T>(items: readonly T[], key: (item: T) => string | undefined): Map<string, T> {
  const seen = new Map<string, T | null>();
  for (const item of items) {
    const k = key(item);
    if (k === undefined) continue;
    seen.set(k, seen.has(k) ? null : item);
  }
  const out = new Map<string, T>();
  for (const [k, v] of seen) if (v !== null) out.set(k, v);
  return out;
}

/** Identity used in change ids: provenance (when unique in its document) or the canonical id. */
function identities<T extends { id: string; provenance?: Provenance }>(
  items: readonly T[],
): Map<string, string> {
  const unique = uniqueBy(items, (i) => provKey(i.provenance));
  const out = new Map<string, string>();
  for (const item of items) {
    const k = provKey(item.provenance);
    out.set(item.id, k !== undefined && unique.get(k) === item ? k : item.id);
  }
  return out;
}

function pairIdentity(before: string, after: string): string {
  return before === after ? before : `${before}->${after}`;
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

function emptyFocus(): ChangeFocus {
  return { before: { nodeIds: [], edgeIds: [] }, after: { nodeIds: [], edgeIds: [] } };
}

function sortedUnique(ids: Iterable<string>): string[] {
  return [...new Set(ids)].sort(cmp);
}

interface Side {
  doc: CanonicalDocument;
  nodes: readonly CanonicalNode[];
  edges: readonly CanonicalEdge[];
  groups: readonly CanonicalGroup[];
  nodeById: Map<string, CanonicalNode>;
  groupById: Map<string, CanonicalGroup>;
  /** node id -> adjacent node ids (either direction). */
  adjacent: Map<string, Set<string>>;
  identity: Map<string, string>;
}

function side(doc: CanonicalDocument): Side {
  const nodes = doc.diagram.nodes;
  const edges = doc.diagram.edges;
  const groups = doc.diagram.groups;
  const nodeById = new Map(nodes.map((n) => [n.id, n] as const));
  const adjacent = new Map<string, Set<string>>();
  for (const n of nodes) adjacent.set(n.id, new Set());
  for (const e of edges) {
    adjacent.get(e.from)?.add(e.to);
    adjacent.get(e.to)?.add(e.from);
  }
  return {
    doc,
    nodes,
    edges,
    groups,
    nodeById,
    groupById: new Map(groups.map((g) => [g.id, g] as const)),
    adjacent,
    identity: identities(nodes),
  };
}

// --- node matching ----------------------------------------------------------------------------

interface NodeMatching {
  /** before id -> after id. */
  forward: Map<string, string>;
  backward: Map<string, string>;
  how: Map<string, Match>;
  /** Unmatched node id -> counterpart ids considered (ties). */
  ambiguousBefore: Map<string, Set<string>>;
  ambiguousAfter: Map<string, Set<string>>;
}

function refsConflict(a: CanonicalNode, b: CanonicalNode): boolean {
  return (
    a.provenance !== undefined &&
    b.provenance !== undefined &&
    a.provenance.format === b.provenance.format &&
    a.provenance.ref !== b.provenance.ref
  );
}

function typesConflict(a: CanonicalNode, b: CanonicalNode): boolean {
  const ta = a.provenance?.type;
  const tb = b.provenance?.type;
  return ta !== undefined && tb !== undefined && ta !== tb;
}

function matchNodes(b: Side, a: Side): NodeMatching {
  const m: NodeMatching = {
    forward: new Map(),
    backward: new Map(),
    how: new Map(),
    ambiguousBefore: new Map(),
    ambiguousAfter: new Map(),
  };
  const link = (bn: CanonicalNode, an: CanonicalNode, how: Match): void => {
    m.forward.set(bn.id, an.id);
    m.backward.set(an.id, bn.id);
    m.how.set(bn.id, how);
  };
  const freeBefore = (): CanonicalNode[] => b.nodes.filter((n) => !m.forward.has(n.id));
  const freeAfter = (): CanonicalNode[] => a.nodes.filter((n) => !m.backward.has(n.id));

  // 1. provenance identity
  const afterByProv = uniqueBy(a.nodes, (n) => provKey(n.provenance));
  const beforeByProv = uniqueBy(b.nodes, (n) => provKey(n.provenance));
  for (const [k, bn] of beforeByProv) {
    const an = afterByProv.get(k);
    if (an) link(bn, an, "provenance");
  }

  // 2. canonical id
  for (const bn of freeBefore()) {
    const an = a.nodeById.get(bn.id);
    if (!an || m.backward.has(an.id) || an.kind !== bn.kind || refsConflict(bn, an)) continue;
    link(bn, an, "id");
  }

  // 3. unique label with the same kind
  const labelKey = (n: CanonicalNode): string => `${n.kind}\u0000${normLabel(n.label)}`;
  const groupByLabel = (nodes: CanonicalNode[]): Map<string, CanonicalNode[]> => {
    const out = new Map<string, CanonicalNode[]>();
    for (const n of nodes) {
      const k = labelKey(n);
      const list = out.get(k);
      if (list) list.push(n);
      else out.set(k, [n]);
    }
    return out;
  };
  const beforeLabels = groupByLabel(freeBefore());
  const afterLabels = groupByLabel(freeAfter());
  const labelTies = { before: new Map<string, string[]>(), after: new Map<string, string[]>() };
  for (const [k, bs] of beforeLabels) {
    const as = afterLabels.get(k);
    if (!as) continue;
    if (bs.length === 1 && as.length === 1) {
      const [bn] = bs;
      const [an] = as;
      if (bn && an && !typesConflict(bn, an)) link(bn, an, "label");
      continue;
    }
    for (const bn of bs)
      labelTies.before.set(
        bn.id,
        as.map((n) => n.id),
      );
    for (const an of as)
      labelTies.after.set(
        an.id,
        bs.map((n) => n.id),
      );
  }

  // 4. structure (repeated until no new match)
  let structTies = {
    before: new Map<string, Set<string>>(),
    after: new Map<string, Set<string>>(),
  };
  for (let round = 0; round < MAX_STRUCTURE_ROUNDS; round++) {
    const result = structureRound(b, a, m);
    structTies = result.ties;
    if (result.pairs.length === 0) break;
    for (const [bid, aid] of result.pairs) {
      const bn = b.nodeById.get(bid);
      const an = a.nodeById.get(aid);
      if (bn && an) link(bn, an, "structure");
    }
  }

  for (const bn of freeBefore()) {
    const c = new Set<string>([
      ...(labelTies.before.get(bn.id) ?? []),
      ...(structTies.before.get(bn.id) ?? []),
    ]);
    for (const id of c) if (m.backward.has(id)) c.delete(id);
    if (c.size > 0) m.ambiguousBefore.set(bn.id, c);
  }
  for (const an of freeAfter()) {
    const c = new Set<string>([
      ...(labelTies.after.get(an.id) ?? []),
      ...(structTies.after.get(an.id) ?? []),
    ]);
    for (const id of c) if (m.forward.has(id)) c.delete(id);
    if (c.size > 0) m.ambiguousAfter.set(an.id, c);
  }
  return m;
}

/** One structural pass: signatures are direction-aware sets of matched neighbours (after-ids). */
function structureRound(
  b: Side,
  a: Side,
  m: NodeMatching,
): {
  pairs: [string, string][];
  ties: { before: Map<string, Set<string>>; after: Map<string, Set<string>> };
} {
  const freeB = b.nodes.filter((n) => !m.forward.has(n.id));
  const freeA = new Set(a.nodes.filter((n) => !m.backward.has(n.id)).map((n) => n.id));
  const ties = { before: new Map<string, Set<string>>(), after: new Map<string, Set<string>>() };
  if (freeB.length === 0 || freeA.size === 0) return { pairs: [], ties };

  const edgesB = indexEdges(b.edges);
  const edgesA = indexEdges(a.edges);
  const sigB = (id: string): Set<string> => {
    const sig = new Set<string>();
    for (const e of edgesB.get(id) ?? []) {
      if (e.from === id) {
        const t = m.forward.get(e.to);
        if (t !== undefined) sig.add(`o:${t}`);
      }
      if (e.to === id) {
        const f = m.forward.get(e.from);
        if (f !== undefined) sig.add(`i:${f}`);
      }
    }
    return sig;
  };
  const sigACache = new Map<string, Set<string>>();
  const sigA = (id: string): Set<string> => {
    let sig = sigACache.get(id);
    if (!sig) {
      sig = new Set<string>();
      for (const e of edgesA.get(id) ?? []) {
        if (e.from === id && m.backward.has(e.to)) sig.add(`o:${e.to}`);
        if (e.to === id && m.backward.has(e.from)) sig.add(`i:${e.from}`);
      }
      sigACache.set(id, sig);
    }
    return sig;
  };

  // scores[before][after]
  const scores = new Map<string, Map<string, number>>();
  const reverse = new Map<string, Map<string, number>>();
  for (const bn of freeB) {
    const sb = sigB(bn.id);
    if (sb.size === 0) continue;
    const candidates = new Set<string>();
    for (const entry of sb) {
      const neighbour = entry.slice(2);
      for (const c of a.adjacent.get(neighbour) ?? []) if (freeA.has(c)) candidates.add(c);
    }
    for (const cid of [...candidates].sort(cmp)) {
      const an = a.nodeById.get(cid);
      if (!an || an.kind !== bn.kind) continue;
      if (bn.provenance?.type !== an.provenance?.type) continue;
      if (
        bn.provenance &&
        an.provenance &&
        (bn.provenance.format !== an.provenance.format || bn.provenance.ref === an.provenance.ref)
      )
        continue;
      const sa = sigA(cid);
      const j = jaccard(sb, sa);
      const strong =
        (bn.provenance?.type !== undefined && bn.provenance.type === an.provenance?.type) ||
        (bn.provenance?.attrs?.image !== undefined &&
          bn.provenance.attrs.image === an.provenance?.attrs?.image);
      if (!(j === 1 || (j >= RENAME_JACCARD && strong))) continue;
      setScore(scores, bn.id, cid, j);
      setScore(reverse, cid, bn.id, j);
    }
  }

  const tops = (row: Map<string, number> | undefined): string[] => {
    if (!row) return [];
    let best = -1;
    let ids: string[] = [];
    for (const [id, s] of row) {
      if (s > best) {
        best = s;
        ids = [id];
      } else if (s === best) ids.push(id);
    }
    return ids;
  };

  const pairs: [string, string][] = [];
  for (const [bid, row] of scores) {
    const tb = tops(row);
    if (tb.length !== 1) {
      ties.before.set(bid, new Set(row.keys()));
      continue;
    }
    const [aid] = tb;
    if (aid === undefined) continue;
    const ta = tops(reverse.get(aid));
    if (ta.length === 1 && ta[0] === bid) pairs.push([bid, aid]);
    else ties.before.set(bid, new Set(row.keys()));
  }
  for (const [aid, row] of reverse) {
    const ta = tops(row);
    if (ta.length !== 1) ties.after.set(aid, new Set(row.keys()));
    else {
      const [bid] = ta;
      if (bid !== undefined && tops(scores.get(bid)).length !== 1)
        ties.after.set(aid, new Set(row.keys()));
    }
  }
  pairs.sort((x, y) => cmp(x[0], y[0]));
  return { pairs, ties };
}

function setScore(map: Map<string, Map<string, number>>, k1: string, k2: string, v: number): void {
  let row = map.get(k1);
  if (!row) {
    row = new Map();
    map.set(k1, row);
  }
  row.set(k2, v);
}

function indexEdges(edges: readonly CanonicalEdge[]): Map<string, CanonicalEdge[]> {
  const out = new Map<string, CanonicalEdge[]>();
  const add = (id: string, e: CanonicalEdge): void => {
    const list = out.get(id);
    if (list) list.push(e);
    else out.set(id, [e]);
  };
  for (const e of edges) {
    add(e.from, e);
    if (e.to !== e.from) add(e.to, e);
  }
  return out;
}

// --- group matching ---------------------------------------------------------------------------

interface GroupMatching {
  forward: Map<string, string>;
  how: Map<string, Match>;
}

function groupMembers(s: Side): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const g of s.groups) out.set(g.id, []);
  for (const n of s.nodes) if (n.groupId !== undefined) out.get(n.groupId)?.push(n.id);
  return out;
}

function matchGroups(b: Side, a: Side, nodes: NodeMatching): GroupMatching {
  const gm: GroupMatching = { forward: new Map(), how: new Map() };
  const used = new Set<string>();
  const afterByLabel = uniqueBy(a.groups, (g) => normLabel(g.label));
  const beforeByLabel = uniqueBy(b.groups, (g) => normLabel(g.label));
  for (const [k, bg] of beforeByLabel) {
    const ag = afterByLabel.get(k);
    if (!ag) continue;
    gm.forward.set(bg.id, ag.id);
    gm.how.set(bg.id, "label");
    used.add(ag.id);
  }
  // Renames: unique best member overlap in both directions.
  const membersB = groupMembers(b);
  const membersA = groupMembers(a);
  const freeB = b.groups.filter((g) => !gm.forward.has(g.id));
  const freeA = a.groups.filter((g) => !used.has(g.id));
  const scores = new Map<string, Map<string, number>>();
  const reverse = new Map<string, Map<string, number>>();
  for (const bg of freeB) {
    const sb = new Set<string>();
    for (const id of membersB.get(bg.id) ?? []) {
      const t = nodes.forward.get(id);
      if (t !== undefined) sb.add(t);
    }
    if (sb.size === 0) continue;
    for (const ag of freeA) {
      const j = jaccard(sb, new Set(membersA.get(ag.id) ?? []));
      if (j < RENAME_JACCARD) continue;
      setScore(scores, bg.id, ag.id, j);
      setScore(reverse, ag.id, bg.id, j);
    }
  }
  const best = (row: Map<string, number> | undefined): string | undefined => {
    if (!row) return undefined;
    let top = -1;
    let id: string | undefined;
    let tie = false;
    for (const [k, s] of row) {
      if (s > top) {
        top = s;
        id = k;
        tie = false;
      } else if (s === top) tie = true;
    }
    return tie ? undefined : id;
  };
  for (const [bid, row] of scores) {
    const aid = best(row);
    if (aid !== undefined && best(reverse.get(aid)) === bid) {
      gm.forward.set(bid, aid);
      gm.how.set(bid, "structure");
    }
  }
  return gm;
}

// --- diffing ----------------------------------------------------------------------------------

function attrCategory(key: string): ChangeCategory {
  if (key.startsWith("op:")) return "api";
  if (INFRA_ATTRS.has(key)) return "infrastructure";
  return "configuration";
}

function fieldCategory(field: string): ChangeCategory {
  if (field.startsWith("attrs.")) return attrCategory(field.slice(6));
  if (field === "operations") return "api";
  if (field === "type" || field === "ref") return "infrastructure";
  return "component";
}

function pickCategory(details: FieldChange[], fallback: ChangeCategory): ChangeCategory {
  const present = new Set(details.map((d) => fieldCategory(d.field)));
  for (const c of CATEGORY_PRIORITY) if (present.has(c)) return c;
  return fallback;
}

function diffField(out: FieldChange[], field: string, before?: string, after?: string): void {
  if (before === after) return;
  const fc: FieldChange = { field };
  if (before !== undefined) fc.before = before;
  if (after !== undefined) fc.after = after;
  out.push(fc);
}

function boundaryLabel(s: Side, groupId: string | undefined): string | undefined {
  return groupId === undefined ? undefined : s.groupById.get(groupId)?.label;
}

function diffNodes(
  b: Side,
  a: Side,
  bn: CanonicalNode,
  an: CanonicalNode,
  groups: GroupMatching,
): FieldChange[] {
  const details: FieldChange[] = [];
  diffField(details, "label", bn.label, an.label);
  diffField(details, "subtitle", bn.subtitle, an.subtitle);
  diffField(details, "kind", bn.kind, an.kind);
  const sameBoundary =
    bn.groupId === undefined
      ? an.groupId === undefined
      : groups.forward.get(bn.groupId) === an.groupId;
  if (!sameBoundary)
    diffField(
      details,
      "boundary",
      boundaryLabel(b, bn.groupId) ?? "(none)",
      boundaryLabel(a, an.groupId) ?? "(none)",
    );
  const pb = bn.provenance;
  const pa = an.provenance;
  if (pb && pa && pb.format === pa.format) diffField(details, "ref", pb.ref, pa.ref);
  diffField(details, "type", pb?.type, pa?.type);

  const ab = pb?.attrs ?? {};
  const aa = pa?.attrs ?? {};
  const keys = sortedUnique([...Object.keys(ab), ...Object.keys(aa)]);
  const ops = { added: [] as string[], removed: [] as string[], modified: [] as string[] };
  const attrDetails: FieldChange[] = [];
  for (const k of keys) {
    const vb = Object.hasOwn(ab, k) ? ab[k] : undefined;
    const va = Object.hasOwn(aa, k) ? aa[k] : undefined;
    if (vb === va) continue;
    if (k.startsWith("op:")) {
      const op = k.slice(3);
      if (vb === undefined) ops.added.push(op);
      else if (va === undefined) ops.removed.push(op);
      else ops.modified.push(op);
    }
    diffField(attrDetails, `attrs.${k}`, vb, va);
  }
  if (ops.added.length + ops.removed.length + ops.modified.length > 0) {
    const parts: string[] = [];
    if (ops.added.length > 0) parts.push(`added ${ops.added.join(", ")}`);
    if (ops.removed.length > 0) parts.push(`removed ${ops.removed.join(", ")}`);
    if (ops.modified.length > 0) parts.push(`modified ${ops.modified.join(", ")}`);
    details.push({ field: "operations", after: parts.join("; ") });
  }
  details.push(...attrDetails);
  return details;
}

function edgeLabel(from: string, to: string, label: string | undefined): string {
  return label ? `${from} -> ${to}: ${label}` : `${from} -> ${to}`;
}

function diffEdges(be: CanonicalEdge, ae: CanonicalEdge): FieldChange[] {
  const details: FieldChange[] = [];
  diffField(details, "interaction", be.interaction, ae.interaction);
  diffField(details, "label", be.label, ae.label);
  diffField(details, "direction", be.direction, ae.direction);
  diffField(details, "evidence", be.provenance?.evidence, ae.provenance?.evidence);
  diffField(
    details,
    "inferred",
    be.provenance ? String(be.provenance.inferred === true) : undefined,
    ae.provenance ? String(ae.provenance.inferred === true) : undefined,
  );
  return details;
}

/** Pairs edges whose matched endpoints coincide; returns before edge id -> after edge id. */
function matchEdges(b: Side, a: Side, nodes: NodeMatching): Map<string, string> {
  const pairKey = (from: string, to: string): string => `${from}\u0000${to}`;
  const buckets = new Map<string, { before: CanonicalEdge[]; after: CanonicalEdge[] }>();
  const bucket = (k: string): { before: CanonicalEdge[]; after: CanonicalEdge[] } => {
    let v = buckets.get(k);
    if (!v) {
      v = { before: [], after: [] };
      buckets.set(k, v);
    }
    return v;
  };
  for (const e of b.edges) {
    const f = nodes.forward.get(e.from);
    const t = nodes.forward.get(e.to);
    if (f !== undefined && t !== undefined) bucket(pairKey(f, t)).before.push(e);
  }
  for (const e of a.edges) {
    if (nodes.backward.has(e.from) && nodes.backward.has(e.to))
      bucket(pairKey(e.from, e.to)).after.push(e);
  }
  const out = new Map<string, string>();
  const byId = (x: CanonicalEdge, y: CanonicalEdge): number => cmp(x.id, y.id);
  const keys: ((e: CanonicalEdge) => string | undefined)[] = [
    (e) => provKey(e.provenance),
    (e) => e.id,
    (e) => `${e.interaction ?? ""}\u0000${normLabel(e.label ?? "")}`,
    () => "",
  ];
  for (const { before, after } of buckets.values()) {
    if (before.length === 0 || after.length === 0) continue;
    let restB = [...before].sort(byId);
    let restA = [...after].sort(byId);
    for (const key of keys) {
      const used = new Set<string>();
      for (const be of restB) {
        const k = key(be);
        if (k === undefined) continue;
        const ae = restA.find((x) => !used.has(x.id) && key(x) === k);
        if (!ae) continue;
        used.add(ae.id);
        out.set(be.id, ae.id);
      }
      restB = restB.filter((e) => !out.has(e.id));
      restA = restA.filter((e) => !used.has(e.id));
    }
  }
  return out;
}

// --- public API -------------------------------------------------------------------------------

/** Compare two versions of an architecture; never mutates either document. */
export function compareArchitectures(
  before: CanonicalDocument,
  after: CanonicalDocument,
): Comparison {
  const b = side(before);
  const a = side(after);
  const nodes = matchNodes(b, a);
  const groups = matchGroups(b, a, nodes);
  const changes: Change[] = [];
  let unchanged = 0;

  // components
  for (const bn of b.nodes) {
    const aid = nodes.forward.get(bn.id);
    const an = aid === undefined ? undefined : a.nodeById.get(aid);
    const bIdent = b.identity.get(bn.id) ?? bn.id;
    if (!an) {
      const change: Change = {
        id: `component:removed:${bIdent}`,
        kind: "removed",
        target: "component",
        category: "component",
        beforeId: bn.id,
        label: bn.label,
        details: [],
      };
      const focus = emptyFocus();
      focus.before.nodeIds.push(bn.id);
      const cand = nodes.ambiguousBefore.get(bn.id);
      if (cand) {
        change.ambiguous = true;
        change.candidates = sortedUnique(cand);
        focus.after.nodeIds.push(...change.candidates);
      }
      change.focus = focus;
      changes.push(change);
      continue;
    }
    const how = nodes.how.get(bn.id) ?? "id";
    const details = diffNodes(b, a, bn, an, groups);
    const refChanged = details.some((d) => d.field === "ref");
    const labelChanged = details.some((d) => d.field === "label");
    const renamed = refChanged || (how === "structure" && labelChanged);
    if (details.length === 0) {
      unchanged++;
      continue;
    }
    const aIdent = a.identity.get(an.id) ?? an.id;
    const kind: ChangeKind = renamed ? "renamed" : "modified";
    changes.push({
      id: `component:${kind}:${pairIdentity(bIdent, aIdent)}`,
      kind,
      target: "component",
      category: renamed ? "component" : pickCategory(details, "component"),
      beforeId: bn.id,
      afterId: an.id,
      label: an.label,
      details,
      match: how,
      focus: {
        before: { nodeIds: [bn.id], edgeIds: [] },
        after: { nodeIds: [an.id], edgeIds: [] },
      },
    });
  }
  for (const an of a.nodes) {
    if (nodes.backward.has(an.id)) continue;
    const change: Change = {
      id: `component:added:${a.identity.get(an.id) ?? an.id}`,
      kind: "added",
      target: "component",
      category: "component",
      afterId: an.id,
      label: an.label,
      details: [],
    };
    const focus = emptyFocus();
    focus.after.nodeIds.push(an.id);
    const cand = nodes.ambiguousAfter.get(an.id);
    if (cand) {
      change.ambiguous = true;
      change.candidates = sortedUnique(cand);
      focus.before.nodeIds.push(...change.candidates);
    }
    change.focus = focus;
    changes.push(change);
  }

  // relationships
  const edges = matchEdges(b, a, nodes);
  const matchedAfterEdges = new Set(edges.values());
  const edgeIdentB = identities(b.edges);
  const edgeIdentA = identities(a.edges);
  const afterEdgeById = new Map(a.edges.map((e) => [e.id, e] as const));
  const nodeLabel = (s: Side, id: string): string => s.nodeById.get(id)?.label ?? id;
  for (const be of b.edges) {
    const aid = edges.get(be.id);
    const ae = aid === undefined ? undefined : afterEdgeById.get(aid);
    const bIdent = edgeIdentB.get(be.id) ?? be.id;
    const label = edgeLabel(nodeLabel(b, be.from), nodeLabel(b, be.to), be.label);
    if (!ae) {
      const endpointsKept = nodes.forward.has(be.from) && nodes.forward.has(be.to);
      changes.push({
        id: `relationship:removed:${bIdent}`,
        kind: "removed",
        target: "relationship",
        category: endpointsKept ? "dependency" : "relationship",
        beforeId: be.id,
        label,
        details: [],
        focus: {
          before: { nodeIds: sortedUnique([be.from, be.to]), edgeIds: [be.id] },
          after: {
            nodeIds: sortedUnique(
              [nodes.forward.get(be.from), nodes.forward.get(be.to)].filter(
                (x): x is string => x !== undefined,
              ),
            ),
            edgeIds: [],
          },
        },
      });
      continue;
    }
    const details = diffEdges(be, ae);
    if (details.length === 0) {
      unchanged++;
      continue;
    }
    changes.push({
      id: `relationship:modified:${pairIdentity(bIdent, edgeIdentA.get(ae.id) ?? ae.id)}`,
      kind: "modified",
      target: "relationship",
      category: "dependency",
      beforeId: be.id,
      afterId: ae.id,
      label: edgeLabel(nodeLabel(a, ae.from), nodeLabel(a, ae.to), ae.label),
      details,
      focus: {
        before: { nodeIds: sortedUnique([be.from, be.to]), edgeIds: [be.id] },
        after: { nodeIds: sortedUnique([ae.from, ae.to]), edgeIds: [ae.id] },
      },
    });
  }
  for (const ae of a.edges) {
    if (matchedAfterEdges.has(ae.id)) continue;
    const bf = nodes.backward.get(ae.from);
    const bt = nodes.backward.get(ae.to);
    changes.push({
      id: `relationship:added:${edgeIdentA.get(ae.id) ?? ae.id}`,
      kind: "added",
      target: "relationship",
      category: bf !== undefined && bt !== undefined ? "dependency" : "relationship",
      afterId: ae.id,
      label: edgeLabel(nodeLabel(a, ae.from), nodeLabel(a, ae.to), ae.label),
      details: [],
      focus: {
        before: {
          nodeIds: sortedUnique([bf, bt].filter((x): x is string => x !== undefined)),
          edgeIds: [],
        },
        after: { nodeIds: sortedUnique([ae.from, ae.to]), edgeIds: [ae.id] },
      },
    });
  }

  // boundaries
  const membersB = groupMembers(b);
  const membersA = groupMembers(a);
  const matchedAfterGroups = new Set(groups.forward.values());
  for (const bg of b.groups) {
    const aid = groups.forward.get(bg.id);
    const ag = aid === undefined ? undefined : a.groupById.get(aid);
    const focusB = { nodeIds: sortedUnique(membersB.get(bg.id) ?? []), edgeIds: [] };
    if (!ag) {
      changes.push({
        id: `boundary:removed:${bg.id}`,
        kind: "removed",
        target: "boundary",
        category: "infrastructure",
        beforeId: bg.id,
        label: bg.label,
        details: [],
        focus: { before: focusB, after: { nodeIds: [], edgeIds: [] } },
      });
      continue;
    }
    const details: FieldChange[] = [];
    diffField(details, "label", bg.label, ag.label);
    const sameParent =
      bg.parentId === undefined
        ? ag.parentId === undefined
        : groups.forward.get(bg.parentId) === ag.parentId;
    if (!sameParent)
      diffField(
        details,
        "parent",
        boundaryLabel(b, bg.parentId) ?? "(none)",
        boundaryLabel(a, ag.parentId) ?? "(none)",
      );
    if (details.length === 0) {
      unchanged++;
      continue;
    }
    const how = groups.how.get(bg.id) ?? "label";
    const kind: ChangeKind =
      how === "structure" && details.some((d) => d.field === "label") ? "renamed" : "modified";
    changes.push({
      id: `boundary:${kind}:${pairIdentity(bg.id, ag.id)}`,
      kind,
      target: "boundary",
      category: "infrastructure",
      beforeId: bg.id,
      afterId: ag.id,
      label: ag.label,
      details,
      match: how,
      focus: {
        before: focusB,
        after: { nodeIds: sortedUnique(membersA.get(ag.id) ?? []), edgeIds: [] },
      },
    });
  }
  for (const ag of a.groups) {
    if (matchedAfterGroups.has(ag.id)) continue;
    changes.push({
      id: `boundary:added:${ag.id}`,
      kind: "added",
      target: "boundary",
      category: "infrastructure",
      afterId: ag.id,
      label: ag.label,
      details: [],
      focus: {
        before: { nodeIds: [], edgeIds: [] },
        after: { nodeIds: sortedUnique(membersA.get(ag.id) ?? []), edgeIds: [] },
      },
    });
  }

  changes.sort(
    (x, y) =>
      TARGET_ORDER[x.target] - TARGET_ORDER[y.target] ||
      KIND_ORDER[x.kind] - KIND_ORDER[y.kind] ||
      cmp(x.label, y.label) ||
      cmp(x.id, y.id),
  );

  const summary: Comparison["summary"] = {
    added: 0,
    removed: 0,
    modified: 0,
    renamed: 0,
    unchanged,
    ambiguous: 0,
  };
  for (const c of changes) {
    summary[c.kind]++;
    if (c.ambiguous === true) summary.ambiguous++;
  }
  const nodeMatches: Record<string, string> = {};
  for (const id of [...nodes.forward.keys()].sort(cmp)) {
    const target = nodes.forward.get(id);
    if (target !== undefined) nodeMatches[id] = target;
  }
  return { changes, summary, nodeMatches };
}

/** Elements to highlight for a change: ids in the before and after documents. */
export function changeFocus(change: Change): ChangeFocus {
  if (change.focus) {
    return {
      before: {
        nodeIds: [...change.focus.before.nodeIds],
        edgeIds: [...change.focus.before.edgeIds],
      },
      after: { nodeIds: [...change.focus.after.nodeIds], edgeIds: [...change.focus.after.edgeIds] },
    };
  }
  const focus = emptyFocus();
  const key = change.target === "relationship" ? "edgeIds" : "nodeIds";
  if (change.target !== "boundary") {
    if (change.beforeId !== undefined) focus.before[key].push(change.beforeId);
    if (change.afterId !== undefined) focus.after[key].push(change.afterId);
  }
  return focus;
}
