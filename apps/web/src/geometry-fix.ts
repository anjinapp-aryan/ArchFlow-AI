import {
  anchorOnSide,
  sidePort,
  validateCanonical,
  type CanonicalDocument,
  type CanonicalEdge,
  type CanonicalNode,
  type Point,
  type Rect,
} from "@archflow/canonical-model";
import {
  DIAGONAL_TOLERANCE_PX,
  MIN_SPACING_PX,
  collectGeometryFindings,
  misalignment,
  type GeometryFinding,
  type GeometryOptions,
} from "./geometry.ts";

/**
 * Automatic repairs for geometry findings. Pure: the input is never changed. A repair is returned
 * only if the result is a valid canonical document, the finding is gone and no new warning or
 * error appears. Only positions change (components, bend points, group frames, note positions).
 */

export type GeometryFixResult =
  { ok: true; doc: CanonicalDocument; moved: string[] } | { ok: false; reason: string };

/** Distance (px) from the origin after moving a diagram into view. */
export const VIEW_MARGIN_PX = 20;

type Axis = "x" | "y";
interface Move {
  node: string;
  axis: Axis;
  by: number;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** One offset for everything, only along the axes that reach above or left of the origin. */
function moveIntoView(doc: CanonicalDocument): { doc: CanonicalDocument; moved: string[] } {
  const next = structuredClone(doc);
  const { nodes, edges, groups } = next.diagram;
  const notes = (next.scenario?.events ?? []).filter((e) => e.type === "note");
  const points: Point[] = [
    ...nodes,
    ...edges.flatMap((e) => e.waypoints ?? []),
    ...groups.flatMap((g) => (g.frame ? [g.frame] : [])),
    ...notes,
  ];
  const offset = (axis: Axis): number => {
    const min = points.reduce((m, p) => (Number.isFinite(p[axis]) ? Math.min(m, p[axis]) : m), 0);
    return min < 0 ? Math.ceil(VIEW_MARGIN_PX - min) : 0;
  };
  const dx = offset("x");
  const dy = offset("y");
  for (const p of points) {
    p.x += dx;
    p.y += dy;
  }
  return { doc: next, moved: dx || dy ? nodes.map((n) => n.id) : [] };
}

/** Whether the connector runs along `along` between this end of `e` and its adjacent bend. */
function leavesAlong(
  e: CanonicalEdge,
  end: "from" | "to",
  node: CanonicalNode,
  bend: Point,
  along: Axis,
): boolean {
  const cross: Axis = along === "x" ? "y" : "x";
  const anchor = end === "from" ? e.fromAnchor : e.toAnchor;
  if (anchor && anchorOnSide(anchor)) {
    const horizontal = anchor.side === "left" || anchor.side === "right";
    const at = { x: node.x + anchor.x * node.w, y: node.y + anchor.y * node.h };
    return (
      horizontal === (along === "x") && Math.abs(bend[cross] - at[cross]) <= DIAGONAL_TOLERANCE_PX
    );
  }
  const port = sidePort(node, bend);
  return !!port && Math.abs(port[cross] - bend[cross]) <= DIAGONAL_TOLERANCE_PX;
}

/**
 * Move the bends that carry a moved component's connectors, so orthogonal segments stay
 * axis-aligned. Moving along `axis` only matters for the run of segments perpendicular to it.
 */
function followWithBends(
  doc: CanonicalDocument,
  before: CanonicalNode,
  after: CanonicalNode,
  { axis, by }: Move,
): void {
  const along: Axis = axis === "x" ? "y" : "x";
  for (const e of doc.diagram.edges) {
    if (e.routing !== "orthogonal" || !e.waypoints?.length) continue;
    for (const end of ["from", "to"] as const) {
      if (e[end] !== before.id) continue;
      const wps = end === "from" ? e.waypoints : [...e.waypoints].reverse();
      const first = wps[0]!;
      if (!leavesAlong(e, end, before, first, along)) continue;
      const level = first[axis];
      let n = 1;
      while (n < wps.length && Math.abs(wps[n]![axis] - level) <= DIAGONAL_TOLERANCE_PX) n++;
      // one straight line reaching the other component: leave it while it still meets this one
      const size = axis === "x" ? after.w : after.h;
      const covered = level >= after[axis] && level <= after[axis] + size;
      const otherEnd = end === "from" ? "to" : "from";
      const other = doc.diagram.nodes.find((x) => x.id === e[otherEnd]);
      const spans =
        n === wps.length && !!other && leavesAlong(e, otherEnd, other, wps[n - 1]!, along);
      const anchored = (end === "from" ? e.fromAnchor : e.toAnchor) !== undefined;
      if (spans && covered && !anchored) continue;
      for (let i = 0; i < n; i++) wps[i]![axis] += by;
    }
  }
}

function moveNode(doc: CanonicalDocument, move: Move): CanonicalDocument {
  const next = structuredClone(doc);
  const node = next.diagram.nodes.find((n) => n.id === move.node)!;
  const before = { ...node };
  node[move.axis] += move.by;
  followWithBends(next, before, node, move);
  return next;
}

/** Ways to pull two overlapping components apart, smallest movement first. */
function separations(a: CanonicalNode, b: CanonicalNode): Move[] {
  const moves: (Move & { rank: number })[] = [];
  // ties: move the later id, to the right or down first
  [b, a].forEach((m, who) => {
    const o: Rect = m === a ? b : a;
    const options: [Axis, number][] = [
      ["x", o.x + o.w + MIN_SPACING_PX - m.x],
      ["y", o.y + o.h + MIN_SPACING_PX - m.y],
      ["x", o.x - MIN_SPACING_PX - m.w - m.x],
      ["y", o.y - MIN_SPACING_PX - m.h - m.y],
    ];
    options.forEach(([axis, d], dir) => {
      const by = Math.sign(d) * Math.ceil(Math.abs(d));
      // never push a component above or left of the origin
      if (m[axis] >= 0 && m[axis] + by < 0) return;
      moves.push({ node: m.id, axis, by, rank: who * 4 + dir });
    });
  });
  return moves.sort((p, q) => Math.abs(p.by) - Math.abs(q.by) || p.rank - q.rank);
}

/** Align one component with the other: the less connected one first. */
function alignments(doc: CanonicalDocument, a: CanonicalNode, b: CanonicalNode): Move[] {
  const off = misalignment(a, b);
  if (!off) return [];
  const { axis } = off;
  const degree = (id: string): number =>
    doc.diagram.edges.filter((e) => e.from === id || e.to === id).length;
  const centre = (n: CanonicalNode): number => n[axis] + (axis === "x" ? n.w : n.h) / 2;
  return [a, b]
    .sort((p, q) => degree(p.id) - degree(q.id) || cmp(q.id, p.id))
    .map((m) => ({ node: m.id, axis, by: centre(m === a ? b : a) - centre(m) }));
}

export function applyGeometryFix(
  doc: CanonicalDocument,
  finding: GeometryFinding,
  options: GeometryOptions = {},
): GeometryFixResult {
  const before = collectGeometryFindings(doc, options);
  const current = before.find((f) => f.id === finding.id);
  if (!current) return { ok: false, reason: "This problem is no longer present." };
  if (!current.fix) return { ok: false, reason: "There is no automatic fix for this problem." };
  const original = validateCanonical(doc);
  if (!original.ok)
    return { ok: false, reason: "The diagram has validation errors; fix those first." };

  const known = new Set(before.map((f) => f.id));
  const groupWarnings = new Set(original.warnings.map((w) => `${w.code} ${w.path}`));

  /** Why `next` is not acceptable, or undefined when it is. */
  const refusal = (next: CanonicalDocument): string | undefined => {
    const v = validateCanonical(next);
    if (!v.ok) return `The result would not be valid: ${v.errors[0]!.message}.`;
    if (
      v.warnings.some(
        (w) => w.code.startsWith("geometry.") && !groupWarnings.has(`${w.code} ${w.path}`),
      )
    )
      return "The component would leave its group or overlap another component.";
    const after = collectGeometryFindings(next, options);
    if (after.some((f) => f.id === current.id)) return "The change would not solve the problem.";
    const added = after.find((f) => f.severity !== "info" && !known.has(f.id));
    if (added) return `The change would cause another problem: ${added.message}`;
    return undefined;
  };

  if (current.fix === "move-into-view") {
    const r = moveIntoView(doc);
    const reason = refusal(r.doc);
    return reason ? { ok: false, reason } : { ok: true, ...r };
  }

  const [a, b] = current.nodes.map((id) => doc.diagram.nodes.find((n) => n.id === id)!);
  const moves = current.fix === "separate" ? separations(a!, b!) : alignments(doc, a!, b!);
  let first: string | undefined;
  for (const move of moves) {
    const next = moveNode(doc, move);
    const reason = refusal(next);
    if (!reason) return { ok: true, doc: next, moved: [move.node] };
    first ??= reason;
  }
  return { ok: false, reason: first ?? "No safe movement was found." };
}
