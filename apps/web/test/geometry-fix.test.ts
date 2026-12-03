import { describe, expect, it } from "vitest";
import {
  validateCanonical,
  type CanonicalDocument,
  type CanonicalEdge,
  type CanonicalNode,
} from "@archflow/canonical-model";
import { analyzeGeometry, type GeometryFinding } from "../src/geometry.ts";
import { applyGeometryFix } from "../src/geometry-fix.ts";

const node = (id: string, x: number, y: number, extra: Partial<CanonicalNode> = {}) =>
  ({ id, label: id, kind: "service", x, y, w: 100, h: 60, ...extra }) as CanonicalNode;
const edge = (id: string, from: string, to: string, extra: Partial<CanonicalEdge> = {}) =>
  ({
    id,
    from,
    to,
    direction: "forward",
    arrowHead: "triangle",
    stroke: "solid",
    routing: "straight",
    ...extra,
  }) as CanonicalEdge;
const doc = (nodes: CanonicalNode[], edges: CanonicalEdge[] = []): CanonicalDocument => ({
  schema: "archflow/canonical@1",
  schemaMinor: 4,
  diagram: { id: "d", name: "d", nodes, edges, groups: [] },
});

const find = (d: CanonicalDocument, code: string): GeometryFinding => {
  const f = analyzeGeometry(d).find((x) => x.code === `layout.${code}`);
  if (!f) throw new Error(`no ${code}`);
  return f;
};

/** What a fix must never change. */
const semantics = (d: CanonicalDocument) => ({
  nodes: d.diagram.nodes.map(({ x: _x, y: _y, ...n }) => n),
  edges: d.diagram.edges.map(({ waypoints: _w, ...e }) => e),
  events: d.scenario?.events.filter((e) => e.type !== "note"),
  story: d.story,
});

function fixed(d: CanonicalDocument, code: string): { doc: CanonicalDocument; moved: string[] } {
  const copy = structuredClone(d);
  const finding = find(d, code);
  const r = applyGeometryFix(d, finding);
  expect(d).toEqual(copy); // pure
  if (!r.ok) throw new Error(r.reason);
  expect(validateCanonical(r.doc).ok).toBe(true);
  expect(semantics(r.doc)).toEqual(semantics(d));
  expect(analyzeGeometry(r.doc).map((f) => f.id)).not.toContain(finding.id);
  expect(applyGeometryFix(d, finding)).toEqual(r); // deterministic
  return r;
}

const at = (d: CanonicalDocument, id: string) => {
  const n = d.diagram.nodes.find((x) => x.id === id)!;
  return [n.x, n.y];
};

describe("geometry fixes", () => {
  it("move-into-view translates the whole diagram by one offset", () => {
    const d = doc(
      [node("a", -50, 10, { groupId: "g" }), node("b", 200, 10)],
      [edge("e", "a", "b", { routing: "orthogonal", waypoints: [{ x: 100, y: 40 }] })],
    );
    d.diagram.groups = [{ id: "g", label: "G", frame: { x: -60, y: 0, w: 130, h: 90 } }];
    d.scenario = {
      id: "s",
      durationMs: 2000,
      flows: [],
      events: [{ type: "note", id: "n", t: 0, durationMs: 500, text: "hi", x: 5, y: 100 }],
    };
    const r = fixed(d, "node_outside_canvas");
    // smallest x was the frame's -60: margin 20 gives +80; y was never negative
    expect(at(r.doc, "a")).toEqual([30, 10]);
    expect(at(r.doc, "b")).toEqual([280, 10]);
    expect(r.doc.diagram.edges[0]!.waypoints).toEqual([{ x: 180, y: 40 }]);
    expect(r.doc.diagram.groups[0]!.frame).toEqual({ x: 20, y: 0, w: 130, h: 90 });
    expect(r.doc.scenario!.events[0]).toMatchObject({ x: 85, y: 100 });
    expect(r.moved).toEqual(["a", "b"]);
  });

  it("separate moves one component by the smallest amount", () => {
    const d = doc([node("a", 0, 0), node("b", 80, 10)]);
    const r = fixed(d, "node_overlap");
    expect(r.moved).toEqual(["b"]);
    expect(at(r.doc, "a")).toEqual([0, 0]);
    expect(at(r.doc, "b")).toEqual([112, 10]); // 32 px right beats 62 px down
    expect(analyzeGeometry(r.doc)).toEqual([]);
  });

  it("separate keeps orthogonal connectors axis-aligned and notes in place", () => {
    const d = doc(
      [node("a", 0, 0), node("b", 20, 40), node("c", 300, 40)],
      [
        edge("e", "b", "c", {
          routing: "orthogonal",
          waypoints: [
            { x: 200, y: 80 },
            { x: 200, y: 70 },
          ],
        }),
      ],
    );
    d.scenario = {
      id: "s",
      durationMs: 2000,
      flows: [],
      events: [{ type: "note", id: "n", t: 0, durationMs: 500, text: "hi", x: 5, y: 200 }],
    };
    const r = fixed(d, "node_overlap");
    expect(r.moved).toEqual(["b"]);
    expect(at(r.doc, "b")).toEqual([20, 72]);
    // the bend that carries the connector out of b follows it; the one into c stays
    expect(r.doc.diagram.edges[0]!.waypoints).toEqual([
      { x: 200, y: 112 },
      { x: 200, y: 70 },
    ]);
    expect(r.doc.scenario!.events).toEqual(d.scenario.events);
  });

  it("align moves the less connected component onto the other's centre line", () => {
    const d = doc(
      [node("a", 0, 0), node("b", 200, 4), node("c", 400, 4)],
      [edge("e1", "a", "b"), edge("e2", "b", "c")],
    );
    const r = fixed(d, "misaligned");
    expect(r.moved).toEqual(["a"]);
    expect(at(r.doc, "a")).toEqual([0, 4]);
  });

  it("align keeps a straight orthogonal line that still meets both components", () => {
    const d = doc(
      [node("a", 0, 0), node("b", 200, 4)],
      [edge("e", "a", "b", { routing: "orthogonal", waypoints: [{ x: 150, y: 30 }] })],
    );
    const r = fixed(d, "misaligned");
    expect(r.moved).toEqual(["b"]);
    expect(r.doc.diagram.edges[0]!.waypoints).toEqual([{ x: 150, y: 30 }]);
  });

  it("refuses a finding that is gone, or has no fix", () => {
    const d = doc([node("a", 0, 0), node("b", 80, 10)]);
    const overlapping = find(d, "node_overlap");
    const r = fixed(d, "node_overlap");
    expect(applyGeometryFix(r.doc, overlapping)).toMatchObject({ ok: false });
    const tight = doc([node("a", 0, 0), node("b", 105, 0)]);
    expect(applyGeometryFix(tight, find(tight, "tight_spacing"))).toMatchObject({ ok: false });
  });

  it("refuses when the document is invalid", () => {
    const d = doc([node("a", 0, 0), node("b", 80, 10)], [edge("e", "a", "ghost")]);
    expect(applyGeometryFix(d, find(d, "node_overlap"))).toMatchObject({
      ok: false,
      reason: expect.stringContaining("validation") as string,
    });
  });

  it("refuses when every movement would leave the component's group", () => {
    const d = doc([node("a", 0, 0, { groupId: "g" }), node("b", 10, 5, { groupId: "g" })]);
    d.diagram.groups = [{ id: "g", label: "G", frame: { x: 0, y: 0, w: 120, h: 70 } }];
    expect(applyGeometryFix(d, find(d, "node_overlap"))).toMatchObject({ ok: false });
  });

  it("refuses when the result would not be a valid document", () => {
    const d = doc([node("a", -10, 0), node("b", 100_000, 0)]);
    expect(applyGeometryFix(d, find(d, "node_outside_canvas"))).toMatchObject({
      ok: false,
      reason: expect.stringContaining("not be valid") as string,
    });
  });

  it("chooses another direction rather than introduce a new warning", () => {
    // moving b right (the shortest way) would land on c
    const d = doc([node("a", 0, 0), node("b", 80, 10), node("c", 190, 10)]);
    const r = fixed(d, "node_overlap");
    expect(analyzeGeometry(r.doc).filter((f) => f.severity !== "info")).toEqual([]);
    expect(at(r.doc, "c")).toEqual([190, 10]);
  });
});
