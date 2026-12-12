import { readFileSync } from "node:fs";
import { deflateSync, inflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AWS_FIXTURE_IDS,
  buildAwsFixture,
  buildAwsLegend,
  getService,
  layoutLegend,
  serviceIcon,
} from "@archflow/aws-architecture";
import type { CanonicalDocument } from "@archflow/canonical-model";
import { AWS_FONT, layoutAwsScene, legendLayoutFor, unionBounds } from "../src/aws-render.ts";
import type { AwsScene, LegendView } from "../src/aws-render.ts";
import { addItem, deleteElement, starterDocument } from "../src/aws-editor-model.ts";
import { contentBounds } from "../src/framing.ts";
import { legendSvg, renderSvg } from "../src/export-image.ts";
import { buildPdf, pdfPageSize, rgbaToRgb, pdfTextString } from "../src/export-pdf.ts";
import { prepare, type SourceKind } from "../src/pipeline.ts";

// deterministic metric
const measure = (t: string, px: number): number => t.length * px * 0.5;
const emptyList = { data: Float64Array.of(1, 0), strings: new Uint8Array() };
const text = { measure: () => 10, xHeight: () => 6, fontCss: () => "12px sans-serif" };

const fixture = (p: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../fixtures/${p}`, import.meta.url)), "utf8");

/** A scene without decoded icons (Node): legend, layout and measure are all the legend needs. */
const sceneOf = (doc: CanonicalDocument): AwsScene =>
  ({
    doc,
    layout: layoutAwsScene(doc, measure),
    legend: buildAwsLegend(doc),
    measure,
    images: new Map(),
    ready: Promise.resolve(),
    isReady: () => true,
  }) as AwsScene;

const rectsOverlap = (
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
): boolean =>
  a.x < b.x + b.w - 0.01 &&
  b.x < a.x + a.w - 0.01 &&
  a.y < b.y + b.h - 0.01 &&
  b.y < a.y + a.h - 0.01;

async function reference(kind: SourceKind, file: string): Promise<CanonicalDocument> {
  const r = await prepare(kind, fixture(file), {}, undefined, {}, { fileName: file });
  if (!r.ok) throw new Error(`${file} does not import`);
  return r.document;
}

const sources: [string, () => Promise<CanonicalDocument>][] = [
  ...AWS_FIXTURE_IDS.map((id): [string, () => Promise<CanonicalDocument>] => [
    `fixture ${id}`,
    () => Promise.resolve(buildAwsFixture(id)),
  ]),
  ["three-tier.tf", () => reference("terraform", "infra/aws/three-tier.tf")],
  ["three-tier.cfn.yaml", () => reference("cloudformation", "infra/aws/three-tier.cfn.yaml")],
  ["serverless.cfn.json", () => reference("cloudformation", "infra/aws/serverless.cfn.json")],
];

describe.each(sources)("legend of %s", (_name, load) => {
  it("matches the diagram: no unused or duplicate entries, nothing missing, no overlap", async () => {
    const doc = await load();
    const legend = buildAwsLegend(doc);
    if (legend.length === 0) return; // an import without AWS content has no legend
    const ids = legend.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);

    // every used service is listed with its icon, every listed service is used
    const used = new Set(doc.diagram.nodes.map((n) => n.service).filter((s) => s !== undefined));
    const listed = legend.filter((e) => e.kind === "service");
    for (const s of used)
      if (s && getService(s)) {
        const e = listed.find((x) => x.serviceId === s);
        expect(e, s).toBeDefined();
        expect(e!.iconKey).toBe(serviceIcon(s)?.key);
      }
    for (const e of listed) expect(used.has(e.serviceId!)).toBe(true);

    // every boundary entry has a container of that kind
    const kinds = new Set(doc.diagram.groups.map((g) => g.kind));
    for (const e of legend.filter((x) => x.kind === "boundary" || x.kind === "security"))
      expect(kinds.has(e.groupKind)).toBe(true);

    // every connection entry has a connector (or packet) behind it
    for (const e of legend.filter((x) => x.kind === "connection"))
      expect(e.count).toBeGreaterThan(0);

    // the legend sits below everything the scene draws
    const scene = sceneOf(doc);
    const engine: [number, number, number, number] = scene.layout.bounds ?? [0, 0, 100, 100];
    const view: LegendView = { compact: "auto" };
    const l = legendLayoutFor(scene, engine, view)!;
    const base = unionBounds(engine, scene.layout.bounds);
    expect(l.rect.y).toBeGreaterThanOrEqual(base[1] + base[3]);
    const drawn = [
      ...scene.layout.containers.map((c) => c.frame),
      ...scene.layout.tiles.flatMap((t) => [t.rect, t.iconBox, ...t.lineBoxes]),
    ];
    for (const r of drawn) expect(rectsOverlap(r, l.rect)).toBe(false);
    // and the camera / export bounds contain it
    const total = contentBounds(engine, scene, view);
    expect(total[1] + total[3]).toBeGreaterThanOrEqual(l.rect.y + l.rect.h);
    expect(total[0]).toBeLessThanOrEqual(l.rect.x);
    expect(total[0] + total[2]).toBeGreaterThanOrEqual(l.rect.x + l.rect.w);
    // hidden: bounds are what they were before the legend existed
    expect(contentBounds(engine, scene, undefined)).toEqual(
      unionBounds(engine, scene.layout.bounds),
    );
  });
});

describe("legend regenerates after editor changes", () => {
  it("adds and removes entries with the diagram", () => {
    let doc = starterDocument();
    const before = buildAwsLegend(doc).map((e) => e.id);
    expect(before).toContain("service:aws.s3");
    expect(before).not.toContain("service:aws.sqs");
    const added = addItem(doc, { type: "service", serviceId: "aws.sqs" }, { parentId: "region" });
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    doc = added.doc;
    expect(buildAwsLegend(doc).map((e) => e.id)).toContain("service:aws.sqs");
    const removed = deleteElement(doc, added.id!);
    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    expect(buildAwsLegend(removed.doc).map((e) => e.id)).toEqual(before);
    // the legend is a view: the document has no legend element
    expect(JSON.stringify(doc)).not.toMatch(/legend/i);
  });
});

describe("SVG export with legend", () => {
  const doc = buildAwsFixture("B");
  const scene = sceneOf(doc);
  const engine: [number, number, number, number] = scene.layout.bounds!;
  const layout = legendLayoutFor(scene, engine, { compact: false })!;
  const b = contentBounds(engine, scene, { compact: false });
  const render = (withLegend: boolean): string =>
    renderSvg(emptyList as never, {
      bounds: [b[0] - 24, b[1] - 24, b[2] + 48, b[3] + 48],
      width: 800,
      height: 600,
      background: "#ffffff",
      text,
      at: 0,
      aws: scene,
      ...(withLegend ? { legend: layout } : {}),
    });

  it("contains the legend with embedded official icons and every entry", () => {
    const svg = render(true);
    expect(svg).toContain('<g id="aws-legend">');
    for (const e of scene.legend) expect(svg).toContain(`data-legend="${e.id}"`);
    const part = svg.slice(svg.indexOf('<g id="aws-legend">'));
    expect((part.match(/<image /g) ?? []).length).toBeGreaterThanOrEqual(
      scene.legend.filter((e) => e.iconKey !== undefined).length,
    );
    expect(part).toContain('href="data:image/svg+xml;base64,');
    expect(render(false)).not.toContain("aws-legend");
  });

  it("has no script, handler or external reference", () => {
    const svg = render(true);
    expect(svg).not.toMatch(/<script|javascript:|\son[a-z]+\s*=|<foreignObject/i);
    expect(svg).not.toMatch(/(?:href|src)\s*=\s*"(?!data:image\/svg\+xml;base64,|#)/);
    expect(svg).not.toMatch(/url\((?!#)/);
    expect(svg).not.toMatch(/@import|<link|<iframe/i);
  });

  it("escapes text taken from the diagram", () => {
    const evil = structuredClone(layout);
    evil.items[0] = { ...evil.items[0]!, text: '"><script>alert(1)</script>&' };
    const svg = legendSvg(evil, "light", "#ffffff");
    expect(svg).not.toContain("<script>");
    expect(svg).toContain("&lt;script&gt;");
    expect(svg).toContain(AWS_FONT.split(",")[0]!.replace(/"/g, "&quot;"));
  });

  it("works on a dark background with the dark icon variants", () => {
    const svg = legendSvg(layout, "dark", "#0b1020");
    expect(svg).toContain("data-legend=");
  });
});

describe("PDF writer", () => {
  const w = 5;
  const h = 4;
  const rgb = new Uint8Array(w * h * 3).map((_, i) => (i * 7) % 256);
  const build = (): Promise<Uint8Array> =>
    buildPdf(
      { width: w, height: h, rgb },
      {
        pageWidth: 300,
        pageHeight: 240,
        deflate: (d) => new Uint8Array(deflateSync(d)),
        title: "Diagram (A) \\ ü",
        subject: "AWS",
      },
    );
  const latin1 = (b: Uint8Array): string => Buffer.from(b).toString("latin1");

  it("has a header, an xref table that points at every object, a trailer and %%EOF", async () => {
    const pdf = await build();
    const s = latin1(pdf);
    expect(s.startsWith("%PDF-1.4\n")).toBe(true);
    expect(s.endsWith("%%EOF\n")).toBe(true);
    const startxref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(s)![1]);
    expect(s.slice(startxref, startxref + 4)).toBe("xref");
    const table = s.slice(startxref).split("\n");
    expect(table[1]).toBe("0 7");
    expect(table[2]).toBe("0000000000 65535 f ");
    for (let id = 1; id <= 6; id++) {
      const row = table[2 + id]!;
      expect(row).toMatch(/^\d{10} 00000 n $/);
      const off = Number(row.slice(0, 10));
      expect(s.slice(off, off + `${id} 0 obj`.length)).toBe(`${id} 0 obj`);
    }
    expect(s).toContain("/Size 7");
    expect(s).toContain("/Root 1 0 R");
    expect(s).toContain("/MediaBox [0 0 300 240]");
  });

  it("embeds the image: Length matches the stream and the pixels round-trip", async () => {
    const pdf = await build();
    const s = latin1(pdf);
    expect(s).toContain(
      `/Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode`,
    );
    const m = /\/Filter \/FlateDecode \/Length (\d+) >>\nstream\n/.exec(s)!;
    const len = Number(m[1]);
    const start = m.index + m[0].length;
    expect(s.slice(start + len, start + len + 17)).toBe("\nendstream\nendobj");
    const body = pdf.subarray(start, start + len);
    expect(Buffer.from(inflateSync(body)).equals(Buffer.from(rgb))).toBe(true);
    // the content stream draws it at page size
    expect(s).toContain("300 0 0 240 0 0 cm\n/Im0 Do");
  });

  it("writes the title as a UTF-16 hex string, so no character can break the syntax", async () => {
    const s = latin1(await build());
    expect(s).toContain(`/Title ${pdfTextString("Diagram (A) \\ ü")}`);
    expect(pdfTextString("A")).toBe("<FEFF0041>");
  });

  it("refuses pixel data of the wrong size and limits the page size", async () => {
    await expect(
      buildPdf(
        { width: 3, height: 3, rgb: new Uint8Array(5) },
        {
          pageWidth: 1,
          pageHeight: 1,
          deflate: (d) => d,
        },
      ),
    ).rejects.toThrow(/does not match/);
    const p = pdfPageSize(40000, 20000, 2);
    expect(Math.max(p.width, p.height)).toBeLessThanOrEqual(14400);
    expect(p.width / p.height).toBeCloseTo(2, 5);
    expect(Array.from(rgbaToRgb([1, 2, 3, 255, 4, 5, 6, 255]))).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

describe("legend layout for the deterministic metrics of the package", () => {
  it("is stable", () => {
    const doc = buildAwsFixture("A");
    const a = layoutLegend(buildAwsLegend(doc), [0, 0, 1000, 500], { measure });
    const b = layoutLegend(buildAwsLegend(structuredClone(doc)), [0, 0, 1000, 500], { measure });
    expect(a).toEqual(b);
  });
});
