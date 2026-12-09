import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, ElementHandle, HTTPRequest, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseCanonical } from "@archflow/canonical-model";
import { launch } from "@archflow/qa";

/**
 * Phase 4 journeys in the production build (real CSP): infrastructure import, Analyze
 * (Understand, Validate, Compare, Explain with AI against a MOCKED /api/explain), walkthrough
 * to Story, simulation of an imported architecture, and save/reopen with provenance.
 * Screenshots for review go to artifacts/phase4/ (git-ignored).
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const shots = resolve(repoRoot, "artifacts", "phase4");
let server: Server;
let browser: Browser;
let page: Page;
let base = "";
let downloads = "";
let work = "";
const problems: string[] = [];
const offsite: string[] = [];
let explainCalls = 0;

const TF_MAIN = `resource "aws_lb" "web" {
  name = "web"
}
resource "aws_instance" "app" {
  ami       = "ami-1"
  user_data = aws_db_instance.db.address
}
resource "aws_lb_target_group_attachment" "a" {
  target_id = aws_instance.app.id
}
`;
const TF_DB = `resource "aws_db_instance" "db" {
  engine = "postgres"
}
`;
/** The Compose example with the worker removed, a search service added and the API changed. */
const COMPOSE_BEFORE = `services:
  proxy:
    image: nginx:1.25
    ports:
      - "80:80"
    depends_on: [web, api]
  web:
    image: example/blog-web:0.9
    depends_on: [api]
  api:
    image: example/blog-api:0.9
    depends_on: [db, search]
  search:
    image: elasticsearch:8
  db:
    image: postgres:15
`;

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
  // never a real provider: /api/explain is answered here; nothing may leave the origin
  await page.setRequestInterception(true);
  page.on("request", (r: HTTPRequest) => {
    const url = r.url();
    if (!url.startsWith(base) && !url.startsWith("data:") && !url.startsWith("blob:"))
      offsite.push(url);
    if (url === `${base}api/explain`) {
      explainCalls++;
      void r.respond({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(mockExplanation(JSON.parse(r.postData() ?? "{}") as { mode: string })),
      });
      return;
    }
    void r.continue();
  });
  downloads = mkdtempSync(join(tmpdir(), "archflow-p4-"));
  work = mkdtempSync(join(tmpdir(), "archflow-p4-in-"));
  mkdirSync(shots, { recursive: true });
  const cdp = await page.createCDPSession();
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
  await page.setViewport({ width: 1440, height: 900 });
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
  for (const d of [downloads, work]) if (d) rmSync(d, { recursive: true, force: true });
});

function mockExplanation(req: { mode: string }): unknown {
  return {
    ok: true,
    provider: "mock",
    model: "test-model",
    explanation: {
      title: "Blog platform",
      summary: "A proxy in front of a web app and an API backed by a database, cache and broker.",
      sections: [
        {
          heading: "Request path",
          points: [
            {
              text: "The proxy forwards requests to the API.",
              basis: "source",
              refs: ["service:proxy", "service:api"],
            },
            { text: "The API probably serves JSON over HTTP.", basis: "inferred", refs: [] },
          ],
        },
      ],
      ...(req.mode === "walkthrough"
        ? {
            walkthrough: [
              {
                title: "Entry",
                text: "Traffic arrives at the proxy.",
                nodeIds: ["service:proxy"],
                edgeIds: [],
              },
              {
                title: "API",
                text: "The API reads the database.",
                nodeIds: ["service:api", "service:db"],
                edgeIds: [],
              },
            ],
          }
        : {}),
    },
  };
}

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
const select = async (selector: string, value: string): Promise<void> => {
  await page.$eval(
    selector,
    (e, v) => {
      (e as HTMLSelectElement).value = v;
      e.dispatchEvent(new Event("change"));
    },
    value,
  );
  await frames();
};
const loadExample = async (id: string): Promise<void> => {
  await select("#examples", id);
  await animated();
};
const errors = (): Promise<string[]> =>
  page.$$eval("#issues li.error .issue-title", (l) => l.map((x) => x.textContent ?? ""));
const highlighted = (): Promise<boolean> =>
  page.$eval("#view-chip", (e) => e.classList.contains("focus"));
const upload = async (selector: string, files: { name: string; text: string }[]): Promise<void> => {
  const paths = files.map((f) => {
    const p = join(work, f.name);
    writeFileSync(p, f.text);
    return p;
  });
  const input = (await page.$(selector)) as ElementHandle<HTMLInputElement>;
  await input.uploadFile(...paths);
};
const shot = async (name: string): Promise<void> => {
  await frames();
  await page.screenshot({ path: resolve(shots, name) });
};

describe("Phase 4: import architecture", () => {
  it.each([
    ["terraform", "Terraform"],
    ["kubernetes", "Kubernetes"],
    ["compose", "Docker Compose"],
    ["openapi", "OpenAPI"],
  ])("the %s example imports, animates and shows a summary", async (id, name) => {
    const before = await page.$eval("#canvas", (c) => (c as HTMLCanvasElement).toDataURL());
    await loadExample(id);
    expect(await errors()).toEqual([]);
    expect(await text("#doc-meta")).toContain(name);
    expect(await hidden("#import-summary")).toBe(false);
    expect(await text("#import-head")).toContain(`Imported from ${name}`);
    expect(await text("#import-facts")).toMatch(/\d+ components? .*\d+ explicit, \d+ inferred/);
    expect(await page.$eval(`#tab-${id}`, (e) => e.getAttribute("aria-pressed"))).toBe("true");
    expect(await page.$eval("#canvas", (c) => (c as HTMLCanvasElement).toDataURL())).not.toBe(
      before,
    );
    if (id === "compose") await shot("import-compose.png");
  });

  it("detects pasted Kubernetes YAML and opens several Terraform files at once", async () => {
    const k8s = readK8s();
    await page.$eval(
      "#source",
      (e, v) => {
        (e as HTMLTextAreaElement).value = v;
        e.dispatchEvent(new Event("paste"));
      },
      k8s,
    );
    await page.waitForFunction(
      () => document.querySelector("#tab-kubernetes")?.getAttribute("aria-pressed") === "true",
    );
    await click("#animate");
    await animated();
    expect(await text("#import-head")).toContain("Kubernetes");

    await upload("#file", [
      { name: "main.tf", text: TF_MAIN },
      { name: "db.tf", text: TF_DB },
    ]);
    await waitText("#import-head", "main.tf, db.tf");
    await animated();
    expect(await errors()).toEqual([]);
    expect(await text("#doc-meta")).toContain("Terraform");
    expect(await page.$eval("#source", (e) => (e as HTMLTextAreaElement).value)).toContain(
      "# archflow-file: db.tf",
    );
  });

  it("explains an unknown YAML file and a Terraform syntax error in plain language", async () => {
    await upload("#file", [{ name: "values.yaml", text: "replicaCount: 2\nimage: x\n" }]);
    await waitText("#issues", "YAML format not recognised");
    await upload("#file", [{ name: "broken.tf", text: 'resource "aws_instance" "x" {\n' }]);
    await page.waitForFunction(() => document.querySelectorAll("#issues li.error").length > 0);
    const titles = await errors();
    expect(titles.join(" ")).toMatch(/Terraform/);
    expect(await text("#validity")).toContain("Cannot animate");
  });
});

describe("Phase 4: Analyze", () => {
  it("Understand: components, dependencies of the selected component and highlighting", async () => {
    await loadExample("compose");
    await click("#side-tab-analyze");
    await page.waitForSelector("#an-understand-body table tbody tr", { timeout: 30_000 });
    expect(await text("#an-understand-body")).toContain("Relationships");
    await page.$eval('#an-understand-body [data-node="service:api"]', (e) =>
      (e as HTMLElement).click(),
    );
    await frames();
    const deps = await text("#an-deps");
    expect(deps).toContain("Dependencies of api");
    expect(deps).toMatch(/Depends on: .*db/);
    expect(deps).toMatch(/Used by: .*(web|proxy)/);
    expect(await highlighted()).toBe(true);
    // the dependency names are buttons that highlight that component
    await page.$eval("#an-deps button", (e) => (e as HTMLElement).click());
    await frames();
    expect(await text("#view-chip")).toContain("Highlighted");
    await shot("analyze-understand.png");
  });

  it("section tabs work from the keyboard", async () => {
    await page.focus("#an-tab-understand");
    await page.keyboard.press("ArrowRight");
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("an-tab-validate");
    expect(await hidden("#an-validate")).toBe(false);
    expect(await hidden("#an-understand")).toBe(true);
  });

  it("Validate: dashboard, filters, expandable findings with evidence, canvas highlight", async () => {
    await click("#an-tab-validate");
    await page.waitForFunction(
      () => !/Reviewing/.test(document.querySelector("#an-findings-count")?.textContent ?? ""),
    );
    expect(await text("#an-disclaimer")).toMatch(/not a complete security audit/i);
    expect(await page.$$eval("#an-severity button", (b) => b.length)).toBe(3);
    const n = await page.$$eval("#an-findings > li[data-finding]", (l) => l.length);
    if (n > 0) {
      await click("#side-tab-analyze"); // keep the pane in view
      await page.$eval("#back-overview", (e) => (e as HTMLElement).click());
      await page.$eval("#an-findings > li[data-finding] summary", (e) =>
        (e as HTMLElement).click(),
      );
      await frames();
      expect(await text("#an-findings > li[data-finding]")).toMatch(/How to fix/);
      // the review is summarised in Diagnostics, separate from the source messages
      expect(await page.$eval("#diag-review", (e) => (e as HTMLElement).hidden)).toBe(false);
      expect(await text("#diag-review-text")).toMatch(/^Architecture review/);
      expect(await text("#validity")).not.toContain("Cannot animate");
      // severity toggles filter the list
      const sev = await page.$eval("#an-findings > li[data-finding]", (e) => e.className);
      await page.$eval(`#an-severity [data-severity="${sev}"]`, (e) => (e as HTMLElement).click());
      await frames();
      expect(await page.$$eval(`#an-findings > li.${sev}`, (l) => l.length)).toBe(0);
      await page.$eval(`#an-severity [data-severity="${sev}"]`, (e) => (e as HTMLElement).click());
      await frames();
    } else {
      expect(await text("#an-findings-count")).toMatch(/No findings/);
    }
    await shot("analyze-validate.png");
  });

  it("Compare: another version as BEFORE, change list, prev/next, highlight, removed items", async () => {
    await click("#an-tab-compare");
    const current = await page.$eval("#source", (e) => (e as HTMLTextAreaElement).value);
    await upload("#an-compare-file", [{ name: "compose-old.yaml", text: COMPOSE_BEFORE }]);
    await page.waitForFunction(
      () => !(document.querySelector("#an-compare-body") as HTMLElement).hidden,
      { timeout: 30_000 },
    );
    expect(await text("#an-compare-status")).toContain("compose-old.yaml is BEFORE");
    expect(await text("#an-chips")).toMatch(/Added [1-9]/);
    const count = await page.$$eval("#an-changes > li.an-change", (l) => l.length);
    expect(count).toBeGreaterThan(1);
    await click("#an-next");
    expect(await text("#an-pos")).toBe(`Change 1 of ${count}`);
    await page.keyboard.press("ArrowDown");
    await frames();
    expect(await text("#an-pos")).toBe(`Change 2 of ${count}`);
    await click("#an-prev");
    expect(await text("#an-pos")).toBe(`Change 1 of ${count}`);
    // removed components are not on this canvas
    await select("#an-change-kind", "removed");
    await click("#an-next");
    expect(await text("#an-changes")).toContain("Not in this version");
    await select("#an-change-kind", "added");
    await click("#an-next");
    expect(await highlighted()).toBe(true);
    await shot("analyze-compare.png");
    // swapping reverses the roles; neither document changed
    await click("#an-swap");
    expect(await text("#an-compare-status")).toContain("This diagram is BEFORE");
    expect(await page.$eval("#source", (e) => (e as HTMLTextAreaElement).value)).toBe(current);
    await click("#an-swap");
  });

  it("Explain with AI (mocked endpoint): Source vs Inferred points, refs, walkthrough to Story", async () => {
    await click("#an-tab-explain");
    expect(await page.$$eval("#an-mode option", (o) => o.length)).toBe(10);
    await select("#an-mode", "walkthrough");
    await click("#an-explain-run");
    await waitText("#an-explain-status", "Explanation ready");
    expect(explainCalls).toBe(1);
    expect(await text("#an-explanation")).toContain("Request path");
    expect(await text('#an-explanation li[data-basis="source"] .badge')).toBe("Source");
    expect(await text('#an-explanation li[data-basis="inferred"] .badge')).toBe("Inferred");
    await page.$eval("#back-overview", (e) => (e as HTMLElement).click());
    await page.$eval('#an-explanation li[data-basis="source"] .an-ref', (e) =>
      (e as HTMLElement).click(),
    );
    await frames();
    expect(await highlighted()).toBe(true);
    await shot("analyze-explain.png");
    await click("#an-use-story");
    expect(await page.$eval("#side-tab-story", (e) => e.getAttribute("aria-selected"))).toBe(
      "true",
    );
    expect(await page.$eval("#story-mode", (e) => (e as HTMLInputElement).checked)).toBe(true);
    expect(await page.$$eval("#chapters li", (l) => l.length)).toBe(2);
    expect(await page.evaluate(() => document.body.classList.contains("telling"))).toBe(true);
    await shot("walkthrough-story.png");
    // a component mode needs a focus first
    await click("#side-tab-analyze");
    await select("#an-mode", "component");
    await click("#an-explain-run");
    expect(await text("#an-explain-status")).toContain("Choose the component");
    expect(explainCalls).toBe(1);
  });
});

describe("Phase 4: simulation, save and reopen", () => {
  it("the Simulate tab runs on the imported Compose architecture", async () => {
    await click("#side-tab-simulate");
    await select("#sim-scenario", "");
    await click("#sim-run");
    await waitText("#sim-status", "metrics cover all of them");
    expect(await text("#sim-metrics")).not.toBe("");
    await click("#sim-exit");
    expect(await text("#doc-title")).not.toContain("(simulation");
  });

  it("Download JSON keeps provenance; reopening restores the analysis", async () => {
    for (const f of readdirSync(downloads)) rmSync(join(downloads, f));
    await click("#download-json");
    let saved = "";
    const t0 = Date.now();
    while (!saved) {
      const f = readdirSync(downloads).find((x) => x.endsWith(".json"));
      if (f)
        try {
          saved = readFileSync(join(downloads, f), "utf8");
          JSON.parse(saved);
        } catch {
          saved = "";
        }
      if (Date.now() - t0 > 20_000) throw new Error("no download");
      if (!saved) await new Promise((r) => setTimeout(r, 200));
    }
    const doc = parseCanonical(JSON.parse(saved));
    if (!doc.ok) throw new Error(JSON.stringify(doc.errors));
    expect(doc.value.diagram.nodes.every((n) => n.provenance?.format === "compose")).toBe(true);
    expect(doc.value.story?.chapters.length).toBe(2);

    await loadExample("bench-text"); // something else first
    await upload("#file", [{ name: "blog.archflow.json", text: saved }]);
    await waitText("#doc-meta", "ArchFlow JSON");
    await animated();
    expect(await errors()).toEqual([]);
    await click("#side-tab-analyze");
    await click("#an-tab-understand");
    await waitText("#an-understand-body", "compose");
    expect(await text("#an-understand-body")).toMatch(/Source\s*compose/);
    expect(await page.$$eval("#chapters li", (l) => l.length)).toBe(2);
  });

  it("a large architecture paints first and keeps lists paged", async () => {
    const services = Array.from(
      { length: 500 },
      (_, i) =>
        `  s${i}:\n    image: example/s${i}\n${i > 0 ? `    depends_on: [s${Math.floor((i - 1) / 2)}]\n` : ""}`,
    ).join("");
    await upload("#file", [{ name: "compose.yaml", text: `services:\n${services}` }]);
    await waitText("#doc-meta", "Docker Compose", 60_000);
    await animated();
    await click("#side-tab-analyze");
    await click("#an-tab-understand");
    await page.waitForSelector("#an-understand-body table tbody tr", { timeout: 60_000 });
    const rows = await page.$$eval("#an-understand-body table tbody tr", (l) => l.length);
    expect(rows).toBeLessThanOrEqual(100);
    expect(await text("#an-understand-body")).toMatch(/Show 100 more/);
  });

  it("narrow window: the Analyze tab stacks without horizontal overflow", async () => {
    await loadExample("compose");
    await page.setViewport({ width: 390, height: 844 });
    await click("#side-tab-analyze");
    await click("#an-tab-understand");
    await page.waitForSelector("#an-understand-body table tbody tr");
    for (const tab of ["understand", "validate", "compare", "explain"]) {
      await click(`#an-tab-${tab}`);
      const r = await page.evaluate(() => ({
        W: document.documentElement.clientWidth,
        scrollW: document.documentElement.scrollWidth,
        pane:
          document.querySelector("#pane-analyze")!.scrollWidth -
          document.querySelector("#pane-analyze")!.clientWidth,
      }));
      expect(r.scrollW, tab).toBeLessThanOrEqual(r.W);
      expect(r.pane, tab).toBeLessThanOrEqual(1);
    }
    await click("#an-tab-understand");
    await shot("analyze-narrow.png");
    await page.setViewport({ width: 1440, height: 900 });
  });

  it("no console errors, no CSP violations, no request leaves the origin", () => {
    expect(problems).toEqual([]);
    expect(offsite).toEqual([]);
  });
});

function readK8s(): string {
  return `apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
spec:
  replicas: 2
  selector:
    matchLabels: { app: api }
  template:
    metadata:
      labels: { app: api }
    spec:
      containers:
        - name: api
          image: example/api:1
---
apiVersion: v1
kind: Service
metadata:
  name: api
spec:
  selector: { app: api }
  ports:
    - port: 80
`;
}
