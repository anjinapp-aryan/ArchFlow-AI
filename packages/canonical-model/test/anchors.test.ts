import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ANCHOR_SIDES,
  CANONICAL_SCHEMA_MINOR,
  PORT_GAP,
  anchorOnSide,
  anchorPort,
  enginePath,
  parseCanonical,
  validateCanonical,
  type Anchor,
} from "../src/index.ts";

/** Canonical minor 3: optional connector anchors (`fromAnchor` / `toAnchor`). */
const doc = (edge: Record<string, unknown>): Record<string, unknown> => ({
  schema: "archflow/canonical@1",
  schemaMinor: 3,
  diagram: {
    id: "d",
    name: "d",
    nodes: [
      { id: "a", label: "A", x: 0, y: 0, w: 100, h: 50 },
      { id: "b", label: "B", x: 300, y: 0, w: 100, h: 50 },
    ],
    edges: [{ id: "e", from: "a", to: "b", ...edge }],
  },
});
const codes = (r: ReturnType<typeof validateCanonical>): string[] =>
  r.ok ? [] : r.errors.map((e) => e.code);

describe("anchor schema (minor 3)", () => {
  it("is the current minor", () => {
    expect(CANONICAL_SCHEMA_MINOR).toBe(4);
    expect(ANCHOR_SIDES).toEqual(["top", "right", "bottom", "left"]);
  });

  it.each<[string, Anchor]>([
    ["left middle", { side: "left", x: 0, y: 0.5 }],
    ["right quarter", { side: "right", x: 1, y: 0.25 }],
    ["top corner", { side: "top", x: 0, y: 0 }],
    ["bottom end", { side: "bottom", x: 1, y: 1 }],
  ])("accepts %s", (_n, anchor) => {
    const r = validateCanonical(doc({ fromAnchor: anchor, toAnchor: anchor }));
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(r.value.diagram.edges[0]).toMatchObject({ fromAnchor: anchor, toAnchor: anchor });
  });

  it.each<[string, unknown]>([
    ["x above 1", { side: "right", x: 1.5, y: 0.5 }],
    ["negative y", { side: "left", x: 0, y: -0.1 }],
    ["unknown side", { side: "middle", x: 0.5, y: 0.5 }],
    ["missing side", { x: 0, y: 0.5 }],
    ["extra key", { side: "left", x: 0, y: 0.5, dx: 3 }],
    ["string coordinate", { side: "left", x: "0", y: 0.5 }],
    ["not finite", { side: "left", x: 0, y: Number.NaN }],
  ])("rejects %s structurally", (_n, anchor) => {
    const r = validateCanonical(doc({ fromAnchor: anchor }));
    expect(r.ok).toBe(false);
    expect(codes(r).every((c) => c.startsWith("schema."))).toBe(true);
  });

  it.each<[string, Anchor]>([
    ["left side with x != 0", { side: "left", x: 0.2, y: 0.5 }],
    ["right side with x != 1", { side: "right", x: 0.5, y: 0.5 }],
    ["top side with y != 0", { side: "top", x: 0.5, y: 1 }],
    ["bottom side with y != 1", { side: "bottom", x: 0.5, y: 0 }],
  ])("rejects a point off its side: %s", (_n, anchor) => {
    const r = validateCanonical(doc({ toAnchor: anchor }));
    expect(codes(r)).toEqual(["edge.anchor_off_side"]);
    if (!r.ok) expect(r.errors[0]!.path).toBe("/diagram/edges/0/toAnchor");
  });

  it("documents without anchors are unchanged by validation", () => {
    const r = validateCanonical(doc({}));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.diagram.edges[0]!.fromAnchor).toBeUndefined();
      expect(Object.keys(r.value.diagram.edges[0]!)).not.toContain("toAnchor");
    }
  });

  it("round-trips through JSON serialization and parsing", () => {
    const input = doc({
      routing: "orthogonal",
      fromAnchor: { side: "right", x: 1, y: 0.375 },
      toAnchor: { side: "top", x: 0.125, y: 0 },
    });
    const first = parseCanonical(input);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const again = parseCanonical(JSON.parse(JSON.stringify(first.value)));
    expect(again.ok && again.value).toEqual(first.value);
    expect(first.value.diagram.edges[0]).toMatchObject({
      fromAnchor: { side: "right", x: 1, y: 0.375 },
      toAnchor: { side: "top", x: 0.125, y: 0 },
    });
  });

  it("a minor-2 document migrates to the current minor and keeps every connector as it was", () => {
    const raw = JSON.parse(
      readFileSync(
        new URL("../../../fixtures/scenarios/order-flow.canonical.json", import.meta.url),
        "utf8",
      ),
    ) as Record<string, unknown>;
    const v2 = validateCanonical({ ...raw, schemaMinor: 2 });
    const v3 = parseCanonical({ ...raw, schemaMinor: 2 });
    expect(v2.ok && v3.ok).toBe(true);
    if (!v2.ok || !v3.ok) return;
    expect(v3.value.schemaMinor).toBe(4);
    expect(v3.value.diagram.edges).toEqual(v2.value.diagram.edges);
  });
});

describe("anchor geometry", () => {
  const r = { x: 100, y: 200, w: 80, h: 40 };

  it("anchorOnSide checks the side coordinate", () => {
    expect(anchorOnSide({ side: "left", x: 0, y: 0.3 })).toBe(true);
    expect(anchorOnSide({ side: "bottom", x: 0.3, y: 1 })).toBe(true);
    expect(anchorOnSide({ side: "top", x: 0.3, y: 1 })).toBe(false);
  });

  it("the engine port is the anchored frame point, PORT_GAP outside its side", () => {
    expect(PORT_GAP).toBe(4);
    expect(anchorPort(r, { side: "left", x: 0, y: 0.25 })).toEqual({ x: 96, y: 210 });
    expect(anchorPort(r, { side: "right", x: 1, y: 0.5 })).toEqual({ x: 184, y: 220 });
    expect(anchorPort(r, { side: "top", x: 0.75, y: 0 })).toEqual({ x: 160, y: 196 });
    expect(anchorPort(r, { side: "bottom", x: 0.5, y: 1 })).toEqual({ x: 140, y: 244 });
  });

  it("enginePath starts and ends at explicit ports (engine: raw_start = port)", () => {
    const to = { x: 400, y: 200, w: 80, h: 40 };
    const from = anchorPort(r, { side: "right", x: 1, y: 0.25 });
    const end = anchorPort(to, { side: "left", x: 0, y: 0.75 });
    const pts = enginePath(
      r,
      to,
      [
        { x: 300, y: 210 },
        { x: 300, y: 230 },
      ],
      false,
      false,
      {
        from,
        to: end,
      },
    );
    expect(pts[0]).toEqual(from);
    expect(pts[pts.length - 1]).toEqual(end);
  });
});
