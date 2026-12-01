import { describe, expect, it } from "vitest";
import type { Anchor, CanonicalDocument } from "@archflow/canonical-model";
import { toEngineDocument, type EngineDocument } from "../src/index.ts";
import { JETTY, anchoredOrthogonalRoute } from "../src/anchors.ts";

/** Canonical anchors (minor 3) -> engine ports, for every connector routing. */
const A = { id: "a", label: "A", x: 0, y: 100, w: 120, h: 60 };
const B = { id: "b", label: "B", x: 400, y: 100, w: 120, h: 60 };
function doc(edge: Record<string, unknown>): CanonicalDocument {
  return {
    schema: "archflow/canonical@1",
    schemaMinor: 3,
    diagram: {
      id: "d",
      name: "d",
      nodes: [A, B],
      edges: [{ id: "e", from: "a", to: "b", ...edge }],
      groups: [],
    },
    scenario: {
      id: "s",
      durationMs: 2000,
      flows: [],
      events: [
        {
          type: "packet",
          id: "p",
          t: 100,
          durationMs: 500,
          from: "a",
          to: "b",
          variant: "request",
          edgeId: "e",
        },
      ],
    },
  } as unknown as CanonicalDocument;
}
function adapt(edge: Record<string, unknown>): EngineDocument {
  const r = toEngineDocument(doc(edge));
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.document;
}
const portAt = (d: EngineDocument, nodeId: string, portId: string | undefined) => {
  const n = d.nodes.find((x) => x.id === nodeId)!;
  const p = n.ports?.find((q) => q.id === portId);
  return p ? { x: n.x + p.dx, y: n.y + p.dy } : undefined;
};
const RIGHT: Anchor = { side: "right", x: 1, y: 0.25 };
const LEFT: Anchor = { side: "left", x: 0, y: 0.75 };

describe("anchors reach the engine as ports", () => {
  it.each(["straight", "curved", "orthogonal"])("%s connectors", (routing) => {
    const d = adapt({ routing, fromAnchor: RIGHT, toAnchor: LEFT });
    const e = d.edges[0]!;
    // anchored frame point, PORT_GAP (4 px) outside the side
    expect(portAt(d, "a", e.fromPort)).toEqual({ x: 124, y: 115 });
    expect(portAt(d, "b", e.toPort)).toEqual({ x: 396, y: 145 });
    expect(e.style.routing).toBe(routing);
  });

  it("straight and curved connectors keep their (absent) waypoints", () => {
    expect(adapt({ routing: "straight", fromAnchor: RIGHT }).edges[0]!.waypoints).toBeUndefined();
    expect(adapt({ routing: "curved", toAnchor: LEFT }).edges[0]!.waypoints).toBeUndefined();
    const w = [{ x: 200, y: 50 }];
    expect(
      adapt({ routing: "straight", fromAnchor: RIGHT, waypoints: w }).edges[0]!.waypoints,
    ).toEqual(w);
  });

  it("orthogonal connectors leave and enter perpendicular to the anchored side (jetty)", () => {
    const e = adapt({ routing: "orthogonal", fromAnchor: RIGHT, toAnchor: LEFT }).edges[0]!;
    expect(JETTY).toBe(20);
    expect(e.waypoints).toEqual([
      { x: 140, y: 115 },
      { x: 260, y: 115 },
      { x: 260, y: 145 },
      { x: 380, y: 145 },
    ]);
  });

  it("a single anchor: only that end gets a port; the other end keeps the computed behaviour", () => {
    const e = adapt({ routing: "straight", fromAnchor: RIGHT }).edges[0]!;
    expect(e.fromPort).toBeDefined();
    expect(e.toPort).toBeUndefined();
  });

  it("identical anchors on parallel connectors share one port; different anchors do not", () => {
    const r = toEngineDocument({
      ...doc({ fromAnchor: RIGHT }),
      diagram: {
        ...doc({}).diagram,
        edges: [
          { id: "e1", from: "a", to: "b", fromAnchor: RIGHT },
          { id: "e2", from: "a", to: "b", fromAnchor: RIGHT, toAnchor: LEFT },
          { id: "e3", from: "a", to: "b", fromAnchor: { side: "right", x: 1, y: 0.75 } },
        ],
      },
      scenario: { id: "s", durationMs: 2000, flows: [], events: [] },
    });
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    const [e1, e2, e3] = r.document.edges;
    expect(e1!.fromPort).toBe(e2!.fromPort);
    expect(e3!.fromPort).not.toBe(e1!.fromPort);
    expect(r.document.nodes.find((n) => n.id === "a")!.ports).toHaveLength(2);
  });
  // documents without anchors: covered by the display-list goldens (aws-alb, order-flow,
  // linear-3), recorded before minor 3 and required byte-identical by golden.browser.test.ts
});

describe("anchored orthogonal routes", () => {
  const r = (x: number, y: number, w = 100, h = 50) => ({ x, y, w, h });

  it("both sides horizontal: Z through the middle", () => {
    expect(
      anchoredOrthogonalRoute(
        r(0, 0),
        r(300, 100),
        { side: "right", x: 1, y: 0.5 },
        { side: "left", x: 0, y: 0.5 },
        [],
      ),
    ).toEqual([
      { x: 120, y: 25 },
      { x: 200, y: 25 },
      { x: 200, y: 125 },
      { x: 280, y: 125 },
    ]);
  });

  it("vertical out, horizontal in: one elbow", () => {
    expect(
      anchoredOrthogonalRoute(
        r(0, 0),
        r(300, 200),
        { side: "bottom", x: 0.5, y: 1 },
        { side: "left", x: 0, y: 0.5 },
        [],
      ),
    ).toEqual([
      { x: 50, y: 70 },
      { x: 50, y: 225 },
      { x: 280, y: 225 },
    ]);
  });

  it("never turns through an end node: tries the other shapes", () => {
    // target port faces away from the approach (left side, coming from above-right)
    const route = anchoredOrthogonalRoute(
      r(200, 0),
      r(200, 200),
      { side: "bottom", x: 0.5, y: 1 },
      { side: "left", x: 0, y: 0.5 },
      [],
    );
    expect(route).toEqual([
      { x: 250, y: 70 },
      { x: 180, y: 70 },
      { x: 180, y: 225 },
    ]);
  });

  it("a single jetty turns once toward the other node, or goes straight when it faces it", () => {
    expect(
      anchoredOrthogonalRoute(r(0, 0), r(300, 200), { side: "right", x: 1, y: 0.5 }, undefined, []),
    ).toEqual([
      { x: 120, y: 25 },
      { x: 350, y: 25 },
    ]);
    expect(
      anchoredOrthogonalRoute(r(0, 0), r(300, 10), { side: "right", x: 1, y: 0.5 }, undefined, []),
    ).toEqual([{ x: 120, y: 25 }]);
  });

  it("authored waypoints are kept between the jetties", () => {
    expect(
      anchoredOrthogonalRoute(
        r(0, 0),
        r(400, 0),
        { side: "right", x: 1, y: 0.5 },
        { side: "left", x: 0, y: 0.5 },
        [
          { x: 200, y: 25 },
          { x: 200, y: 300 },
          { x: 300, y: 300 },
          { x: 300, y: 25 },
        ],
      ),
    ).toEqual([
      { x: 120, y: 25 },
      { x: 200, y: 25 },
      { x: 200, y: 300 },
      { x: 300, y: 300 },
      { x: 300, y: 25 },
      { x: 380, y: 25 },
    ]);
  });
});
