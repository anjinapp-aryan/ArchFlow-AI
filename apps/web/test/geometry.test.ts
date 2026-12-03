import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import type { CanonicalDocument, CanonicalEdge, CanonicalNode } from "@archflow/canonical-model";
import {
  CROSSINGS_MIN,
  GEOMETRY_CODES,
  LONG_CONNECTOR_MIN_PX,
  MAX_FINDINGS_PER_CODE,
  MIN_SPACING_PX,
  MISALIGN_MAX_PX,
  analyzeGeometry,
  type GeometryFinding,
} from "../src/geometry.ts";
import { prepare } from "../src/pipeline.ts";
import type { Sample } from "../src/samples.ts";

/** samples.ts imports its fixtures as text, which only the app's bundler does: bundle it here. */
async function samples(): Promise<Sample[]> {
  const out = await build({
    entryPoints: [fileURLToPath(new URL("../src/samples.ts", import.meta.url))],
    bundle: true,
    write: false,
    format: "esm",
    loader: { ".txt": "text", ".mmd": "text", ".drawio": "text", ".puml": "text" },
  });
  const url = `data:text/javascript;base64,${Buffer.from(out.outputFiles[0]!.text).toString("base64")}`;
  return ((await import(/* @vite-ignore */ url)) as { SAMPLES: Sample[] }).SAMPLES;
}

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

const of = (d: CanonicalDocument, code: string): GeometryFinding[] =>
  analyzeGeometry(d).filter((f) => f.code === `layout.${code}`);
const ids = (d: CanonicalDocument, code: string): string[] => of(d, code).map((f) => f.id);

describe("geometry diagnostics", () => {
  it("a tidy diagram has no findings", () => {
    const d = doc([node("a", 0, 0), node("b", 200, 0)], [edge("e", "a", "b")]);
    expect(analyzeGeometry(d)).toEqual([]);
  });

  it("catalogue: unique codes, all in the layout namespace", () => {
    expect(new Set(GEOMETRY_CODES).size).toBe(GEOMETRY_CODES.length);
    expect(GEOMETRY_CODES.every((c) => c.startsWith("layout."))).toBe(true);
  });

  it("invalid_geometry: bad sizes and positions, not a tiny but positive one", () => {
    for (const bad of [{ w: 0 }, { h: -1 }, { x: Number.NaN }, { y: Infinity }])
      expect(of(doc([node("a", 0, 0, bad)]), "invalid_geometry")).toMatchObject([
        { severity: "error", nodes: ["a"] },
      ]);
    expect(ids(doc([node("a", 0, 0, { w: 100, h: 1 })]), "invalid_geometry")).toEqual([]);
  });

  it("invalid_geometry: zero-length connector and non-finite bend", () => {
    const same = doc(
      [node("a", 0, 0), node("b", 0, 0)],
      [edge("e", "a", "b", { direction: "none" })],
    );
    expect(ids(same, "invalid_geometry")).toEqual(["layout.invalid_geometry:e"]);
    const nan = doc(
      [node("a", 0, 0), node("b", 200, 0)],
      [edge("e", "a", "b", { routing: "orthogonal", waypoints: [{ x: Number.NaN, y: 30 }] })],
    );
    expect(of(nan, "invalid_geometry")).toMatchObject([{ severity: "error", edges: ["e"] }]);
  });

  it("invalid_geometry: diagonal orthogonal segment, not a rounding difference", () => {
    const make = (y: number) =>
      doc(
        [node("a", 0, 0), node("b", 300, 0)],
        [
          edge("e", "a", "b", {
            routing: "orthogonal",
            waypoints: [
              { x: 150, y: 30 },
              { x: 200, y },
            ],
          }),
        ],
      );
    expect(ids(make(45), "invalid_geometry")).toEqual(["layout.invalid_geometry:e"]);
    expect(ids(make(30.4), "invalid_geometry")).toEqual([]);
  });

  it("missing_endpoint: unknown ends and self loops, without throwing", () => {
    const d = doc(
      [node("a", 0, 0)],
      [edge("e1", "a", "ghost"), edge("e2", "a", "a"), edge("e3", "x", "y")],
    );
    expect(ids(d, "missing_endpoint")).toEqual([
      "layout.missing_endpoint:a,e1",
      "layout.missing_endpoint:a,e2",
      "layout.missing_endpoint:e3",
    ]);
    expect(of(d, "missing_endpoint")[0]!.severity).toBe("error");
  });

  it("node_outside_canvas: negative coordinates only", () => {
    expect(of(doc([node("a", -1, 0)]), "node_outside_canvas")).toMatchObject([
      { severity: "info", fix: "move-into-view" },
    ]);
    expect(ids(doc([node("a", 0, 0)]), "node_outside_canvas")).toEqual([]);
  });

  it("node_overlap: area overlap, not touching", () => {
    const d = doc([node("b", 99, 0), node("a", 0, 0)]);
    expect(of(d, "node_overlap")).toMatchObject([
      { id: "layout.node_overlap:a,b", severity: "warning", fix: "separate", nodes: ["a", "b"] },
    ]);
    expect(ids(doc([node("a", 0, 0), node("b", 100, 0)]), "node_overlap")).toEqual([]);
    expect(ids(doc([node("a", 0, 0), node("b", 100, 60)]), "node_overlap")).toEqual([]);
  });

  it("tight_spacing: closer than the minimum, not exactly at it", () => {
    const at = (gap: number) => doc([node("a", 0, 0), node("b", 100 + gap, 0)]);
    expect(ids(at(0), "tight_spacing")).toEqual(["layout.tight_spacing:a,b"]);
    expect(ids(at(MIN_SPACING_PX - 1), "tight_spacing")).toHaveLength(1);
    expect(ids(at(MIN_SPACING_PX), "tight_spacing")).toEqual([]);
  });

  it("edge_through_node: straight and diagonal paths; passing by and curves are not", () => {
    const row = (y: number, routing: CanonicalEdge["routing"] = "straight") =>
      doc(
        [node("a", 0, 0), node("b", 400, 0), node("m", 200, y)],
        [edge("e", "a", "b", { routing })],
      );
    expect(ids(row(0), "edge_through_node")).toEqual(["layout.edge_through_node:e,m"]);
    expect(ids(row(30), "edge_through_node")).toEqual([]); // the line runs along the top side
    expect(ids(row(0, "curved"), "edge_through_node")).toEqual([]);
    // diagonal: the bounding box covers the component, the line does not
    const diagonal = (x: number, y: number) =>
      doc([node("a", 0, 0), node("b", 600, 600), node("m", x, y)], [edge("e", "a", "b")]);
    expect(ids(diagonal(300, 300), "edge_through_node")).toHaveLength(1);
    expect(ids(diagonal(450, 100), "edge_through_node")).toEqual([]);
  });

  const labelled = (extra: CanonicalNode[] = [], second?: number) => {
    const nodes = [node("a", 0, 0), node("b", 400, 0), ...extra];
    const e = (id: string, pos: number) =>
      edge(id, "a", "b", { label: "reads orders", labelPos: pos, labelOffset: 12 });
    return doc(nodes, [e("e1", 0.5), ...(second === undefined ? [] : [e("e2", second)])]);
  };

  it("label_overlap: on a component and on another label, not when clear", () => {
    expect(ids(labelled(), "label_overlap")).toEqual([]);
    expect(ids(labelled([node("m", 200, -40)]), "label_overlap")).toEqual([
      "layout.label_overlap:e1,m",
    ]);
    expect(ids(labelled([node("m", 200, -90)]), "label_overlap")).toEqual([]);
    expect(ids(labelled([], 0.52), "label_overlap")).toEqual(["layout.label_overlap:e1,e2"]);
    expect(ids(labelled([], 0.95), "label_overlap").filter((i) => i.endsWith("e1,e2"))).toEqual([]);
  });

  it("excessive_crossings: one summary above the threshold only", () => {
    const grid = (n: number) => {
      const nodes: CanonicalNode[] = [];
      const edges: CanonicalEdge[] = [];
      for (let i = 0; i < n; i++) {
        nodes.push(node(`l${i}`, 0, i * 100), node(`r${i}`, 600, (n - 1 - i) * 100));
        edges.push(edge(`e${i}`, `l${i}`, `r${i}`));
      }
      return doc(nodes, edges);
    };
    // reversed order: the lines meet in one point region; offsets make each pair cross
    const spread = (n: number) => {
      const d = grid(n);
      d.diagram.nodes.forEach((x) => {
        if (x.id.startsWith("r")) x.x += Number(x.id.slice(1)) * 17;
      });
      return d;
    };
    expect(CROSSINGS_MIN).toBe(10);
    expect(ids(spread(5), "excessive_crossings")).toEqual([]); // 10 crossings: at the threshold
    expect(of(spread(6), "excessive_crossings")).toMatchObject([
      { id: "layout.excessive_crossings:diagram", severity: "warning" },
    ]);
  });

  it("long_connector: far above the median and the floor", () => {
    const d = (far: number) =>
      doc(
        [node("a", 0, 0), node("b", 200, 0), node("c", 400, 0), node("f", 0, far)],
        [edge("e1", "a", "b"), edge("e2", "b", "c"), edge("e3", "a", "f")],
      );
    expect(ids(d(LONG_CONNECTOR_MIN_PX + 200), "long_connector")).toEqual([
      "layout.long_connector:e3",
    ]);
    expect(ids(d(400), "long_connector")).toEqual([]);
  });

  it("misaligned: connected components a few px off, in a row or a column", () => {
    const row = (dy: number) => doc([node("a", 0, 0), node("b", 200, dy)], [edge("e", "a", "b")]);
    expect(of(row(4), "misaligned")).toMatchObject([{ severity: "info", fix: "align" }]);
    expect(ids(row(1), "misaligned")).toEqual([]);
    expect(ids(row(MISALIGN_MAX_PX + 1), "misaligned")).toEqual([]);
    expect(
      ids(doc([node("a", 0, 0), node("b", 3, 200)], [edge("e", "a", "b")]), "misaligned"),
    ).toHaveLength(1);
    expect(ids(doc([node("a", 0, 0), node("b", 200, 4)]), "misaligned")).toEqual([]);
  });

  it("text_overflow: only when the smallest title does not fit; honours the measurer", () => {
    const long = "An extraordinarily long component title that cannot fit";
    expect(ids(doc([node("a", 0, 0, { label: long })]), "text_overflow")).toEqual([
      "layout.text_overflow:a",
    ]);
    // too wide at 15 px (room is 50) but fine at the minimum size
    expect(ids(doc([node("a", 0, 0, { label: "Orders" })]), "text_overflow")).toEqual([]);
    const d = doc([node("a", 0, 0)]);
    expect(analyzeGeometry(d, { measureTitle: () => 51 }).map((f) => f.code)).toEqual([
      "layout.text_overflow",
    ]);
    expect(analyzeGeometry(d, { measureTitle: () => 50 })).toEqual([]);
  });

  it("is deterministic, independent of input order, sorted and non-mutating", () => {
    const nodes = [node("c", -20, 0), node("a", 0, 0), node("b", 50, 0)];
    const edges = [edge("e2", "a", "nope"), edge("e1", "a", "c")];
    const d = doc(nodes, edges);
    const copy = structuredClone(d);
    const first = analyzeGeometry(d);
    expect(analyzeGeometry(d)).toEqual(first);
    expect(analyzeGeometry(doc([...nodes].reverse(), [...edges].reverse()))).toEqual(first);
    expect(d).toEqual(copy);
    const rank = { error: 0, warning: 1, info: 2 };
    const keys = first.map((f) => `${rank[f.severity]} ${f.code} ${f.id}`);
    expect(keys).toEqual([...keys].sort());
    expect(new Set(first.map((f) => f.id)).size).toBe(first.length);
  });

  it("keeps ids unique when a component and a connector share an id", () => {
    const d = doc(
      [node("x", 0, 0, { w: 0 }), node("b", 200, 0), node("c", 200, 200)],
      [edge("x", "b", "c", { routing: "orthogonal", waypoints: [{ x: Number.NaN, y: 0 }] })],
    );
    expect(ids(d, "invalid_geometry")).toEqual([
      "layout.invalid_geometry:x",
      "layout.invalid_geometry:x#2",
    ]);
  });

  it("caps findings per code and stays quick on a large stacked diagram", () => {
    const nodes = Array.from({ length: 500 }, (_, i) => node(`n${i}`, (i % 25) * 90, i));
    const edges = Array.from({ length: 1500 }, (_, i) =>
      edge(`e${i}`, `n${i % 500}`, `n${(i * 7 + 1) % 500}`),
    );
    const found = analyzeGeometry(doc(nodes, edges));
    for (const code of GEOMETRY_CODES)
      expect(found.filter((f) => f.code === code).length).toBeLessThanOrEqual(
        MAX_FINDINGS_PER_CODE,
      );
    expect(found.filter((f) => f.code === "layout.node_overlap")).toHaveLength(
      MAX_FINDINGS_PER_CODE,
    );
  }, 30_000);

  it("built-in samples: no errors", async () => {
    const summary: Record<string, string> = {};
    const all = await samples();
    expect(all.length).toBeGreaterThan(0);
    for (const s of all) {
      const p = await prepare(s.kind, s.text, s.options);
      if (!p.ok) throw new Error(`${s.id}: ${JSON.stringify(p.issues)}`);
      const found = analyzeGeometry(p.document);
      expect(
        found.filter((f) => f.severity === "error"),
        s.id,
      ).toEqual([]);
      const tally = (severity: string) => found.filter((f) => f.severity === severity);
      summary[s.id] =
        `warnings ${tally("warning").length}, info ${tally("info").length}` +
        found.map((f) => `\n  ${f.severity} ${f.id}`).join("");
    }
    console.log(
      Object.entries(summary)
        .map(([k, v]) => `${k}: ${v}`)
        .join("\n"),
    );
  });
});
