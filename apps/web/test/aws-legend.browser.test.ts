import { spawnSync } from "node:child_process";
import type { Server } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launch } from "@archflow/qa";

/**
 * The AWS legend in the production build: the Legend section lists what the diagram uses, the
 * show / compact / include-in-exports options work with the keyboard, the legend follows editor
 * changes, and PNG, SVG and PDF exports include it (with the real browser compressor).
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
let server: Server | undefined;
let base = "";
let browser: Browser;
let page: Page;
const problems: string[] = [];

beforeAll(async () => {
  const b = spawnSync(process.execPath, [resolve(repoRoot, "apps/web/build.mjs")], {
    encoding: "utf8",
  });
  if (b.status !== 0) throw new Error(`web build failed: ${b.stderr}`);
  const mod = (await import(resolve(repoRoot, "scripts/serve-web.mjs"))) as {
    startServer(p: number): Promise<Server>;
  };
  server = await mod.startServer(0);
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/`;
  browser = (await launch()).browser;
  page = await browser.newPage();
  page.on("console", (m) => {
    if ((m.type() === "error" || m.type() === "warn") && !m.text().includes("willReadFrequently"))
      problems.push(`${m.type()}: ${m.text()}`);
  });
  page.on("pageerror", (e) => problems.push(`pageerror: ${(e as Error).message}`));
  // keep every downloaded blob so the test can read it
  await page.evaluateOnNewDocument(() => {
    const w = window as unknown as { __blobs: Blob[] };
    w.__blobs = [];
    const real = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (b: Blob | MediaSource): string => {
      if (b instanceof Blob) w.__blobs.push(b);
      return real(b);
    };
  });
  await page.setViewport({ width: 1366, height: 900 });
  await page.goto(base, { waitUntil: "load" });
  await page.waitForFunction(
    () =>
      !!document.querySelector("#canvas") && !document.querySelector("#placeholder:not([hidden])"),
    { timeout: 20_000 },
  );
}, 240_000);

afterAll(async () => {
  await browser?.close();
  server?.close();
});

const settle = (ms = 400): Promise<void> => new Promise((r) => setTimeout(r, ms));
const items = (): Promise<string[]> =>
  page.$$eval("#legend-list .aws-legend-item", (n) =>
    n.map((x) => (x as HTMLElement).dataset["legend"] ?? ""),
  );
const canvasHash = (): Promise<string> =>
  page.$eval("#canvas", (c) => {
    const cv = c as HTMLCanvasElement;
    return cv.toDataURL("image/png").slice(-2000);
  });

/** Click an export button and read the blob it downloads. */
async function exported(button: string): Promise<{ type: string; size: number; head: number[] }> {
  await page.evaluate(() => ((window as unknown as { __blobs: Blob[] }).__blobs.length = 0));
  await page.click(button);
  await page.waitForFunction(() => (window as unknown as { __blobs: Blob[] }).__blobs.length > 0, {
    timeout: 60_000,
  });
  return page.evaluate(async () => {
    const b = (window as unknown as { __blobs: Blob[] }).__blobs[0]!;
    return {
      type: b.type,
      size: b.size,
      head: Array.from(new Uint8Array(await b.slice(0, 8).arrayBuffer())),
    };
  });
}

describe("AWS legend (production build)", () => {
  it("is hidden for a diagram without AWS content", async () => {
    await page.click("#side-tab-build");
    expect(await page.$eval("#aws-legend", (e) => (e as HTMLElement).hidden)).toBe(true);
  });

  it("lists what a new AWS diagram uses, with a drawn sample for every entry", async () => {
    await page.click("#aws-ed-start-new");
    await page.click("#aws-ed-confirm-ok");
    await page.waitForFunction(
      () => !(document.getElementById("aws-ed-session") as HTMLElement).hidden,
      { timeout: 30_000 },
    );
    await settle(800);
    expect(await page.$eval("#aws-legend", (e) => (e as HTMLElement).hidden)).toBe(false);
    const ids = await items();
    expect(ids).toEqual(
      expect.arrayContaining([
        "service:aws.s3",
        "service:aws.general.users",
        "boundary:aws.cloud",
        "boundary:aws.region",
      ]),
    );
    expect(new Set(ids).size).toBe(ids.length);
    // every sample canvas has pixels (official icon, swatch or line)
    const blank = await page.$$eval(
      "#legend-list canvas",
      (cs) =>
        cs.filter((c) => {
          const cv = c as HTMLCanvasElement;
          const d = cv.getContext("2d")!.getImageData(0, 0, cv.width, cv.height).data;
          return !d.some((v, i) => i % 4 === 3 && v > 0);
        }).length,
    );
    expect(blank).toBe(0);
    expect(await page.$eval("#legend-summary", (e) => e.textContent)).toMatch(/entries from this/);
  });

  it("shows and hides the legend on the diagram with the keyboard", async () => {
    const shown = await canvasHash();
    await page.focus("#legend-show");
    await page.keyboard.press("Space");
    await settle();
    expect(await page.$eval("#legend-show", (e) => (e as HTMLInputElement).checked)).toBe(false);
    const hidden = await canvasHash();
    expect(hidden).not.toBe(shown);
    await page.keyboard.press("Space");
    await settle();
    expect(await canvasHash()).not.toBe(hidden);
  });

  it("follows editor changes (add and remove a service)", async () => {
    await page.type("#aws-pal-search", "sqs");
    await page.waitForSelector('.aws-pal-item[data-key="service:aws.sqs"]');
    await page.select("#aws-ed-outline", "group:region");
    await page.click('.aws-pal-item[data-key="service:aws.sqs"]');
    await page.waitForFunction(
      () => !!document.querySelector('#legend-list [data-legend="service:aws.sqs"]'),
      { timeout: 30_000 },
    );
    await page.click("#aws-ed-undo");
    await page.waitForFunction(
      () => !document.querySelector('#legend-list [data-legend="service:aws.sqs"]'),
      { timeout: 30_000 },
    );
  });

  it("exports PNG, SVG and PDF with the legend, and without it when switched off", async () => {
    await page.click("#open-export");
    expect(await page.$eval("#export-legend-row", (e) => (e as HTMLElement).hidden)).toBe(false);
    const png = await exported("#export-png");
    expect(png.type).toBe("image/png");
    const svg = await exported("#export-svg");
    expect(svg.type).toBe("image/svg+xml");
    const svgText = await page.evaluate(async () =>
      (window as unknown as { __blobs: Blob[] }).__blobs[0]!.text(),
    );
    expect(svgText).toContain('<g id="aws-legend">');
    expect(svgText).not.toMatch(/<script|javascript:/i);
    const pdf = await exported("#export-pdf");
    expect(pdf.type).toBe("application/pdf");
    expect(String.fromCharCode(...pdf.head.slice(0, 5))).toBe("%PDF-");
    const pdfText = await page.evaluate(async () => {
      const b = (window as unknown as { __blobs: Blob[] }).__blobs[0]!;
      return new TextDecoder("latin1").decode(await b.arrayBuffer());
    });
    expect(pdfText).toContain("/Filter /FlateDecode");
    expect(pdfText.trimEnd().endsWith("%%EOF")).toBe(true);

    // without the legend the picture is smaller (no panel below the diagram)
    await page.click("#export-legend");
    const withoutPng = await exported("#export-png");
    expect(withoutPng.size).toBeLessThan(png.size);
    const without = await exported("#export-svg");
    expect(without.size).toBeLessThan(svg.size);
    // the panel's own checkbox mirrors the dialog's
    expect(await page.$eval("#legend-export", (e) => (e as HTMLInputElement).checked)).toBe(false);
    expect(problems).toEqual([]);
  });
});
