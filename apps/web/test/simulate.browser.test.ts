import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launch } from "@archflow/qa";

/**
 * The Simulate tab in the production build (real CSP).
 * Screenshots for review are written to artifacts/phase3/.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const shots = resolve(repoRoot, "artifacts", "phase3");
let server: Server;
let browser: Browser;
let page: Page;
let base = "";
let downloads = "";
const problems: string[] = [];

async function openApp(width: number, height: number): Promise<Page> {
  const p = await browser.newPage();
  p.on("console", (m) => {
    if ((m.type() === "error" || m.type() === "warn") && !m.text().includes("willReadFrequently"))
      problems.push(`${m.type()}: ${m.text()}`);
  });
  p.on("pageerror", (e) => problems.push(`pageerror: ${(e as Error).message}`));
  await p.setViewport({ width, height });
  await p.goto(base, { waitUntil: "load" });
  await p.waitForFunction(
    () =>
      !!document.querySelector("#canvas") && !document.querySelector("#placeholder:not([hidden])"),
    { timeout: 20_000 },
  );
  await p.evaluate(() => (document.querySelector("#welcome-close") as HTMLElement).click());
  return p;
}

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
  mkdirSync(shots, { recursive: true });
  page = await openApp(1366, 900);
  downloads = mkdtempSync(join(tmpdir(), "archflow-sim-"));
  const cdp = await page.createCDPSession();
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
}, 240_000);

afterAll(async () => {
  await browser?.close();
  server?.close();
  if (downloads) rmSync(downloads, { recursive: true, force: true });
});

const click = (selector: string): Promise<void> =>
  page.$eval(selector, (e) => (e as HTMLElement).click());
const text = (selector: string): Promise<string> =>
  page.$eval(selector, (e) => e.textContent ?? "");
const set = (selector: string, value: string): Promise<void> =>
  page.$eval(
    selector,
    (e, v) => {
      (e as HTMLInputElement).value = v;
      e.dispatchEvent(new Event("change"));
    },
    value,
  );
const hidden = (selector: string): Promise<boolean> =>
  page.$eval(selector, (e) => (e as HTMLElement).hidden === true);
const waitText = (selector: string, part: string): Promise<unknown> =>
  page.waitForFunction(
    (s, p) => document.querySelector(s)?.textContent?.includes(p),
    { timeout: 30_000 },
    selector,
    part,
  );
const canvas = (): Promise<string> =>
  page.$eval("#canvas", (c) => (c as HTMLCanvasElement).toDataURL());
const frames = (): Promise<unknown> =>
  page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null)))),
  );
const run = async (): Promise<void> => {
  await click("#sim-run");
  await waitText("#sim-status", "metrics cover all of them");
};

describe("simulate mode", () => {
  it("loads a scenario, explains it and runs it on the real architecture", async () => {
    await click("#side-tab-simulate");
    await set("#sim-scenario", "database-outage");
    await waitText("#sim-status", "Loaded");
    expect(await text("#sim-lesson")).toContain("Objective");
    await run();
    expect(await text("#sim-metrics")).toContain("Recovery time");
    expect(await text("#doc-title")).toContain("(simulation");
    expect(await text("#sim-timeline")).toContain("Failure injected on Orders DB");
  });

  it("jumps to a timeline event, inspects the component and steps through events", async () => {
    await click("#sim-timeline button");
    expect(await text("#sim-event")).toContain("Failure injected");
    expect(await text("#sim-clock")).toContain("5.00 s");
    expect(await text("#sim-inspector")).toContain("unavailable");
    await frames();
    await page.screenshot({ path: resolve(shots, "database-outage.png") });
    const first = await text("#sim-event");
    await click("#sim-next");
    const second = await text("#sim-event");
    expect(second).not.toBe(first);
    await click("#sim-prev");
    expect(await text("#sim-event")).toBe(first);
  });

  it("plays and pauses without changing the results; reset returns to the initial state", async () => {
    const before = await text("#sim-metrics");
    const at = await canvas();
    await set("#speed", "4");
    await click("#play");
    await new Promise((r) => setTimeout(r, 600));
    await click("#play");
    await frames();
    expect(await canvas()).not.toBe(at);
    expect(await text("#sim-metrics")).toBe(before);
    await click("#sim-reset");
    await frames();
    expect(await text("#sim-clock")).toContain("0.00 s");
    expect(await text("#sim-state")).toBe("Ready");
    expect(await hidden("#sim-results")).toBe(true);
    expect(await text("#doc-title")).not.toContain("(simulation");
  });

  it("compares with the healthy run using actual results", async () => {
    await run();
    await click("#sim-compare-with");
    await waitText("#sim-compare", "Healthy request flow");
    expect(await text("#sim-compare")).toContain("Better");
    expect(await text("#sim-compare")).toContain("different");
  });

  it("makes a walkthrough story and opens it", async () => {
    await click("#sim-story");
    expect(await page.$eval("#side-tab-story", (e) => e.getAttribute("aria-selected"))).toBe(
      "true",
    );
    expect(await page.$$eval("#chapters .chapter-pick", (l) => l.length)).toBeGreaterThan(1);
    await click("#story-mode");
    await frames();
    await page.screenshot({ path: resolve(shots, "walkthrough-story.png") });
    await click("#side-tab-simulate");
  });

  it("returns to the edited diagram", async () => {
    await click("#sim-exit");
    await frames();
    expect(await text("#doc-title")).not.toContain("(simulation");
    expect(await hidden("#sim-results")).toBe(true);
  });

  it("adds a failure by hand and rejects an invalid configuration with its code", async () => {
    await set("#sim-scenario", "");
    await set("#sim-failure-target", "orders-db");
    await click("#sim-failure-add");
    expect(await text("#sim-failures")).toContain("Orders DB");
    await set("#sim-duration", "0.1");
    await click("#sim-run");
    await waitText("#sim-status", "sim.schema");
    expect(await hidden("#sim-results")).toBe(true);
    await set("#sim-duration", "20");
    await run();
    expect(await hidden("#sim-results")).toBe(false);
  });

  it("injects a failure at the playhead and re-runs", async () => {
    await click("#sim-timeline button");
    await click("#sim-failure-now");
    await waitText("#sim-status", "metrics cover all of them");
    expect(await page.$$eval("#sim-failures li", (l) => l.length)).toBe(2);
  });

  it("shows queue and cache figures for those components", async () => {
    await set("#sim-scenario", "queue-saturation");
    await waitText("#sim-status", "Loaded");
    await run();
    await set("#sim-inspect", "order-queue");
    await page.$eval("#seek", (e) => {
      const i = e as HTMLInputElement;
      i.value = i.max;
      i.dispatchEvent(new Event("input"));
    });
    await waitText("#sim-inspector", "Depth (now / max)");
    await page.screenshot({ path: resolve(shots, "queue-saturation.png") });
    await set("#sim-scenario", "cache-stampede");
    await waitText("#sim-status", "Loaded");
    await run();
    await set("#sim-inspect", "redis-cache");
    await waitText("#sim-inspector", "Hit ratio");
    await page.screenshot({ path: resolve(shots, "cache-stampede.png") });
  });

  it("exports a simulation run through the existing video export", async () => {
    await set("#sim-scenario", "healthy");
    await waitText("#sim-status", "Loaded");
    await set("#sim-duration", "3");
    await run();
    await click("#open-export");
    await click("#export");
    await waitText("#export-msg", "Saved");
    let file: string | undefined;
    for (let i = 0; i < 100 && !file; i++) {
      file = readdirSync(downloads).find((f) => f.endsWith(".webm"));
      if (!file) await new Promise((r) => setTimeout(r, 200));
    }
    // EBML magic of a WebM container
    expect(readFileSync(join(downloads, file!)).subarray(0, 4).toString("hex")).toBe("1a45dfa3");
    await page.$eval("#export-dialog", (d) => (d as HTMLDialogElement).close());
  });

  it("has no console errors and fits a small laptop screen", async () => {
    const small = await openApp(1280, 720);
    await small.$eval("#side-tab-simulate", (e) => (e as HTMLElement).click());
    const r = await small.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      run: document.querySelector("#sim-run")!.getBoundingClientRect().bottom,
    }));
    expect(r.overflow).toBeLessThanOrEqual(0);
    expect(r.run).toBeLessThanOrEqual(720);
    await small.close();
    expect(problems).toEqual([]);
  });
});
