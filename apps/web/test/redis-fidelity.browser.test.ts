import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  enginePath,
  type CanonicalDocument,
  type PacketEvent,
  type Point,
} from "@archflow/canonical-model";
import { launch, loadArtifacts, renderDisplayLists } from "@archflow/qa";
import { serializeEngineDocument, toEngineDocument } from "@archflow/renderer-adapter";
import { textToAnimation } from "@archflow/scenario-synthesizer";
import { exportFrameTime } from "../src/export.ts";

/**
 * The exported WebM shows the same Redis cache-aside events as playback: the production app
 * exports the example (auto camera off, 1280x720, 30 fps), Chrome decodes the video, and for each
 * of the 8 cache-miss and 4 cache-hit events the frames at 30 % and 70 % of its flight show the
 * packet on that event's own directed connector, further along it at 70 % (it travels the way
 * the arrow points), and not on the twin connector running the other way.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TEXT = readFileSync(resolve(repoRoot, "fixtures/regression/redis-cache-aside.txt"), "utf8");
const W = 1280;
const H = 720;
const FPS = 30;

let server: Server | undefined;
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
  page.on("pageerror", (e) => problems.push(`pageerror: ${(e as Error).message}`));
  downloads = mkdtempSync(join(tmpdir(), "archflow-redis-"));
  const cdp = await page.createCDPSession();
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
  await page.setViewport({ width: 1366, height: 900 });
  await page.goto(base, { waitUntil: "load" });
  await page.waitForFunction(() => !document.querySelector("#placeholder:not([hidden])"), {
    timeout: 20_000,
  });
}, 120_000);

afterAll(async () => {
  await browser?.close();
  server?.close();
  if (downloads) rmSync(downloads, { recursive: true, force: true });
});

async function waitForFile(ext: string, timeoutMs = 90_000): Promise<string> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const f = readdirSync(downloads).find((x) => x.endsWith(ext));
    if (f) return join(downloads, f);
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`no ${ext} download`);
}

interface Job {
  step: string;
  frames: [number, number, number]; // baseline, 30 %, 70 %
  path: Point[]; // the step's connector in video px, sender to receiver
  twin: Point[] | undefined; // the connector between the same components, other direction
}
interface Measured {
  step: string;
  s30: number;
  s70: number;
  onPath: number;
  onTwin: number;
}

describe("Redis cache-aside WebM export", () => {
  it("shows every event moving along its own directed connector", async () => {
    // what the app will play: same text, same pipeline, same layout
    const r = textToAnimation(TEXT);
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    const doc: CanonicalDocument = r.document;
    const a = toEngineDocument(doc, { groups: "flatten" });
    if (!a.ok) throw new Error(JSON.stringify(a.errors));
    const run = await renderDisplayLists(
      browser,
      loadArtifacts(repoRoot),
      serializeEngineDocument(a.document),
      [0],
    );
    if (!run.ok) throw new Error(run.error);

    // the production app: describe, animate, export with a fixed view
    await page.$eval("#welcome-close", (e) => (e as HTMLElement).click()).catch(() => {});
    await page.click("#tab-text");
    await page.$eval(
      "#source",
      (e, v) => {
        (e as HTMLTextAreaElement).value = v;
        e.dispatchEvent(new Event("input", { bubbles: true }));
      },
      TEXT,
    );
    await page.click("#animate");
    await page.waitForFunction(
      () =>
        /Redis Cache with Spring Boot/.test(document.title + document.body.innerText) &&
        !(document.querySelector("#animate") as HTMLButtonElement).disabled,
      { timeout: 30_000 },
    );
    if (await page.$eval("#auto-camera", (e) => (e as HTMLInputElement).checked))
      await page.click("#auto-camera");
    await page.click("#open-export");
    await page.waitForFunction(
      () => (document.querySelector("#export-dialog") as HTMLDialogElement).open,
    );
    await page.select("#format", "webm");
    await page.select("#size", `${W}x${H}`);
    await page.select("#fps", String(FPS));
    await page.click("#export");
    const file = await waitForFile(".webm");
    await page.waitForFunction(
      () => /Saved/.test(document.querySelector("#export-msg")?.textContent ?? ""),
      { timeout: 90_000 },
    );
    const bytes = readFileSync(file);
    expect(bytes.subarray(0, 4).toString("hex")).toBe("1a45dfa3"); // EBML header

    // world -> video px: the painter fits the engine's content bounds into the frame
    const [bx, by, bw, bh] = run.bounds;
    const k = Math.min(W / bw, H / bh);
    const toPx = (p: Point): Point => ({
      x: (W - bw * k) / 2 - bx * k + p.x * k,
      y: (H - bh * k) / 2 - by * k + p.y * k,
    });
    const node = (id: string) => doc.diagram.nodes.find((n) => n.id === id)!;
    const pathOf = (edgeId: string): Point[] => {
      const e = doc.diagram.edges.find((x) => x.id === edgeId)!;
      return enginePath(node(e.from), node(e.to), e.waypoints ?? [], false, true).map(toPx);
    };
    const frameOf = (t: number) => Math.round((t * FPS) / 1000);
    const packets = doc.scenario!.events.filter((e): e is PacketEvent => e.type === "packet");
    expect(packets).toHaveLength(12);
    const jobs: Job[] = packets.map((p) => {
      const twin = doc.diagram.edges.find((e) => e.from === p.to && e.to === p.from);
      return {
        step: `${node(p.from).label} -> ${node(p.to).label}`,
        frames: [0, frameOf(p.t + p.durationMs * 0.3), frameOf(p.t + p.durationMs * 0.7)],
        path: pathOf(p.edgeId!),
        twin: twin ? pathOf(twin.id) : undefined,
      };
    });
    for (const j of jobs)
      for (const i of j.frames)
        expect(exportFrameTime(i, run.durationMs, FPS)).toBeCloseTo((i * 1000) / FPS);

    // decode the video in Chrome and measure the packet along each connector
    const video = await browser.newPage();
    await video.setContent("<!doctype html><meta charset=utf-8><title>webm</title>");
    const measured: Measured[] = await video.evaluate(
      async (b64: string, js: Job[], fps: number) => {
        const bin = atob(b64);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        const v = document.createElement("video");
        v.muted = true;
        v.src = URL.createObjectURL(new Blob([u8], { type: "video/webm" }));
        await new Promise((ok, fail) => {
          v.onloadeddata = ok;
          v.onerror = () => fail(new Error("the WebM does not decode"));
        });
        const c = document.createElement("canvas");
        c.width = v.videoWidth;
        c.height = v.videoHeight;
        const ctx = c.getContext("2d", { willReadFrequently: true })!;
        const cache = new Map<number, Uint8ClampedArray>();
        const frame = async (i: number): Promise<Uint8ClampedArray> => {
          if (!cache.has(i)) {
            v.currentTime = (i + 0.5) / fps;
            await new Promise((ok) => (v.onseeked = ok));
            ctx.drawImage(v, 0, 0);
            cache.set(i, ctx.getImageData(0, 0, c.width, c.height).data);
          }
          return cache.get(i)!;
        };
        const near = (pts: { x: number; y: number }[], x: number, y: number) => {
          let best = { d: Infinity, along: 0 };
          let run = 0;
          for (let i = 1; i < pts.length; i++) {
            const a = pts[i - 1]!;
            const q = pts[i]!;
            const len = Math.hypot(q.x - a.x, q.y - a.y);
            const f = len
              ? Math.max(
                  0,
                  Math.min(1, ((x - a.x) * (q.x - a.x) + (y - a.y) * (q.y - a.y)) / len ** 2),
                )
              : 0;
            const d = Math.hypot(a.x + f * (q.x - a.x) - x, a.y + f * (q.y - a.y) - y);
            if (d < best.d) best = { d, along: run + f * len };
            run += len;
          }
          return { ...best, total: run };
        };
        const out = [];
        for (const j of js) {
          // one seek at a time: a video element decodes one position
          const f0 = await frame(j.frames[0]);
          const f30 = await frame(j.frames[1]);
          const f70 = await frame(j.frames[2]);
          const diff = (f: Uint8ClampedArray, o: number) =>
            Math.abs(f[o]! - f0[o]!) +
            Math.abs(f[o + 1]! - f0[o + 1]!) +
            Math.abs(f[o + 2]! - f0[o + 2]!);
          const xs = j.path.map((p) => p.x);
          const ys = j.path.map((p) => p.y);
          const x0 = Math.max(0, Math.floor(Math.min(...xs) - 14));
          const x1 = Math.min(c.width - 1, Math.ceil(Math.max(...xs) + 14));
          const y0 = Math.max(0, Math.floor(Math.min(...ys) - 14));
          const y1 = Math.min(c.height - 1, Math.ceil(Math.max(...ys) + 14));
          let w30 = 0,
            s30 = 0,
            w70 = 0,
            s70 = 0,
            onPath = 0,
            onTwin = 0;
          for (let y = y0; y <= y1; y++)
            for (let x = x0; x <= x1; x++) {
              const m = near(j.path, x, y);
              const t = j.twin ? near(j.twin, x, y).d : Infinity;
              if (m.d > 10) continue;
              const o = (y * c.width + x) * 4;
              const d30 = diff(f30, o);
              const d70 = diff(f70, o);
              if (Math.max(d30, d70) < 90) continue; // codec noise, unchanged line
              if (m.d <= 4 && t > 6) onPath += Math.max(d30, d70);
              if (t <= 4 && m.d > 6) onTwin += Math.max(d30, d70);
              if (d30 > d70) {
                w30 += d30;
                s30 += d30 * m.along;
              } else {
                w70 += d70;
                s70 += d70 * m.along;
              }
            }
          const total = near(j.path, j.path.at(-1)!.x, j.path.at(-1)!.y).total;
          out.push({
            step: j.step,
            s30: w30 ? s30 / w30 / total : -1,
            s70: w70 ? s70 / w70 / total : -1,
            onPath,
            onTwin,
          });
        }
        return out;
      },
      bytes.toString("base64"),
      jobs,
      FPS,
    );
    await video.close();

    for (const m of measured) {
      expect(m.s30, `${m.step}: packet seen at 30 %`).toBeGreaterThan(0);
      expect(m.s70, `${m.step}: further along its arrow at 70 %`).toBeGreaterThan(m.s30 + 0.15);
      expect(m.onPath, `${m.step}: on its own connector, not the twin`).toBeGreaterThan(
        3 * m.onTwin,
      );
    }
    expect(measured.map((m) => m.step)).toEqual([
      "Client -> Spring Boot API",
      "Spring Boot API -> Redis",
      "Redis -> Spring Boot API",
      "Spring Boot API -> PostgreSQL",
      "PostgreSQL -> Spring Boot API",
      "Spring Boot API -> Redis",
      "Redis -> Spring Boot API",
      "Spring Boot API -> Client",
      "Client -> Spring Boot API",
      "Spring Boot API -> Redis",
      "Redis -> Spring Boot API",
      "Spring Boot API -> Client",
    ]);
    expect(problems).toEqual([]);
  }, 240_000);
});
