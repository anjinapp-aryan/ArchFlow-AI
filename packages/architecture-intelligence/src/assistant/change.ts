import { layoutAws } from "@archflow/aws-architecture";
import {
  CANONICAL_SCHEMA_MINOR,
  validateCanonical,
  type CanonicalDocument,
  type CanonicalEdge,
  type CanonicalEvent,
  type CanonicalGroup,
  type CanonicalNode,
  type Story,
} from "@archflow/canonical-model";
import { compareArchitectures } from "../compare.ts";
import type { Comparison } from "../types.ts";
import { validateArchitecture } from "../validate.ts";
import {
  ChangeOperationSchema,
  type BoundChangeProposal,
  type ChangeOperation,
  type ChangeProposal,
} from "./contracts.ts";
import { checkAwsDocument, formatAwsIssue, isAwsDocument, isKnownAwsService } from "./aws.ts";
import { documentFingerprint } from "./fingerprint.ts";

/**
 * Change engine: the only way the assistant edits a diagram. A proposal is a list of closed,
 * id-based operations (see `ChangeOperationSchema`); nothing the model says is applied directly.
 * Everything here is pure: the input document is never mutated, and the caller writes the
 * returned document through the editor so undo keeps working.
 *
 * AWS diagrams (canonical minor 6): operations may carry a service id, a configuration, a
 * container kind and a step number. Unknown service ids are dropped like unknown ids. When the
 * edited diagram uses AWS typing, new or moved components and new containers are placed by
 * `layoutAws`, and the change is refused when it introduces an AWS error or a placement the AI
 * must not make (`checkAwsDocument` in strict mode; problems the diagram already had are not
 * counted).
 */

export type ChangeFailure = {
  ok: false;
  code: "change.stale" | "change.invalid" | "change.empty";
  message: string;
};
export interface ChangeOpSummary {
  opId: string;
  op: string;
  summary: string;
  applied: boolean;
}
export type ChangeResult =
  | {
      ok: true;
      after: CanonicalDocument;
      comparison: Comparison;
      ops: ChangeOpSummary[];
      warnings: string[];
    }
  | ChangeFailure;

/** Attach the fingerprint of the document the proposal was made against. */
export function bindProposal(p: ChangeProposal, doc: CanonicalDocument): BoundChangeProposal {
  return { ...p, baseFingerprint: documentFingerprint(doc) };
}

// --- sanitising -------------------------------------------------------------------------------

interface SimState {
  nodes: Set<string>;
  edges: Map<string, { from: string; to: string }>;
  groups: Set<string>;
  everNodes: Set<string>;
  everEdges: Set<string>;
  everGroups: Set<string>;
}

function simStart(doc: CanonicalDocument): SimState {
  const d = doc.diagram;
  return {
    nodes: new Set(d.nodes.map((n) => n.id)),
    edges: new Map(d.edges.map((e) => [e.id, { from: e.from, to: e.to }])),
    groups: new Set(d.groups.map((g) => g.id)),
    everNodes: new Set(d.nodes.map((n) => n.id)),
    everEdges: new Set(d.edges.map((e) => e.id)),
    everGroups: new Set(d.groups.map((g) => g.id)),
  };
}

/** Checks one operation against the simulated state; returns a reason when it must be dropped. */
function simulate(op: ChangeOperation, st: SimState): string | undefined {
  switch (op.op) {
    case "add_node":
      if (st.everNodes.has(op.node.id)) return `component id "${op.node.id}" is already used`;
      if (op.node.groupId !== undefined && !st.groups.has(op.node.groupId))
        return `unknown boundary "${op.node.groupId}"`;
      if (op.node.service !== undefined && !isKnownAwsService(op.node.service))
        return `unknown AWS service "${op.node.service}"`;
      st.nodes.add(op.node.id);
      st.everNodes.add(op.node.id);
      return undefined;
    case "update_node":
      if (!st.nodes.has(op.id)) return `unknown component "${op.id}"`;
      if (Object.values(op.set).every((v) => v === undefined)) return "nothing to change";
      if (op.set.groupId !== undefined && !st.groups.has(op.set.groupId))
        return `unknown boundary "${op.set.groupId}"`;
      if (op.set.service !== undefined && !isKnownAwsService(op.set.service))
        return `unknown AWS service "${op.set.service}"`;
      return undefined;
    case "remove_node":
      if (!st.nodes.has(op.id)) return `unknown component "${op.id}"`;
      st.nodes.delete(op.id);
      for (const [id, e] of [...st.edges])
        if (e.from === op.id || e.to === op.id) st.edges.delete(id);
      return undefined;
    case "add_edge":
      if (st.everEdges.has(op.edge.id)) return `relationship id "${op.edge.id}" is already used`;
      if (!st.nodes.has(op.edge.from)) return `unknown component "${op.edge.from}"`;
      if (!st.nodes.has(op.edge.to)) return `unknown component "${op.edge.to}"`;
      if (op.edge.from === op.edge.to) return "a relationship cannot connect a component to itself";
      st.edges.set(op.edge.id, { from: op.edge.from, to: op.edge.to });
      st.everEdges.add(op.edge.id);
      return undefined;
    case "update_edge": {
      const cur = st.edges.get(op.id);
      if (!cur) return `unknown relationship "${op.id}"`;
      if (Object.values(op.set).every((v) => v === undefined)) return "nothing to change";
      const from = op.set.from ?? cur.from;
      const to = op.set.to ?? cur.to;
      if (!st.nodes.has(from)) return `unknown component "${from}"`;
      if (!st.nodes.has(to)) return `unknown component "${to}"`;
      if (from === to) return "a relationship cannot connect a component to itself";
      st.edges.set(op.id, { from, to });
      return undefined;
    }
    case "remove_edge":
      if (!st.edges.has(op.id)) return `unknown relationship "${op.id}"`;
      st.edges.delete(op.id);
      return undefined;
    case "add_group":
      if (st.everGroups.has(op.group.id)) return `boundary id "${op.group.id}" is already used`;
      if (op.group.parentId !== undefined && !st.groups.has(op.group.parentId))
        return `unknown boundary "${op.group.parentId}"`;
      st.groups.add(op.group.id);
      st.everGroups.add(op.group.id);
      return undefined;
  }
}

/**
 * Drops operations that cannot be applied to this document: malformed shape, duplicate operation
 * ids, unknown ids, id collisions, self-loops and anything that would dangle. Operations are
 * checked in order against the state the earlier surviving operations produce. Pure.
 */
export function sanitizeChangeProposal(
  p: ChangeProposal,
  doc: CanonicalDocument,
): { proposal: ChangeProposal; issues: string[] } {
  const issues: string[] = [];
  const st = simStart(doc);
  const seen = new Set<string>();
  const kept: ChangeOperation[] = [];
  const rawOps: unknown[] = Array.isArray(p.operations) ? p.operations : [];
  rawOps.forEach((raw, i) => {
    const parsed = ChangeOperationSchema.safeParse(raw);
    if (!parsed.success) {
      issues.push(`Operation ${i + 1} dropped: malformed.`);
      return;
    }
    const op = parsed.data;
    if (seen.has(op.opId)) {
      issues.push(`Operation "${op.opId}" dropped: duplicate operation id.`);
      return;
    }
    const reason = simulate(op, st);
    if (reason) {
      issues.push(`Operation "${op.opId}" dropped: ${reason}.`);
      return;
    }
    seen.add(op.opId);
    kept.push(op);
  });
  return { proposal: { ...p, operations: kept }, issues };
}

// --- dependencies for partial approval --------------------------------------------------------

/** For each op, the add-ops (in this proposal) that introduce ids it relies on. */
function dependencies(ops: readonly ChangeOperation[]): Map<string, Set<string>> {
  const nodeAdd = new Map<string, string>();
  const edgeAdd = new Map<string, string>();
  const groupAdd = new Map<string, string>();
  for (const op of ops) {
    if (op.op === "add_node") nodeAdd.set(op.node.id, op.opId);
    else if (op.op === "add_edge") edgeAdd.set(op.edge.id, op.opId);
    else if (op.op === "add_group") groupAdd.set(op.group.id, op.opId);
  }
  const out = new Map<string, Set<string>>();
  for (const op of ops) {
    const need = new Set<string>();
    const n = (id: string | undefined) => {
      const o = id === undefined ? undefined : nodeAdd.get(id);
      if (o) need.add(o);
    };
    const g = (id: string | undefined) => {
      const o = id === undefined ? undefined : groupAdd.get(id);
      if (o) need.add(o);
    };
    const e = (id: string | undefined) => {
      const o = id === undefined ? undefined : edgeAdd.get(id);
      if (o) need.add(o);
    };
    switch (op.op) {
      case "add_node":
        g(op.node.groupId);
        break;
      case "update_node":
        n(op.id);
        g(op.set.groupId);
        break;
      case "remove_node":
        n(op.id);
        break;
      case "add_edge":
        n(op.edge.from);
        n(op.edge.to);
        break;
      case "update_edge":
        e(op.id);
        n(op.set.from);
        n(op.set.to);
        break;
      case "remove_edge":
        e(op.id);
        break;
      case "add_group":
        g(op.group.parentId);
        break;
    }
    need.delete(op.opId);
    out.set(op.opId, need);
  }
  return out;
}

// --- layout of new components -----------------------------------------------------------------

const NODE_H = 60;
const GAP = 60;
const MARGIN = 20;

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function nodeWidth(label: string): number {
  return Math.round(Math.min(240, Math.max(120, label.length * 8 + 40)) / 10) * 10;
}

const overlaps = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.w + MARGIN &&
  b.x < a.x + a.w + MARGIN &&
  a.y < b.y + b.h + MARGIN &&
  b.y < a.y + a.h + MARGIN;

const clamp = (n: number): number => Math.max(-90_000, Math.min(90_000, Math.round(n)));

/**
 * Collision-free spot near `anchor` (a neighbouring component) or, without neighbours, below the
 * existing diagram. Deterministic: candidates are tried in a fixed order, ring by ring.
 */
function place(w: number, h: number, anchor: Rect | undefined, occupied: readonly Rect[]): Rect {
  const free = (r: Rect) => !occupied.some((o) => overlaps(r, o));
  if (occupied.length === 0 && !anchor) return { x: 40, y: 40, w, h };
  if (anchor) {
    for (let ring = 1; ring <= 6; ring++) {
      const dx = ring * (w + GAP);
      const dy = ring * (h + GAP);
      const candidates: [number, number][] = [
        [anchor.x + anchor.w + GAP + (ring - 1) * (w + GAP), anchor.y],
        [anchor.x, anchor.y + anchor.h + GAP + (ring - 1) * (h + GAP)],
        [anchor.x, anchor.y - dy],
        [anchor.x - dx, anchor.y],
        [anchor.x + anchor.w + GAP + (ring - 1) * (w + GAP), anchor.y + dy],
        [anchor.x + anchor.w + GAP + (ring - 1) * (w + GAP), anchor.y - dy],
        [anchor.x - dx, anchor.y + dy],
        [anchor.x - dx, anchor.y - dy],
      ];
      for (const [x, y] of candidates) {
        const r = { x: clamp(x), y: clamp(y), w, h };
        if (free(r)) return r;
      }
    }
  }
  const minX = Math.min(...occupied.map((o) => o.x));
  const maxY = Math.max(...occupied.map((o) => o.y + o.h));
  return { x: clamp(minX), y: clamp(maxY + GAP), w, h };
}

// --- application ------------------------------------------------------------------------------

function mapInteraction(i: string | undefined): Pick<CanonicalEdge, "stroke" | "interaction"> {
  switch (i) {
    case "async_message":
    case "event":
      return { stroke: "dashed", interaction: "async_message" };
    case "replication":
      return { stroke: "dotted", interaction: "async_message" };
    case "data_flow":
      return { stroke: "solid", interaction: "async_message" };
    case "sync_request":
    default:
      return { stroke: "solid", interaction: "sync_request" };
  }
}

function describe(op: ChangeOperation): string {
  switch (op.op) {
    case "add_node":
      return `Add component "${op.node.label}" (${op.node.service ?? op.node.kind})`;
    case "update_node":
      return `Update component "${op.id}"`;
    case "remove_node":
      return `Remove component "${op.id}" and its relationships`;
    case "add_edge":
      return `Add relationship ${op.edge.from} -> ${op.edge.to}${op.edge.label ? ` "${op.edge.label}"` : ""}`;
    case "update_edge":
      return `Update relationship "${op.id}"`;
    case "remove_edge":
      return `Remove relationship "${op.id}"`;
    case "add_group":
      return `Add boundary "${op.group.label}"${op.group.kind ? ` (${op.group.kind})` : ""}`;
  }
}

const clip = (s: string, n: number): string => (s.length <= n ? s : s.slice(0, n));

interface Applied {
  nodes: CanonicalNode[];
  edges: CanonicalEdge[];
  groups: CanonicalGroup[];
  removedNodes: Set<string>;
  removedEdges: Set<string>;
  rewiredEdges: Set<string>;
  /** Components added, or moved to another boundary, and boundaries added. */
  structural: boolean;
}

function applyOps(doc: CanonicalDocument, ops: readonly ChangeOperation[]): Applied {
  const nodes = new Map<string, CanonicalNode>(doc.diagram.nodes.map((n) => [n.id, n]));
  const edges = new Map<string, CanonicalEdge>(doc.diagram.edges.map((e) => [e.id, e]));
  const groups = new Map<string, CanonicalGroup>(doc.diagram.groups.map((g) => [g.id, g]));
  const removedNodes = new Set<string>();
  const removedEdges = new Set<string>();
  const rewiredEdges = new Set<string>();
  const pending = new Set<string>();
  const placedSet = new Set<string>();
  let structural = false;

  for (const op of ops) {
    switch (op.op) {
      case "add_node": {
        const n: CanonicalNode = {
          id: op.node.id,
          label: op.node.label,
          kind: op.node.kind,
          x: 0,
          y: 0,
          w: nodeWidth(op.node.label),
          h: NODE_H,
          provenance: {
            format: "text",
            ref: `assistant:${op.node.id}`,
            type: op.node.kind,
            inferred: true,
            ...(op.reason ? { evidence: clip(op.reason, 200) } : {}),
          },
        };
        if (op.node.subtitle !== undefined) n.subtitle = op.node.subtitle;
        if (op.node.groupId !== undefined) n.groupId = op.node.groupId;
        if (op.node.service !== undefined) n.service = op.node.service;
        if (op.node.config !== undefined) n.config = { ...op.node.config };
        nodes.set(n.id, n);
        structural = true;
        pending.add(n.id);
        break;
      }
      case "update_node": {
        const cur = nodes.get(op.id)!;
        const next: CanonicalNode = { ...cur };
        if (op.set.label !== undefined) next.label = op.set.label;
        if (op.set.subtitle !== undefined) next.subtitle = op.set.subtitle;
        if (op.set.kind !== undefined) next.kind = op.set.kind;
        if (op.set.groupId !== undefined && op.set.groupId !== cur.groupId) {
          next.groupId = op.set.groupId;
          structural = true;
        }
        if (op.set.service !== undefined) next.service = op.set.service;
        if (op.set.config !== undefined) next.config = { ...op.set.config };
        nodes.set(op.id, next);
        break;
      }
      case "remove_node": {
        nodes.delete(op.id);
        pending.delete(op.id);
        removedNodes.add(op.id);
        for (const [id, e] of [...edges])
          if (e.from === op.id || e.to === op.id) {
            edges.delete(id);
            removedEdges.add(id);
          }
        break;
      }
      case "add_edge": {
        const e: CanonicalEdge = {
          id: op.edge.id,
          from: op.edge.from,
          to: op.edge.to,
          direction: "forward",
          arrowHead: "triangle",
          routing: "curved",
          ...mapInteraction(op.edge.interaction),
          provenance: {
            format: "text",
            ref: `assistant:${op.edge.id}`,
            inferred: true,
            ...(op.reason ? { evidence: clip(op.reason, 200) } : {}),
          },
        };
        if (op.edge.label !== undefined) e.label = op.edge.label;
        if (op.edge.step !== undefined) e.step = op.edge.step;
        edges.set(e.id, e);
        break;
      }
      case "update_edge": {
        const cur = edges.get(op.id)!;
        const next: CanonicalEdge = { ...cur };
        if (op.set.label !== undefined) next.label = op.set.label;
        if (op.set.step !== undefined) next.step = op.set.step;
        if (op.set.interaction !== undefined)
          Object.assign(next, mapInteraction(op.set.interaction));
        if (op.set.from !== undefined && op.set.from !== cur.from) {
          next.from = op.set.from;
          delete next.fromAnchor;
          delete next.waypoints;
          rewiredEdges.add(op.id);
        }
        if (op.set.to !== undefined && op.set.to !== cur.to) {
          next.to = op.set.to;
          delete next.toAnchor;
          delete next.waypoints;
          rewiredEdges.add(op.id);
        }
        edges.set(op.id, next);
        break;
      }
      case "remove_edge":
        edges.delete(op.id);
        removedEdges.add(op.id);
        break;
      case "add_group":
        groups.set(op.group.id, {
          id: op.group.id,
          label: op.group.label,
          ...(op.group.parentId !== undefined ? { parentId: op.group.parentId } : {}),
          ...(op.group.kind !== undefined ? { kind: op.group.kind } : {}),
        });
        structural = true;
        break;
    }
  }

  // Geometry for new components, after the final set of relationships is known.
  const occupied: Rect[] = [...nodes.values()].filter((n) => !pending.has(n.id));
  for (const id of [...pending].filter((p) => nodes.has(p))) {
    const n = nodes.get(id)!;
    const neighbour = ((): Rect | undefined => {
      for (const e of edges.values()) {
        const other = e.from === id ? e.to : e.to === id ? e.from : undefined;
        const o = other === undefined ? undefined : nodes.get(other);
        if (o && !pending.has(o.id)) return o;
        if (o && pending.has(o.id) && placedSet.has(o.id)) return o;
      }
      if (n.groupId !== undefined) {
        const member = [...nodes.values()].find(
          (m) => m.groupId === n.groupId && m.id !== id && !pending.has(m.id),
        );
        if (member) return member;
      }
      return undefined;
    })();
    const r = place(n.w, n.h, neighbour, occupied);
    nodes.set(id, { ...n, x: r.x, y: r.y });
    occupied.push(r);
    placedSet.add(id);
  }

  return {
    nodes: [...nodes.values()],
    edges: [...edges.values()],
    groups: [...groups.values()],
    removedNodes,
    removedEdges,
    rewiredEdges,
    structural,
  };
}

// --- scenario and story clean-up --------------------------------------------------------------

/** Ids of events other events point at; dropping the target orphans these references. */
function dropWithDependents(
  events: readonly CanonicalEvent[],
  drop: Set<string>,
): CanonicalEvent[] {
  let changed = true;
  while (changed) {
    changed = false;
    for (const ev of events) {
      if (drop.has(ev.id)) continue;
      const refs: (string | undefined)[] =
        ev.type === "packet"
          ? [ev.respondsTo, ev.retryOf, ev.fallbackOf]
          : ev.type === "timeout"
            ? [ev.waitingFor]
            : ev.type === "node_state"
              ? [ev.recovers]
              : [];
      if (refs.some((r) => r !== undefined && drop.has(r))) {
        drop.add(ev.id);
        changed = true;
      }
    }
  }
  return events.filter((e) => !drop.has(e.id));
}

function cleanScenario(
  doc: CanonicalDocument,
  a: Applied,
  warnings: string[],
): CanonicalDocument["scenario"] {
  const sc = doc.scenario;
  if (!sc) return undefined;
  const gone = new Set<string>();
  for (const ev of sc.events) {
    const bad =
      ev.type === "packet"
        ? a.removedNodes.has(ev.from) ||
          a.removedNodes.has(ev.to) ||
          (ev.edgeId !== undefined &&
            (a.removedEdges.has(ev.edgeId) || a.rewiredEdges.has(ev.edgeId)))
        : ev.type === "node_state" || ev.type === "timeout"
          ? a.removedNodes.has(ev.nodeId)
          : false;
    if (bad) gone.add(ev.id);
  }
  if (gone.size === 0) return sc;
  const events = dropWithDependents(sc.events, gone);
  warnings.push(
    `${sc.events.length - events.length} animation event(s) that used removed or rewired elements were dropped.`,
  );
  return { ...sc, events };
}

function cleanStory(story: Story | undefined, a: Applied): Story | undefined {
  if (!story) return undefined;
  const keepN = (ids: string[] | undefined) =>
    ids === undefined ? undefined : ids.filter((i) => !a.removedNodes.has(i));
  const keepE = (ids: string[] | undefined) =>
    ids === undefined ? undefined : ids.filter((i) => !a.removedEdges.has(i));
  const put = <T extends object>(o: T, key: string, v: unknown): T =>
    v === undefined ? o : { ...o, [key]: v };
  return {
    ...story,
    chapters: story.chapters.map((c) => {
      const { nodes, edges, captions, camera, highlights, ...rest } = c;
      let out: typeof c = { ...rest };
      out = put(out, "nodes", keepN(nodes));
      out = put(out, "edges", keepE(edges));
      out = put(
        out,
        "captions",
        captions?.filter((cap) => cap.nodeId === undefined || !a.removedNodes.has(cap.nodeId)),
      );
      out = put(
        out,
        "camera",
        camera?.map((k) => {
          const { nodes: kn, edges: ke, ...kr } = k;
          let o: typeof k = { ...kr };
          o = put(o, "nodes", keepN(kn));
          o = put(o, "edges", keepE(ke));
          return o;
        }),
      );
      out = put(
        out,
        "highlights",
        highlights
          ?.map((h) => {
            const { nodes: hn, edges: he, ...hr } = h;
            let o: typeof h = { ...hr };
            o = put(o, "nodes", keepN(hn));
            o = put(o, "edges", keepE(he));
            return o;
          })
          .filter((h) => (h.nodes?.length ?? 0) + (h.edges?.length ?? 0) > 0),
      );
      return out;
    }),
  };
}

const EVENT_PATH = /^\/scenario\/events\/(\d+)/;

/**
 * Validates the edited document. Animation problems the edit caused (a packet without a
 * connector any more, a response whose request was dropped, ...) are repaired by dropping the
 * offending events (or, as a last resort, the scenario or story); problems in the diagram itself
 * fail the change.
 */
function finalise(
  candidate: CanonicalDocument,
  warnings: string[],
): { ok: true; doc: CanonicalDocument } | { ok: false; message: string } {
  let cur = candidate;
  for (let round = 0; round < 25; round++) {
    const r = validateCanonical(cur);
    if (r.ok) return { ok: true, doc: r.value };
    const bad = r.errors;
    const eventIdx = new Set<number>();
    let scenarioWide = false;
    let storyWide = false;
    let other = false;
    for (const e of bad) {
      const m = EVENT_PATH.exec(e.path);
      if (m) eventIdx.add(Number(m[1]));
      else if (e.path.startsWith("/scenario")) scenarioWide = true;
      else if (e.path.startsWith("/story")) storyWide = true;
      else other = true;
    }
    if (other)
      return {
        ok: false,
        message: `The edited diagram is not valid: ${bad
          .filter((e) => !e.path.startsWith("/scenario") && !e.path.startsWith("/story"))
          .slice(0, 3)
          .map((e) => `${e.code} (${e.message})`)
          .join("; ")}`,
      };
    if (eventIdx.size > 0 && cur.scenario) {
      const sc = cur.scenario;
      const drop = new Set(
        [...eventIdx].map((i) => sc.events[i]?.id).filter((x) => x !== undefined),
      );
      const events = dropWithDependents(sc.events, drop as Set<string>);
      warnings.push(
        `${sc.events.length - events.length} animation event(s) no longer fit and were dropped.`,
      );
      cur = { ...cur, scenario: { ...sc, events } };
      continue;
    }
    if (scenarioWide && cur.scenario) {
      const { scenario: _s, ...rest } = cur;
      void _s;
      warnings.push("The animation scenario no longer fits the edited diagram and was removed.");
      cur = rest as CanonicalDocument;
      continue;
    }
    if (storyWide && cur.story) {
      const { story: _s, ...rest } = cur;
      void _s;
      warnings.push("The story no longer fits the edited diagram and was removed.");
      cur = rest as CanonicalDocument;
      continue;
    }
    return { ok: false, message: `The edited document is not valid: ${bad[0]?.code ?? "unknown"}` };
  }
  return { ok: false, message: "The edited document could not be repaired." };
}

// --- public API -------------------------------------------------------------------------------

/**
 * Pure preview of applying the approved operations. Returns the edited document (to be written
 * through the editor by the caller), a Phase 4 before/after comparison, a per-operation summary
 * and warnings. Fails with `change.stale` when the diagram changed since the proposal was made,
 * `change.empty` when nothing is approved or applicable, `change.invalid` when the approved subset
 * is inconsistent (e.g. a relationship approved without the component it needs) or yields an
 * invalid document.
 */
export function previewChange(
  doc: CanonicalDocument,
  bound: BoundChangeProposal,
  approvedOpIds: string[] | "all",
): ChangeResult {
  if (bound.baseFingerprint !== documentFingerprint(doc))
    return {
      ok: false,
      code: "change.stale",
      message: "The diagram changed after this proposal was made. Ask for the change again.",
    };
  const { proposal, issues } = sanitizeChangeProposal(bound, doc);
  const warnings = [...issues];
  const all = proposal.operations;
  if (all.length === 0)
    return {
      ok: false,
      code: "change.empty",
      message: bound.clarification ?? "The proposal has no applicable operations.",
    };

  let approved: Set<string>;
  if (approvedOpIds === "all") approved = new Set(all.map((o) => o.opId));
  else {
    const known = new Set(all.map((o) => o.opId));
    approved = new Set(approvedOpIds.filter((id) => known.has(id)));
    for (const id of approvedOpIds)
      if (!known.has(id)) warnings.push(`Approved operation "${id}" is not part of this proposal.`);
  }
  if (approved.size === 0)
    return { ok: false, code: "change.empty", message: "No operations were approved." };

  const deps = dependencies(all);
  for (const op of all) {
    if (!approved.has(op.opId)) continue;
    for (const need of deps.get(op.opId) ?? [])
      if (!approved.has(need))
        return {
          ok: false,
          code: "change.invalid",
          message: `Operation "${op.opId}" needs operation "${need}" to be approved too.`,
        };
  }

  const chosen = all.filter((o) => approved.has(o.opId));
  const a = applyOps(doc, chosen);
  const scenario = cleanScenario(doc, a, warnings);
  const story = cleanStory(doc.story, a);
  const candidate: CanonicalDocument = {
    ...doc,
    diagram: { ...doc.diagram, nodes: a.nodes, edges: a.edges, groups: a.groups },
  };
  if (scenario) candidate.scenario = scenario;
  else delete candidate.scenario;
  if (story) candidate.story = story;
  else delete candidate.story;

  const awsAfter = isAwsDocument(candidate);
  let staged = candidate;
  if (awsAfter) {
    // AWS fields need canonical minor 6; typed containers are laid out by the AWS layout
    staged = { ...staged, schemaMinor: Math.max(staged.schemaMinor ?? 0, CANONICAL_SCHEMA_MINOR) };
    if (a.structural) {
      try {
        staged = layoutAws(staged);
        warnings.push("The AWS layout was recomputed for the new or moved components.");
      } catch (e) {
        return {
          ok: false,
          code: "change.invalid",
          message: `The AWS layout failed: ${e instanceof Error ? e.message : String(e)}`.slice(
            0,
            300,
          ),
        };
      }
    }
  }

  const fin = finalise(staged, warnings);
  if (!fin.ok) return { ok: false, code: "change.invalid", message: fin.message };
  const after = fin.doc;

  if (awsAfter) {
    const key = (i: { code: string; message: string }) => `${i.code}|${i.message}`;
    const base = checkAwsDocument(doc, true);
    const before = new Set(base.errors.map(key));
    const checked = checkAwsDocument(after, true);
    const fresh = checked.errors.filter((i) => !before.has(key(i)));
    if (fresh.length > 0)
      return {
        ok: false,
        code: "change.invalid",
        message: `The change would break the AWS architecture: ${fresh
          .slice(0, 3)
          .map(formatAwsIssue)
          .join("; ")}`,
      };
    const beforeWarn = new Set(base.warnings.map(key));
    for (const w of checked.warnings.filter((i) => !beforeWarn.has(key(i))).slice(0, 5))
      warnings.push(formatAwsIssue(w));
  }

  // Phase 4 reference checks: the edit must not introduce a dangling or invalid reference.
  const beforeErrors = new Set(
    validateArchitecture(doc)
      .findings.filter((f) => f.severity === "error")
      .map((f) => f.id),
  );
  const fresh = validateArchitecture(after).findings.filter(
    (f) => f.severity === "error" && !beforeErrors.has(f.id),
  );
  if (fresh.length > 0)
    return {
      ok: false,
      code: "change.invalid",
      message: `The change would introduce a reference problem: ${fresh[0]!.title}.`,
    };

  const ops: ChangeOpSummary[] = all.map((o) => ({
    opId: o.opId,
    op: o.op,
    summary: describe(o),
    applied: approved.has(o.opId),
  }));
  return { ok: true, after, comparison: compareArchitectures(doc, after), ops, warnings };
}

/** Same as `previewChange`; the caller writes `after` through the editor so undo works. */
export function applyChange(
  doc: CanonicalDocument,
  bound: BoundChangeProposal,
  approvedOpIds: string[] | "all",
): ChangeResult {
  return previewChange(doc, bound, approvedOpIds);
}
