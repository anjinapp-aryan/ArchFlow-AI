import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  enginePath,
  type CanonicalDocument,
  type CanonicalEdge,
  type PacketEvent,
  type Point,
} from "@archflow/canonical-model";
import {
  displayListItems,
  itemCentre,
  launch,
  loadArtifacts,
  renderDisplayLists,
  type DisplayItem,
} from "@archflow/qa";
import { serializeEngineDocument, toEngineDocument } from "@archflow/renderer-adapter";
import { textToAnimation } from "../src/index.ts";

/**
 * Playback fidelity of the Redis cache-aside example in the real WASM engine: at 30 % and 70 %
 * of every step's flight the engine's display list must show a packet on that step's own
 * directed connector, further along it at 70 % than at 30 % (it travels the way the arrow
 * points), for all 8 cache-miss and all 4 cache-hit events, in instruction order.
 * The exported WebM is checked in `apps/web/test/redis-fidelity.browser.test.ts`.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TEXT = readFileSync(resolve(repoRoot, "fixtures/regression/redis-cache-aside.txt"), "utf8");

let browser: Browser;
beforeAll(async () => {
  browser = (await launch()).browser;
}, 60_000);
afterAll(async () => {
  await browser?.close();
});

/** Distance from `c` to the polyline, and how far along it (px from its start) `c` lies. */
export function onPath(pts: Point[], c: Point): { dist: number; along: number } {
  let best = { dist: Infinity, along: 0 };
  let run = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const f =
      len === 0
        ? 0
        : Math.max(
            0,
            Math.min(1, ((c.x - a.x) * (b.x - a.x) + (c.y - a.y) * (b.y - a.y)) / len ** 2),
          );
    const d = Math.hypot(a.x + f * (b.x - a.x) - c.x, a.y + f * (b.y - a.y) - c.y);
    if (d < best.dist) best = { dist: d, along: run + f * len };
    run += len;
  }
  return best;
}

export function edgePoints(doc: CanonicalDocument, e: CanonicalEdge): Point[] {
  const n = (id: string) => doc.diagram.nodes.find((x) => x.id === id)!;
  return enginePath(
    n(e.from),
    n(e.to),
    e.waypoints ?? [],
    e.direction === "backward" || e.direction === "both",
    e.direction === "forward" || e.direction === "both",
  );
}

/** Small shapes present in one frame and not (at the same place) in the other: what moved. */
function moved(a: DisplayItem[], b: DisplayItem[]): DisplayItem[] {
  const key = (i: DisplayItem) => {
    const c = itemCentre(i);
    return `${i.tag}:${Math.round(c.x)},${Math.round(c.y)},${Math.round(i.box.w)}`;
  };
  const other = new Set(b.map(key));
  return a.filter(
    (i) => i.tag !== 5 && i.box.w > 0 && i.box.w <= 30 && i.box.h <= 30 && !other.has(key(i)),
  );
}

describe("Redis cache-aside playback in the WASM engine", () => {
  it("every event is a packet moving along its own directed connector, in order", async () => {
    const r = textToAnimation(TEXT);
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    const doc = r.document;
    const a = toEngineDocument(doc, { groups: "flatten" });
    if (!a.ok) throw new Error(JSON.stringify(a.errors));
    const packets = doc.scenario!.events.filter((e): e is PacketEvent => e.type === "packet");
    expect(packets).toHaveLength(12); // 8 cache-miss + 4 cache-hit events
    const times = packets.flatMap((p) => [p.t + p.durationMs * 0.3, p.t + p.durationMs * 0.7]);
    const run = await renderDisplayLists(
      browser,
      loadArtifacts(repoRoot),
      serializeEngineDocument(a.document),
      times,
      { raw: true },
    );
    if (!run.ok) throw new Error(run.error);
    const frames = run.frames.map((f) => displayListItems(f.raw!.data, f.raw!.strings));
    const label = (id: string) => doc.diagram.nodes.find((n) => n.id === id)!.label;
    const paths = new Map(doc.diagram.edges.map((e) => [e.id, edgePoints(doc, e)]));
    const seen: string[] = [];
    packets.forEach((p, k) => {
      const step = `${label(p.from)} -> ${label(p.to)}`;
      const e = doc.diagram.edges.find((x) => x.id === p.edgeId)!;
      expect([e.from, e.to], step).toEqual([p.from, p.to]);
      const early = frames[2 * k]!;
      const late = frames[2 * k + 1]!;
      /** Where the packet is: the moved shape lying on a connector, and which connector. */
      const locate = (items: DisplayItem[], other: DisplayItem[]) =>
        moved(items, other)
          .map((i) => {
            const c = itemCentre(i);
            const near = [...paths]
              .map(([id, pts]) => ({ id, ...onPath(pts, c) }))
              .sort((x, y) => x.dist - y.dist)[0]!;
            return near;
          })
          .filter((x) => x.dist <= 3);
      const at30 = locate(early, late);
      const at70 = locate(late, early);
      expect(at30.length, `${step}: packet visible at 30 %`).toBeGreaterThan(0);
      expect(at70.length, `${step}: packet visible at 70 %`).toBeGreaterThan(0);
      // on the step's own connector (not the request's arrow, not a neighbour)
      expect(new Set([...at30, ...at70].map((x) => x.id)), step).toEqual(new Set([e.id]));
      // and moving from its sender towards its receiver
      const total = onPath(paths.get(e.id)!, paths.get(e.id)!.at(-1)!).along;
      const s30 = Math.min(...at30.map((x) => x.along)) / total;
      const s70 = Math.max(...at70.map((x) => x.along)) / total;
      expect(s70, step).toBeGreaterThan(s30);
      expect(s30, step).toBeGreaterThan(0.1);
      expect(s70, step).toBeLessThan(0.9);
      seen.push(step);
    });
    expect(seen).toEqual([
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
  }, 120_000);
});
