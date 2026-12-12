import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type { Browser, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AWS_FIXTURE_IDS,
  AWS_GROUP_STYLES,
  buildAwsFixture,
  type AwsFixtureId,
} from "@archflow/aws-architecture";
import { launch, loadArtifacts } from "@archflow/qa";
import { prepare } from "../src/pipeline.ts";

/**
 * AWS rendering with the real WASM engine in headless Chrome: every golden fixture A-E is drawn
 * (light and dark) with containers under the engine frame and official icons, labels and step
 * badges over it. Checks: every service icon and every container icon was drawn, container
 * borders use the AWS colours, labels never overlap each other or icons, PNG export has the
 * expected size, SVG export parses and embeds one image per icon. Screenshots for review go to
 * artifacts/aws-screenshots/ (git-ignored).
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const shots = join(root, "artifacts", "aws-screenshots");
let browser: Browser;
let page: Page;

beforeAll(async () => {
  const art = loadArtifacts(root);
  const bundle = await build({
    entryPoints: [join(root, "apps", "web", "test", "aws-page-entry.ts")],
    bundle: true,
    write: false,
    format: "iife",
    target: "es2022",
    logLevel: "warning",
  });
  browser = (await launch()).browser;
  page = await browser.newPage();
  await page.setContent("<!doctype html><html><body></body></html>");
  await page.addScriptTag({ content: art.engineJs });
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
  mkdirSync(shots, { recursive: true });
}, 180_000);

afterAll(async () => {
  await browser?.close();
});

type Rect = [number, number, number, number];
const overlaps = (a: number[], b: number[], tol = 0.5): boolean =>
  a[0]! < b[0]! + b[2]! - tol &&
  b[0]! < a[0]! + a[2]! - tol &&
  a[1]! < b[1]! + b[3]! - tol &&
  b[1]! < a[1]! + a[3]! - tol;

async function prepared(
  id: AwsFixtureId,
  theme: "light" | "dark",
): Promise<{ doc: string; engine: string; services: number; typed: number; t: number }> {
  const fixture = buildAwsFixture(id);
  const r = await prepare("json", JSON.stringify(fixture), {}, undefined, { theme });
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  const errors = r.issues.filter((i) => i.level === "error");
  expect(errors).toEqual([]);
  // a frame in the middle of the first request: packets travel, nothing is dimmed
  const first = r.document.scenario?.events.find((e) => e.type === "packet");
  return {
    doc: JSON.stringify(r.document),
    engine: r.engineJson,
    services: r.document.diagram.nodes.filter((n) => n.service !== undefined).length,
    typed: r.document.diagram.groups.filter((g) => g.kind !== undefined).length,
    t: first ? first.t + first.durationMs / 2 : 0,
  };
}

describe("AWS legend on the canvas", () => {
  for (const mode of ["light", "dark"] as const)
    it.each(AWS_FIXTURE_IDS.map((id) => [id]))("fixture %s draws a legend (%s)", async (id) => {
      const p = await prepared(id as AwsFixtureId, mode);
      const call = (legend: boolean) =>
        page.evaluate(
          (doc, engine, t, m, l) =>
            (
              globalThis as unknown as {
                AwsTest: { render(...a: unknown[]): Promise<unknown> };
              }
            ).AwsTest.render(doc, engine, t, 1600, 1200, m, l),
          p.doc,
          p.engine,
          p.t,
          mode,
          legend,
        ) as Promise<{ png: string; draws: unknown[]; bounds: number[] }>;
      const plain = await call(false);
      const withLegend = await call(true);
      writeFileSync(
        join(shots, `${id}-${mode}-legend.png`),
        Buffer.from(withLegend.png.replace(/^data:image\/png;base64,/, ""), "base64"),
      );
      // the legend adds icons (one per listed service and container icon) and height
      expect(withLegend.draws.length).toBeGreaterThan(plain.draws.length);
      expect(withLegend.bounds[3]!).toBeGreaterThan(plain.bounds[3]!);
      expect(withLegend.png).not.toBe(plain.png);
    });
});

describe.each(AWS_FIXTURE_IDS.map((id) => [id]))("AWS fixture %s", (id) => {
  for (const mode of ["light", "dark"] as const)
    it(`renders professionally (${mode})`, async () => {
      const p = await prepared(id, mode);
      const r = await page.evaluate(
        (doc, engine, t, m) =>
          (
            globalThis as unknown as {
              AwsTest: { render(...a: unknown[]): Promise<unknown> };
            }
          ).AwsTest.render(doc, engine, t, 1600, 1000, m),
        p.doc,
        p.engine,
        p.t,
        mode,
      );
      const res = r as {
        png: string;
        mode: string;
        draws: { x: number; y: number; w: number; h: number }[];
        strokes: string[];
        tiles: { id: string; iconBox: number[]; lines: number[][]; label: string[] }[];
        containers: { id: string; kind: keyof typeof AWS_GROUP_STYLES; frame: Rect; label: Rect }[];
        badges: { x: number; y: number; r: number }[];
        missingIcons: string[];
      };
      writeFileSync(
        join(shots, `${id}-${mode}.png`),
        Buffer.from(res.png.replace(/^data:image\/png;base64,/, ""), "base64"),
      );
      expect(res.mode).toBe(mode);
      expect(res.missingIcons).toEqual([]);
      // every service icon and every container icon was drawn
      const groupIcons = res.containers.filter((c) => AWS_GROUP_STYLES[c.kind].icon).length;
      expect(res.tiles).toHaveLength(p.services);
      expect(res.containers).toHaveLength(p.typed);
      expect(res.draws).toHaveLength(p.services + groupIcons);
      // container borders in the AWS colours of this mode
      expect(res.strokes).toEqual(
        res.containers.map((c) =>
          (mode === "light"
            ? AWS_GROUP_STYLES[c.kind].stroke
            : AWS_GROUP_STYLES[c.kind].strokeDark
          ).toLowerCase(),
        ),
      );
      // no label overlaps another label or an icon; group labels stay clear of tiles
      const labels = res.tiles.flatMap((t) => t.lines.map((l) => ({ id: t.id, box: l })));
      const icons = res.tiles.map((t) => ({ id: t.id, box: t.iconBox }));
      for (let i = 0; i < labels.length; i++) {
        for (let j = i + 1; j < labels.length; j++)
          if (labels[i]!.id !== labels[j]!.id)
            expect(
              overlaps(labels[i]!.box, labels[j]!.box),
              `${labels[i]!.id} / ${labels[j]!.id}`,
            ).toBe(false);
        for (const ic of icons)
          expect(overlaps(labels[i]!.box, ic.box), `${labels[i]!.id} on icon ${ic.id}`).toBe(false);
      }
      for (const c of res.containers)
        for (const t of res.tiles) {
          expect(overlaps(c.label, t.iconBox), `${c.id} label on ${t.id}`).toBe(false);
          for (const l of t.lines)
            expect(overlaps(c.label, l), `${c.id} label on ${t.id}`).toBe(false);
        }
    });
});

describe("AWS image export", () => {
  it.each(AWS_FIXTURE_IDS.map((id) => [id]))("PNG and SVG of fixture %s", async (id) => {
    const p = await prepared(id, "light");
    const r = (await page.evaluate(
      (doc, engine, t) =>
        (
          globalThis as unknown as {
            AwsTest: { images(...a: unknown[]): Promise<unknown> };
          }
        ).AwsTest.images(doc, engine, t),
      p.doc,
      p.engine,
      p.t,
    )) as {
      png: { size: number; type: string; width: number; height: number };
      svg: { size: number; images: number; groups: number; services: number; parseError: boolean };
      expected: { width: number; height: number };
    };
    expect(r.png.type).toBe("image/png");
    expect(r.png.size).toBeGreaterThan(10_000);
    expect([r.png.width, r.png.height]).toEqual([r.expected.width, r.expected.height]);
    expect(r.svg.parseError).toBe(false);
    expect(r.svg.services).toBe(p.services);
    expect(r.svg.groups).toBe(p.typed);
    expect(r.svg.images).toBeGreaterThanOrEqual(p.services);
  });
});
