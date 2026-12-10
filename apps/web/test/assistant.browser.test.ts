import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, HTTPRequest, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launch } from "@archflow/qa";

/**
 * Phase 5 assistant journey in the production build (real CSP). /api/assistant is answered here
 * with MOCKED JSON (never a real provider; nothing may leave the origin): requirements ->
 * assumption -> architecture -> open in editor -> alternatives -> ADRs -> chat -> review ->
 * change proposal with partial approval -> editor mutation -> undo -> Validate -> Story -> export.
 * Screenshots go to artifacts/phase5/ (git-ignored).
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const shots = resolve(repoRoot, "artifacts", "phase5");
let server: Server;
let browser: Browser;
let page: Page;
let base = "";
let downloads = "";
const problems: string[] = [];
const offsite: string[] = [];
const calls: { workflow: string; body: string }[] = [];

const USER_TEXT =
  "An online shop for 50000 daily users. Orders must never be lost. The catalog should be cached.";

const ratings = (c: "low" | "medium" | "high", n = "note") => ({ rating: c, note: n });
const proposal = (id: string, name: string, withQueue: boolean) => ({
  schema: "archflow.architecture/1",
  id,
  name,
  style: withQueue ? "event_driven" : "modular_monolith",
  overview: `${name} overview.`,
  styleRationale: "Fits a small team and the stated load.",
  boundaries: [],
  components: [
    comp("web", "Web App", "client", "REQ-002"),
    comp("api", "API", "gateway", "REQ-002"),
    comp("orders", "Order Service", "service", "REQ-001"),
    comp("db", "Orders DB", "db", "REQ-001"),
    comp("cache", "Catalog Cache", "cache", "REQ-002"),
    ...(withQueue ? [comp("mq", "Order Queue", "queue", "REQ-001")] : []),
  ],
  relationships: [
    rel("r1", "web", "api"),
    rel("r2", "api", "orders"),
    rel("r3", "orders", "db"),
    rel("r4", "api", "cache"),
    ...(withQueue ? [rel("r5", "orders", "mq")] : []),
  ],
  flows: [
    {
      id: "f1",
      name: "Place an order",
      kind: "request",
      relationshipIds: ["r1", "r2", "r3"],
      description: "The shopper's order travels from the web app to the database.",
    },
  ],
  coverage: [
    { requirementId: "REQ-001", status: "covered", componentIds: ["orders", "db"] },
    { requirementId: "REQ-002", status: "covered", componentIds: ["web", "api", "cache"] },
  ],
  assumptions: ["Traffic is spread over the day."],
  limitations: ["No search service yet."],
  advantages: ["Simple to run."],
  disadvantages: ["One database."],
  costDrivers: ["Database size."],
  tradeoffs: {
    complexity: ratings(withQueue ? "high" : "low", "fewer parts"),
    scalability: ratings(withQueue ? "high" : "medium"),
    infrastructure_cost: ratings(withQueue ? "medium" : "low"),
  },
  scalability: "Scale the API horizontally.",
  reliability: "Database backups.",
  security: "Gateway authenticates.",
  operationalComplexity: "Low.",
  dataStorage: "One relational database.",
  communication: "HTTP.",
});
const comp = (id: string, label: string, kind: string, req: string) => ({
  id,
  label,
  kind,
  responsibility: `${label} responsibility.`,
  requirementIds: [req],
  rationale: `${label} rationale.`,
});
const rel = (id: string, from: string, to: string) => ({
  id,
  from,
  to,
  interaction: "sync_request",
  label: `${from} to ${to}`,
});

const op = (opId: string, extra: Record<string, unknown>) => ({
  opId,
  reason: `reason ${opId}`,
  requirementIds: [],
  adrIds: [],
  ...extra,
});

function respond(workflow: string, input: Record<string, unknown>): unknown {
  switch (workflow) {
    case "requirements":
      return {
        schema: "archflow.requirements/1",
        title: "Online shop",
        summary: "A shop that must not lose orders.",
        requirements: [
          requirement(
            "REQ-001",
            "Orders are never lost",
            "must",
            "explicit",
            "Orders must never be lost",
          ),
          requirement(
            "REQ-002",
            "Serve 50000 daily users",
            "should",
            "explicit",
            "An online shop for 50000 daily users",
          ),
          requirement("REQ-003", "Order submission is idempotent", "should", "inferred", ""),
        ],
        assumptions: [
          {
            id: "ASM-001",
            text: "Retries by clients are possible.",
            requirementIds: ["REQ-003"],
            status: "proposed",
          },
        ],
        gaps: [
          {
            id: "GAP-001",
            question: "Which payment provider?",
            whyItMatters: "It decides the integration.",
            defaultAssumptionId: "ASM-001",
          },
        ],
        conflicts: [],
      };
    case "architecture":
      return proposal("ALT-A", "Shop architecture", false);
    case "alternatives":
      return {
        schema: "archflow.alternatives/1",
        alternatives: [
          proposal("ALT-A", "Simple shop", false),
          proposal("ALT-B", "Queued shop", true),
        ],
        recommendation: {
          alternativeId: "ALT-A",
          why: "Smallest design that meets the requirements.",
          sacrifices: "Less headroom for bursts.",
          keyAssumptions: ["Load stays below 50000 users."],
          betterAlternativeWhen: ["Order bursts exceed what one database absorbs."],
        },
      };
    case "decisions":
      return {
        schema: "archflow.adr/1",
        adrs: [
          {
            id: "ADR-001",
            title: "Use a relational database for orders",
            status: "proposed",
            context: "Orders must not be lost.",
            problem: "Where to store orders durably.",
            decision: "Use one relational database.",
            alternatives: [
              { name: "Document store", pros: ["flexible"], cons: ["weaker transactions"] },
            ],
            consequences: ["Transactions are simple."],
            assumptions: [],
            requirementIds: ["REQ-001"],
            componentIds: ["db", "ghost"],
            relationshipIds: [],
          },
        ],
      };
    case "review":
      return {
        schema: "archflow.review/1",
        summary: "Looks reasonable.",
        observations: [
          {
            id: "OBS-1",
            severity: "warning",
            category: "performance",
            title: "Catalog cache has no stated expiry",
            componentIds: ["cache"],
            relationshipIds: [],
            evidence: ["The cache has one incoming connection."],
            explanation: "Without an expiry the catalog may become stale.",
            expectedBenefit: "Fresher catalog.",
            drawbacks: "More cache misses.",
            suggestedChange: "Document an expiry for the cache.",
            confidence: "medium",
            requirementIds: [],
            basis: "observed",
          },
        ],
      };
    case "change":
      return {
        schema: "archflow.change/1",
        id: "CHG-1",
        summary: "Add search and an order queue",
        operations: [
          op("op1", {
            op: "add_node",
            node: { id: "search", label: "Search Service", kind: "service" },
          }),
          op("op2", { op: "add_edge", edge: { id: "r-search", from: "api", to: "search" } }),
          op("op3", {
            op: "add_node",
            node: { id: "oq", label: "Order Queue", kind: "queue" },
            benefit: "Absorbs bursts",
            risk: "Eventual consistency",
          }),
          op("op4", { op: "add_edge", edge: { id: "r-oq", from: "orders", to: "oq" } }),
        ],
        expectedBenefits: ["Burst tolerance"],
        risks: ["More moving parts"],
      };
    case "chat": {
      const q = String(input["question"] ?? "");
      return {
        schema: "archflow.chat/1",
        answer: q.includes("add")
          ? "That is a change; I can prepare a proposal."
          : "The database stores the orders durably.",
        componentIds: ["db", "not-a-component"],
        relationshipIds: [],
        requirementIds: [],
        adrIds: [],
        basis: "inferred",
        wantsChange: q.includes("add"),
        followUps: ["Why not a document store?"],
      };
    }
  }
  return { ok: false };
}
const requirement = (
  id: string,
  description: string,
  priority: string,
  origin: string,
  sourceText: string,
) => ({
  id,
  description,
  category: "functional",
  kind: "functional",
  priority,
  sourceText,
  confidence: "high",
  origin,
  dependsOn: [],
  openQuestions: [],
});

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
  await page.setRequestInterception(true);
  page.on("request", (r: HTTPRequest) => {
    const url = r.url();
    if (!url.startsWith(base) && !url.startsWith("data:") && !url.startsWith("blob:"))
      offsite.push(url);
    if (url === `${base}api/assistant`) {
      const raw = r.postData() ?? "{}";
      const body = JSON.parse(raw) as { workflow: string; input: Record<string, unknown> };
      calls.push({ workflow: body.workflow, body: raw });
      void r.respond({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          provider: "mock",
          model: "test-model",
          result: respond(body.workflow, body.input),
          meta: { promptVersion: "test" },
        }),
      });
      return;
    }
    void r.continue();
  });
  downloads = mkdtempSync(join(tmpdir(), "archflow-p5-"));
  mkdirSync(shots, { recursive: true });
  const cdp = await page.createCDPSession();
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
  await page.setViewport({ width: 1440, height: 1000 });
  await page.goto(base, { waitUntil: "load" });
  await page.waitForFunction(
    () =>
      !(document.querySelector("#animate") as HTMLButtonElement).disabled &&
      (document.querySelector("#placeholder") as HTMLElement).hidden,
    { timeout: 30_000 },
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
  page.$eval(selector, (e) => (e.textContent ?? "").replace(/\s+/g, " ").trim());
const hidden = (selector: string): Promise<boolean> =>
  page.$eval(selector, (e) => (e as HTMLElement).hidden === true || !!e.closest("[hidden]"));
const waitText = (selector: string, part: string, timeout = 30_000): Promise<unknown> =>
  page.waitForFunction(
    (s, p) => (document.querySelector(s)?.textContent ?? "").includes(p),
    { timeout },
    selector,
    part,
  );
const animated = async (): Promise<void> => {
  await page.waitForFunction(
    () => !(document.querySelector("#animate") as HTMLButtonElement).disabled,
  );
  await frames();
};
const fill = async (selector: string, value: string): Promise<void> => {
  await page.$eval(
    selector,
    (e, v) => {
      (e as HTMLTextAreaElement).value = v;
      e.dispatchEvent(new Event("input", { bubbles: true }));
    },
    value,
  );
};
const stage = async (name: string): Promise<void> => {
  await click(`#as-tab-${name}`);
};
const shot = async (name: string): Promise<void> => {
  await frames();
  await page.screenshot({ path: resolve(shots, name) });
};
const meta = (): Promise<string> => text("#doc-meta");
const source = (): Promise<string> =>
  page.$eval("#source", (e) => (e as HTMLTextAreaElement).value);
const callsOf = (w: string) => calls.filter((c) => c.workflow === w);

describe("Phase 5: assistant", () => {
  it("opens the Assistant tab with an honest empty state and no AI call yet", async () => {
    await click("#side-tab-assistant");
    expect(await hidden("#pane-assistant")).toBe(false);
    expect(await text("#as-panel-requirements")).toContain("No requirements yet");
    expect(await text("#as-req-extract")).toContain("calls the AI");
    expect(calls).toEqual([]);
    // stage tabs work from the keyboard
    await page.focus("#as-tab-requirements");
    await page.keyboard.press("ArrowRight");
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("as-tab-architecture");
    expect(await text("#as-panel-architecture")).toContain("Extract requirements first");
    await stage("requirements");
  });

  it("1 Requirements: extract, resolve an assumption, export Markdown", async () => {
    await fill("#as-req-text", USER_TEXT);
    await click("#as-req-extract");
    await waitText("#as-panel-requirements", "Online shop");
    expect(callsOf("requirements")).toHaveLength(1);
    expect(await text("#as-panel-requirements")).toContain("Orders are never lost");
    const badges = await page.$$eval("#as-panel-requirements li[data-id] .badge", (b) =>
      b.map((x) => x.textContent),
    );
    expect(badges).toContain("Explicit");
    expect(badges).toContain("Inferred");
    expect(await text('#as-panel-requirements li[data-id="ASM-001"]')).toContain("Proposed");
    await page.$$eval('#as-panel-requirements li[data-id="ASM-001"] button', (b) =>
      (b.find((x) => x.textContent === "Accept") as HTMLElement).click(),
    );
    await frames();
    expect(await text('#as-panel-requirements li[data-id="ASM-001"]')).toContain("Accepted");
    // a gap offers its default
    await page.$$eval('#as-panel-requirements li[data-id="GAP-001"] button', (b) =>
      (b.find((x) => x.textContent === "Use default") as HTMLElement).click(),
    );
    await frames();
    expect(await text("#as-panel-requirements")).toContain("All questions dealt with");
    await shot("assistant-requirements.png");
    await click("#as-req-export");
  });

  it("2 Architecture: generate, show coverage, open in editor through the normal pipeline", async () => {
    await click("#as-req-next");
    await click("#as-arch-generate");
    await waitText("#as-panel-architecture", "Shop architecture");
    const t = await text("#as-panel-architecture");
    expect(t).toContain("Why this style");
    expect(t).toContain("Coverage");
    expect(t).toContain("Place an order");
    const before = await source();
    await click("#as-arch-open");
    await animated();
    await waitText("#doc-meta", "5 components");
    expect(await meta()).toContain("5 components");
    // the editor source is now the canonical JSON of the new diagram
    const after = await source();
    expect(after).not.toBe(before);
    expect(JSON.parse(after)).toMatchObject({
      schema: expect.stringContaining("archflow/canonical"),
    });
    expect(after).toContain("Order Service");
    expect(await page.$eval("#tab-json", (e) => e.getAttribute("aria-pressed"))).toBe("true");
    expect(await page.$eval("#as-undo", (e) => (e as HTMLButtonElement).disabled)).toBe(false);
    await shot("assistant-architecture.png");
  });

  it("3 Alternatives: cost note, cards, trade-off matrix, recommendation, select", async () => {
    await stage("alternatives");
    expect(await text("#as-panel-alternatives")).toContain("costs more");
    await click("#as-alt-generate");
    await waitText("#as-panel-alternatives", "Recommendation");
    expect(await text("#as-recommendation")).toContain("Smallest design");
    expect(await page.$$eval("#as-matrix tbody tr", (r) => r.length)).toBe(2);
    expect(await text("#as-matrix")).toContain("complexity");
    expect(await page.$$eval("#as-panel-alternatives article", (a) => a.length)).toBe(2);
    await click("#as-alt-select-ALT-B");
    expect(await page.$eval("#as-alt-select-ALT-B", (e) => e.getAttribute("aria-pressed"))).toBe(
      "true",
    );
    await shot("assistant-alternatives.png");
  });

  it("4 Decisions: generate, edit, change status, link to components, export", async () => {
    await stage("decisions");
    await click("#as-adr-generate");
    await waitText("#as-panel-decisions", "ADR-001");
    // the unknown component id from the model was dropped, the real one is a chip
    await page.$eval('details[data-id="ADR-001"] summary', (e) => (e as HTMLElement).click());
    await frames();
    const chips = await page.$$eval('details[data-id="ADR-001"] .as-chip', (c) =>
      c.map((x) => x.textContent),
    );
    expect(chips).toEqual(["Orders DB"]);
    await page.$eval('details[data-id="ADR-001"] [data-node="db"]', (e) =>
      (e as HTMLElement).click(),
    );
    await frames();
    expect(await text("#view-chip")).toContain("Highlighted");
    await page.$eval("#back-overview", (e) => (e as HTMLElement).click());
    await fill("#as-adr-decision-ADR-001", "Use one managed relational database.");
    await page.$eval("#as-adr-decision-ADR-001", (e) => e.dispatchEvent(new Event("change")));
    await page.select("#as-adr-status-ADR-001", "accepted");
    await frames();
    expect(await text('details[data-id="ADR-001"] summary')).toContain("accepted");
    await click("#as-adr-md");
    await click("#as-adr-json");
  });

  it("7 Chat: answers carry evidence chips, unknown ids are dropped, change offers are explicit", async () => {
    await stage("chat");
    await page.select("#as-chat-comp", "db");
    await frames();
    expect(await text("#as-panel-chat")).toContain("Context:");
    await fill("#as-chat-input", "What does the database store?");
    await click("#as-chat-send");
    await waitText("#as-chat-log", "durably");
    const ctxBody = JSON.parse(callsOf("chat")[0]!.body) as {
      input: { context: { selected: { componentId: string }; components: unknown[] } };
    };
    expect(ctxBody.input.context.selected.componentId).toBe("db");
    // no provenance details or attributes leave the browser
    expect(callsOf("chat")[0]!.body).not.toContain("attrs");
    const chips = await page.$$eval("#as-chat-log .as-chip", (c) => c.map((x) => x.textContent));
    expect(chips).toEqual(["Orders DB"]);
    expect(await text("#as-status")).toContain("removed");
    await page.$eval("#as-chat-log .as-chip", (e) => (e as HTMLElement).click());
    await frames();
    expect(await text("#view-chip")).toContain("Highlighted");
    await page.$eval("#back-overview", (e) => (e as HTMLElement).click());

    await fill("#as-chat-input", "Please add a search service");
    await click("#as-chat-send");
    await waitText("#as-chat-log", "prepare a proposal");
    expect(await text("#as-chat-log")).toContain("Nothing has been applied");
    await shot("assistant-chat.png");
  });

  it("5 Review: rule findings and AI observations are merged with origin badges", async () => {
    await stage("review");
    const ruleOnly = await page.$$eval("#as-panel-review li[data-origin]", (l) => l.length);
    await click("#as-review-ai");
    await page.waitForSelector('#as-panel-review li[data-origin^="ai"]', { timeout: 30_000 });
    const origins = await page.$$eval("#as-panel-review li[data-origin]", (l) =>
      l.map((x) => (x as HTMLElement).dataset["origin"]),
    );
    expect(origins.length).toBeGreaterThanOrEqual(ruleOnly);
    expect(origins.some((o) => o === "ai_observation" || o === "ai_inferred")).toBe(true);
    expect(await text("#as-panel-review")).toContain("AI");
    // severity filter hides a class of findings
    const first = await page.$eval("#as-panel-review li[data-origin]", (e) => e.className);
    const sev = /error|warning|info/.exec(first)![0];
    await click(`#as-panel-review input[data-severity="${sev}"]`);
    expect(await page.$$eval(`#as-panel-review li.${sev}`, (l) => l.length)).toBe(0);
    await click(`#as-panel-review input[data-severity="${sev}"]`);
    await shot("assistant-review.png");
  });

  it("6 Changes: proposal, partial approval, applied only after the editor did it, undo", async () => {
    await stage("changes");
    await fill("#as-chg-text", "Add a search service and an order queue");
    await click("#as-chg-propose");
    await waitText("#as-panel-changes", "Add search and an order queue");
    expect(await text("#as-status")).toContain("Nothing is applied yet");
    expect(await page.$$eval("#as-panel-changes input[data-op]", (c) => c.length)).toBe(4);
    expect(await text("#as-panel-changes")).toContain("Risk: Eventual consistency");
    // the diagram is untouched while the proposal is only a proposal
    expect(await meta()).toContain("5 components");
    const sourceBefore = await source();

    // search edge without search node is inconsistent: approval is refused
    await click('#as-panel-changes input[data-op="op1"]');
    await waitText("#as-chg-preview", "");
    expect(await page.$eval("#as-chg-approve", (e) => (e as HTMLButtonElement).disabled)).toBe(
      true,
    );
    // reject the search edge too: the queue pair remains
    await click('#as-panel-changes input[data-op="op2"]');
    expect(await page.$eval("#as-chg-approve", (e) => (e as HTMLButtonElement).disabled)).toBe(
      false,
    );
    expect(await text("#as-chg-preview")).toContain("2 added");
    await shot("assistant-changes.png");

    await click("#as-chg-approve");
    await waitText("#as-panel-changes", "Applied");
    await animated();
    await waitText("#doc-meta", "6 components");
    const mutated = await source();
    expect(mutated).toContain("Order Queue");
    expect(mutated).not.toContain("Search Service");
    expect(await text("#as-status")).toContain("Applied 2 operation");

    // undo restores the previous diagram and its source
    await click("#as-chg-undo");
    await waitText("#doc-meta", "5 components");
    expect(await source()).toBe(sourceBefore);
    expect(await text("#as-status")).toContain("Undone");
  });

  it("links to Validate, Simulate and the Story walkthrough (built from the flows, no AI)", async () => {
    await stage("architecture");
    await click("#as-go-validate");
    expect(await hidden("#pane-analyze")).toBe(false);
    expect(await hidden("#an-validate")).toBe(false);
    await click("#side-tab-assistant");
    await stage("architecture");
    const explainCalls = calls.length;
    await click("#as-walk");
    await page.waitForFunction(
      () => (document.querySelector("#pane-story") as HTMLElement).hidden === false,
    );
    expect(calls.length).toBe(explainCalls); // the walkthrough used the architecture's own flows
    await page.$eval("#side-tab-assistant", (e) => (e as HTMLElement).click());
    expect(await text("#as-status")).toContain("Story with");
    await click("#as-go-simulate");
    expect(await hidden("#pane-simulate")).toBe(false);
  });

  it("Ctrl+Z outside text fields undoes the last assistant document, and Save exports the data", async () => {
    await click("#side-tab-assistant");
    await stage("architecture");
    const before = await source();
    await click("#as-arch-open");
    await animated();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.down("Control");
    await page.keyboard.press("z");
    await page.keyboard.up("Control");
    await animated();
    await waitText("#as-status", "Undone");
    expect(await source()).toBe(before);

    await click("#as-save");
    let file: string | undefined;
    for (let i = 0; i < 50 && !file; i++) {
      file = readdirSync(downloads).find((f) => f.endsWith(".assistant.json"));
      if (!file) await new Promise((r) => setTimeout(r, 100));
    }
    expect(file).toBeDefined();
    const saved = JSON.parse(readFileSync(join(downloads, file!), "utf8")) as Record<
      string,
      unknown
    >;
    expect(saved["schema"]).toBe("archflow.assistant-export/1");
    expect(saved["requirements"]).not.toBeNull();
    expect((saved["adrs"] as { status: string }[])[0]!.status).toBe("accepted");
  });

  it("undo refuses, and clears its stack, when the source was edited after the assistant change", async () => {
    // regression (Phase 5 QA): undo must never put back a diagram unrelated to what is shown
    await click("#side-tab-assistant");
    await stage("architecture");
    const beforeOpen = await source();
    await click("#as-arch-open");
    await animated();
    expect(await source()).not.toBe(beforeOpen);
    expect(await source()).toContain("Order Service");
    const openedMeta = await meta();
    expect(await page.$eval("#as-undo", (e) => (e as HTMLButtonElement).disabled)).toBe(false);
    // the user edits the source the assistant wrote and animates it
    const edited = (await source()).replace("Order Service", "Order Handler");
    expect(edited).toContain("Order Handler");
    await fill("#source", edited);
    await click("#animate");
    await animated();

    await click("#as-undo");
    await waitText("#as-status", "can no longer be undone");
    expect(await source()).toBe(edited);
    expect(await source()).not.toBe(beforeOpen);
    expect(await meta()).toBe(openedMeta);
    // the stack was cleared, so a second undo has nothing to restore either
    expect(await page.$eval("#as-undo", (e) => (e as HTMLButtonElement).disabled)).toBe(true);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.down("Control");
    await page.keyboard.press("z");
    await page.keyboard.up("Control");
    await frames();
    expect(await text("#as-status")).toContain("can no longer be undone");
    expect(await source()).toBe(edited);
  });

  it("stayed same-origin, sent bounded bodies and raised no console errors", () => {
    expect(offsite).toEqual([]);
    for (const c of calls) expect(new TextEncoder().encode(c.body).byteLength).toBeLessThan(65_536);
    expect(problems).toEqual([]);
  });
});
