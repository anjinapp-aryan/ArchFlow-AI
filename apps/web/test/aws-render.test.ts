import { describe, expect, it } from "vitest";
import { AWS_FIXTURE_IDS, buildAwsFixture, type AwsFixtureId } from "@archflow/aws-architecture";
import { layoutAwsScene, awsMode, badgePoint, fitIcon, svgAspect } from "../src/aws-render.ts";
import { containersSvg, tilesSvg, xml, base64Utf8 } from "../src/export-image.ts";
import { decodeDisplayList } from "../src/display-items.ts";
import { needsAwsLayout, prepare } from "../src/pipeline.ts";

// deterministic metric: 6 px per character at 12 px
const measure = (t: string, px: number): number => t.length * px * 0.5;
const empty = { data: Float64Array.of(1, 0), strings: new Uint8Array() };

const rectsOverlap = (a: { x: number; y: number; w: number; h: number }, b: typeof a): boolean =>
  a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 && a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5;

describe.each(AWS_FIXTURE_IDS.map((id) => [id as AwsFixtureId]))("AWS fixture %s", (id) => {
  const fixture = buildAwsFixture(id);

  it("goes through the pipeline into engine JSON without errors", async () => {
    const r = await prepare("json", JSON.stringify(fixture), {}, undefined, { theme: "light" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.issues.filter((i) => i.level === "error")).toEqual([]);
    const engine = JSON.parse(r.engineJson) as {
      nodes: { id: string; label: string; style?: { showIcon?: boolean } }[];
    };
    const services = new Set(
      fixture.diagram.nodes.filter((n) => n.service !== undefined).map((n) => n.id),
    );
    for (const n of engine.nodes)
      if (services.has(n.id)) {
        expect(n.label).toBe("");
        expect(n.style?.showIcon).toBe(false);
      }
  });

  it("lays out one tile per service, one frame per typed group, a badge per step", () => {
    const L = layoutAwsScene(fixture, measure);
    expect(L.tiles).toHaveLength(fixture.diagram.nodes.filter((n) => n.service).length);
    expect(L.containers).toHaveLength(fixture.diagram.groups.filter((g) => g.kind).length);
    expect(L.badges).toHaveLength(fixture.diagram.edges.filter((e) => e.step).length);
    expect(L.missingIcons).toEqual([]);
    expect(L.bounds).toBeDefined();
    for (const c of L.containers) {
      expect(L.bounds![0]).toBeLessThanOrEqual(c.frame.x);
      expect(L.bounds![0] + L.bounds![2]).toBeGreaterThanOrEqual(c.frame.x + c.frame.w);
    }
  });

  it("keeps labels clear of each other and of icons", () => {
    const L = layoutAwsScene(fixture, measure);
    for (const a of L.tiles)
      for (const b of L.tiles) {
        if (a === b) continue;
        for (const la of a.lineBoxes) {
          expect(rectsOverlap(la, b.iconBox), `${a.id} label on ${b.id} icon`).toBe(false);
          for (const lb of b.lineBoxes) expect(rectsOverlap(la, lb)).toBe(false);
        }
      }
  });

  it("serialises to SVG with one image per icon, no script and no external reference", () => {
    const L = layoutAwsScene(fixture, measure);
    const scene = { doc: fixture, layout: L };
    const svg = containersSvg(L, "light") + tilesSvg(scene, empty, 0, "light", "#ffffff");
    const services = L.tiles.length;
    const groupIcons = L.containers.filter((c) => c.icon).length;
    expect(svg.match(/<image /g)).toHaveLength(services + groupIcons);
    expect(svg.match(/data-aws-service=/g)).toHaveLength(services);
    expect(svg.match(/data-aws-group=/g)).toHaveLength(L.containers.length);
    expect(svg).not.toMatch(/<script|onload=|onclick=|href="https?:/i);
    expect(svg.match(/href="/g)!.every((_, i, a) => a.length > i)).toBe(true);
    expect(svg).not.toMatch(/href="(?!data:image\/svg\+xml;base64,)/);
  });
});

describe("helpers", () => {
  it("chooses the AWS look from the background", () => {
    expect(awsMode("#f6f8fc")).toBe("light");
    expect(awsMode("#0a111f")).toBe("dark");
    expect(awsMode("#0a111f", "light")).toBe("light");
  });
  it("detects documents that still need the reference layout", () => {
    const fixture = buildAwsFixture("A");
    expect(needsAwsLayout(fixture)).toBe(false);
    const flat = structuredClone(fixture);
    for (const n of flat.diagram.nodes) {
      n.x = 0;
      n.y = 0;
    }
    expect(needsAwsLayout(flat)).toBe(true);
  });
  it("fits icons with their aspect ratio", () => {
    expect(svgAspect('<svg viewBox="0 0 64 32">')).toBe(2);
    const r = fitIcon({ x: 0, y: 0, w: 48, h: 48 }, 2);
    expect([r.w, r.h, r.y]).toEqual([48, 24, 12]);
  });
  it("places a badge beside a labelled horizontal connector and on an unlabelled one", () => {
    const pts = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
    ];
    expect(badgePoint(pts)).toEqual({ x: 50, y: 0 });
    const p = badgePoint(pts, { pos: 0.5, off: 10 });
    expect(p.x).toBe(50);
    expect(p.y).toBeGreaterThan(0);
  });
  it("escapes XML and encodes base64 UTF-8", () => {
    expect(xml('<a & "b">')).toBe("&lt;a &amp; &quot;b&quot;&gt;");
    expect(base64Utf8("é")).toBe("w6k=");
  });
  it("decodes an empty display list", () => {
    expect(decodeDisplayList(empty)).toEqual([]);
  });
});
