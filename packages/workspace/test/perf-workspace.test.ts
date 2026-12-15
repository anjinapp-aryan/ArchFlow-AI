import { describe, expect, it } from "vitest";
import { MemoryProvider } from "../src/memory-provider.ts";
import { WorkspaceEvents } from "../src/events.ts";
import { openWorkspace } from "../src/workspace.ts";
import {
  formatHistory,
  formatSize,
  measureHistory,
  measureRefusal,
  measureSize,
  type SizeTimings,
} from "./perf-harness.ts";
import { testEnv } from "./test-env.ts";

/**
 * Indicative timings in Node with the in-memory provider (structuredClone on every read and
 * write, as IndexedDB does). The bounds are deliberately generous (about 10x the values measured
 * on the development machine) so the test catches order-of-magnitude regressions, not noise. The
 * printed numbers are copied into docs/audits/PHASE6_RELIABILITY_REPORT.md.
 *
 * Sizes: the canonical schema caps a document at 500 nodes and 1500 edges, so the rows are 50
 * nodes, 500 nodes (chain) and the largest storable document (500 nodes + 1500 edges = 2000
 * elements). A 2000-node document is refused by the write gate; its refusal is timed too.
 */
const heapMb = (): number => Math.round(process.memoryUsage().heapUsed / 1048576);

const open = (env: ReturnType<typeof testEnv>) =>
  openWorkspace({
    provider: new MemoryProvider(),
    env,
    events: new WorkspaceEvents({ channel: null }),
  });

describe("workspace performance (Node, MemoryProvider)", () => {
  it("save/load/snapshot/compare/export/import by document size", async () => {
    const env = testEnv(11);
    const ws = await open(env);
    await measureSize(ws, 50, env.advance); // warm-up (JIT, schema compilation)
    const heap0 = heapMb();
    const rows: SizeTimings[] = [
      await measureSize(ws, 50, env.advance),
      await measureSize(ws, 500, env.advance),
      await measureSize(ws, 500, env.advance, 1500),
    ];
    const heap1 = heapMb();
    const refusal = await measureRefusal(ws, 2000);
    console.log(
      `[workspace perf, Node ${process.version}, MemoryProvider, ms]\n${formatSize(rows)}\n` +
        `2000-node document refused in ${refusal.refusedMs} ms (${refusal.code})\n` +
        `heap used ${heap0} MB -> ${heap1} MB (every project of this run kept in memory)`,
    );
    expect(refusal.code).toMatch(/^invalid: .*schema\.too_big/);
    expect(refusal.storedDocuments).toBe(0);
    const big = rows[2]!;
    expect(big.saveMs).toBeLessThan(1000);
    expect(big.loadMs).toBeLessThan(500);
    expect(big.snapshotMs).toBeLessThan(1500);
    expect(big.compareMs).toBeLessThan(1500);
    expect(big.exportMs).toBeLessThan(2000);
    expect(big.importMs).toBeLessThan(4000);
    // stored size grows linearly with content (50 -> 500 nodes: about 10x, not 100x)
    expect(rows[1]!.versionBytes / rows[0]!.versionBytes).toBeLessThan(15);
    ws.close();
  }, 60_000);

  it("50 versions of a 500-node document", async () => {
    const env = testEnv(12);
    const ws = await open(env);
    const h = await measureHistory(ws, 500, 50, env.advance);
    console.log(`[workspace history perf, Node, MemoryProvider] ${formatHistory(h)}`);
    expect(h.meanSnapshotMs).toBeLessThan(500);
    expect(h.listMs).toBeLessThan(1000);
    // the cap (50) holds after the restore added two versions, in the original and the copy
    for (const p of await ws.projects.list())
      for (const d of await ws.documents.list(p.id))
        expect((await ws.versions.list(d.id)).length).toBeLessThanOrEqual(50);
    ws.close();
  }, 120_000);
});
