import {
  pointAlong,
  titleRoom,
  titleWidth,
  type CanonicalDocument,
  type CanonicalEdge,
  type CanonicalNode,
  type Point,
  type Rect,
} from "@archflow/canonical-model";
import { edgeLabelWidth } from "@archflow/diagram-importers";
import { MIN_TITLE_PX, drawnPath } from "@archflow/renderer-adapter";

/**
 * Geometry diagnostics over a canonical document: what can be judged reliably from boxes and
 * connector polylines alone. Pure (no DOM) and deterministic: the same document gives the same
 * findings in the same order.
 *
 * Connector shapes come from `drawnPath`. Curved connectors (and orthogonal ones without
 * waypoints) have a shape only the engine knows, so rules about exact shapes skip them. Connector
 * labels are checked only where the document anchors them (`labelPos`).
 */

export type GeometrySeverity = "error" | "warning" | "info";
export type GeometryFixKind = "move-into-view" | "separate" | "align";

export interface GeometryFinding {
  /** `${code}:${ids sorted}`, stable and unique within one analysis. */
  id: string;
  code: string;
  severity: GeometrySeverity;
  message: string;
  suggestion?: string;
  nodes: string[];
  edges: string[];
  at?: Rect;
  fix?: GeometryFixKind;
}

export const GEOMETRY_CODES = [
  "layout.invalid_geometry",
  "layout.missing_endpoint",
  "layout.node_outside_canvas",
  "layout.node_overlap",
  "layout.label_overlap",
  "layout.edge_through_node",
  "layout.excessive_crossings",
  "layout.long_connector",
  "layout.tight_spacing",
  "layout.misaligned",
  "layout.text_overflow",
] as const;
export type GeometryCode = (typeof GEOMETRY_CODES)[number];

/** Most findings reported per code, so huge diagrams stay usable. */
export const MAX_FINDINGS_PER_CODE = 20;
/** A connector shorter than this (px) is degenerate. */
export const MIN_CONNECTOR_PX = 1;
/** An orthogonal segment is diagonal when both coordinates differ by more than this (px). */
export const DIAGONAL_TOLERANCE_PX = 0.6;
/** Depth (px) a connector or label must reach into a box before it counts as a collision. */
export const COLLISION_INSET_PX = 1;
/** Height of a connector label box (px). */
export const LABEL_BOX_H = 18;
/** Crossings are reported when they exceed max(CROSSINGS_MIN, CROSSINGS_PER_EDGE * connectors). */
export const CROSSINGS_MIN = 10;
export const CROSSINGS_PER_EDGE = 0.5;
/** A connector is long when it exceeds both this length and the factor times the median length. */
export const LONG_CONNECTOR_MIN_PX = 600;
export const LONG_CONNECTOR_FACTOR = 3;
/** Components closer than this (px), without overlapping, are tightly spaced. */
export const MIN_SPACING_PX = 12;
/** Connected components whose centres differ by more than MIN and at most MAX px are misaligned. */
export const MISALIGN_MIN_PX = 1;
export const MISALIGN_MAX_PX = 6;

export interface GeometryOptions {
  /** Real title width (px) at a font size; the deterministic estimate when omitted. */
  measureTitle?: (label: string, fontPx: number) => number;
}

const SEVERITY_ORDER: Record<GeometrySeverity, number> = { error: 0, warning: 1, info: 2 };
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const finiteRect = (n: CanonicalNode): boolean =>
  [n.x, n.y, n.w, n.h].every((v) => Number.isFinite(v)) && n.w > 0 && n.h > 0;

/** Area overlap; touching boxes do not overlap. */
const overlap = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

const inset = (r: Rect, by: number): Rect => ({
  x: r.x + by,
  y: r.y + by,
  w: r.w - 2 * by,
  h: r.h - 2 * by,
});

const union = (rects: readonly Rect[]): Rect => {
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  return {
    x,
    y,
    w: Math.max(...rects.map((r) => r.x + r.w)) - x,
    h: Math.max(...rects.map((r) => r.y + r.h)) - y,
  };
};

const bounds = (pts: readonly Point[]): Rect =>
  union(pts.map((p) => ({ x: p.x, y: p.y, w: 0, h: 0 })));

/** Does the segment a-b (any direction) enter the interior of `r`? (Liang-Barsky) */
function segmentEnters(a: Point, b: Point, r: Rect): boolean {
  if (r.w <= 0 || r.h <= 0) return false;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q > 0;
    const t = q / p;
    if (p < 0) t0 = Math.max(t0, t);
    else t1 = Math.min(t1, t);
    return t0 < t1;
  };
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  return (
    clip(-dx, a.x - r.x) &&
    clip(dx, r.x + r.w - a.x) &&
    clip(-dy, a.y - r.y) &&
    clip(dy, r.y + r.h - a.y)
  );
}

/** Signed distance of `p` from the line a-b. */
const side = (a: Point, b: Point, p: Point): number => {
  const len = Math.hypot(b.x - a.x, b.y - a.y);
  return len === 0 ? 0 : ((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) / len;
};

/** Proper crossing: each segment has the other's ends clearly on both sides. */
const properlyCross = (a: Point, b: Point, c: Point, d: Point): boolean => {
  const apart = (p: number, q: number): boolean => (p > 0.5 && q < -0.5) || (p < -0.5 && q > 0.5);
  return apart(side(a, b, c), side(a, b, d)) && apart(side(c, d, a), side(c, d, b));
};

interface Path {
  edge: CanonicalEdge;
  pts: Point[];
  exact: boolean;
  length: number;
}

type Draft = Omit<GeometryFinding, "id">;

/**
 * Every finding, unsorted caps aside. `applyGeometryFix` compares these complete lists; the UI
 * uses `analyzeGeometry`.
 */
export function collectGeometryFindings(
  doc: CanonicalDocument,
  options: GeometryOptions = {},
): GeometryFinding[] {
  const { nodes, edges } = doc.diagram;
  const out: GeometryFinding[] = [];
  const used = new Map<string, number>();
  const add = (code: GeometryCode, d: Omit<Draft, "code">, key?: string): void => {
    const base = `${code}:${key ?? [...d.nodes, ...d.edges].sort(cmp).join(",")}`;
    // a node and a connector may share an id: keep finding ids unique
    const seen = (used.get(base) ?? 0) + 1;
    used.set(base, seen);
    out.push({ id: seen === 1 ? base : `${base}#${seen}`, code, ...d });
  };

  const byId = new Map<string, CanonicalNode>();
  for (const n of nodes) if (!byId.has(n.id)) byId.set(n.id, n);
  const nameOf = (n: CanonicalNode): string => `"${n.label || n.id}"`;
  const edgeName = (e: CanonicalEdge): string => {
    const a = byId.get(e.from);
    const b = byId.get(e.to);
    return `${a ? nameOf(a) : `"${e.from}"`} → ${b ? nameOf(b) : `"${e.to}"`}`;
  };

  // --- components ---------------------------------------------------------------------------
  const boxes: CanonicalNode[] = [];
  for (const n of nodes) {
    if (!finiteRect(n)) {
      add("layout.invalid_geometry", {
        severity: "error",
        message: `Component ${nameOf(n)} has a position or size that cannot be drawn.`,
        suggestion: "Give it finite coordinates and a width and height above zero.",
        nodes: [n.id],
        edges: [],
      });
      continue;
    }
    boxes.push(n);
    const at = { x: n.x, y: n.y, w: n.w, h: n.h };
    if (n.x < 0 || n.y < 0)
      add("layout.node_outside_canvas", {
        severity: "info",
        message: `Component ${nameOf(n)} lies above or left of the diagram origin.`,
        suggestion: "Move the whole diagram into view.",
        nodes: [n.id],
        edges: [],
        at,
        fix: "move-into-view",
      });
    const label = String(n.label ?? "");
    let width = options.measureTitle?.(label, MIN_TITLE_PX);
    if (width === undefined || !Number.isFinite(width)) width = titleWidth(label, MIN_TITLE_PX);
    if (width > titleRoom(n.kind, n.w))
      add("layout.text_overflow", {
        severity: "warning",
        message: `The title of ${nameOf(n)} does not fit its box, even at the smallest size.`,
        suggestion: "Widen the component or shorten its title.",
        nodes: [n.id],
        edges: [],
        at,
      });
  }

  // pairs, swept left to right
  const sorted = [...boxes].sort((a, b) => a.x - b.x || cmp(a.id, b.id));
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i]!;
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j]!;
      if (b.x >= a.x + a.w + MIN_SPACING_PX) break;
      const [p, q] = cmp(a.id, b.id) <= 0 ? [a, b] : [b, a];
      const ids = [p.id, q.id];
      if (overlap(a, b)) {
        add("layout.node_overlap", {
          severity: "warning",
          message: `Components ${nameOf(p)} and ${nameOf(q)} overlap.`,
          suggestion: "Move one of them apart.",
          nodes: ids,
          edges: [],
          at: union([a, b]),
          fix: "separate",
        });
        continue;
      }
      const gx = Math.max(0, b.x - (a.x + a.w), a.x - (b.x + b.w));
      const gy = Math.max(0, b.y - (a.y + a.h), a.y - (b.y + b.h));
      const gap = Math.hypot(gx, gy);
      if (gap < MIN_SPACING_PX)
        add("layout.tight_spacing", {
          severity: "info",
          message: `Components ${nameOf(p)} and ${nameOf(q)} are only ${Math.round(gap)} px apart.`,
          suggestion: `Leave at least ${MIN_SPACING_PX} px between components.`,
          nodes: ids,
          edges: [],
          at: union([a, b]),
        });
    }
  }

  // --- connectors ---------------------------------------------------------------------------
  const paths: Path[] = [];
  const alignedPairs = new Set<string>();
  for (const e of edges) {
    const a = byId.get(e.from);
    const b = byId.get(e.to);
    if (!a || !b || e.from === e.to) {
      add("layout.missing_endpoint", {
        severity: "error",
        message:
          a && b
            ? `A connector starts and ends at the same component, ${nameOf(a)}.`
            : `Connector ${edgeName(e)} refers to a component that does not exist.`,
        suggestion: "Connect it to two different existing components, or remove it.",
        nodes: [a, b].filter((n, i, all) => n && all.indexOf(n) === i).map((n) => n!.id),
        edges: [e.id],
      });
      continue;
    }
    if (!finiteRect(a) || !finiteRect(b)) continue;

    // misalignment is judged between connected components only
    const [p, q] = cmp(a.id, b.id) <= 0 ? [a, b] : [b, a];
    const pair = JSON.stringify([p.id, q.id]);
    if (!alignedPairs.has(pair)) {
      alignedPairs.add(pair);
      const off = misalignment(p, q);
      if (off)
        add("layout.misaligned", {
          severity: "info",
          message: `Components ${nameOf(p)} and ${nameOf(q)} are ${Math.round(off.by * 10) / 10} px off being aligned.`,
          suggestion: `Align their ${off.axis === "y" ? "horizontal" : "vertical"} centre lines.`,
          nodes: [p.id, q.id],
          edges: [],
          at: union([p, q]),
          fix: "align",
        });
    }

    if ((e.waypoints ?? []).some((w) => !Number.isFinite(w.x) || !Number.isFinite(w.y))) {
      add("layout.invalid_geometry", {
        severity: "error",
        message: `Connector ${edgeName(e)} has a bend point that cannot be drawn.`,
        suggestion: "Remove the invalid bend point.",
        nodes: [],
        edges: [e.id],
      });
      continue;
    }
    const { pts, exact } = drawnPath(doc, e);
    let length = 0;
    let diagonal = false;
    for (let i = 1; i < pts.length; i++) {
      const dx = Math.abs(pts[i]!.x - pts[i - 1]!.x);
      const dy = Math.abs(pts[i]!.y - pts[i - 1]!.y);
      length += Math.hypot(dx, dy);
      if (dx > DIAGONAL_TOLERANCE_PX && dy > DIAGONAL_TOLERANCE_PX) diagonal = true;
    }
    if (!Number.isFinite(length) || length < MIN_CONNECTOR_PX) {
      add("layout.invalid_geometry", {
        severity: "warning",
        message: `Connector ${edgeName(e)} has no visible length.`,
        suggestion: "Move its components apart.",
        nodes: [],
        edges: [e.id],
        at: union([a, b]),
      });
      continue;
    }
    if (exact && diagonal && e.routing === "orthogonal")
      add("layout.invalid_geometry", {
        severity: "warning",
        message: `Orthogonal connector ${edgeName(e)} has a diagonal segment.`,
        suggestion: "Align its bend points so every segment is horizontal or vertical.",
        nodes: [],
        edges: [e.id],
        at: bounds(pts),
      });
    paths.push({ edge: e, pts, exact, length });
  }

  // connectors through components
  for (const { edge: e, pts, exact } of paths) {
    if (!exact) continue;
    const all = bounds(pts);
    const ends = [byId.get(e.from)!, byId.get(e.to)!];
    for (const n of boxes) {
      if (n.id === e.from || n.id === e.to) continue;
      if (all.x > n.x + n.w || all.x + all.w < n.x || all.y > n.y + n.h || all.y + all.h < n.y)
        continue;
      // a box lying over an endpoint is already reported as an overlap
      if (ends.some((end) => overlap(end, n))) continue;
      const body = inset(n, COLLISION_INSET_PX);
      if (pts.some((p, i) => i > 0 && segmentEnters(pts[i - 1]!, p, body)))
        add("layout.edge_through_node", {
          severity: "warning",
          message: `Connector ${edgeName(e)} runs through ${nameOf(n)}.`,
          suggestion: "Route it around the component or move the component.",
          nodes: [n.id],
          edges: [e.id],
          at: { x: n.x, y: n.y, w: n.w, h: n.h },
        });
    }
  }

  // connector labels
  const labels: { edge: CanonicalEdge; box: Rect }[] = [];
  // the adapter draws a monitoring label shared by one checker's connectors only once
  const monitoring = new Set<string>();
  for (const { edge: e, pts, exact } of paths) {
    if (!e.label) continue;
    if (e.interaction === "monitoring") {
      const key = JSON.stringify([e.from, e.label]);
      if (monitoring.has(key)) continue;
      monitoring.add(key);
    }
    if (!exact || e.labelPos === undefined) continue;
    const c = pointAlong(pts, e.labelPos, e.labelOffset ?? 10);
    const w = edgeLabelWidth(e.label);
    labels.push({
      edge: e,
      box: { x: c.x - w / 2, y: c.y - LABEL_BOX_H / 2, w, h: LABEL_BOX_H },
    });
  }
  for (const { edge: e, box } of labels) {
    const inner = inset(box, COLLISION_INSET_PX);
    for (const n of boxes)
      if (overlap(inner, n))
        add("layout.label_overlap", {
          severity: "warning",
          message: `The label "${e.label}" of ${edgeName(e)} covers ${nameOf(n)}.`,
          suggestion: "Move the label along its connector or make more room.",
          nodes: [n.id],
          edges: [e.id],
          at: box,
        });
  }
  labels.sort((a, b) => a.box.x - b.box.x || cmp(a.edge.id, b.edge.id));
  for (let i = 0; i < labels.length; i++) {
    const a = labels[i]!;
    for (let j = i + 1; j < labels.length; j++) {
      const b = labels[j]!;
      if (b.box.x >= a.box.x + a.box.w) break;
      if (!overlap(inset(a.box, COLLISION_INSET_PX), b.box)) continue;
      const [p, q] = cmp(a.edge.id, b.edge.id) <= 0 ? [a, b] : [b, a];
      add("layout.label_overlap", {
        severity: "warning",
        message: `The labels "${p.edge.label}" and "${q.edge.label}" overlap.`,
        suggestion: "Move one label along its connector.",
        nodes: [],
        edges: [p.edge.id, q.edge.id],
        at: union([a.box, b.box]),
      });
    }
  }

  crossingFinding(paths, add);

  // long connectors
  if (paths.length > 0) {
    const lengths = paths.map((p) => p.length).sort((a, b) => a - b);
    const mid = lengths.length >> 1;
    const median = lengths.length % 2 ? lengths[mid]! : (lengths[mid - 1]! + lengths[mid]!) / 2;
    const limit = Math.max(LONG_CONNECTOR_MIN_PX, LONG_CONNECTOR_FACTOR * median);
    for (const p of paths)
      if (p.length > limit)
        add("layout.long_connector", {
          severity: "info",
          message: `Connector ${edgeName(p.edge)} is much longer than the others (${Math.round(p.length)} px).`,
          suggestion: "Place its two components closer together.",
          nodes: [],
          edges: [p.edge.id],
          at: bounds(p.pts),
        });
  }

  return out.sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      cmp(a.code, b.code) ||
      cmp(a.id, b.id),
  );
}

/** The axis and amount by which two components miss being aligned, if they nearly are. */
export function misalignment(a: Rect, b: Rect): { axis: "x" | "y"; by: number } | undefined {
  const dx = Math.abs(a.x + a.w / 2 - (b.x + b.w / 2));
  const dy = Math.abs(a.y + a.h / 2 - (b.y + b.h / 2));
  const near = (d: number): boolean => d > MISALIGN_MIN_PX && d <= MISALIGN_MAX_PX;
  // a row needs the boxes side by side, a column needs them one above the other
  if (near(dy) && (a.x + a.w <= b.x || b.x + b.w <= a.x)) return { axis: "y", by: dy };
  if (near(dx) && (a.y + a.h <= b.y || b.y + b.h <= a.y)) return { axis: "x", by: dx };
  return undefined;
}

/** One summary finding when exact connectors cross more often than the threshold. */
function crossingFinding(
  paths: readonly Path[],
  add: (code: GeometryCode, d: Omit<Draft, "code">, key?: string) => void,
): void {
  const segments = paths
    .filter((p) => p.exact)
    .flatMap((p) =>
      p.pts.slice(1).map((b, i) => {
        const a = p.pts[i]!;
        return {
          id: p.edge.id,
          path: p,
          a,
          b,
          x0: Math.min(a.x, b.x),
          x1: Math.max(a.x, b.x),
          y0: Math.min(a.y, b.y),
          y1: Math.max(a.y, b.y),
        };
      }),
    )
    .sort((s, t) => s.x0 - t.x0);
  let total = 0;
  const per = new Map<string, number>();
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i]!;
    for (let j = i + 1; j < segments.length; j++) {
      const t = segments[j]!;
      if (t.x0 > s.x1) break;
      if (t.path === s.path || t.y0 > s.y1 || t.y1 < s.y0) continue;
      if (!properlyCross(s.a, s.b, t.a, t.b)) continue;
      total++;
      for (const id of [s.id, t.id]) per.set(id, (per.get(id) ?? 0) + 1);
    }
  }
  if (total <= Math.max(CROSSINGS_MIN, CROSSINGS_PER_EDGE * paths.length)) return;
  add(
    "layout.excessive_crossings",
    {
      severity: "warning",
      message: `Connectors cross each other ${total} times, which makes traffic hard to follow.`,
      suggestion: "Reorder components so connected ones sit next to each other.",
      nodes: [],
      // the most crossed connectors
      edges: [...per]
        .sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))
        .slice(0, MAX_FINDINGS_PER_CODE)
        .map(([id]) => id),
    },
    // one per diagram: the id must not change when the set of crossing connectors does
    "diagram",
  );
}

/** Findings sorted by severity, code and id, at most `MAX_FINDINGS_PER_CODE` of each code. */
export function analyzeGeometry(
  doc: CanonicalDocument,
  options: GeometryOptions = {},
): GeometryFinding[] {
  const count = new Map<string, number>();
  return collectGeometryFindings(doc, options).filter((f) => {
    const n = (count.get(f.code) ?? 0) + 1;
    count.set(f.code, n);
    return n <= MAX_FINDINGS_PER_CODE;
  });
}
