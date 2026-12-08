import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseCanonical, type CanonicalDocument, type Story } from "@archflow/canonical-model";
import { launch } from "@archflow/qa";

/**
 * Regression tests for the Phase 2 acceptance defects (see docs/audits/PHASE2_DEFECT_REGISTER.md),
 * in the production build (real CSP).
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const shots = resolve(repoRoot, "artifacts", "phase2_remediation");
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
  downloads = mkdtempSync(join(tmpdir(), "archflow-remediation-"));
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

type Saved = CanonicalDocument & { story: Story };

const animate = async (tab: "text" | "mermaid" | "json", source: string): Promise<void> => {
  await click(`#tab-${tab}`);
  await page.$eval("#source", (e, v) => ((e as HTMLTextAreaElement).value = v), source);
  await click("#animate");
  await animated();
  await frames();
};
const saved = async (): Promise<Saved> => {
  const doc = (await download()) as Saved;
  const r = parseCanonical(doc);
  expect(r.ok ? [] : r.errors).toEqual([]);
  return doc;
};
/** Connectors of chapter `i` as "from>to", read from a saved document. */
const outlined = (doc: Saved, i: number): string[] =>
  (doc.story.chapters[i]!.edges ?? []).map((id) => {
    const e = doc.diagram.edges.find((x) => x.id === id)!;
    return `${e.from}>${e.to}`;
  });
const check = async (key: string, id: string): Promise<void> => {
  await click(`#pane-story [data-k="${key}-${id}"]`);
};
const disabled = (selector: string): Promise<boolean> =>
  page.$eval(selector, (e) => (e as HTMLButtonElement).disabled);
const count = (selector: string): Promise<number> => page.$$eval(selector, (l) => l.length);
const waitStatus = (part: string): Promise<unknown> =>
  page.waitForFunction(
    (p) => document.querySelector("#sim-status")!.textContent!.includes(p),
    { timeout: 60_000 },
    part,
  );
const runInstantly = async (): Promise<void> => {
  await click("#side-tab-simulate");
  await page.waitForFunction(
    () => !(document.querySelector("#sim-run") as HTMLButtonElement).disabled,
  );
  await click("#sim-run");
  await waitStatus("Showing");
};
/** Top-left pixel of the canvas: the background of the animation theme. */
const corner = (): Promise<number[]> =>
  page.$eval("#canvas", (c) => {
    const d = (c as HTMLCanvasElement).getContext("2d")!.getImageData(2, 2, 1, 1).data;
    return [d[0]!, d[1]!, d[2]!];
  });
const near = (a: number[], b: number[]): boolean => a.every((v, i) => Math.abs(v - b[i]!) <= 8);
const theme = async (id: string): Promise<void> => {
  await page.select("#theme", id);
  await frames();
};

/** Export the current animation and return the background pixel of its first decoded frame. */
async function exportedCorner(): Promise<number[]> {
  for (const f of readdirSync(downloads)) rmSync(join(downloads, f));
  await click("#open-export");
  await page.select("#size", "1280x720");
  await click("#export");
  await page.waitForFunction(
    () => /Saved/.test(document.querySelector("#export-msg")?.textContent ?? ""),
    { timeout: 150_000 },
  );
  await page.$eval("#export-dialog", (d) => (d as HTMLDialogElement).close());
  const t0 = Date.now();
  let file: string | undefined;
  while (!(file = readdirSync(downloads).find((f) => f.endsWith(".webm")))) {
    if (Date.now() - t0 > 20_000) throw new Error("no video");
    await new Promise((r) => setTimeout(r, 200));
  }
  // decoded on a blank page: the application's CSP does not allow data: media
  const viewer = await browser.newPage();
  try {
    return await viewer.evaluate(
      async (b64) => {
        const v = document.createElement("video");
        v.muted = true;
        v.src = `data:video/webm;base64,${b64}`;
        document.body.append(v);
        await v.play();
        // a frame is only certain to be drawable once the video has presented one
        await new Promise((r) => v.requestVideoFrameCallback(r));
        v.pause();
        const c = document.createElement("canvas");
        c.width = v.videoWidth;
        c.height = v.videoHeight;
        const ctx = c.getContext("2d")!;
        ctx.drawImage(v, 0, 0);
        const d = ctx.getImageData(2, 2, 1, 1).data;
        return [d[0]!, d[1]!, d[2]!];
      },
      readFileSync(join(downloads, file)).toString("base64"),
    );
  } finally {
    await viewer.close();
    await page.bringToFront();
  }
}

const SHOP = ["client[Client] --> gw[Gateway]", "gw --> auth[Auth Service]", "gw --> db[(Orders)]"];
const mermaid = (lines: string[]): string => ["flowchart LR", ...lines].join("\n");

describe("story data after source edits", () => {
  it("I-2: highlights stay on their connector when lines are added or removed", async () => {
    await animate("mermaid", mermaid(SHOP));
    await click("#side-tab-story");
    await click("#story-add");
    const ids = await page.$$eval("#story-list-edges input", (l) =>
      l.map((e) => (e as HTMLElement).dataset["k"]!.slice("edges-".length)),
    );
    await check("edges", ids[1]!); // gw → auth
    expect(outlined(await saved(), 0)).toEqual(["gw>auth"]);

    const before = ["cdn[CDN] --> client", ...SHOP];
    await animate("mermaid", mermaid(before));
    expect(outlined(await saved(), 0)).toEqual(["gw>auth"]);
    await animate("mermaid", mermaid([...before, "db --> backup[Backup]"]));
    expect(outlined(await saved(), 0)).toEqual(["gw>auth"]);
    await animate("mermaid", mermaid(["a[A] --> b[B]", "b --> client", ...before]));
    expect(outlined(await saved(), 0)).toEqual(["gw>auth"]);
    await animate("mermaid", mermaid(SHOP)); // lines removed again
    expect(outlined(await saved(), 0)).toEqual(["gw>auth"]);
    // saved and reopened
    const doc = await saved();
    await animate("json", JSON.stringify(doc));
    expect(outlined(await saved(), 0)).toEqual(["gw>auth"]);

    // the referenced connector itself is removed: reported, and nothing else is outlined
    await animate("mermaid", mermaid(SHOP));
    await animate("mermaid", mermaid([SHOP[0]!, "auth[Auth Service]", SHOP[2]!]));
    expect(await text("#story-message")).toContain("connector Gateway → Auth Service");
    expect(outlined(await saved(), 0)).toEqual([]);
    expect(problems).toEqual([]);
  }, 120_000);

  it("I-1: undo after a source edit, repeatedly, always saves a file that opens", async () => {
    const lines = ["u[User] --> api[API]", "api --> auth[Auth]", "api --> db[Db]"];
    await animate("mermaid", mermaid(lines));
    await click("#side-tab-story");
    await click("#story-add");
    await check("nodes", "auth");
    await click('#pane-story [data-k="add-key"]');
    await click("#story-add");
    await check("nodes", "db");
    await setField("title", "Second");

    const without = mermaid([lines[0]!, lines[2]!]);
    await animate("mermaid", without);
    await saved();
    let steps = 0;
    while (!(await disabled("#story-undo"))) {
      steps++;
      await click("#story-undo");
      if (await page.$eval("#story-body", (e) => !(e as HTMLElement).hidden)) {
        const doc = await saved();
        expect(JSON.stringify(doc.story)).not.toContain('"auth"');
        await animate("json", JSON.stringify(doc));
        // the saved file is another diagram name; come back to the edited one
        await animate("mermaid", without);
        await click("#side-tab-story");
      }
    }
    expect(steps).toBeGreaterThanOrEqual(1);
    // putting the component back, then removing it again, stays valid too
    await click("#story-generate");
    await animate("mermaid", mermaid(lines));
    await saved();
    await animate("mermaid", without);
    await click("#story-undo");
    await saved();
    expect(problems).toEqual([]);
  }, 150_000);

  it("I-3 and I-6: shortening keeps outlines; a very short chapter takes captions safely", async () => {
    await animate("mermaid", mermaid(["x[X] --> y[Y]", "y --> z[Z]"]));
    await click("#side-tab-story");
    await click("#story-add");
    await check("nodes", "x");
    await click('#pane-story [data-k="add-highlight"]');
    await setField("h-for-0", "1");
    await setField("h-at-0", "3");
    await setField("duration", "2");
    const doc = await saved();
    expect(doc.story.chapters[0]).not.toHaveProperty("highlights");
    expect(doc.story.chapters[0]!.nodes).toEqual(["x"]);

    await setField("duration", "0.3");
    await click('#pane-story [data-k="add-caption"]');
    await click('#pane-story [data-k="add-caption"]');
    await click('#pane-story [data-k="add-caption"]');
    expect(await text("#story-message")).toContain("No room for another caption");
    await saved();
    expect(problems).toEqual([]);
  }, 120_000);
});

describe("authored story and theme around a simulation", () => {
  let source = "";

  it("U-1: edits survive instant and live runs, repeatedly, and the saved file reopens", async () => {
    await page.select("#examples", "bench-text");
    await animated();
    await click("#side-tab-story");
    await click("#story-generate");
    source = JSON.stringify(await saved());
    await animate("json", source);
    await click("#side-tab-story");
    await setField("title", "My overview");
    await setField("description", "Kept words");
    await click('#pane-story [data-k="add-caption"]');
    await click('#pane-story [data-k="add-key"]');
    await click("#story-next");
    await setField("title", "My second chapter");
    const mine = (await saved()).story;

    const kept = async (): Promise<void> => {
      expect((await saved()).story).toEqual(mine);
      await animate("json", source);
      expect((await saved()).story).toEqual(mine);
    };
    for (let round = 0; round < 2; round++) {
      await runInstantly();
      await click("#sim-exit");
      expect(await disabled("#story-undo")).toBe(false);
      await kept();

      await click("#side-tab-simulate");
      await click("#sim-start");
      await click("#sim-pause");
      await click("#sim-resume");
      await click("#sim-reset");
      await kept();
    }
    // animating while a simulation is on screen also keeps them
    await runInstantly();
    await animate("json", source);
    await kept();
    await animate("json", JSON.stringify(await saved()));
    expect((await saved()).story).toEqual(mine);
    expect(problems).toEqual([]);
  }, 180_000);

  it("U-1: a download during a live run, and a failed restart, keep the authored story", async () => {
    await animate("json", source);
    const mine = (await saved()).story;
    await click("#side-tab-simulate");
    await click("#sim-start");
    expect((await saved()).story).toEqual(mine);
    await click("#sim-stop");
    await page.$eval("#sim-json", (e) => {
      const area = e as HTMLTextAreaElement;
      area.value = JSON.stringify({ ...JSON.parse(area.value), durationMs: -1 });
    });
    await click("#sim-json-apply");
    await click("#sim-start"); // refused: the edited diagram comes back
    await click("#side-tab-diagnostics");
    expect(await text("#quality-message")).not.toContain("simulation is shown");
    expect((await saved()).story).toEqual(mine);
    await page.reload({ waitUntil: "load" });
    await page.waitForFunction(() => document.querySelector("#doc-title")?.textContent);
    await animated();
    expect(problems).toEqual([]);
  }, 120_000);

  it("U-8: story controls pause while a live run owns the canvas", async () => {
    await animate("json", source);
    await click("#side-tab-story");
    await click("#story-mode");
    await click("#side-tab-simulate");
    await click("#sim-start");
    const inert = (): Promise<boolean> =>
      page.$eval("#story-play", (e) => e.closest("[inert]") !== null);
    expect(await inert()).toBe(true);
    expect(await text("#story-message")).toContain("paused while a live simulation");
    expect(await page.$eval("body", (b) => b.classList.contains("telling"))).toBe(false);
    await click("#sim-reset");
    expect(await inert()).toBe(false);
    expect(await text("#story-message")).not.toContain("paused");
    expect(await page.$eval("#story-mode", (e) => (e as HTMLInputElement).checked)).toBe(true);
    await click("#story-mode");
    expect(problems).toEqual([]);
  }, 120_000);

  it("H-1 and H-2: the chosen theme and the live overlay survive the simulation", async () => {
    await page.select("#examples", "bench-text");
    await animated();
    // leaving is refused while a video of the simulation renders, and works afterwards
    await runInstantly();
    await click("#open-export");
    await page.select("#size", "1280x720");
    await click("#export");
    await page.$eval("#export-dialog", (d) => (d as HTMLDialogElement).close());
    await click("#sim-exit");
    expect(await text("#export-msg")).toMatch(/being exported|Rendering/);
    await click("#cancel");
    await page.waitForFunction(
      () => !(document.querySelector("#theme") as HTMLSelectElement).disabled,
    );
    await page.$eval("#export-dialog", (d) => (d as HTMLDialogElement).close());
    expect(await page.$eval("#sim-exit", (e) => (e as HTMLElement).hidden)).toBe(false);
    await click("#sim-exit");
    await click("#loop"); // the exported and compared frames are the first ones
    const background: Record<string, number[]> = {};
    for (const id of ["default", "light", "midnight"]) {
      await theme(id);
      background[id] = await corner();
    }
    expect(near(background["light"]!, background["default"]!)).toBe(false);
    expect(near(background["midnight"]!, background["default"]!)).toBe(false);

    for (const id of ["light", "midnight"]) {
      await theme("default");
      await runInstantly();
      await theme(id);
      await click("#sim-exit");
      expect(near(await corner(), background[id]!), `canvas after exit, ${id}`).toBe(true);

      await theme("default");
      await click("#sim-start");
      await click("#sim-pause");
      const inspect = (value: string): Promise<unknown> =>
        page.select("#sim-inspect", value).then(frames);
      const component = await page.$eval(
        "#sim-inspect",
        (e) => (e as HTMLSelectElement).options[1]!.value,
      );
      await theme(id);
      await inspect(component);
      const ringed = await canvas();
      await inspect("");
      expect(await canvas(), "the live overlay is still painted").not.toBe(ringed);
      await click("#sim-resume");
      await click("#sim-pause");
      expect(near(await corner(), background[id]!), `canvas while live, ${id}`).toBe(true);
      await click("#sim-reset");
      expect(near(await corner(), background[id]!), `canvas after reset, ${id}`).toBe(true);
      expect(await page.$eval("#theme", (e) => (e as HTMLSelectElement).value)).toBe(id);
      expect((await saved()).presentation?.theme).toBe(id);
      const video = await exportedCorner();
      expect(near(video, background[id]!), `video ${video} vs ${background[id]}, ${id}`).toBe(true);
    }
    await theme("default");
    await click("#loop");
    expect(problems).toEqual([]);
  }, 300_000);

  it("E-1: the export dialog shows the whole story after a chapter preview", async () => {
    await page.select("#examples", "bench-text");
    await animated();
    await click("#side-tab-story");
    if (await page.$eval("#story-body", (e) => (e as HTMLElement).hidden))
      await click("#story-generate");
    await click("#story-play");
    await click("#play");
    await click("#open-export");
    const whole = await text("#export-info");
    await page.$eval("#export-dialog", (d) => (d as HTMLDialogElement).close());
    await click('#pane-story [data-k="preview"]');
    await click("#open-export");
    expect(await text("#export-info")).toBe(whole);
    await page.$eval("#export-dialog", (d) => (d as HTMLDialogElement).close());
    expect(problems).toEqual([]);
  }, 120_000);
});

describe("layout diagnostics that cannot be acted on", () => {
  const node = (id: string, x: number) => ({
    id,
    label: id,
    kind: "service",
    x,
    y: 40,
    w: 140,
    h: 60,
  });
  const overlap = JSON.stringify({
    schema: "archflow/canonical@1",
    schemaMinor: 4,
    diagram: {
      id: "overlap-2",
      name: "Overlap two",
      nodes: [node("alpha", 40), node("beta", 120), node("gamma", 480)],
      edges: [
        { id: "ab", from: "alpha", to: "gamma" },
        { id: "bg", from: "beta", to: "gamma" },
      ],
    },
  });
  const fixes = '#quality-list [data-action="fix"]';

  it("G-1: no fix, show or undo buttons while the animation is stale", async () => {
    await animate("json", overlap);
    await click("#side-tab-diagnostics");
    await click(fixes);
    await animate("json", "{ not json");
    await click("#side-tab-diagnostics");
    expect(await count(fixes)).toBe(0);
    expect(await count('#quality-list [data-action="show"]')).toBe(0);
    expect(await page.$eval("#quality-undo", (e) => (e as HTMLElement).hidden)).toBe(true);
    expect(await text("#quality-message")).toContain("last valid animation");
    await theme("light");
    expect(await count(fixes)).toBe(0);
    await theme("default");
    expect(await text("#issue-count")).not.toContain("Valid");
    await animate("json", overlap);
    expect(await text("#quality-message")).not.toContain("last valid animation");
    expect(problems).toEqual([]);
  }, 120_000);

  it("U-7: fixes are explained, not offered, during a simulation; Show still works", async () => {
    await animate("json", overlap.replace("overlap-2", "overlap-3"));
    await runInstantly();
    await click("#side-tab-diagnostics");
    expect(await count(fixes)).toBe(0);
    expect(await text("#quality-message")).toContain("paused while a simulation is shown");
    await click('#quality-list [data-action="show"]');
    expect(await text("#view-chip")).toContain("Highlighted");
    await click("#side-tab-simulate");
    await click("#sim-exit");
    await click("#side-tab-diagnostics");
    expect(await count(fixes)).toBeGreaterThan(0);
    expect(problems).toEqual([]);
  }, 120_000);
});
