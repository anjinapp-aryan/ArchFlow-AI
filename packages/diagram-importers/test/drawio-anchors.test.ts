import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { CanonicalDocument } from "@archflow/canonical-model";
import { importDrawio, parseStyle, type ImportResult } from "../src/index.ts";
import { drawioAnchor } from "../src/drawio-anchors.ts";

/**
 * draw.io connection points -> canonical anchors (minor 3), checked against draw.io's own
 * semantics (jgraph/drawio 44dc33fb: mxGraph.getConnectionConstraint,
 * Graph.getLegacyConnectionPoint, mxPerimeter.RectanglePerimeter, mxGraphView.getPerimeterPoint).
 */
const B = { x: 100, y: 200, w: 160, h: 80 };
const SQUARE = { x: 0, y: 0, w: 100, h: 100 };
const anchor = (
  edgeStyle: string,
  vertexStyle = "rounded=1;",
  end: "exit" | "entry" = "exit",
  b = B,
) => {
  const v = parseStyle(vertexStyle);
  return drawioAnchor(parseStyle(edgeStyle).map, end, { style: v.map, tokens: v.tokens }, b);
};
const codes = (r: { issues: { code: string }[] }) => r.issues.map((i) => i.code);

describe("connection point -> anchor", () => {
  it.each([
    ["exitX=0;exitY=0.5;", { side: "left", x: 0, y: 0.5 }],
    ["exitX=1;exitY=0.25;", { side: "right", x: 1, y: 0.25 }],
    ["exitX=0.75;exitY=0;", { side: "top", x: 0.75, y: 0 }],
    ["exitX=0.5;exitY=1;", { side: "bottom", x: 0.5, y: 1 }],
  ])("every side: %s", (style, expected) => {
    const r = anchor(style);
    expect(r).toEqual({ anchor: expected, issues: [] });
  });

  it("reads entryX/entryY for the target end", () => {
    expect(anchor("exitX=1;exitY=0.5;entryX=0;entryY=0.75;", undefined, "entry").anchor).toEqual({
      side: "left",
      x: 0,
      y: 0.75,
    });
  });

  it("no connection point: no anchor and no issue", () => {
    expect(anchor("edgeStyle=orthogonalEdgeStyle;")).toEqual({ issues: [] });
  });

  it("adds exitDx/exitDy (pixels) before projecting", () => {
    // right side at 1/4 height (220) + 10 px = 230 -> 30/80 = 0.375
    expect(anchor("exitX=1;exitY=0.25;exitDx=0;exitDy=10;").anchor).toEqual({
      side: "right",
      x: 1,
      y: 0.375,
    });
    // an outward Dx is projected back onto the side along the ray from the centre
    expect(anchor("exitX=1;exitY=0.5;exitDx=40;").anchor).toEqual({ side: "right", x: 1, y: 0.5 });
  });

  it("projects interior and outside points onto the frame along the ray from the centre", () => {
    // (0.75, 0.5) is inside: the ray from the centre goes right -> right middle
    expect(anchor("exitX=0.75;exitY=0.5;").anchor).toEqual({ side: "right", x: 1, y: 0.5 });
    // (2, 0.5) is outside on the right -> right middle
    expect(anchor("exitX=2;exitY=0.5;").anchor).toEqual({ side: "right", x: 1, y: 0.5 });
    // the centre itself: RectanglePerimeter takes alpha = 0 -> right middle
    expect(anchor("exitX=0.5;exitY=0.5;").anchor).toEqual({ side: "right", x: 1, y: 0.5 });
  });

  it("assigns corners like RectanglePerimeter does", () => {
    expect(anchor("exitX=1;exitY=0;").anchor).toEqual({ side: "right", x: 1, y: 0 });
    expect(anchor("exitX=0;exitY=0;").anchor).toEqual({ side: "top", x: 0, y: 0 });
    // strict comparisons in RectanglePerimeter: the boundary angle of this corner falls to bottom
    expect(anchor("exitX=0;exitY=1;").anchor).toEqual({ side: "bottom", x: 0, y: 1 });
    expect(anchor("exitX=1;exitY=1;").anchor).toEqual({ side: "bottom", x: 1, y: 1 });
  });

  it("exitPerimeter=0: a frame point is kept, an interior point is unsupported", () => {
    expect(anchor("exitX=0;exitY=0.25;exitPerimeter=0;").anchor).toEqual({
      side: "left",
      x: 0,
      y: 0.25,
    });
    const r = anchor("exitX=0.25;exitY=0.5;exitPerimeter=0;");
    expect(r.anchor).toBeUndefined();
    expect(codes(r)).toEqual(["drawio.anchor_unsupported"]);
    expect(r.issues[0]!.message).toContain("inside the shape");
  });

  it("perimeter values other than numeric 0 keep the projection (draw.io parses numbers only)", () => {
    expect(anchor("exitX=0.75;exitY=0.5;exitPerimeter=1;").anchor?.side).toBe("right");
    expect(anchor("exitX=0.75;exitY=0.5;exitPerimeter=false;").anchor?.side).toBe("right");
  });

  it("a half-specified point is ignored with a warning, as draw.io ignores it", () => {
    const r = anchor("exitX=1;");
    expect(r.anchor).toBeUndefined();
    expect(codes(r)).toEqual(["drawio.anchor_partial"]);
    expect(codes(anchor("entryY=0.5;", undefined, "entry"))).toEqual(["drawio.anchor_partial"]);
  });

  it("non-numeric coordinates are invalid; a non-numeric offset counts as 0", () => {
    const bad = anchor("exitX=left;exitY=0.5;");
    expect(bad.anchor).toBeUndefined();
    expect(codes(bad)).toEqual(["drawio.anchor_invalid"]);
    const off = anchor("exitX=1;exitY=0.5;exitDy=ten;");
    expect(off.anchor).toEqual({ side: "right", x: 1, y: 0.5 });
    expect(codes(off)).toEqual(["drawio.anchor_invalid"]);
  });
});

describe("rotation, flip and direction", () => {
  it("flips do not move a projected point (draw.io flips before and after projecting)", () => {
    expect(anchor("exitX=1;exitY=0.25;", "rounded=1;flipH=1;").anchor).toEqual({
      side: "right",
      x: 1,
      y: 0.25,
    });
    expect(anchor("exitX=0.5;exitY=1;", "flipV=1;").anchor).toEqual({
      side: "bottom",
      x: 0.5,
      y: 1,
    });
  });

  it("with exitPerimeter=0 flips mirror the point", () => {
    expect(anchor("exitX=1;exitY=0.25;exitPerimeter=0;", "flipH=1;").anchor).toEqual({
      side: "left",
      x: 0,
      y: 0.25,
    });
    expect(anchor("exitX=1;exitY=0.25;exitPerimeter=0;", "flipV=1;").anchor).toEqual({
      side: "right",
      x: 1,
      y: 0.75,
    });
  });

  it("rotation 180 turns the point around the centre", () => {
    expect(anchor("exitX=1;exitY=0.25;", "rotation=180;").anchor).toEqual({
      side: "left",
      x: 0,
      y: 0.75,
    });
  });

  it("rotation 90 on a square shape stays on the frame", () => {
    expect(anchor("exitX=1;exitY=0.25;", "rotation=90;", "exit", SQUARE).anchor).toEqual({
      side: "bottom",
      x: 0.75,
      y: 1,
    });
  });

  it("rotation 90 on a non-square shape, or 30 degrees, cannot be represented", () => {
    for (const rot of ["rotation=90;", "rotation=30;"]) {
      const r = anchor("exitX=1;exitY=0.25;", rot);
      expect(r.anchor).toBeUndefined();
      expect(codes(r)).toEqual(["drawio.anchor_unsupported"]);
      expect(r.issues[0]!.message).toContain("rotated");
    }
  });

  it("direction=west turns the point like rotation 180 (anchorPointDirection default)", () => {
    expect(anchor("exitX=1;exitY=0.25;", "direction=west;").anchor).toEqual({
      side: "left",
      x: 0,
      y: 0.75,
    });
    // anchorPointDirection=0: the direction is ignored for connection points
    expect(anchor("exitX=1;exitY=0.25;", "direction=west;anchorPointDirection=0;").anchor).toEqual({
      side: "right",
      x: 1,
      y: 0.25,
    });
  });

  it("direction=south on a square shape rotates by 90 degrees", () => {
    expect(anchor("exitX=1;exitY=0.25;", "direction=south;", "exit", SQUARE).anchor).toEqual({
      side: "bottom",
      x: 0.75,
      y: 1,
    });
  });
});

describe("perimeter shapes", () => {
  it("ellipse/rhombus: side midpoints are exact, other points are approximated with a warning", () => {
    expect(anchor("exitX=1;exitY=0.5;", "ellipse;whiteSpace=wrap;")).toEqual({
      anchor: { side: "right", x: 1, y: 0.5 },
      issues: [],
    });
    const r = anchor("exitX=0.85;exitY=0.15;", "rhombus;");
    expect(r.anchor).toBeDefined();
    expect(codes(r)).toEqual(["drawio.anchor_approximated"]);
    expect(codes(anchor("exitX=1;exitY=0.25;", "shape=ellipse;"))).toEqual([
      "drawio.anchor_approximated",
    ]);
    expect(codes(anchor("exitX=1;exitY=0.25;", "perimeter=ellipsePerimeter;"))).toEqual([
      "drawio.anchor_approximated",
    ]);
  });

  it("rectangular perimeters are exact", () => {
    expect(codes(anchor("exitX=1;exitY=0.25;", "shape=cylinder3;"))).toEqual([]);
    expect(codes(anchor("exitX=1;exitY=0.25;", "perimeter=rectanglePerimeter;"))).toEqual([]);
  });
});

// ---- through the importer ----
const model = (cells: string): string =>
  `<mxfile><diagram id="p" name="P"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells}</root></mxGraphModel></diagram></mxfile>`;
const v = (id: string, x: number, y = 0, extra = "", parent = "1"): string =>
  `<mxCell id="${id}" value="${id}" style="rounded=1;${extra}" vertex="1" parent="${parent}"><mxGeometry x="${x}" y="${y}" width="120" height="60" as="geometry"/></mxCell>`;
const e = (id: string, s: string, t: string, style: string): string =>
  `<mxCell id="${id}" style="${style}" edge="1" parent="1" source="${s}" target="${t}"><mxGeometry relative="1" as="geometry"/></mxCell>`;
function ok(r: ImportResult): CanonicalDocument {
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.document;
}

describe("importer: anchors on canonical connectors", () => {
  it("emits the current minor with fromAnchor/toAnchor", async () => {
    const d = ok(
      await importDrawio(
        model(
          v("a", 0) + v("b", 300) + e("x", "a", "b", "exitX=1;exitY=0.25;entryX=0;entryY=0.75;"),
        ),
      ),
    );
    expect(d.schemaMinor).toBe(4);
    expect(d.diagram.edges[0]).toMatchObject({
      fromAnchor: { side: "right", x: 1, y: 0.25 },
      toAnchor: { side: "left", x: 0, y: 0.75 },
    });
  });

  it("keeps direction and arrowheads; parallel and bidirectional connectors get their own anchors", async () => {
    const d = ok(
      await importDrawio(
        model(
          v("a", 0) +
            v("b", 300) +
            e(
              "x",
              "a",
              "b",
              "edgeStyle=orthogonalEdgeStyle;exitX=1;exitY=0.25;entryX=0;entryY=0.25;",
            ) +
            e(
              "y",
              "a",
              "b",
              "edgeStyle=orthogonalEdgeStyle;startArrow=classic;exitX=1;exitY=0.75;entryX=0;entryY=0.75;",
            ),
        ),
      ),
    );
    expect(d.diagram.edges.map((x) => [x.id, x.direction, x.fromAnchor?.y, x.toAnchor?.y])).toEqual(
      [
        ["x", "forward", 0.25, 0.25],
        ["y", "both", 0.75, 0.75],
      ],
    );
  });

  it("anchors relative to shapes nested in containers (absolute geometry)", async () => {
    const d = ok(
      await importDrawio(
        model(
          `<mxCell id="g" value="VPC" style="swimlane;" vertex="1" parent="1"><mxGeometry x="200" y="100" width="400" height="200" as="geometry"/></mxCell>` +
            v("a", 0) +
            v("b", 40, 60, "", "g") +
            e("x", "a", "b", "exitX=1;exitY=0.5;entryX=0;entryY=0.5;"),
        ),
      ),
    );
    expect(d.diagram.nodes.find((n) => n.id === "b")).toMatchObject({ x: 240, y: 160 });
    expect(d.diagram.edges[0]!.toAnchor).toEqual({ side: "left", x: 0, y: 0.5 });
  });

  it("supports wrapped connectors", async () => {
    const d = ok(
      await importDrawio(
        model(
          v("a", 0) +
            v("b", 300) +
            `<UserObject id="w" label="go"><mxCell style="exitX=0.5;exitY=1;entryX=0.5;entryY=1;" edge="1" parent="1" source="a" target="b"><mxGeometry relative="1" as="geometry"/></mxCell></UserObject>`,
        ),
      ),
    );
    expect(d.diagram.edges[0]).toMatchObject({
      id: "w",
      fromAnchor: { side: "bottom", x: 0.5, y: 1 },
      toAnchor: { side: "bottom", x: 0.5, y: 1 },
    });
  });

  it("missing connection points leave connectors exactly as before", async () => {
    const d = ok(
      await importDrawio(
        model(v("a", 0) + v("b", 300) + e("x", "a", "b", "edgeStyle=orthogonalEdgeStyle;")),
      ),
    );
    expect(Object.keys(d.diagram.edges[0]!)).not.toContain("fromAnchor");
    expect(Object.keys(d.diagram.edges[0]!)).not.toContain("toAnchor");
  });

  it("reports unrepresentable points on the connector and keeps the other end", async () => {
    const r = await importDrawio(
      model(
        v("a", 0, 0, "rotation=30;") +
          v("b", 300) +
          e("x", "a", "b", "exitX=1;exitY=0.25;entryX=0;entryY=0.5;"),
      ),
    );
    const d = ok(r);
    expect(d.diagram.edges[0]!.fromAnchor).toBeUndefined();
    expect(d.diagram.edges[0]!.toAnchor).toEqual({ side: "left", x: 0, y: 0.5 });
    expect(
      r.warnings.filter((w) => w.code === "drawio.anchor_unsupported").map((w) => w.source),
    ).toEqual(["x"]);
  });

  it("reports a custom jetty size on anchored orthogonal connectors", async () => {
    const r = await importDrawio(
      model(
        v("a", 0) +
          v("b", 300) +
          e("x", "a", "b", "edgeStyle=orthogonalEdgeStyle;jettySize=40;exitX=1;exitY=0.5;") +
          e("y", "a", "b", "edgeStyle=orthogonalEdgeStyle;jettySize=auto;exitX=1;exitY=0.25;"),
      ),
    );
    ok(r);
    expect(
      r.warnings.filter((w) => w.code === "drawio.jetty_size_ignored").map((w) => w.source),
    ).toEqual(["x"]);
  });

  it("the connection-points fixture imports every connector with its anchors", async () => {
    const xml = readFileSync(
      new URL("../../../fixtures/drawio/connection-points.drawio", import.meta.url),
      "utf8",
    );
    const r = await importDrawio(xml);
    const d = ok(r);
    expect(
      Object.fromEntries(d.diagram.edges.map((x) => [x.id, [x.routing, x.fromAnchor, x.toAnchor]])),
    ).toEqual({
      ortho: ["orthogonal", { side: "right", x: 1, y: 0.5 }, { side: "left", x: 0, y: 0.25 }],
      straight: ["straight", { side: "top", x: 0.25, y: 0 }, { side: "bottom", x: 0.5, y: 1 }],
      curved: ["curved", { side: "bottom", x: 0.75, y: 1 }, { side: "top", x: 0.5, y: 0 }],
      offset: ["orthogonal", { side: "right", x: 1, y: 0.375 }, { side: "left", x: 0, y: 0.5 }],
      parallel: ["orthogonal", { side: "right", x: 1, y: 0.875 }, { side: "left", x: 0, y: 0.875 }],
      wrapped: ["orthogonal", { side: "bottom", x: 0.5, y: 1 }, { side: "left", x: 0, y: 0.5 }],
    });
    expect(r.warnings.filter((w) => /anchor|jetty/.test(w.code))).toEqual([]);
  });
});
