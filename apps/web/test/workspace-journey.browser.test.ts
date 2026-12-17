import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Server } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext, ElementHandle, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launch } from "@archflow/qa";
import { MemoryProvider, bundleToJson, openWorkspace } from "@archflow/workspace";

/**
 * Phase 6 project journeys in the production bundle (real CSP) with REAL IndexedDB in headless
 * Chrome. The journeys drive the test build (`apps/web/build.mjs --test-hooks --out <tmp>`): the
 * production bundle plus the automation hook `globalThis.__archflowWorkspace`, which the
 * production build (`npm run web:build`, also built and checked here) never contains: create a project from a template (the AWS template stands in for AI generation; no
 * paid calls, no network), save, reload, reopen, modify, save a version, compare, restore,
 * undo the restore; assistant data across reloads; two projects without leakage; and a stale
 * write from a second tab that must surface as a conflict, never as a silent overwrite.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const prodDist = resolve(repoRoot, "apps/web/dist");
let server: Server;
let prodServer: Server;
let base = "";
let prodBase = "";
let testDist = "";
let browser: Browser;
const problems: string[] = [];

type ServeModule = { startServer(p: number, o?: { root?: string }): Promise<Server> };
const urlOf = (s: Server): string => {
  const addr = s.address();
  return `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/`;
};

beforeAll(async () => {
  const build = (args: string[]): void => {
    const b = spawnSync(process.execPath, [resolve(repoRoot, "apps/web/build.mjs"), ...args], {
      encoding: "utf8",
    });
    if (b.status !== 0) throw new Error(`web build ${args.join(" ")} failed: ${b.stderr}`);
  };
  build([]); // the production build, checked below
  testDist = mkdtempSync(resolve(tmpdir(), "archflow-web-test-"));
  build(["--test-hooks", "--out", testDist]);
  const mod = (await import(resolve(repoRoot, "scripts/serve-web.mjs"))) as ServeModule;
  server = await mod.startServer(0, { root: testDist });
  base = urlOf(server);
  prodServer = await mod.startServer(0, { root: prodDist });
  prodBase = urlOf(prodServer);
  browser = (await launch()).browser;
}, 180_000);

afterAll(async () => {
  await browser?.close();
  server?.close();
  prodServer?.close();
  if (testDist) rmSync(testDist, { recursive: true, force: true });
});

interface Info {
  ready: boolean;
  degraded: boolean;
  persisted: boolean | null;
  projectId: string | null;
  documentId: string | null;
  revision: number | null;
  status: string;
  conflict: boolean;
}
interface Doc {
  diagram: { name?: string; nodes: Array<{ id: string; label: string }>; edges: unknown[] };
}
interface Hook {
  info(): Info;
  ready(): Promise<Info>;
  seedAssistant(p: unknown): boolean;
  assistantPayloads(): Record<string, Record<string, unknown>> | null;
  flush(): Promise<Info>;
  stored(): Promise<{ revision: number; canonical: Doc } | null>;
  editor(): Doc | null;
  versions(): Promise<Array<{ summary: string; nodes: string[] }>>;
  recovery(): Promise<{ canonical: Doc } | null>;
}
declare global {
  var __archflowWorkspace: Hook;
}

function watch(page: Page, origin = base): void {
  page.on("console", (m) => {
    if ((m.type() === "error" || m.type() === "warn") && !m.text().includes("willReadFrequently"))
      problems.push(`${m.type()}: ${m.text()}`);
  });
  page.on("pageerror", (e) => problems.push(`pageerror: ${(e as Error).message}`));
  page.on("request", (r) => {
    if (!r.url().startsWith(origin) && !r.url().startsWith("data:") && !r.url().startsWith("blob:"))
      problems.push(`offsite request: ${r.url()}`);
  });
}

async function ready(page: Page): Promise<void> {
  await page.waitForFunction(
    () =>
      !(document.querySelector("#animate") as HTMLButtonElement).disabled &&
      (document.querySelector("#placeholder") as HTMLElement).hidden,
    { timeout: 30_000 },
  );
  await page.evaluate(() => globalThis.__archflowWorkspace.ready());
  if (!(await page.$eval("#welcome", (e) => (e as HTMLElement).hidden)))
    await page.click("#welcome-close");
}

async function newPage(ctx: BrowserContext): Promise<Page> {
  const page = await ctx.newPage();
  watch(page);
  await page.setViewport({ width: 1366, height: 900 });
  await page.goto(base, { waitUntil: "load" });
  await ready(page);
  return page;
}

const info = (page: Page): Promise<Info> =>
  page.evaluate(() => globalThis.__archflowWorkspace.info());
const stored = (page: Page) => page.evaluate(() => globalThis.__archflowWorkspace.stored());
const editor = (page: Page) => page.evaluate(() => globalThis.__archflowWorkspace.editor());
const text = (page: Page, sel: string): Promise<string> =>
  page.$eval(sel, (e) => ((e as HTMLElement).innerText ?? "").replace(/\s+/g, " ").trim());

/** Stable JSON (sorted keys) for "identical" checks. */
const key = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : x,
  );

async function waitSaved(page: Page): Promise<void> {
  await page.waitForFunction(
    () => ["saved", "idle"].includes(globalThis.__archflowWorkspace.info().status),
    { timeout: 20_000 },
  );
}

async function openDashboard(page: Page): Promise<void> {
  await page.click("#ws-open");
  await page.waitForFunction(
    () => (document.querySelector("#ws-dialog") as HTMLDialogElement).open,
  );
  await page.waitForFunction(
    () => !document.querySelector("#ws-list-status")!.textContent!.startsWith("Loading"),
  );
}

async function createProject(page: Page, name: string, from: string): Promise<string> {
  await openDashboard(page);
  await page.$eval("#ws-new-name", (e) => ((e as HTMLInputElement).value = ""));
  await page.type("#ws-new-name", name);
  await page.select("#ws-new-from", from);
  await page.click("#ws-create");
  await page.waitForFunction(
    (n) =>
      !(document.querySelector("#ws-dialog") as HTMLDialogElement).open &&
      globalThis.__archflowWorkspace.info().projectId !== null &&
      document.querySelector("#ws-status")!.getAttribute("aria-label")!.includes(n),
    { timeout: 30_000 },
    name,
  );
  await waitSaved(page);
  return (await info(page)).projectId!;
}

async function openProject(page: Page, name: string): Promise<void> {
  await openDashboard(page);
  const clicked = await page.$$eval(
    "#ws-list li",
    (items, n) => {
      const li = items.find((i) => i.querySelector(".ws-item-name")?.textContent === n);
      (li?.querySelector("button.primary") as HTMLButtonElement | null)?.click();
      return !!li;
    },
    name,
  );
  expect(clicked, `project ${name} listed`).toBe(true);
  await page.waitForFunction(
    (n) =>
      !(document.querySelector("#ws-dialog") as HTMLDialogElement).open &&
      document.querySelector("#ws-status")!.getAttribute("aria-label")!.includes(n),
    { timeout: 30_000 },
    name,
  );
}

/** Edit the JSON source in the editor (add a component) and animate it. */
async function addComponent(page: Page, id: string, label: string): Promise<void> {
  await page.evaluate(
    (nid, nlabel) => {
      const ta = document.querySelector("#source") as HTMLTextAreaElement;
      const d = JSON.parse(ta.value) as Doc & { diagram: { nodes: unknown[] } };
      d.diagram.nodes.push({
        id: nid,
        label: nlabel,
        kind: "service",
        x: 40,
        y: 900,
        w: 140,
        h: 64,
      });
      ta.value = JSON.stringify(d, null, 2);
      ta.dispatchEvent(new Event("input"));
      (document.querySelector("#animate") as HTMLButtonElement).click();
    },
    id,
    label,
  );
  await page.waitForFunction(
    (nid) => globalThis.__archflowWorkspace.editor()?.diagram.nodes.some((n) => n.id === nid),
    { timeout: 20_000 },
    id,
  );
}

async function modalChoose(page: Page, value: string): Promise<void> {
  await page.waitForFunction(() => (document.querySelector("#ws-modal") as HTMLDialogElement).open);
  await page.click(`#ws-modal-foot button[data-value="${value}"]`);
  await page.waitForFunction(
    () => !(document.querySelector("#ws-modal") as HTMLDialogElement).open,
  );
}

/** Click a modal button without waiting for the dialog to close (another prompt follows). */
async function modalClick(page: Page, value: string): Promise<void> {
  await page.waitForFunction(() => (document.querySelector("#ws-modal") as HTMLDialogElement).open);
  await page.click(`#ws-modal-foot button[data-value="${value}"]`);
}

async function openHistory(page: Page): Promise<void> {
  await openDashboard(page);
  await page.click("#ws-open-history");
  await page.waitForFunction(
    () =>
      (document.querySelector("#ws-history-dialog") as HTMLDialogElement).open &&
      document.querySelectorAll("#ws-versions li[data-id]").length > 0,
  );
}

const versionCount = (page: Page): Promise<number> =>
  page.$$eval("#ws-versions li[data-id]", (l) => l.length);

async function waitVersions(page: Page, n: number): Promise<void> {
  await page.waitForFunction(
    (k) => document.querySelectorAll("#ws-versions li[data-id]").length === k,
    { timeout: 20_000 },
    n,
  );
}

async function ctrlS(page: Page): Promise<void> {
  await page.keyboard.down("Control");
  await page.keyboard.press("s");
  await page.keyboard.up("Control");
}

async function closeProject(page: Page): Promise<void> {
  await page.click("#ws-open");
  await page.waitForFunction(() => document.querySelector("#ws-close-project") !== null);
  await page.click("#ws-close-project");
  await page.waitForFunction(() => globalThis.__archflowWorkspace.info().projectId === null);
}

/** Whether the page would ask before unloading (the beforeunload handler cancels the event). */
const beforeUnloadBlocked = (page: Page): Promise<boolean> =>
  page.evaluate(() => {
    const e = new Event("beforeunload", { cancelable: true });
    dispatchEvent(e);
    return e.defaultPrevented;
  });

let refusedCount = 0;
/**
 * Import (as a copy) a valid bundle whose only document has no components, so the pipeline
 * refuses it (`synth.empty`), and open it. Returns the imported project's name.
 */
async function openRefused(page: Page): Promise<string> {
  const mem = await openWorkspace({ provider: new MemoryProvider() });
  const p = await mem.projects.create({ name: `Empty one ${++refusedCount}` });
  await mem.documents.create(p.id, {
    name: "Main",
    canonical: {
      schema: "archflow/canonical@1",
      schemaMinor: 6,
      diagram: { id: "empty", name: "Empty", nodes: [], edges: [] },
    },
  });
  const dir = mkdtempSync(resolve(tmpdir(), "archflow-refused-"));
  const file = resolve(dir, "empty.archflow-project.json");
  writeFileSync(file, bundleToJson(await mem.exportProject(p.id)));
  try {
    await openDashboard(page);
    const input = (await page.$("#ws-import-file")) as ElementHandle<HTMLInputElement>;
    await input.uploadFile(file);
    await modalChoose(page, "copy");
    const prefix = p.name;
    await page.waitForFunction(
      (n) =>
        [...document.querySelectorAll("#ws-list .ws-item-name")].some((e) =>
          e.textContent!.startsWith(n),
        ),
      {},
      prefix,
    );
    const imported = await page.$$eval(
      "#ws-list .ws-item-name",
      (l, n) => l.map((x) => x.textContent!).find((t) => t.startsWith(n)),
      prefix,
    );
    await openProject(page, imported!);
    expect((await stored(page))!.canonical.diagram.nodes).toEqual([]);
    return imported!;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Repair the refused document in the source panel (two components `<p>-a`, `<p>-b` and one
 * connector) and animate it.
 */
async function repairSource(page: Page, p = "fixed"): Promise<void> {
  await page.evaluate((pre) => {
    const ta = document.querySelector("#source") as HTMLTextAreaElement;
    const d = JSON.parse(ta.value) as Doc & { diagram: { nodes: unknown[]; edges: unknown[] } };
    d.diagram.nodes.push(
      { id: `${pre}-a`, label: `${pre} A`, kind: "service", x: 40, y: 40, w: 140, h: 64 },
      { id: `${pre}-b`, label: `${pre} B`, kind: "service", x: 300, y: 40, w: 140, h: 64 },
    );
    d.diagram.edges.push({ id: `${pre}-ab`, from: `${pre}-a`, to: `${pre}-b` });
    ta.value = JSON.stringify(d, null, 2);
    ta.dispatchEvent(new Event("input"));
    (document.querySelector("#animate") as HTMLButtonElement).click();
  }, p);
  await page.waitForFunction(
    (pre) =>
      globalThis.__archflowWorkspace.editor()?.diagram.nodes.some((n) => n.id === `${pre}-a`),
    { timeout: 20_000 },
    p,
  );
}

/** Open a project whose recovery snapshot is offered (the dialog stays open). */
async function openProjectWithRecovery(page: Page, name: string): Promise<void> {
  await openDashboard(page);
  await page.$$eval(
    "#ws-list li",
    (items, n) => {
      const li = items.find((i) => i.querySelector(".ws-item-name")?.textContent === n);
      (li?.querySelector("button.primary") as HTMLButtonElement | null)?.click();
    },
    name,
  );
  await page.waitForFunction(
    () => (document.querySelector("#ws-modal") as HTMLDialogElement).open,
    { timeout: 30_000 },
  );
}

/** The full journey for one template. */
async function journey(templateId: string, name: string): Promise<void> {
  const ctx = await browser.createBrowserContext();
  let page = await newPage(ctx);
  const st0 = await info(page);
  expect(st0.degraded).toBe(false); // real IndexedDB
  expect(st0.status).toBe("scratch");

  // create from a template (the stand-in for an AI-generated architecture)
  await createProject(page, name, `template:${templateId}`);
  const first = (await stored(page))!;
  expect(first.canonical.diagram.nodes.length).toBeGreaterThan(2);
  // the editor shows exactly the stored document
  expect(key(await editor(page))).toBe(key(first.canonical));

  // explicit save: nothing changed, nothing written
  await page.keyboard.down("Control");
  await page.keyboard.press("s");
  await page.keyboard.up("Control");
  await waitSaved(page);
  expect((await stored(page))!.revision).toBe(first.revision);

  // reload the page, reopen: canonical identical, no extra write
  await page.reload({ waitUntil: "load" });
  await ready(page);
  expect((await info(page)).status).toBe("scratch");
  await openProject(page, name);
  const reopened = (await stored(page))!;
  expect(key(reopened.canonical)).toBe(key(first.canonical));
  expect(key(await editor(page))).toBe(key(first.canonical));
  expect(reopened.revision).toBe(first.revision);

  // modify -> autosave
  await addComponent(page, "added-x", "Added X");
  await waitSaved(page);
  const modified = (await stored(page))!;
  expect(modified.canonical.diagram.nodes.some((n) => n.id === "added-x")).toBe(true);

  // save a version (Ctrl+Shift+S) with a summary
  await page.keyboard.down("Control");
  await page.keyboard.down("Shift");
  await page.keyboard.press("S");
  await page.keyboard.up("Shift");
  await page.keyboard.up("Control");
  await page.waitForFunction(() => (document.querySelector("#ws-modal") as HTMLDialogElement).open);
  await page.type("#ws-modal-body input", "Added X");
  await modalChoose(page, "save");
  await page.waitForFunction(() =>
    document.querySelector("#ws-live")!.textContent!.includes("Version saved"),
  );

  // history: template version + saved version; compare them
  await openHistory(page);
  expect(await versionCount(page)).toBe(2);
  expect(await text(page, "#ws-versions")).toContain("Template");
  expect(await text(page, "#ws-versions")).toContain("Added X");
  const [newest, oldest] = await page.$$eval("#ws-versions li[data-id]", (l) =>
    l.map((x) => (x as HTMLElement).dataset["id"]!),
  );
  await page.select("#ws-cmp-a", oldest!);
  await page.select("#ws-cmp-b", newest!);
  await page.click("#ws-cmp-go");
  expect(await text(page, "#ws-cmp-result")).toContain("Added Added X (added-x)");
  // current vs previous
  await page.$eval(`#ws-versions li[data-id="${newest}"]`, (li) =>
    [...li.querySelectorAll("button")]
      .find((b) => b.textContent === "Compare with previous")!
      .click(),
  );
  expect(await text(page, "#ws-cmp-result")).toContain("1 component change");

  // restore the template version (confirmation), then undo the restore
  await page.$eval(`#ws-versions li[data-id="${oldest}"]`, (li) =>
    [...li.querySelectorAll("button")].find((b) => b.textContent === "Restore…")!.click(),
  );
  await modalChoose(page, "restore");
  await waitVersions(page, 4);
  expect(key(await editor(page))).toBe(key(first.canonical));
  expect(key((await stored(page))!.canonical)).toBe(key(first.canonical));
  expect(await page.$eval("#ws-history-undo", (b) => (b as HTMLElement).hidden)).toBe(false);
  await page.click("#ws-history-undo");
  await waitVersions(page, 6);
  expect((await editor(page))!.diagram.nodes.some((n) => n.id === "added-x")).toBe(true);
  expect(key((await stored(page))!.canonical)).toBe(key(modified.canonical));
  // Escape closes the dialog; focus returns to the Projects button the dashboard was opened from
  await page.keyboard.press("Escape");
  await page.waitForFunction(
    () => !(document.querySelector("#ws-history-dialog") as HTMLDialogElement).open,
  );
  expect(await page.evaluate(() => document.activeElement?.id)).toBe("ws-open");

  // project intact after another reload
  await page.close();
  page = await newPage(ctx);
  await openProject(page, name);
  expect(key((await stored(page))!.canonical)).toBe(key(modified.canonical));
  expect(key(await editor(page))).toBe(key(modified.canonical));
  await openHistory(page);
  expect(await versionCount(page)).toBe(6);
  expect(await text(page, "#ws-versions")).toContain("Restore");
  await ctx.close();
}

describe("Phase 6 projects (production build, real IndexedDB)", () => {
  it("AWS journey: template -> save -> reload -> reopen -> modify -> version -> compare -> restore -> undo", async () => {
    await journey("aws-serverless", "AWS shop");
  });

  it("non-AWS journey: the same with the microservices template", async () => {
    await journey("microservices-order-flow", "Order platform");
  });

  it("requirements, ADRs and the AI conversation survive a reload", async () => {
    const ctx = await browser.createBrowserContext();
    let page = await newPage(ctx);
    await createProject(page, "Assistant project", "blank");
    const seeded = await page.evaluate(() =>
      globalThis.__archflowWorkspace.seedAssistant({
        requirements: {
          spec: {
            schema: "archflow.requirements/1",
            title: "Online shop",
            summary: "A shop that must not lose orders.",
            requirements: [
              {
                id: "REQ-001",
                description: "Orders are never lost",
                category: "functional",
                kind: "functional",
                priority: "must",
                sourceText: "",
                confidence: "high",
                origin: "explicit",
                dependsOn: [],
                openQuestions: [],
              },
            ],
            assumptions: [],
            gaps: [],
            conflicts: [],
          },
          text: "An online shop for 50000 daily users.",
        },
        adrs: {
          adrs: [
            {
              id: "ADR-001",
              title: "Use a relational database for orders",
              status: "accepted",
              context: "Orders must not be lost.",
              problem: "Where to store orders durably.",
              decision: "Use one relational database.",
              alternatives: [],
              consequences: ["Transactions are simple."],
              assumptions: [],
              requirementIds: ["REQ-001"],
              componentIds: [],
              relationshipIds: [],
            },
          ],
        },
        "ai-conversation": {
          messages: [
            { role: "user", text: "Where are orders stored?" },
            { role: "assistant", text: "In the relational database." },
          ],
        },
      }),
    );
    expect(seeded).toBe(true);
    await page.evaluate(() => globalThis.__archflowWorkspace.flush());
    await page.close();

    page = await newPage(ctx);
    // scratch mode starts empty
    expect(
      (await page.evaluate(() => globalThis.__archflowWorkspace.assistantPayloads()))!
        .requirements!["spec"],
    ).toBeNull();
    await openProject(page, "Assistant project");
    const p = (await page.evaluate(() => globalThis.__archflowWorkspace.assistantPayloads()))!;
    expect((p.requirements!["spec"] as { title: string }).title).toBe("Online shop");
    expect(p.requirements!["text"]).toBe("An online shop for 50000 daily users.");
    expect((p.adrs!["adrs"] as unknown[]).length).toBe(1);
    expect((p["ai-conversation"]!["messages"] as unknown[]).length).toBe(2);
    // and the Assistant tab shows them
    await page.click("#side-tab-assistant");
    await page.waitForFunction(() =>
      document
        .querySelector("#as-panel-requirements")!
        .textContent!.includes("Orders are never lost"),
    );
    await page.click("#as-tab-chat");
    await page.waitForFunction(() =>
      document
        .querySelector("#as-panel-chat")!
        .textContent!.includes("In the relational database."),
    );
    await ctx.close();
  });

  it("two projects: switching leaves nothing of the previous project behind", async () => {
    const ctx = await browser.createBrowserContext();
    const page = await newPage(ctx);
    await createProject(page, "Project A", "template:aws-three-tier");
    const docA = (await stored(page))!.canonical;
    await page.evaluate(() =>
      globalThis.__archflowWorkspace.seedAssistant({
        "ai-conversation": { messages: [{ role: "user", text: "secret of A" }] },
      }),
    );
    await page.evaluate(() => globalThis.__archflowWorkspace.flush());
    await createProject(page, "Project B", "template:starter-linear");
    const docB = (await stored(page))!.canonical;
    expect(key(await editor(page))).toBe(key(docB));
    const pb = (await page.evaluate(() => globalThis.__archflowWorkspace.assistantPayloads()))!;
    expect(JSON.stringify(pb)).not.toContain("secret of A");
    // no undo into project A's document
    expect(await page.$eval("#as-undo", (b) => (b as HTMLButtonElement).disabled)).toBe(true);
    // project B's stored records carry nothing of A
    await page.evaluate(() => globalThis.__archflowWorkspace.flush());
    expect(JSON.stringify((await stored(page))!.canonical)).toBe(JSON.stringify(docB));
    // back to A: its own document and conversation
    await openProject(page, "Project A");
    expect(key(await editor(page))).toBe(key(docA));
    const pa = (await page.evaluate(() => globalThis.__archflowWorkspace.assistantPayloads()))!;
    expect(JSON.stringify(pa)).toContain("secret of A");
    await ctx.close();
  });

  it("a stored document the pipeline refuses is never overwritten with the previous diagram", async () => {
    const ctx = await browser.createBrowserContext();
    const page = await newPage(ctx);
    await createProject(page, "Has nodes", "template:starter-linear");
    const shown = (await editor(page))!;
    await openRefused(page);
    // the editor still shows the previous diagram; a change must not be written to the document
    expect(key(await editor(page))).toBe(key(shown));
    await page.select("#theme", "dark");
    await page.evaluate(() => globalThis.__archflowWorkspace.flush());
    expect((await stored(page))!.canonical.diagram.nodes).toEqual([]);
    expect(await page.$eval("#ws-status", (b) => b.getAttribute("aria-label"))).toContain(
      "could not be animated",
    );
    expect(await page.$eval("#ws-status", (b) => b.getAttribute("data-state"))).toBe("error");
    // an explicit save refuses (no dialog): the previous project's diagram is never saved into it
    const rev = (await stored(page))!.revision;
    await ctrlS(page);
    await page.waitForFunction(() =>
      document.querySelector("#ws-live")!.textContent!.startsWith("Nothing saved"),
    );
    expect(await page.$eval("#ws-modal", (d) => (d as HTMLDialogElement).open)).toBe(false);
    const after = (await stored(page))!;
    expect(after.revision).toBe(rev);
    expect(after.canonical.diagram.nodes).toEqual([]);
    // nothing to lose: leaving does not ask
    await closeProject(page);
    expect((await info(page)).projectId).toBeNull();
    await ctx.close();
  });

  it("N1: a refused document is repaired in its source, saved on approval, and survives a reload", async () => {
    const ctx = await browser.createBrowserContext();
    let page = await newPage(ctx);
    await createProject(page, "Repair base", "template:starter-linear");
    const name = await openRefused(page);
    const docId = (await info(page)).documentId;
    // the source panel holds the stored (refused) document's JSON
    expect(
      await page.$eval(
        "#source",
        (t) => (JSON.parse((t as HTMLTextAreaElement).value) as Doc).diagram.nodes.length,
      ),
    ).toBe(0);

    // repair it there and animate it: recognised as a pending repair, nothing saved yet
    await repairSource(page);
    await page.waitForFunction(
      () => document.querySelector("#ws-status")!.getAttribute("data-state") === "dirty",
    );
    expect(await page.$eval("#ws-status", (b) => b.getAttribute("aria-label"))).toContain(
      "Unsaved repair",
    );
    expect((await stored(page))!.canonical.diagram.nodes).toEqual([]);
    // the repair is kept as a recovery snapshot (never applied by itself)
    await page.waitForFunction(
      () =>
        globalThis.__archflowWorkspace
          .recovery()
          .then((r) => !!r && r.canonical.diagram.nodes.some((n) => n.id === "fixed-a")),
      { polling: 200, timeout: 10_000 },
    );
    // the page asks before it goes away with the repair unsaved
    expect(await beforeUnloadBlocked(page)).toBe(true);

    // leaving prompts; "Stay" keeps everything as it is
    await page.click("#ws-open");
    await page.waitForFunction(() => document.querySelector("#ws-close-project") !== null);
    await page.click("#ws-close-project");
    await page.waitForFunction(
      () => (document.querySelector("#ws-modal") as HTMLDialogElement).open,
    );
    expect(await text(page, "#ws-modal-h")).toBe("Repair not saved");
    await modalChoose(page, "cancel");
    expect((await info(page)).documentId).toBe(docId);
    expect((await stored(page))!.canonical.diagram.nodes).toEqual([]);
    await page.keyboard.press("Escape");

    // explicit save asks; confirmed, the stored content is kept as a version first
    await ctrlS(page);
    await modalChoose(page, "save");
    await waitSaved(page);
    const saved = (await stored(page))!;
    expect(saved.canonical.diagram.nodes.map((n) => n.id)).toEqual(["fixed-a", "fixed-b"]);
    expect(key(saved.canonical)).toBe(key(await editor(page)));
    expect(await page.$eval("#ws-status", (b) => b.getAttribute("aria-label"))).not.toContain(
      "could not be animated",
    );
    const versions = await page.evaluate(() => globalThis.__archflowWorkspace.versions());
    expect(versions.some((v) => v.nodes.length === 0)).toBe(true);
    expect(
      versions.find((v) => v.summary === "Before replacing content that could not be animated")
        ?.nodes,
    ).toEqual([]);
    expect(await page.evaluate(() => globalThis.__archflowWorkspace.recovery())).toBeNull();
    expect(await beforeUnloadBlocked(page)).toBe(false);
    // later edits autosave like any document
    await addComponent(page, "fixed-c", "Fixed C");
    await waitSaved(page);
    expect((await stored(page))!.canonical.diagram.nodes.map((n) => n.id)).toContain("fixed-c");

    // reload and reopen: the repaired content persists and animates
    await page.close();
    page = await newPage(ctx);
    await openProject(page, name);
    const reopened = (await stored(page))!;
    expect(reopened.canonical.diagram.nodes.map((n) => n.id)).toEqual([
      "fixed-a",
      "fixed-b",
      "fixed-c",
    ]);
    expect(key(await editor(page))).toBe(key(reopened.canonical));
    expect(["saved", "idle"]).toContain(
      await page.$eval("#ws-status", (b) => b.getAttribute("data-state")),
    );
    expect(
      (await page.evaluate(() => globalThis.__archflowWorkspace.versions())).some(
        (v) => v.nodes.length === 0,
      ),
    ).toBe(true);
    await ctx.close();
  });

  it("N1: an unsaved repair is offered as recovery after the page closed, and saved only on approval", async () => {
    const ctx = await browser.createBrowserContext();
    let page = await newPage(ctx);
    await createProject(page, "Recovery base", "template:starter-linear");
    const name = await openRefused(page);
    await repairSource(page);
    await page.waitForFunction(
      () =>
        globalThis.__archflowWorkspace
          .recovery()
          .then((r) => !!r && r.canonical.diagram.nodes.some((n) => n.id === "fixed-a")),
      { polling: 200, timeout: 10_000 },
    );
    // the tab goes away without saving (closing skips the beforeunload prompt)
    await page.close();

    page = await newPage(ctx);
    await openProjectWithRecovery(page, name);
    expect(await text(page, "#ws-modal-h")).toBe("Unsaved changes found");
    await modalChoose(page, "restore");
    await page.waitForFunction(
      () => document.querySelector("#ws-status")!.getAttribute("data-state") === "dirty",
    );
    // restored into the editor only: the stored document is untouched
    expect((await editor(page))!.diagram.nodes.map((n) => n.id)).toContain("fixed-a");
    expect((await stored(page))!.canonical.diagram.nodes).toEqual([]);
    await page.evaluate(() => globalThis.__archflowWorkspace.flush());
    expect((await stored(page))!.canonical.diagram.nodes).toEqual([]);

    // leaving asks: "Save and leave" keeps the stored content as a version, then saves
    await page.click("#ws-open");
    await page.waitForFunction(() => document.querySelector("#ws-close-project") !== null);
    await page.click("#ws-close-project");
    await modalChoose(page, "save");
    await page.waitForFunction(() => globalThis.__archflowWorkspace.info().projectId === null);
    await openProject(page, name);
    const s = (await stored(page))!;
    expect(s.canonical.diagram.nodes.map((n) => n.id)).toEqual(["fixed-a", "fixed-b"]);
    expect(key(await editor(page))).toBe(key(s.canonical));
    const versions = await page.evaluate(() => globalThis.__archflowWorkspace.versions());
    expect(
      versions.find((v) => v.summary === "Before replacing content that could not be animated")
        ?.nodes,
    ).toEqual([]);
    expect(await page.evaluate(() => globalThis.__archflowWorkspace.recovery())).toBeNull();
    await ctx.close();
  });

  it("N1: a restore with an unsaved repair asks first, and 'save first' keeps the repair as a version", async () => {
    const ctx = await browser.createBrowserContext();
    const page = await newPage(ctx);
    await createProject(page, "Restore base", "template:starter-linear");
    await openRefused(page);
    // a version of the stored (refused) content to restore later
    await page.keyboard.down("Control");
    await page.keyboard.down("Shift");
    await page.keyboard.press("s");
    await page.keyboard.up("Shift");
    await page.keyboard.up("Control");
    await page.waitForFunction(
      () => (document.querySelector("#ws-modal") as HTMLDialogElement).open,
    );
    await page.type("#ws-modal-body input", "Empty original");
    await modalChoose(page, "save");
    await page.waitForFunction(() =>
      globalThis.__archflowWorkspace
        .versions()
        .then((v) => v.some((x) => x.summary === "Empty original")),
    );
    await repairSource(page);
    await page.waitForFunction(
      () => document.querySelector("#ws-status")!.getAttribute("data-state") === "dirty",
    );
    await openHistory(page);
    const restoreEmpty = (): Promise<void> =>
      page.$$eval("#ws-versions li[data-id]", (items) =>
        [...items]
          .find((li) => li.textContent!.includes("Empty original"))!
          .querySelectorAll("button")
          .forEach((b) => b.textContent === "Restore…" && b.click()),
      );
    // Cancel at the repair prompt: nothing happens
    await restoreEmpty();
    // the restore confirmation is followed at once by the repair prompt in the same dialog
    await modalClick(page, "restore");
    await page.waitForFunction(
      () =>
        (document.querySelector("#ws-modal") as HTMLDialogElement).open &&
        document.querySelector("#ws-modal-h")!.textContent === "Repair not saved",
    );
    await modalChoose(page, "cancel");
    expect((await editor(page))!.diagram.nodes.map((n) => n.id)).toContain("fixed-a");
    expect((await stored(page))!.canonical.diagram.nodes).toEqual([]);
    // "Save repair, then restore": the repair is saved (original kept), then kept by the restore
    await restoreEmpty();
    // the restore confirmation is followed at once by the repair prompt in the same dialog
    await modalClick(page, "restore");
    await page.waitForFunction(
      () => document.querySelector("#ws-modal-h")!.textContent === "Repair not saved",
    );
    await modalChoose(page, "save");
    await page.waitForFunction(
      async () => {
        const h = globalThis.__archflowWorkspace;
        const st = await h.stored();
        const v = await h.versions();
        return (
          !!st &&
          st.canonical.diagram.nodes.length === 0 &&
          v.some((x) => x.nodes.includes("fixed-a"))
        );
      },
      { polling: 200, timeout: 20_000 },
    );
    const versions = await page.evaluate(() => globalThis.__archflowWorkspace.versions());
    expect(versions.some((v) => v.nodes.join() === "fixed-a,fixed-b")).toBe(true);
    // the original is in the history once ("Empty original"; keeping it again was a duplicate)
    expect(versions.find((v) => v.summary === "Empty original")?.nodes).toEqual([]);
    // the restored content cannot be animated: protected again, nothing pending
    await page.waitForFunction(() => globalThis.__archflowWorkspace.info().status === "error");
    expect((await stored(page))!.canonical.diagram.nodes).toEqual([]);
    await ctx.close();
  });

  it("N1: a conflict while a repair is pending keeps the other tab's content and saves the repair on 'Keep mine'", async () => {
    const ctx = await browser.createBrowserContext();
    const one = await newPage(ctx);
    await createProject(one, "Conflict base", "template:starter-linear");
    const name = await openRefused(one);
    await repairSource(one, "one");
    // tab two repairs the same document differently and saves it
    const two = await newPage(ctx);
    // tab one's repair is this document's recovery snapshot, offered to tab two: not taken
    await openProjectWithRecovery(two, name);
    expect(await text(two, "#ws-modal-h")).toBe("Unsaved changes found");
    await modalChoose(two, "discard");
    await repairSource(two, "two");
    await ctrlS(two);
    await modalChoose(two, "save");
    await waitSaved(two);
    expect((await stored(two))!.canonical.diagram.nodes.map((n) => n.id)).toEqual([
      "two-a",
      "two-b",
    ]);
    await one.bringToFront();
    await one.waitForFunction(() => globalThis.__archflowWorkspace.info().conflict, {
      timeout: 10_000,
    });
    // Ctrl+S in tab one never writes over tab two's content
    await ctrlS(one);
    await one.waitForFunction(
      () => (document.querySelector("#ws-modal") as HTMLDialogElement).open,
    );
    expect(await text(one, "#ws-modal-h")).toBe("Changed in another tab");
    await modalChoose(one, "keep-mine");
    await waitSaved(one);
    const s = (await stored(one))!;
    expect(s.canonical.diagram.nodes.map((n) => n.id)).toEqual(["one-a", "one-b"]);
    const versions = await one.evaluate(() => globalThis.__archflowWorkspace.versions());
    expect(versions.some((v) => v.nodes.join() === "two-a,two-b")).toBe(true);
    expect(versions.some((v) => v.nodes.length === 0)).toBe(true);
    expect(await beforeUnloadBlocked(one)).toBe(false);
    await ctx.close();
  });

  it("the production build ships no automation hook", async () => {
    for (const f of readdirSync(resolve(prodDist, "assets")))
      if (f.endsWith(".js"))
        expect(readFileSync(resolve(prodDist, "assets", f), "utf8"), f).not.toContain(
          "__archflowWorkspace",
        );
    const hooked = readdirSync(resolve(testDist, "assets")).some(
      (f) =>
        f.endsWith(".js") &&
        readFileSync(resolve(testDist, "assets", f), "utf8").includes("__archflowWorkspace"),
    );
    expect(hooked).toBe(true);
    // the production page works with project storage but exposes no hook
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    watch(page, prodBase);
    await page.goto(prodBase, { waitUntil: "load" });
    await page.waitForFunction(
      () => document.querySelector("#ws-open")?.getAttribute("data-ready") === "true",
      { timeout: 30_000 },
    );
    expect(await page.evaluate(() => typeof globalThis.__archflowWorkspace)).toBe("undefined");
    expect(await page.$eval("#ws-status", (b) => b.getAttribute("data-state"))).toBe("scratch");
    await ctx.close();
  });

  it("a stale write from a second tab shows a conflict and never overwrites", async () => {
    const ctx = await browser.createBrowserContext();
    const one = await newPage(ctx);
    await createProject(one, "Shared", "template:starter-linear");
    const two = await newPage(ctx);
    await openProject(two, "Shared");
    // tab two changes and saves the document
    await addComponent(two, "from-two", "From tab two");
    await waitSaved(two);
    // the user switches back to tab one (a background tab gets no animation frames)
    await one.bringToFront();
    // tab one learns about it (BroadcastChannel) and shows the conflict
    await one.waitForFunction(() => globalThis.__archflowWorkspace.info().conflict, {
      timeout: 10_000,
    });
    expect(await one.$eval("#ws-status", (b) => b.getAttribute("data-state"))).toBe("conflict");
    // an edit in tab one is not written over tab two's content
    await addComponent(one, "from-one", "From tab one");
    await one.evaluate(() => globalThis.__archflowWorkspace.flush());
    const s = (await stored(one))!;
    expect(s.canonical.diagram.nodes.some((n) => n.id === "from-two")).toBe(true);
    expect(s.canonical.diagram.nodes.some((n) => n.id === "from-one")).toBe(false);
    // resolve: keep mine as a new version; tab two's content stays in the history
    await one.click("#ws-status");
    await modalChoose(one, "keep-mine");
    await waitSaved(one);
    const after = (await stored(one))!;
    expect(after.canonical.diagram.nodes.some((n) => n.id === "from-one")).toBe(true);
    await openHistory(one);
    expect(await text(one, "#ws-versions")).toContain("Version saved in another tab");
    expect(await text(one, "#ws-versions")).toContain("Kept this tab's changes");
    await ctx.close();
  });

  it("dashboard: search, filter, archive, delete by typing the name, keyboard and focus", async () => {
    const ctx = await browser.createBrowserContext();
    const page = await newPage(ctx);
    await createProject(page, "Keep me", "blank");
    await createProject(page, "Remove me", "blank");
    await openDashboard(page);
    const names = () => page.$$eval("#ws-list .ws-item-name", (l) => l.map((x) => x.textContent));
    expect(await names()).toEqual(["Remove me", "Keep me"]);
    await page.type("#ws-search", "keep");
    await page.waitForFunction(() => document.querySelectorAll("#ws-list li").length === 1);
    await page.$eval("#ws-search", (e) => ((e as HTMLInputElement).value = ""));
    await page.$eval("#ws-search", (e) => e.dispatchEvent(new Event("input")));
    await page.waitForFunction(() => document.querySelectorAll("#ws-list li").length === 2);
    const act = (name: string, label: string) =>
      page.$$eval(
        "#ws-list li",
        (items, n, l) => {
          const li = items.find((i) => i.querySelector(".ws-item-name")?.textContent === n)!;
          [...li.querySelectorAll("button")].find((b) => b.textContent === l)!.click();
        },
        name,
        label,
      );
    // archive the open project: it becomes read only
    await act("Remove me", "Archive");
    await page.waitForFunction(() => document.querySelectorAll("#ws-list li").length === 1);
    expect((await info(page)).status).toBe("readonly");
    await page.select("#ws-filter", "archived");
    expect(await names()).toEqual(["Remove me"]);
    await act("Remove me", "Delete…");
    await page.waitForFunction(
      () => (document.querySelector("#ws-modal") as HTMLDialogElement).open,
    );
    const del = '#ws-modal-foot button[data-value="delete"]';
    expect(await page.$eval(del, (b) => (b as HTMLButtonElement).disabled)).toBe(true);
    await page.type("#ws-modal-body input", "Remove m");
    expect(await page.$eval(del, (b) => (b as HTMLButtonElement).disabled)).toBe(true);
    await page.type("#ws-modal-body input", "e");
    await page.click(del);
    await page.waitForFunction(() => document.querySelectorAll("#ws-list li").length === 0);
    expect((await info(page)).projectId).toBeNull(); // the deleted open project left to scratch
    await page.select("#ws-filter", "all");
    expect(await names()).toEqual(["Keep me"]);
    // Escape closes the dashboard and focus returns to the Projects button
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      () => !(document.querySelector("#ws-dialog") as HTMLDialogElement).open,
    );
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("ws-open");
    expect(await page.$eval("#ws-persist", (e) => e.textContent)).toContain(
      "Stored on this device",
    );
    await ctx.close();
  });

  it("no console errors, CSP violations or off-site requests", () => {
    expect(problems).toEqual([]);
  });
});
