import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type { Browser, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launch } from "@archflow/qa";
import { CONFORMANCE_CASES } from "./provider-conformance.ts";

/**
 * The provider conformance suite and reload persistence against real IndexedDB in headless
 * Chrome. IndexedDB needs a real origin (about:blank is opaque), so the page is served from a
 * loopback HTTP server started by this test; nothing leaves the machine.
 */
const here = dirname(fileURLToPath(import.meta.url));

const ENTRY = `
import { IndexedDBProvider, openWorkspace, MemoryProvider, DB_VERSION } from "../src/index.ts";
import { CONFORMANCE_CASES } from "./provider-conformance.ts";
import { chainDoc } from "./test-env.ts";

let n = 0;
const fresh = () => "archflow-test-" + Date.now() + "-" + n++;

globalThis.WS = {
  async conformance() {
    const failures = [];
    for (const c of CONFORMANCE_CASES) {
      const name = fresh();
      const p = await IndexedDBProvider.open({ name });
      try {
        await c.run(p);
      } catch (e) {
        failures.push(c.name + ": " + (e && e.message));
      } finally {
        p.close();
        await IndexedDBProvider.deleteDatabase(name);
      }
    }
    return { count: CONFORMANCE_CASES.length, failures };
  },
  async seed(dbName) {
    const ws = await openWorkspace({ dbName, requestPersistence: false });
    const t0 = performance.now();
    const project = await ws.projects.create({ name: "Persisted" });
    const doc = await ws.documents.create(project.id, { name: "Big", canonical: chainDoc(500) });
    const t1 = performance.now();
    const saved = await ws.documents.save(doc.id, { canonical: chainDoc(499) }, doc.revision);
    const t2 = performance.now();
    await ws.artifacts.put({ projectId: project.id, documentId: doc.id, kind: "requirements", payload: { items: ["a"] } });
    await ws.recovery.write(doc.id, chainDoc(498));
    const out = {
      degraded: ws.degraded,
      kind: ws.provider.kind,
      crossTab: ws.crossTab,
      projectId: project.id,
      documentId: doc.id,
      revision: saved.revision,
      createMs: t1 - t0,
      saveMs: t2 - t1,
    };
    ws.close();
    return out;
  },
  async reopen(dbName, projectId, documentId) {
    const ws = await openWorkspace({ dbName, requestPersistence: false });
    const t0 = performance.now();
    const doc = await ws.documents.get(documentId);
    const loadMs = performance.now() - t0;
    const project = await ws.projects.get(projectId);
    const arts = await ws.artifacts.list(projectId);
    const rec = await ws.recovery.read(documentId);
    const docs = await ws.documents.list(projectId);
    await ws.projects.archive(projectId);
    await ws.projects.remove(projectId);
    const after = {
      documents: (await ws.provider.keys("documents")).length,
      artifacts: (await ws.provider.keys("artifacts")).length,
      meta: (await ws.provider.keys("meta")),
    };
    ws.close();
    return {
      degraded: ws.degraded,
      name: project && project.name,
      documentCount: project && project.documentCount,
      nodes: doc && doc.canonical.diagram.nodes.length,
      revision: doc && doc.revision,
      artifacts: arts.length,
      recoveryNodes: rec && rec.canonical.diagram.nodes.length,
      listed: docs.length,
      loadMs,
      after,
    };
  },
  async versionChange() {
    const name = fresh();
    const reasons = [];
    const p = await IndexedDBProvider.open({ name, onUnavailable: (r) => reasons.push(r) });
    await p.put("meta", "k", { v: 1 });
    // a newer build upgrades the database in another connection
    await new Promise((res, rej) => {
      const req = indexedDB.open(name, DB_VERSION + 1);
      req.onsuccess = () => { req.result.close(); res(); };
      req.onerror = () => rej(req.error);
    });
    let afterCode = null;
    try { await p.get("meta", "k"); } catch (e) { afterCode = e.code; }
    // this (older) build now meets a newer database: degrade, never delete
    let openCode = null, openMsg = null;
    try { await IndexedDBProvider.open({ name }); } catch (e) { openCode = e.code; openMsg = e.message; }
    const ws = await openWorkspace({ dbName: name, requestPersistence: false });
    const result = { reasons, afterCode, openCode, openMsg, degraded: ws.degraded, reason: ws.degradedReason, memory: ws.provider.kind };
    ws.close();
    // the newer database still holds its data
    const still = await new Promise((res) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => {
        const db = req.result;
        const g = db.transaction("meta").objectStore("meta").get("k");
        g.onsuccess = () => { res(g.result); db.close(); };
      };
    });
    await IndexedDBProvider.deleteDatabase(name);
    return { ...result, still };
  },
  async crossTabEvents(dbName) {
    const a = await openWorkspace({ dbName, requestPersistence: false });
    const b = await openWorkspace({ dbName, requestPersistence: false });
    const seen = [];
    b.onChange((c) => seen.push(c.origin + ":" + c.store));
    const p = await a.projects.create({ name: "Broadcast" });
    await new Promise((r) => setTimeout(r, 200));
    a.close(); b.close();
    await IndexedDBProvider.deleteDatabase(dbName);
    return { seen, id: p.id };
  },
  memoryKind: () => new MemoryProvider().kind,
};
`;

let server: Server;
let origin = "";
let browser: Browser;
let page: Page;
let bundle = "";

beforeAll(async () => {
  const r = await build({
    stdin: { contents: ENTRY, resolveDir: here, sourcefile: "workspace-entry.ts", loader: "ts" },
    bundle: true,
    format: "iife",
    target: "es2022",
    write: false,
    legalComments: "none",
    logLevel: "silent",
  });
  bundle = r.outputFiles[0]!.text;
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><meta charset=utf-8><title>workspace</title>");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  browser = (await launch()).browser;
  page = await browser.newPage();
  await page.goto(origin);
  await page.addScriptTag({ content: bundle });
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
});

type Api = Record<string, (...args: unknown[]) => Promise<unknown>>;
const call = <T>(fn: string, ...args: unknown[]): Promise<T> =>
  page.evaluate(
    (name: string, a: unknown[]) => (globalThis as unknown as { WS: Api }).WS[name]!(...a),
    fn,
    args,
  ) as Promise<T>;

describe("IndexedDB provider in headless Chrome", () => {
  it("the bundle has no eval / new Function", () => {
    expect(bundle).not.toMatch(/\beval\(|new Function\(/);
  });

  it("passes the provider conformance suite", async () => {
    const r = await call<{ count: number; failures: string[] }>("conformance");
    expect(r.count).toBe(CONFORMANCE_CASES.length);
    expect(r.failures).toEqual([]);
  });

  it("keeps projects, documents, artifacts and recovery across a page reload", async () => {
    const dbName = `archflow-reload-${Date.now()}`;
    const seeded = await call<{
      degraded: boolean;
      kind: string;
      crossTab: boolean;
      projectId: string;
      documentId: string;
      revision: number;
      createMs: number;
      saveMs: number;
    }>("seed", dbName);
    expect(seeded).toMatchObject({
      degraded: false,
      kind: "indexeddb",
      crossTab: true,
      revision: 2,
    });

    await page.reload();
    await page.addScriptTag({ content: bundle });

    const back = await call<Record<string, unknown>>(
      "reopen",
      dbName,
      seeded.projectId,
      seeded.documentId,
    );
    expect(back).toMatchObject({
      degraded: false,
      name: "Persisted",
      documentCount: 1,
      nodes: 499,
      revision: 2,
      artifacts: 1,
      recoveryNodes: 498,
      listed: 1,
    });
    // the cascade removed everything of the project; only the schema version remains
    expect(back.after).toEqual({ documents: 0, artifacts: 0, meta: ["workspace/schemaVersion"] });
    console.log(
      `[workspace timings, Chrome IndexedDB, 500 nodes] create ${seeded.createMs.toFixed(1)} ms, ` +
        `save ${seeded.saveMs.toFixed(1)} ms, load ${(back.loadMs as number).toFixed(1)} ms`,
    );
  });

  it("closes on versionchange and degrades (without deleting) when the database is newer", async () => {
    const r = await call<Record<string, unknown>>("versionChange");
    expect(r.reasons).toEqual(["versionchange"]);
    expect(r.afterCode).toBe("unavailable");
    expect(r.openCode).toBe("unavailable");
    expect(r.openMsg).toMatch(/newer version/);
    expect(r).toMatchObject({ degraded: true, reason: "newer-schema", memory: "memory" });
    expect(r.still).toMatchObject({ v: 1 });
  });

  it("reports writes to another open workspace through BroadcastChannel", async () => {
    const r = await call<{ seen: string[] }>("crossTabEvents", `archflow-bc-${Date.now()}`);
    expect(r.seen).toContain("remote:projects");
    expect(r.seen.every((s) => s.startsWith("remote:"))).toBe(true);
  });
});
