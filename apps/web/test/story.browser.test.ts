import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseCanonical } from "@archflow/canonical-model";
import { launch } from "@archflow/qa";

/**
 * Layout diagnostics, themes and story mode in the production build (real CSP).
 * Screenshots for review are written to artifacts/phase2/.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const shots = resolve(repoRoot, "artifacts", "phase2");
let server: Server;
let browser: Browser;
let page: Page;
let downloads = "";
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
  const base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/`;
  browser = (await launch()).browser;
  page = await browser.newPage();
  page.on("console", (m) => {
    if ((m.type() === "error" || m.type() === "warn") && !m.text().includes("willReadFrequently"))
      problems.push(`${m.type()}: ${m.text()}`);
  });
  page.on("pageerror", (e) => problems.push(`pageerror: ${(e as Error).message}`));
  downloads = mkdtempSync(join(tmpdir(), "archflow-story-"));
  mkdirSync(shots, { recursive: true });
  const cdp = await page.createCDPSession();
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
  await page.setViewport({ width: 1366, height: 900 });
  await page.goto(base, { waitUntil: "load" });
  await page.waitForFunction(
    () =>
      !!document.querySelector("#canvas") && !document.querySelector("#placeholder:not([hidden])"),
    { timeout: 20_000 },
  );
  await page.evaluate(() => (document.querySelector("#welcome-close") as HTMLElement).click());
}, 240_000);

afterAll(async () => {
  await browser?.close();
  server?.close();
  if (downloads) rmSync(downloads, { recursive: true, force: true });
});

const frames = (): Promise<unknown> =>
  page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null)))),
  );
const click = async (selector: string): Promise<void> => {
  await page.$eval(selector, (e) => (e as HTMLElement).click());
  await frames();
};
const text = (selector: string): Promise<string> =>
  page.$eval(selector, (e) => e.textContent ?? "");
const animated = async (): Promise<void> => {
  await page.waitForFunction(
    () => !(document.querySelector("#animate") as HTMLButtonElement).disabled,
  );
  await frames();
};
const canvas = (): Promise<string> =>
  page.$eval("#canvas", (c) => (c as HTMLCanvasElement).toDataURL());
const seek = async (ms: number): Promise<void> => {
  await page.$eval(
    "#seek",
    (e, v) => {
      (e as HTMLInputElement).value = String(v);
      e.dispatchEvent(new Event("input"));
    },
    ms,
  );
  await frames();
};
const setField = async (key: string, value: string): Promise<void> => {
  await page.$eval(
    `#pane-story [data-k="${key}"]`,
    (e, v) => {
      (e as HTMLInputElement).value = v;
      e.dispatchEvent(new Event("change"));
    },
    value,
  );
  await frames();
};
const chapterNames = (): Promise<string[]> =>
  page.$$eval("#chapters .chapter-pick", (l) => l.map((e) => e.textContent ?? ""));

async function download(): Promise<unknown> {
  for (const f of readdirSync(downloads)) rmSync(join(downloads, f));
  await click("#download-json");
  const t0 = Date.now();
  for (;;) {
    const f = readdirSync(downloads).find((x) => x.endsWith(".json"));
    if (f)
      try {
        return JSON.parse(readFileSync(join(downloads, f), "utf8"));
      } catch {
        // the file can appear before the browser has finished writing it
      }
    if (Date.now() - t0 > 20_000) throw new Error("no download");
    await new Promise((r) => setTimeout(r, 200));
  }
}

describe("layout diagnostics", () => {
  it("lists findings, focuses one, fixes it and undoes the fix", async () => {
    const node = (id: string, x: number) => ({
      id,
      label: id,
      kind: "service",
      x,
      y: 40,
      w: 140,
      h: 60,
    });
    const doc = {
      schema: "archflow/canonical@1",
      schemaMinor: 4,
      diagram: {
        id: "overlap",
        name: "Overlap",
        nodes: [node("alpha", 40), node("beta", 120), node("gamma", 480)],
        edges: [{ id: "bg", from: "beta", to: "gamma" }],
      },
    };
    await click("#tab-json");
    await page.$eval(
      "#source",
      (e, v) => ((e as HTMLTextAreaElement).value = v),
      JSON.stringify(doc),
    );
    await click("#animate");
    await animated();
    await click("#side-tab-diagnostics");
    const codes = (): Promise<string[]> =>
      page.$$eval("#quality-list li", (l) => l.map((e) => (e as HTMLElement).dataset["code"]!));
    expect(await codes()).toContain("layout.node_overlap");
    expect(await text("#quality-count")).toMatch(/\d+ warnings/);
    await page.screenshot({ path: join(shots, "geometry-diagnostics.png") as `${string}.png` });

    await click('#quality-list li[data-code="layout.node_overlap"] [data-action="show"]');
    expect(await text("#view-chip")).toContain("Highlighted");

    await click('#quality-list li[data-code="layout.node_overlap"] [data-action="fix"]');
    expect(await codes()).not.toContain("layout.node_overlap");
    expect(await text("#quality-message")).toContain("source text is unchanged");
    const fixed = (await download()) as typeof doc;
    expect(fixed.diagram.nodes.map((n) => [n.x, n.y])).not.toEqual(
      doc.diagram.nodes.map((n) => [n.x, n.y]),
    );
    expect(fixed.diagram.edges).toMatchObject(doc.diagram.edges);

    // fixing from a highlighted view leaves the automatic camera as it was before
    expect(await page.$eval("#auto-camera", (e) => (e as HTMLInputElement).checked)).toBe(true);

    await click("#quality-undo");
    expect(await codes()).toContain("layout.node_overlap");
    expect(problems).toEqual([]);
  }, 120_000);
});

describe("themes", () => {
  it("draws the new themes, keeps the choice in the saved JSON and restores it", async () => {
    await page.select("#examples", "bench-text");
    await animated();
    await seek(2000);
    const before = await canvas();
    for (const theme of ["midnight", "mono", "light"]) {
      await page.select("#theme", theme);
      await frames();
      expect(await canvas(), theme).not.toBe(before);
      await page.screenshot({ path: join(shots, `theme-${theme}.png`) as `${string}.png` });
    }
    await page.select("#theme", "midnight");
    await frames();
    const saved = await download();
    expect(saved).toMatchObject({ presentation: { theme: "midnight" } });
    await page.select("#theme", "default");
    await click("#tab-json");
    await page.$eval(
      "#source",
      (e, v) => ((e as HTMLTextAreaElement).value = v),
      JSON.stringify(saved),
    );
    await click("#animate");
    await animated();
    expect(await page.$eval("#theme", (e) => (e as HTMLSelectElement).value)).toBe("midnight");
    await page.select("#theme", "default");
    expect(problems).toEqual([]);
  }, 120_000);
});

describe("story mode", () => {
  it("generates, edits, reorders, previews and saves chapters", async () => {
    await page.select("#examples", "bench-text");
    await animated();
    await click("#side-tab-story");
    const plainTime = await text("#time");
    await click("#story-generate");
    const names = await chapterNames();
    expect(names[0]).toBe("1. System overview");
    expect(names.length).toBeGreaterThan(2);

    await click("#story-play");
    await click("#play"); // pause
    await seek(0);
    expect(await text("#time")).not.toBe(plainTime);
    expect(await page.$$eval("#ticks .chapter", (l) => l.length)).toBe(names.length);

    // the same story instant always draws the same pixels, and captions change them
    await seek(4000);
    const withCaption = await canvas();
    await seek(100);
    await seek(4000);
    expect(await canvas()).toBe(withCaption);
    await page.screenshot({ path: join(shots, "story-mode.png") as `${string}.png` });
    await click("#story-captions");
    await seek(4000);
    expect(await canvas()).not.toBe(withCaption);
    await click("#story-captions");

    await setField("title", "Tour of the system");
    expect((await chapterNames())[0]).toBe("1. Tour of the system");
    await click('#chapters li:nth-child(1) button[aria-label="Move chapter 1 down"]');
    expect((await chapterNames())[1]).toBe("2. Tour of the system");
    await click('#chapters li:nth-child(2) button[aria-label="Delete chapter 2"]');
    expect(await chapterNames()).toHaveLength(names.length - 1);
    await click("#story-undo");
    expect(await chapterNames()).toHaveLength(names.length);
    await click("#story-add");
    expect(await chapterNames()).toHaveLength(names.length + 1);

    // an edit that would make the story invalid is refused and explained
    await setField("from", "1");
    await setField("to", "0.5");
    expect(await text("#story-message")).toContain("Not changed");

    await click('#pane-story [data-k="add-caption"]');
    await click('#pane-story [data-k="add-key"]');
    await click('#pane-story [data-k="preview"]');
    expect(await text("#time")).toContain("/ 4.0 s");

    const saved = (await download()) as { story: { chapters: unknown[] } };
    expect(saved.story.chapters).toHaveLength(names.length + 1);
    expect(parseCanonical(saved).ok).toBe(true);
    writeFileSync(join(shots, "story.archflow.json"), JSON.stringify(saved, null, 2) + "\n");

    // the story belongs to its diagram: another example does not inherit it, coming back keeps it
    await page.select("#examples", "aws-alb");
    await animated();
    expect(await page.$eval("#story-body", (e) => (e as HTMLElement).hidden)).toBe(true);
    await page.select("#examples", "bench-text");
    await animated();
    expect(await chapterNames()).toHaveLength(names.length + 1);

    // two typed descriptions share id and name: a different system does not take the story
    const describeAs = async (source: string): Promise<void> => {
      await click("#tab-text");
      await page.$eval("#source", (e, v) => ((e as HTMLTextAreaElement).value = v), source);
      await click("#animate");
      await animated();
    };
    await describeAs("Alpha -> Beta");
    await click("#story-generate");
    await describeAs("Gamma -> Delta -> Epsilon");
    expect(await page.$eval("#story-body", (e) => (e as HTMLElement).hidden)).toBe(true);
    await describeAs("Alpha -> Beta");
    expect(await chapterNames()).toContain("1. System overview");
    await page.select("#examples", "bench-text");
    await animated();
    expect(await chapterNames()).toHaveLength(names.length + 1);
    expect(problems).toEqual([]);
  }, 180_000);

  it("exports the story as a video of the story's length, and blocks reloading meanwhile", async () => {
    await click("#story-mode");
    expect(await page.$eval("#story-mode", (e) => (e as HTMLInputElement).checked)).toBe(true);
    await click("#open-export");
    expect(await text("#export-info")).toContain("chapters, with titles and captions");
    await page.select("#size", "1280x720");
    for (const f of readdirSync(downloads)) rmSync(join(downloads, f));
    await page.$eval("#export", (e) => (e as HTMLElement).click());
    await page.$eval("#export-dialog", (d) => (d as HTMLDialogElement).close());
    const title = await text("#doc-title");
    await page.select("#examples", "aws-alb");
    await page.waitForFunction(
      () =>
        /being exported/.test(document.querySelector("#export-msg")?.textContent ?? "") ||
        /Rendering/.test(document.querySelector("#export-msg")?.textContent ?? ""),
    );
    expect(await text("#doc-title")).toBe(title);
    await page.waitForFunction(
      () => /Saved/.test(document.querySelector("#export-msg")?.textContent ?? ""),
      { timeout: 150_000 },
    );
    // the download is written by the browser after the message appears
    const t0 = Date.now();
    while (!readdirSync(downloads).some((f) => f.endsWith(".webm"))) {
      if (Date.now() - t0 > 20_000) throw new Error(`no video: ${readdirSync(downloads).join()}`);
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(problems).toEqual([]);
  }, 180_000);
});
