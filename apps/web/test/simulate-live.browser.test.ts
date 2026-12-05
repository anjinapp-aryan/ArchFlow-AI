import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launch } from "@archflow/qa";

/**
 * Live execution, canvas inspection, responsive layout and browser performance of the Simulate
 * tab in the production build. Screenshots and measurements go to artifacts/phase3_1/.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const out = resolve(repoRoot, "artifacts", "phase3_1");
let server: Server;
let browser: Browser;
let base = "";
const problems: string[] = [];
const measured: Record<string, unknown> = {};

const FAN = [
  "Client -> API Gateway",
  "API Gateway -> Order Service",
  "Order Service -> Payment Service",
  "Order Service -> Inventory Service",
  "Order Service -> Mail Service",
].join("\n");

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
  await click(p, "#side-tab-simulate");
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
  mkdirSync(out, { recursive: true });
}, 240_000);

afterAll(async () => {
  writeFileSync(resolve(out, "browser-performance.json"), `${JSON.stringify(measured, null, 2)}\n`);
  await browser?.close();
  server?.close();
});

const click = (p: Page, s: string): Promise<void> => p.$eval(s, (e) => (e as HTMLElement).click());
const text = (p: Page, s: string): Promise<string> => p.$eval(s, (e) => e.textContent ?? "");
const set = (p: Page, s: string, value: string): Promise<void> =>
  p.$eval(
    s,
    (e, v) => {
      (e as HTMLInputElement).value = v;
      e.dispatchEvent(new Event("change"));
    },
    value,
  );
const shown = (p: Page, s: string): Promise<boolean> =>
  p.$eval(s, (e) => (e as HTMLElement).getClientRects().length > 0);
const waitText = (p: Page, s: string, part: string): Promise<unknown> =>
  p.waitForFunction(
    (sel, v) => document.querySelector(sel)?.textContent?.includes(v),
    { timeout: 60_000 },
    s,
    part,
  );
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const frames = (p: Page): Promise<unknown> =>
  p.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null)))),
  );
const canvas = (p: Page): Promise<string> =>
  p.$eval("#canvas", (c) => (c as HTMLCanvasElement).toDataURL());
const clockSeconds = async (p: Page): Promise<number> =>
  Number(/time ([\d.]+) s/.exec(await text(p, "#sim-clock"))?.[1] ?? NaN);

const visibleControls = async (p: Page): Promise<string[]> => {
  const ids = ["start", "pause", "resume", "replay", "step", "step-many", "stop", "reset"];
  const on: string[] = [];
  for (const id of ids) if (await shown(p, `#sim-${id}`)) on.push(id);
  return on;
};

async function load(p: Page, source: string, config: Record<string, unknown>): Promise<void> {
  await p.$eval(
    "#source",
    (e, v) => {
      (e as HTMLTextAreaElement).value = v;
    },
    source,
  );
  const title = await text(p, "#doc-title");
  await click(p, "#animate");
  await p
    .waitForFunction(
      (before) => document.querySelector("#doc-title")?.textContent !== before,
      { timeout: 10_000 },
      title,
    )
    .catch(() => undefined);
  await set(p, "#sim-json", JSON.stringify(config));
  await click(p, "#sim-json-apply");
}

const CONFIG = {
  schema: "archflow.simulation/1",
  id: "live",
  name: "Live",
  seed: 3,
  durationMs: 20_000,
  traffic: { ratePerSec: 20 },
  components: {
    "order-service": { dispatch: "parallel" },
    "inventory-service": { serviceMs: 300 },
  },
};

/** Click across the canvas until a component is selected. */
async function pickOnCanvas(p: Page): Promise<string> {
  const box = (await (await p.$("#canvas"))!.boundingBox())!;
  for (let row = 1; row < 16; row++)
    for (let col = 1; col < 24; col++) {
      await p.mouse.click(box.x + (box.width * col) / 24, box.y + (box.height * row) / 16);
      const value = await p.$eval("#sim-inspect", (e) => (e as HTMLSelectElement).value);
      if (value) return value;
    }
  return "";
}

describe("live simulation", () => {
  let page: Page;
  beforeAll(async () => {
    page = await openApp(1366, 900);
    await load(page, FAN, CONFIG);
  }, 120_000);

  it("starts, advances incrementally, pauses, resumes, steps, stops and resets", async () => {
    expect(await text(page, "#sim-state")).toBe("Ready");
    expect(await visibleControls(page)).toEqual(["start", "step", "step-many"]);
    await click(page, "#sim-start");
    expect(await text(page, "#sim-state")).toBe("Running");
    expect(await visibleControls(page)).toEqual(["pause", "stop"]);
    await pause(700);
    const early = await clockSeconds(page);
    const frame = await canvas(page);
    await pause(700);
    expect(await clockSeconds(page)).toBeGreaterThan(early);
    expect(early).toBeGreaterThan(0);
    expect(early).toBeLessThan(5);
    // a steady simulation can draw the same picture again, so one later sample proves nothing:
    // wait for any frame that differs
    await page.waitForFunction(
      (before) => document.querySelector<HTMLCanvasElement>("#canvas")!.toDataURL() !== before,
      { timeout: 5_000, polling: 30 },
      frame,
    );
    await page.screenshot({ path: resolve(out, "live-running.png") });

    await click(page, "#sim-pause");
    expect(await text(page, "#sim-state")).toBe("Paused");
    expect(await visibleControls(page)).toEqual(["resume", "step", "step-many", "stop", "reset"]);
    const held = await clockSeconds(page);
    const metrics = await text(page, "#sim-metrics");
    await pause(500);
    expect(await clockSeconds(page)).toBe(held);
    expect(await text(page, "#sim-metrics")).toBe(metrics);

    await click(page, "#sim-step");
    await waitText(page, "#sim-status", "Processed 1 scheduled step.");
    await click(page, "#sim-step-many");
    await waitText(page, "#sim-status", "Processed 10 scheduled steps");
    expect(await text(page, "#sim-event")).toContain("event");

    await click(page, "#sim-resume");
    await pause(400);
    expect(await clockSeconds(page)).toBeGreaterThan(held);
    await click(page, "#sim-stop");
    expect(await text(page, "#sim-state")).toBe("Stopped");
    expect(await visibleControls(page)).toEqual(["start", "reset"]);
    const stopped = await clockSeconds(page);
    await pause(400);
    expect(await clockSeconds(page)).toBe(stopped);

    await click(page, "#sim-reset");
    expect(await text(page, "#sim-state")).toBe("Ready");
    expect(await clockSeconds(page)).toBe(0);
    expect(await shown(page, "#sim-results")).toBe(false);
  });

  it("selects a component on the canvas and shows its figures; drag and zoom still work", async () => {
    await set(page, "#sim-speed", "5");
    await click(page, "#sim-start");
    await pause(800);
    await click(page, "#sim-pause");
    const picked = await pickOnCanvas(page);
    expect(picked).not.toBe("");
    expect(await text(page, "#sim-inspector")).toContain("State");
    expect(await shown(page, "#sim-inspect-close")).toBe(true);
    await frames(page);
    await page.screenshot({ path: resolve(out, "canvas-selection.png") });
    // the component table selects too, and the canvas outline follows
    const outlined = await canvas(page);
    await page.$$eval("#sim-components button", (b) =>
      (b.find((x) => x.textContent === "Inventory Service") as HTMLElement).click(),
    );
    await frames(page);
    expect(await text(page, "#sim-inspector")).toContain("Inventory Service");
    expect(await canvas(page)).not.toBe(outlined);
    expect(await shown(page, "#sim-component-charts")).toBe(true);
    await click(page, "#sim-inspect-close");
    expect(await text(page, "#sim-inspector")).toBe("");

    await click(page, "#zoom-in");
    await click(page, "#zoom-in");
    await frames(page);
    const zoomed = await canvas(page);
    const box = (await (await page.$("#canvas"))!.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2 + 40, { steps: 5 });
    await page.mouse.up();
    await frames(page);
    expect(await canvas(page)).not.toBe(zoomed);
    // a drag is not a click: nothing got selected
    expect(await text(page, "#sim-inspector")).toBe("");
    await click(page, "#zoom-fit");
  });

  it("completes, replays the record and offers a reset", async () => {
    await set(page, "#sim-speed", "600");
    await click(page, "#sim-resume");
    await waitText(page, "#sim-state", "Completed");
    expect(await visibleControls(page)).toEqual(["replay", "reset"]);
    expect(await text(page, "#sim-active-now")).toContain("at most");
    const live = await text(page, "#sim-metrics");
    // the same configuration computed instantly gives the same figures
    await click(page, "#sim-run");
    await waitText(page, "#sim-status", "metrics cover all of them");
    expect(await text(page, "#sim-metrics")).toBe(live);
    await click(page, "#sim-replay");
    await frames(page);
    expect(await text(page, "#sim-state")).toBe("Completed");
    await page.screenshot({ path: resolve(out, "completed.png") });
    await click(page, "#sim-reset");
    expect(await text(page, "#sim-state")).toBe("Ready");
  });

  it("shows Failed for an invalid configuration", async () => {
    await set(page, "#sim-duration", "0.1");
    await click(page, "#sim-start");
    expect(await text(page, "#sim-state")).toBe("Failed");
    expect(await text(page, "#sim-status")).toContain("sim.schema");
    await set(page, "#sim-duration", "20");
    expect(await text(page, "#sim-state")).toBe("Ready");
  });

  it("switches scenario during a live run", async () => {
    await click(page, "#sim-start");
    await set(page, "#sim-scenario", "healthy");
    await waitText(page, "#sim-status", "Loaded");
    expect(await text(page, "#sim-state")).toBe("Ready");
    expect(await page.$eval("#transport", (e) => (e as HTMLElement).inert)).toBe(false);
  });

  it("navigates the timeline of a live run and keeps the selection in step", async () => {
    await set(page, "#sim-scenario", "database-outage");
    await waitText(page, "#sim-status", "Loaded");
    await set(page, "#sim-speed", "600");
    await click(page, "#sim-start");
    await waitText(page, "#sim-state", "Completed");
    await click(page, "#sim-timeline button");
    expect(await text(page, "#sim-event")).toContain("Failure injected on Orders DB");
    expect(await text(page, "#sim-inspector")).toContain("Orders DB");
    expect(await page.$$eval("#sim-timeline .mine", (l) => l.length)).toBeGreaterThan(0);
    const first = await text(page, "#sim-event");
    await click(page, "#sim-next");
    expect(await text(page, "#sim-event")).not.toBe(first);
    await click(page, "#sim-reset");
  });

  it("cancels an instant computation", async () => {
    await set(page, "#sim-scenario", "");
    await load(page, FAN, { ...CONFIG, durationMs: 600_000, traffic: { ratePerSec: 200 } });
    await page.evaluate(() => {
      (document.querySelector("#sim-run") as HTMLElement).click();
      (document.querySelector("#sim-cancel") as HTMLElement).click();
    });
    await pause(500);
    expect(await text(page, "#sim-status")).toBe("Cancelled.");
    expect(await shown(page, "#sim-results")).toBe(false);
    expect(await text(page, "#sim-state")).toBe("Ready");
  });

  it("stays responsive under load", async () => {
    await load(page, FAN, {
      ...CONFIG,
      id: "load",
      durationMs: 120_000,
      traffic: { ratePerSec: 150, arrival: "poisson" },
    });
    const heap = async (): Promise<number> =>
      Math.round((await page.metrics()).JSHeapUsedSize! / 1e6);
    await page.evaluate(() => {
      const w = window as unknown as { long: number[]; frames: number[]; watch: boolean };
      w.long = [];
      w.frames = [];
      w.watch = true;
      new PerformanceObserver((l) => {
        for (const e of l.getEntries()) w.long.push(e.duration);
      }).observe({ entryTypes: ["longtask"] });
      let last = performance.now();
      const tick = (t: number): void => {
        w.frames.push(t - last);
        last = t;
        if (w.watch) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    const heapBefore = await heap();
    await set(page, "#sim-speed", "20");
    const started = Date.now();
    await click(page, "#sim-start");
    const startMs = Date.now() - started;
    await pause(3000);
    const pauseAsked = Date.now();
    await click(page, "#sim-pause");
    const pauseMs = Date.now() - pauseAsked;
    const reached = await clockSeconds(page);
    await click(page, "#sim-resume");
    await set(page, "#sim-speed", "600");
    await waitText(page, "#sim-state", "Completed");
    const wallMs = Date.now() - started;
    const stats = await page.evaluate(() => {
      const w = window as unknown as { long: number[]; frames: number[]; watch: boolean };
      w.watch = false;
      const f = [...w.frames].sort((a, b) => a - b);
      return {
        frames: f.length,
        frameP50Ms: Math.round(f[Math.floor(f.length * 0.5)] ?? 0),
        frameP95Ms: Math.round(f[Math.floor(f.length * 0.95)] ?? 0),
        longTasks: w.long.length,
        longestTaskMs: Math.round(Math.max(0, ...w.long)),
      };
    });
    const instant = Date.now();
    await click(page, "#sim-run");
    await waitText(page, "#sim-status", "metrics cover all of them");
    measured["load"] = {
      simulatedSeconds: 120,
      requestsPerSecond: 150,
      startMs,
      pauseMs,
      simulatedSecondsAfter3sAt20x: reached,
      liveWallMs: wallMs,
      instantWithDrawingMs: Date.now() - instant,
      heapBeforeMB: heapBefore,
      heapAfterMB: await heap(),
      ...stats,
    };
    await click(page, "#sim-reset");
    // memory after repeated runs, each time after a forced collection
    const cdp = await page.createCDPSession();
    const retained: number[] = [];
    for (let i = 0; i < 4; i++) {
      await click(page, "#sim-start");
      await waitText(page, "#sim-state", "Completed");
      await click(page, "#sim-reset");
      await cdp.send("HeapProfiler.collectGarbage");
      retained.push(await heap());
    }
    measured["heapAfterEachRepeatedRunMB"] = retained;
    expect(retained[3]!).toBeLessThan(retained[0]! * 2 + 20);
    // generous bounds: they catch a frozen page, the report states the measured figures
    expect(pauseMs).toBeLessThan(3000);
    expect(stats.longestTaskMs).toBeLessThan(3000);
  }, 120_000);

  it("times each interaction on a parallel run", async () => {
    await set(page, "#sim-scenario", "");
    await load(page, FAN, {
      ...CONFIG,
      id: "parallel",
      durationMs: 60_000,
      traffic: { ratePerSec: 150, arrival: "poisson" },
      components: { "order-service": { dispatch: "parallel" } },
    });
    // time spent in the page's own handler plus the layout it causes
    const timed = (selector: string): Promise<number> =>
      page.$eval(selector, (e) => {
        const from = performance.now();
        (e as HTMLElement).click();
        void document.body.offsetHeight;
        return Math.round((performance.now() - from) * 10) / 10;
      });
    const times: Record<string, number> = {};
    times["startMs"] = await timed("#sim-start");
    await pause(300);
    times["pauseMs"] = await timed("#sim-pause");
    times["stepMs"] = await timed("#sim-step");
    times["stepManyMs"] = await timed("#sim-step-many");
    times["resumeMs"] = await timed("#sim-resume");
    times["stopMs"] = await timed("#sim-stop");
    times["resetMs"] = await timed("#sim-reset");
    expect(await text(page, "#sim-state")).toBe("Ready");
    times["instantRunMs"] = await (async () => {
      const from = Date.now();
      await click(page, "#sim-run");
      await waitText(page, "#sim-status", "metrics cover all of them");
      return Date.now() - from;
    })();
    const component = await page.$eval(
      "#sim-inspect option:nth-child(2)",
      (o) => (o as HTMLOptionElement).value,
    );
    times["inspectMs"] = await page.$eval(
      "#sim-inspect",
      (e, v) => {
        const from = performance.now();
        (e as HTMLSelectElement).value = v;
        e.dispatchEvent(new Event("change"));
        void document.body.offsetHeight;
        return Math.round((performance.now() - from) * 10) / 10;
      },
      component,
    );
    times["timelineNextMs"] = await timed("#sim-next");
    times["scenarioSwitchMs"] = await (async () => {
      const from = Date.now();
      await set(page, "#sim-scenario", "database-outage");
      await waitText(page, "#sim-status", "Loaded");
      return Date.now() - from;
    })();
    measured["interactions"] = times;
    // generous bound, as above
    for (const ms of Object.values(times)) expect(ms).toBeLessThan(5000);
  }, 120_000);
});

describe("responsive layout", () => {
  it.each([
    [360, 740],
    [390, 844],
    [768, 1024],
    [1024, 700],
    [1440, 900],
  ])("works at %ix%i", async (width, height) => {
    const p = await openApp(width, height);
    await click(p, "#sim-start");
    await pause(500);
    await click(p, "#sim-pause");
    expect(await text(p, "#sim-state")).toBe("Paused");
    await set(
      p,
      "#sim-inspect",
      await p.$eval("#sim-inspect option:nth-child(2)", (o) => (o as HTMLOptionElement).value),
    );
    const layout = await p.evaluate(() => {
      const rect = (s: string): DOMRect => {
        const e = document.querySelector(s)!;
        e.scrollIntoView({ block: "center" });
        return e.getBoundingClientRect();
      };
      const boxes = ["#sim-resume", "#sim-step", "#sim-stop", "#sim-reset"].map(rect);
      document.querySelector("#sim-resume")!.scrollIntoView({ block: "center" });
      const now = ["#sim-resume", "#sim-step", "#sim-step-many", "#sim-stop", "#sim-reset"].map(
        (s) => document.querySelector(s)!.getBoundingClientRect(),
      );
      const overlaps = now.some((a, i) =>
        now.some(
          (b, j) =>
            i < j &&
            a.left < b.right - 1 &&
            b.left < a.right - 1 &&
            a.top < b.bottom - 1 &&
            b.top < a.bottom - 1,
        ),
      );
      const wide = [
        "#sim-metrics table",
        "#sim-components table",
        "#sim-inspector table",
        "#sim-chart-active",
        "#sim-timeline",
      ]
        .map(rect)
        .map((r) => Math.round(r.right));
      const canvasBox = rect("#canvas");
      return {
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        controlsInside: boxes.every((b) => b.width > 0 && b.left >= 0 && b.right <= innerWidth + 1),
        overlaps,
        widest: Math.max(...wide),
        canvas: [Math.round(canvasBox.width), Math.round(canvasBox.height)],
        inner: innerWidth,
      };
    });
    await p.evaluate(() => document.querySelector("#sim-resume")!.scrollIntoView());
    await p.screenshot({ path: resolve(out, `responsive-${width}.png`) });
    await click(p, "#sim-inspect-close");
    expect(await text(p, "#sim-inspector")).toBe("");
    await p.close();
    measured[`layout-${width}`] = layout;
    expect(layout.overflow).toBeLessThanOrEqual(0);
    expect(layout.controlsInside).toBe(true);
    expect(layout.overlaps).toBe(false);
    expect(layout.widest).toBeLessThanOrEqual(width + 1);
    expect(layout.canvas[0]).toBeGreaterThan(200);
    expect(layout.canvas[1]).toBeGreaterThan(150);
  });

  it("logged no console errors", () => {
    expect(problems).toEqual([]);
  });
});
