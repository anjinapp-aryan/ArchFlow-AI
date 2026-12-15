import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type { Browser, Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launch } from "@archflow/qa";
import type { HistoryTimings, SizeTimings } from "./perf-harness.ts";

/**
 * The perf harness against real IndexedDB in headless Chrome (same loopback-origin setup as
 * indexeddb.browser.test.ts; nothing leaves the machine). Also checks that a failing batch
 * (revision conflict in the middle of a multi-store write) leaves IndexedDB unchanged.
 */
const here = dirname(fileURLToPath(import.meta.url));

const ENTRY = `
import { openWorkspace, IndexedDBProvider } from "../src/index.ts";
import { measureSize, measureHistory, measureRefusal, formatSize, formatHistory } from "./perf-harness.ts";
import { testEnv } from "./test-env.ts";

globalThis.PERF = {
  async sizes(dbName) {
    const env = testEnv(41);
    const ws = await openWorkspace({ dbName, env, requestPersistence: false });
    await measureSize(ws, 50, env.advance); // warm-up
    const rows = [
      await measureSize(ws, 50, env.advance),
      await measureSize(ws, 500, env.advance),
      await measureSize(ws, 500, env.advance, 1500),
    ];
    const refusal = await measureRefusal(ws, 2000);
    const kind = ws.provider.kind;
    ws.close();
    await IndexedDBProvider.deleteDatabase(dbName);
    return { kind, rows, refusal, table: formatSize(rows) };
  },
  async history(dbName) {
    const env = testEnv(42);
    const ws = await openWorkspace({ dbName, env, requestPersistence: false });
    const h = await measureHistory(ws, 500, 50, env.advance);
    let estimate = null;
    try {
      const e = await navigator.storage.estimate();
      estimate = e.usage ?? null;
    } catch {}
    ws.close();
    await IndexedDBProvider.deleteDatabase(dbName);
    return { h, text: formatHistory(h), usage: estimate };
  },
  async atomicBatch(dbName) {
    const p = await IndexedDBProvider.open({ name: dbName });
    await p.put("projects", "p1", { a: 1 });
    await p.put("documents", "d1", { b: 1, projectId: "p1" });
    const dump = async () => JSON.stringify([await p.getAll("projects"), await p.getAll("documents"), await p.getAll("versions")]);
    const before = await dump();
    // the third write conflicts: the first two (other stores) must roll back
    const ok = await p.batch([
      { store: "versions", key: "v1", value: { c: 1 } },
      { store: "projects", key: "p1", value: { a: 2 }, expectedRevision: 1 },
      { store: "documents", key: "d1", value: { b: 2 }, expectedRevision: 99 },
    ]);
    const after = await dump();
    p.close();
    await IndexedDBProvider.deleteDatabase(dbName);
    return { ok, same: before === after };
  },
};
`;

let server: Server;
let browser: Browser;
let page: Page;
let bundle = "";

beforeAll(async () => {
  const r = await build({
    stdin: { contents: ENTRY, resolveDir: here, sourcefile: "perf-entry.ts", loader: "ts" },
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
    res.end("<!doctype html><meta charset=utf-8><title>workspace perf</title>");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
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
    (name: string, a: unknown[]) => (globalThis as unknown as { PERF: Api }).PERF[name]!(...a),
    fn,
    args,
  ) as Promise<T>;

describe("workspace performance in headless Chrome (real IndexedDB)", () => {
  it("a conflicting multi-store batch leaves IndexedDB unchanged", async () => {
    const r = await call<{ ok: boolean; same: boolean }>(
      "atomicBatch",
      `perf-atomic-${Date.now()}`,
    );
    expect(r).toEqual({ ok: false, same: true });
  });

  it("save/load/snapshot/compare/export/import by document size", async () => {
    const r = await call<{
      kind: string;
      rows: SizeTimings[];
      refusal: { refusedMs: number; code: string; storedDocuments: number };
      table: string;
    }>("sizes", `perf-sizes-${Date.now()}`);
    const version = await browser.version();
    console.log(
      `[workspace perf, ${version}, IndexedDB, ms]\n${r.table}\n` +
        `2000-node document refused in ${r.refusal.refusedMs} ms`,
    );
    expect(r.kind).toBe("indexeddb");
    expect(r.refusal.storedDocuments).toBe(0);
    const big = r.rows[2]!;
    expect(big.saveMs).toBeLessThan(2000);
    expect(big.loadMs).toBeLessThan(1000);
    expect(big.importMs).toBeLessThan(8000);
  });

  it("50 versions of a 500-node document", async () => {
    const r = await call<{ h: HistoryTimings; text: string; usage: number | null }>(
      "history",
      `perf-history-${Date.now()}`,
    );
    console.log(
      `[workspace history perf, Chrome IndexedDB] ${r.text}; origin storage estimate ${r.usage ?? "n/a"} B`,
    );
    expect(r.h.meanSnapshotMs).toBeLessThan(1000);
  });
});
