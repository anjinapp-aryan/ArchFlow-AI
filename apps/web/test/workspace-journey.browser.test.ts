import { spawnSync } from "node:child_process";
import type { Server } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launch } from "@archflow/qa";

/**
 * Phase 6 project journeys in the production build (real CSP) with REAL IndexedDB in headless
 * Chrome: create a project from a template (the AWS template stands in for AI generation; no
 * paid calls, no network), save, reload, reopen, modify, save a version, compare, restore,
 * undo the restore; assistant data across reloads; two projects without leakage; and a stale
 * write from a second tab that must surface as a conflict, never as a silent overwrite.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
let server: Server;
let base = "";
let browser: Browser;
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
}, 120_000);

afterAll(async () => {
  await browser?.close();
  server?.close();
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
}
declare global {
  var __archflowWorkspace: Hook;
}

function watch(page: Page): void {
  page.on("console", (m) => {
    if ((m.type() === "error" || m.type() === "warn") && !m.text().includes("willReadFrequently"))
      problems.push(`${m.type()}: ${m.text()}`);
  });
  page.on("pageerror", (e) => problems.push(`pageerror: ${(e as Error).message}`));
  page.on("request", (r) => {
    if (!r.url().startsWith(base) && !r.url().startsWith("data:") && !r.url().startsWith("blob:"))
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
    {
      const ka = key(await editor(page));
      const kb = key(docB);
      let i = 0;
      while (i < ka.length && ka[i] === kb[i]) i++;
      console.log("DBGDIFF", ka.slice(i - 80, i + 300), "|||", kb.slice(i - 80, i + 300));
    }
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

  it("a stale write from a second tab shows a conflict and never overwrites", async () => {
    const ctx = await browser.createBrowserContext();
    const one = await newPage(ctx);
    await createProject(one, "Shared", "template:starter-linear");
    const two = await newPage(ctx);
    await openProject(two, "Shared");
    // tab two changes and saves the document
    await addComponent(two, "from-two", "From tab two");
    await waitSaved(two);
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
