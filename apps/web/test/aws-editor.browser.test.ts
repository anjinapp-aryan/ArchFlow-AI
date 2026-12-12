import { spawnSync } from "node:child_process";
import type { Server } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launch } from "@archflow/qa";

/**
 * The AWS visual editor in the production build: confirmation before anything is replaced,
 * palette drag and drop onto the canvas with hierarchy checks, rejection messages, undo/redo,
 * keyboard operation and discarding. Drag events are dispatched as real DragEvents with a
 * DataTransfer (headless Chrome cannot start a native drag).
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

const status = (): Promise<{ text: string; error: boolean }> =>
  page.$eval("#aws-ed-status", (e) => ({
    text: e.textContent ?? "",
    error: e.classList.contains("error"),
  }));

const outlineLabels = (): Promise<string[]> =>
  page.$$eval("#aws-ed-outline option", (o) => o.map((x) => (x.textContent ?? "").trim()));

const settle = (ms = 400): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Start a palette drag of `key` and hover the canvas at (x, y) in CSS pixels. */
async function dragOver(key: string, x: number, y: number, drop = false): Promise<void> {
  await page.evaluate(
    (k, px, py, doDrop) => {
      const type = "application/x-archflow-aws-palette";
      const item = document.querySelector(`.aws-pal-item[data-key="${k}"]`)!;
      const dt = new DataTransfer();
      item.dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: dt }));
      dt.setData(type, k);
      const canvas = document.getElementById("canvas") as HTMLCanvasElement;
      const r = canvas.getBoundingClientRect();
      const init = {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
        clientX: r.left + px,
        clientY: r.top + py,
      };
      canvas.dispatchEvent(new DragEvent("dragover", init));
      if (doDrop) canvas.dispatchEvent(new DragEvent("drop", init));
      item.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: dt }));
    },
    key,
    x,
    y,
    drop,
  );
  await settle(drop ? 1500 : 50);
}

/** Canvas points (grid) where hovering `key` says it can be dropped, by target container name. */
async function probe(key: string): Promise<{
  ok: { x: number; y: number; where: string }[];
  refused: { x: number; y: number; text: string }[];
}> {
  const size = await page.$eval("#canvas", (c) => ({ w: c.clientWidth, h: c.clientHeight }));
  const ok: { x: number; y: number; where: string }[] = [];
  const refused: { x: number; y: number; text: string }[] = [];
  for (let gy = 0.06; gy < 1; gy += 0.1)
    for (let gx = 0.04; gx < 1; gx += 0.08) {
      const x = Math.round(size.w * gx);
      const y = Math.round(size.h * gy);
      await dragOver(key, x, y);
      const s = await status();
      const m = /^Drop to add .+ to (.+)\.$/.exec(s.text);
      if (m) ok.push({ x, y, where: m[1]! });
      else if (s.error) refused.push({ x, y, text: s.text });
    }
  return { ok, refused };
}

describe("AWS visual editor (production build)", () => {
  let originalSource = "";

  it("asks for confirmation and changes nothing until it is given", async () => {
    originalSource = await page.$eval("#source", (e) => (e as HTMLTextAreaElement).value);
    await page.click("#side-tab-build");
    await page.click("#aws-ed-start-new");
    expect(await page.$eval("#aws-ed-confirm", (e) => (e as HTMLElement).hidden)).toBe(false);
    expect(await page.$eval("#aws-ed-confirm-text", (e) => e.textContent)).toMatch(
      /replaces the current diagram/,
    );
    expect(await page.$eval("#source", (e) => (e as HTMLTextAreaElement).value)).toBe(
      originalSource,
    );
    await page.click("#aws-ed-confirm-cancel");
    expect(await page.$eval("#aws-ed-session", (e) => (e as HTMLElement).hidden)).toBe(true);
    expect(await page.$eval("#source", (e) => (e as HTMLTextAreaElement).value)).toBe(
      originalSource,
    );
  });

  it("starts a new AWS diagram through the pipeline", async () => {
    await page.click("#aws-ed-start-new");
    await page.click("#aws-ed-confirm-ok");
    await page.waitForFunction(
      () => !(document.getElementById("aws-ed-session") as HTMLElement).hidden,
      {
        timeout: 30_000,
      },
    );
    await settle(800);
    const labels = await outlineLabels();
    expect(labels).toEqual(expect.arrayContaining(["AWS Cloud", "Region", "Users"]));
    expect(await page.$eval("#source", (e) => (e as HTMLTextAreaElement).value)).toContain(
      "archflow/canonical@1",
    );
  });

  it("shows the palette with real icons and finds services by search", async () => {
    const sections = await page.$$eval(".aws-pal-section > summary", (s) =>
      s.map((x) => x.textContent),
    );
    expect(sections.length).toBeGreaterThan(5);
    // icons are drawn on canvases (non-blank pixels), not inserted as images
    const painted = await page.evaluate(() => {
      const c = document.querySelector<HTMLCanvasElement>(
        ".aws-pal-item canvas[data-key='group:aws.vpc']",
      )!;
      return new Promise<boolean>((res) =>
        setTimeout(() => {
          const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
          res(d.some((v, i) => i % 4 === 3 && v > 0));
        }, 300),
      );
    });
    expect(painted).toBe(true);
    expect(await page.$$eval("#aws-pal-list img, #aws-pal-list svg", (n) => n.length)).toBe(0);
    await page.type("#aws-pal-search", "load balancer");
    await settle(200);
    const names = await page.$$eval(".aws-pal-item .aws-pal-name", (n) =>
      n.map((x) => x.textContent),
    );
    expect(names.join(" ")).toMatch(/ALB|ELB|NLB/);
    await page.$eval("#aws-pal-search", (e) => {
      (e as HTMLInputElement).value = "";
      e.dispatchEvent(new Event("input"));
    });
  });

  it("refuses a VPC outside a Region with the reason, and accepts it inside one", async () => {
    const vpc = "group:aws.vpc";
    const { ok, refused } = await probe(vpc);
    expect(refused.length).toBeGreaterThan(0);
    expect(refused[0]!.text).toMatch(/Region/);
    const inRegion = ok.find((p) => p.where === "Region");
    expect(inRegion).toBeDefined();
    const before = (await outlineLabels()).length;
    // a refused drop changes nothing
    const bad = refused[0]!;
    await dragOver(vpc, bad.x, bad.y, true);
    expect((await status()).error).toBe(true);
    expect((await outlineLabels()).length).toBe(before);
    // a valid drop adds the container
    await dragOver(vpc, inRegion!.x, inRegion!.y, true);
    expect((await outlineLabels()).length).toBe(before + 1);
    expect(await outlineLabels()).toContain("VPC");
    expect(problems).toEqual([]);
  });

  it("undoes and redoes with the buttons and with Ctrl+Z / Ctrl+Y", async () => {
    const withVpc = (await outlineLabels()).length;
    await page.click("#aws-ed-undo");
    await settle(1200);
    expect((await outlineLabels()).length).toBe(withVpc - 1);
    await page.click("#aws-ed-redo");
    await settle(1200);
    expect((await outlineLabels()).length).toBe(withVpc);
    await page.focus("#canvas");
    await page.keyboard.down("Control");
    await page.keyboard.press("z");
    await page.keyboard.up("Control");
    await settle(1200);
    expect((await outlineLabels()).length).toBe(withVpc - 1);
    await page.keyboard.down("Control");
    await page.keyboard.press("y");
    await page.keyboard.up("Control");
    await settle(1200);
    expect((await outlineLabels()).length).toBe(withVpc);
  });

  it("adds a service from the keyboard into the selected container and edits it in the inspector", async () => {
    await page.select("#aws-ed-outline", "group:region");
    await page.type("#aws-pal-search", "dynamodb");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("data-key"))).toBe(
      "service:aws.dynamodb",
    );
    await page.keyboard.press("Enter");
    await settle(1500);
    expect(await outlineLabels()).toContain("DynamoDB");
    // the new component is selected: rename it
    await page.$eval("#aws-ed-f-label", (e) => ((e as HTMLInputElement).value = ""));
    await page.type("#aws-ed-f-label", "Orders table");
    await page.keyboard.press("Enter");
    await settle(1500);
    expect(await outlineLabels()).toContain("Orders table");
    // settings within CONFIG_LIMITS; a bad key is explained and not applied
    await page.click("#aws-ed-inspector fieldset button:not(.primary)");
    await page.type("#aws-ed-cfg-k0", "bad key");
    await page.type("#aws-ed-cfg-v0", "x");
    await page.click("#aws-ed-cfg-save");
    expect(await page.$eval("#aws-ed-config-msg", (e) => e.textContent)).toMatch(/may only use/);
    await page.$eval("#aws-ed-cfg-k0", (e) => ((e as HTMLInputElement).value = ""));
    await page.type("#aws-ed-cfg-k0", "billing_mode");
    await page.$eval("#aws-ed-cfg-k0", (e) =>
      e.dispatchEvent(new Event("input", { bubbles: true })),
    );
    await page.click("#aws-ed-cfg-save");
    await settle(1500);
    expect(await page.$eval("#source", (e) => (e as HTMLTextAreaElement).value)).toContain(
      "billing_mode",
    );
  });

  it("moves the selection with the arrow keys and deletes it with Delete", async () => {
    const x0 = await page.$eval("#aws-ed-f-x", (e) => Number((e as HTMLInputElement).value));
    await page.focus("#canvas");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await settle(2000);
    const x1 = await page.$eval("#aws-ed-f-x", (e) => Number((e as HTMLInputElement).value));
    expect(x1).toBe(x0 + 16);
    await page.focus("#canvas");
    await page.keyboard.press("Delete");
    await settle(1500);
    expect(await outlineLabels()).not.toContain("Orders table");
  });

  it("discard changes restores the source from before editing", async () => {
    await page.click("#aws-ed-discard");
    await settle(2500);
    expect(await page.$eval("#source", (e) => (e as HTMLTextAreaElement).value)).toBe(
      originalSource,
    );
    expect(await page.$eval("#aws-ed-session", (e) => (e as HTMLElement).hidden)).toBe(true);
    expect(problems).toEqual([]);
  });
});
