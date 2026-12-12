import type { CanonicalDocument, Rect } from "@archflow/canonical-model";

/**
 * Pure geometry of the AWS editor: hit-testing, drop targets and free-spot search in diagram
 * (world) coordinates. No DOM; unit tested in Node.
 */

export interface Point {
  x: number;
  y: number;
}

export type ElementRef = { type: "node" | "group"; id: string };

export const rectOf = (n: { x: number; y: number; w: number; h: number }): Rect => ({
  x: n.x,
  y: n.y,
  w: n.w,
  h: n.h,
});

export const contains = (r: Rect, p: Point): boolean =>
  p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;

export const overlaps = (a: Rect, b: Rect, gap = 0): boolean =>
  a.x < b.x + b.w + gap && b.x < a.x + a.w + gap && a.y < b.y + b.h + gap && b.y < a.y + a.h + gap;

const within = (inner: Rect, outer: Rect): boolean =>
  inner.x >= outer.x - 0.01 &&
  inner.y >= outer.y - 0.01 &&
  inner.x + inner.w <= outer.x + outer.w + 0.01 &&
  inner.y + inner.h <= outer.y + outer.h + 0.01;

/**
 * The element under a point: the topmost node (last in document order), else the innermost
 * container (smallest frame; the later one on a tie). Groups without a frame cannot be hit.
 */
export function hitElement(doc: CanonicalDocument, p: Point): ElementRef | undefined {
  const nodes = doc.diagram.nodes;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i]!;
    if (contains(rectOf(n), p)) return { type: "node", id: n.id };
  }
  const g = innermostGroup(doc, p);
  return g === undefined ? undefined : { type: "group", id: g };
}

/**
 * Innermost container whose frame holds the point (undefined = top level). Groups in `exclude`
 * (for example the one being dragged and its subtree) are ignored.
 */
export function innermostGroup(
  doc: CanonicalDocument,
  p: Point,
  exclude: ReadonlySet<string> = new Set(),
): string | undefined {
  let best: { id: string; area: number } | undefined;
  for (const g of doc.diagram.groups) {
    if (!g.frame || exclude.has(g.id) || !contains(g.frame, p)) continue;
    const area = g.frame.w * g.frame.h;
    if (!best || area <= best.area) best = { id: g.id, area };
  }
  return best?.id;
}

/** Geometry of an element: a node's rectangle or a container's frame. */
export function elementRect(doc: CanonicalDocument, ref: ElementRef): Rect | undefined {
  if (ref.type === "node") {
    const n = doc.diagram.nodes.find((x) => x.id === ref.id);
    return n ? rectOf(n) : undefined;
  }
  return doc.diagram.groups.find((x) => x.id === ref.id)?.frame;
}

/** Ring offsets tried around the wanted position, nearest first (deterministic). */
const STEP = 24;
const RINGS = 40;

/**
 * Nearest position for a rectangle of `size` that overlaps none of `obstacles` (with a small
 * gap) and, when `area` is given and the rectangle fits in it, stays inside `area`. Starts at
 * `want` (clamped into `area`) and searches rings around it; falls back to the first free
 * position below everything. Deterministic.
 */
export function findFreeSpot(
  size: { w: number; h: number },
  want: Point,
  obstacles: readonly Rect[],
  area?: Rect,
): Point {
  const fits = area !== undefined && size.w <= area.w && size.h <= area.h;
  const clamp = (p: Point): Point =>
    fits
      ? {
          x: Math.min(area.x + area.w - size.w, Math.max(area.x, p.x)),
          y: Math.min(area.y + area.h - size.h, Math.max(area.y, p.y)),
        }
      : p;
  const free = (p: Point): boolean => {
    const r = { x: p.x, y: p.y, w: size.w, h: size.h };
    if (fits && !within(r, area)) return false;
    return !obstacles.some((o) => overlaps(r, o, 8));
  };
  const start = clamp(want);
  if (free(start)) return start;
  for (let ring = 1; ring <= RINGS; ring++) {
    const d = ring * STEP;
    for (let i = -ring; i <= ring; i++) {
      const o = i * STEP;
      for (const c of [
        { x: start.x + o, y: start.y - d },
        { x: start.x + o, y: start.y + d },
        { x: start.x - d, y: start.y + o },
        { x: start.x + d, y: start.y + o },
      ]) {
        const p = clamp(c);
        if (free(p)) return p;
      }
    }
  }
  const bottom = obstacles.reduce((m, o) => Math.max(m, o.y + o.h), start.y);
  return { x: start.x, y: bottom + STEP };
}
