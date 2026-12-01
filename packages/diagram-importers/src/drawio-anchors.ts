import type { Anchor, AnchorSide, Rect } from "@archflow/canonical-model";

/**
 * draw.io connection points (`exitX/exitY/exitDx/exitDy/exitPerimeter`, `entry*` likewise) ->
 * canonical anchors (minor 3).
 *
 * Ported from draw.io, Copyright (c) JGraph Holdings Ltd / draw.io AG, Apache-2.0
 * (jgraph/drawio 44dc33fb1ec64c9675b4346e667191a4e0de24de):
 * - src/main/webapp/mxgraph/src/view/mxGraph.js `getConnectionConstraint`: a point needs both
 *   X and Y; the perimeter flag is on unless it is numerically 0; Dx/Dy default to 0;
 * - src/main/webapp/js/grapheditor/Graph.js `getLegacyConnectionPoint` (draw.io's default,
 *   `legacyAnchorPoints=1`): the order of direction rotation, offsets, perimeter projection,
 *   flips and rotation;
 * - src/main/webapp/mxgraph/src/view/mxPerimeter.js `RectanglePerimeter`: projection along the
 *   ray from the centre and the side chosen at corners;
 * - src/main/webapp/mxgraph/src/view/mxGraphView.js `getPerimeterPoint`: flips are applied
 *   before and undone after the projection, so they do not move a projected point;
 * - src/main/webapp/mxgraph/src/util/mxUtils.js `getRotatedPoint`, mxRectangle `rotate90`.
 * Modifications: rewritten as pure TypeScript over plain rectangles; rounding to whole pixels
 * dropped; only the rectangle perimeter is computed (ArchFlow attaches connectors to the node
 * frame); the result is normalised to the frame and checked to lie on it.
 */

export interface AnchorIssue {
  code: string;
  message: string;
}

/** Shapes whose draw.io outline is not their frame (the projection there is approximated). */
const ROUND_SHAPES = /^(ellipse|doubleEllipse|rhombus|triangle|hexagon|cloud)$/;

/** draw.io parses numeric style values as numbers (`mxStylesheet`); others stay strings. */
const num = (v: string | undefined): number | undefined =>
  v !== undefined && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined;

/** `mxUtils.getRotatedPoint` around `c`. */
function rotate(p: { x: number; y: number }, deg: number, c: { x: number; y: number }) {
  const rad = (deg * Math.PI) / 180;
  const cos = Math.round(Math.cos(rad) * 1e12) / 1e12;
  const sin = Math.round(Math.sin(rad) * 1e12) / 1e12;
  const x = p.x - c.x;
  const y = p.y - c.y;
  return { x: x * cos - y * sin + c.x, y: y * cos + x * sin + c.y };
}

/** `RectanglePerimeter` (non-orthogonal): the side and the point where the ray from the centre
 * through `p` leaves `b`. */
function rectanglePerimeter(
  b: Rect,
  p: { x: number; y: number },
): { x: number; y: number; side: AnchorSide } {
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2;
  const alpha = Math.atan2(p.y - cy, p.x - cx);
  const t = Math.atan2(b.h, b.w);
  const beta = Math.PI / 2 - alpha;
  if (alpha < -Math.PI + t || alpha > Math.PI - t)
    return { x: b.x, y: cy - (b.w * Math.tan(alpha)) / 2, side: "left" };
  if (alpha < -t) return { x: cx - (b.h * Math.tan(beta)) / 2, y: b.y, side: "top" };
  if (alpha < t) return { x: b.x + b.w, y: cy + (b.w * Math.tan(alpha)) / 2, side: "right" };
  return { x: cx + (b.h * Math.tan(beta)) / 2, y: b.y + b.h, side: "bottom" };
}

/**
 * The anchor of one connector end, or issues explaining why there is none. `end` is `exit`
 * (source) or `entry` (target); `edge` and `vertex` are parsed draw.io styles; `b` is the
 * vertex's absolute bounds as drawn in draw.io.
 */
export function drawioAnchor(
  edge: ReadonlyMap<string, string>,
  end: "exit" | "entry",
  vertex: { style: ReadonlyMap<string, string>; tokens: ReadonlySet<string> },
  b: Rect,
): { anchor?: Anchor; issues: AnchorIssue[] } {
  const issues: AnchorIssue[] = [];
  const rawX = edge.get(`${end}X`);
  const rawY = edge.get(`${end}Y`);
  if (rawX === undefined && rawY === undefined) return { issues };
  if (rawX === undefined || rawY === undefined) {
    issues.push({
      code: "drawio.anchor_partial",
      message: `${end}X and ${end}Y must both be set; ${rawX === undefined ? `${end}Y` : `${end}X`} alone is ignored (as in draw.io)`,
    });
    return { issues };
  }
  const px = num(rawX);
  const py = num(rawY);
  if (px === undefined || py === undefined) {
    issues.push({
      code: "drawio.anchor_invalid",
      message: `${end}X=${rawX.slice(0, 20)} ${end}Y=${rawY.slice(0, 20)} is not a numeric connection point; ignored`,
    });
    return { issues };
  }
  const offset = (key: string): number => {
    const raw = edge.get(key);
    const v = num(raw);
    if (raw !== undefined && v === undefined)
      issues.push({
        code: "drawio.anchor_invalid",
        message: `${key}=${raw.slice(0, 20)} is not a number; 0 used (as in draw.io)`,
      });
    return v ?? 0;
  };
  const dx = offset(`${end}Dx`);
  const dy = offset(`${end}Dy`);
  const per = edge.get(`${end}Perimeter`);
  const perimeter = per === undefined || num(per) !== 0;

  // ---- Graph.getLegacyConnectionPoint ----
  const s = vertex.style;
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2;
  const direction = s.get("direction");
  let r1 = 0;
  let bounds = b;
  if (direction !== undefined && (num(s.get("anchorPointDirection")) ?? 1) === 1) {
    r1 = direction === "north" ? 270 : direction === "west" ? 180 : direction === "south" ? 90 : 0;
    if (direction === "north" || direction === "south")
      bounds = { x: cx - b.h / 2, y: cy - b.w / 2, w: b.h, h: b.w }; // mxRectangle.rotate90
  }
  let p = { x: bounds.x + px * bounds.w + dx, y: bounds.y + py * bounds.h + dy };
  let r2 = num(s.get("rotation")) ?? 0;
  if (perimeter) {
    if (r1 !== 0) p = rotate(p, r1, { x: cx, y: cy });
    // flips are applied before and undone after the projection (mxGraphView.getPerimeterPoint);
    // the rectangle perimeter is symmetric, so they do not move the projected point
    p = rectanglePerimeter(b, p);
  } else {
    r2 += r1;
    let flipH = num(s.get("flipH")) === 1;
    let flipV = num(s.get("flipV")) === 1;
    if (direction === "north" || direction === "south") [flipH, flipV] = [flipV, flipH];
    if (flipH) p = { x: 2 * cx - p.x, y: p.y };
    if (flipV) p = { x: p.x, y: 2 * cy - p.y };
  }
  if (r2 % 360 !== 0) p = rotate(p, r2, { x: cx, y: cy });

  // ---- normalise onto the frame ----
  const side = rectanglePerimeter(b, p).side;
  const ex = 0.5 / b.w;
  const ey = 0.5 / b.h;
  let nx = (p.x - b.x) / b.w;
  let ny = (p.y - b.y) / b.h;
  const onSide =
    side === "left" || side === "right"
      ? Math.abs(nx - (side === "left" ? 0 : 1)) <= ex && ny >= -ey && ny <= 1 + ey
      : Math.abs(ny - (side === "top" ? 0 : 1)) <= ey && nx >= -ex && nx <= 1 + ex;
  if (!onSide) {
    issues.push({
      code: "drawio.anchor_unsupported",
      message:
        r2 % 90 !== 0 || (r2 % 180 !== 0 && b.w !== b.h)
          ? `the ${end} point of this connector is on a rotated shape (rotation ${r2}°); ArchFlow draws shapes unrotated, so the point is ignored`
          : `the ${end} point lies inside the shape (${end}Perimeter=0); ArchFlow attaches connectors to the shape frame, so the point is ignored`,
    });
    return { issues };
  }
  const round = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * 1e4) / 1e4;
  nx = side === "left" ? 0 : side === "right" ? 1 : round(nx);
  ny = side === "top" ? 0 : side === "bottom" ? 1 : round(ny);
  const shape = s.get("shape") ?? [...vertex.tokens].find((t) => ROUND_SHAPES.test(t)) ?? "";
  const perimeterStyle = s.get("perimeter");
  const roundOutline =
    ROUND_SHAPES.test(shape) ||
    (perimeterStyle !== undefined && !/^rectanglePerimeter$/i.test(perimeterStyle));
  const midpoint = (side === "left" || side === "right" ? ny : nx) === 0.5;
  if (perimeter && roundOutline && !midpoint)
    issues.push({
      code: "drawio.anchor_approximated",
      message: `draw.io attaches the ${end} point to the ${shape || perimeterStyle} outline; ArchFlow attaches it to the node frame in the same direction`,
    });
  return { anchor: { side, x: nx, y: ny }, issues };
}
