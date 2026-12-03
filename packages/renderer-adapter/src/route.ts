import {
  anchorPort,
  enginePath,
  sidePort,
  type CanonicalDocument,
  type CanonicalEdge,
  type Point,
} from "@archflow/canonical-model";
import { anchoredOrthogonalRoute } from "./anchors.ts";

/**
 * The polyline of a connector as the adapter hands it to the engine (anchors and ports
 * included), for geometry checks and highlights. `exact` is false for curved and elbow-less
 * connectors, whose drawn shape the engine decides; their end-to-end line stands in.
 */
export function drawnPath(
  doc: CanonicalDocument,
  e: CanonicalEdge,
): { pts: Point[]; exact: boolean } {
  const a = doc.diagram.nodes.find((n) => n.id === e.from)!;
  const b = doc.diagram.nodes.find((n) => n.id === e.to)!;
  const ortho = e.routing === "orthogonal";
  const wps =
    ortho && (e.fromAnchor !== undefined || e.toAnchor !== undefined)
      ? anchoredOrthogonalRoute(a, b, e.fromAnchor, e.toAnchor, e.waypoints ?? [])
      : (e.waypoints ?? []);
  const routed = ortho && wps.length > 0;
  const from = e.fromAnchor
    ? anchorPort(a, e.fromAnchor)
    : routed
      ? sidePort(a, wps[0]!)
      : undefined;
  const to = e.toAnchor
    ? anchorPort(b, e.toAnchor)
    : routed
      ? sidePort(b, wps[wps.length - 1]!)
      : undefined;
  const pts = enginePath(
    a,
    b,
    wps,
    e.direction === "backward" || e.direction === "both",
    e.direction === "forward" || e.direction === "both",
    { ...(from ? { from } : {}), ...(to ? { to } : {}) },
  );
  return { pts, exact: routed || (e.routing === "straight" && wps.length === 0) };
}
