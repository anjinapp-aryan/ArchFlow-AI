import { sideNormal, type Anchor, type Point, type Rect } from "@archflow/canonical-model";

/**
 * Orthogonal routing for anchored connectors (canonical minor 3).
 *
 * The engine draws an orthogonal connector as straight segments through its waypoints, starting
 * and ending at the edge's ports (`ComputeEdgeGeometry`). Without waypoints it adds one elbow
 * from the node centres, which can leave a port sideways (along the node's border). An anchored
 * end therefore gets a jetty: a first segment perpendicular to the anchored side, as draw.io
 * draws it (`mxEdgeStyle.getJettySize`, jgraph/drawio 44dc33fb: `jettySize=auto` = 20 px for the
 * default marker), followed by the elbows needed to keep every segment horizontal or vertical.
 * Connectors without anchors are never changed here.
 */

/** Length of the perpendicular segment out of an anchored side (draw.io's automatic jetty). */
export const JETTY = 20;

type Axis = "h" | "v";
interface RoutePoint {
  p: Point;
  /** Direction the connector must keep at this point: set on the jetty ends only. */
  axis?: Axis;
  role: "from" | "to" | "waypoint";
}

const axisOf = (a: Anchor): Axis => (a.side === "left" || a.side === "right" ? "h" : "v");
const EPS = 1e-6;
const aligned = (a: Point, b: Point): boolean =>
  Math.abs(a.x - b.x) < EPS || Math.abs(a.y - b.y) < EPS;

/** Point `JETTY` px out of the anchored side. */
function jetty(r: Rect, a: Anchor): Point {
  const n = sideNormal(a.side);
  return { x: r.x + a.x * r.w + n.x * JETTY, y: r.y + a.y * r.h + n.y * JETTY };
}

/** Elbows between `a` and `b` so the connector leaves `a` / enters `b` along their axes. */
function elbows(a: RoutePoint, b: RoutePoint, nodes: readonly Rect[]): Point[] {
  if (aligned(a.p, b.p)) return [];
  const out = a.role === "from" ? a.axis : undefined;
  const into = b.role === "to" ? b.axis : undefined;
  if (out === undefined && into === undefined) return []; // authored waypoints: unchanged
  const mx = (a.p.x + b.p.x) / 2;
  const my = (a.p.y + b.p.y) / 2;
  const hThenV = [{ x: b.p.x, y: a.p.y }];
  const vThenH = [{ x: a.p.x, y: b.p.y }];
  const zH = [
    { x: mx, y: a.p.y },
    { x: mx, y: b.p.y },
  ];
  const zV = [
    { x: a.p.x, y: my },
    { x: b.p.x, y: my },
  ];
  // preferred shape first (keep the leaving axis, or arrive along the entering axis); the
  // jetties already leave and enter perpendicular, so any other orthogonal shape is fine too
  const candidates =
    out === "h" && into === "h"
      ? [zH, hThenV, vThenH, zV]
      : out === "v" && into === "v"
        ? [zV, vThenH, hThenV, zH]
        : out === "h" || (out === undefined && into === "v")
          ? [hThenV, vThenH, zH, zV]
          : [vThenH, hThenV, zV, zH];
  return (
    candidates.find(
      (c) => ![a.p, ...c, b.p].some((p, i, all) => i > 0 && crosses(all[i - 1]!, p, nodes)),
    ) ?? candidates[0]!
  );
}

/** Does the axis-aligned segment p-q pass through the inside of one of `nodes`? */
function crosses(p: Point, q: Point, nodes: readonly Rect[]): boolean {
  return nodes.some(
    (r) =>
      Math.max(p.x, q.x) > r.x &&
      Math.min(p.x, q.x) < r.x + r.w &&
      Math.max(p.y, q.y) > r.y &&
      Math.min(p.y, q.y) < r.y + r.h,
  );
}

/**
 * Waypoints for an orthogonal connector with at least one anchor: the authored waypoints with a
 * jetty at each anchored end and the elbows that keep the route orthogonal. An end without an
 * anchor keeps the renderer's existing behaviour (a port derived from the adjacent waypoint).
 */
export function anchoredOrthogonalRoute(
  from: Rect,
  to: Rect,
  fromAnchor: Anchor | undefined,
  toAnchor: Anchor | undefined,
  waypoints: readonly Point[],
): Point[] {
  const pts: RoutePoint[] = waypoints.map((p) => ({ p, role: "waypoint" }));
  if (fromAnchor)
    pts.unshift({ p: jetty(from, fromAnchor), axis: axisOf(fromAnchor), role: "from" });
  if (toAnchor) pts.push({ p: jetty(to, toAnchor), axis: axisOf(toAnchor), role: "to" });
  // a single jetty with nothing after it: turn once toward the other node's centre line, unless
  // the jetty already faces that node (then the renderer derives a straight entry)
  if (pts.length === 1) {
    const only = pts[0]!;
    const other = only.role === "from" ? to : from;
    const { x, y } = only.p;
    const cx = other.x + other.w / 2;
    const cy = other.y + other.h / 2;
    const faces =
      only.axis === "h"
        ? y >= other.y && y <= other.y + other.h
        : x >= other.x && x <= other.x + other.w;
    if (!faces) {
      const corner = only.axis === "h" ? { x: cx, y } : { x, y: cy };
      if (only.role === "from") pts.push({ p: corner, role: "waypoint" });
      else pts.unshift({ p: corner, role: "waypoint" });
    }
  }
  const route: Point[] = [];
  pts.forEach((rp, i) => {
    if (i > 0) route.push(...elbows(pts[i - 1]!, rp, [from, to]));
    route.push(rp.p);
  });
  // drop consecutive duplicates (an elbow can coincide with a point)
  return route.filter((p, i) => i === 0 || !samePoint(p, route[i - 1]!));
}

const samePoint = (a: Point, b: Point): boolean =>
  Math.abs(a.x - b.x) < EPS && Math.abs(a.y - b.y) < EPS;
