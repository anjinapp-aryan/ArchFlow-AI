import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { enginePath, type PacketEvent, type Point } from "@archflow/canonical-model";
import {
  displayListItems,
  itemCentre,
  launch,
  loadArtifacts,
  renderDisplayLists,
  type DisplayItem,
} from "@archflow/qa";
import type { EngineDocument } from "@archflow/renderer-adapter";
import { prepare } from "../src/pipeline.ts";

/**
 * Anchored connectors in the real WASM engine (canonical minor 3, A1): for every packet of the
 * draw.io connection-points fixture, the engine's display list shows the packet next to the
 * port it leaves at 5 % of its flight and next to the port it reaches at 95 %, on straight,
 * curved and orthogonal connectors; on straight and orthogonal ones it is on the anchored path
 * at mid-flight.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const XML = readFileSync(resolve(repoRoot, "fixtures/drawio/connection-points.drawio"), "utf8");

let browser: Browser;
beforeAll(async () => {
  browser = (await launch()).browser;
}, 60_000);
afterAll(async () => {
  await browser?.close();
});

/** Small shapes in `a` that are not at the same place in `b`: what moved. */
function moved(a: DisplayItem[], b: DisplayItem[]): Point[] {
  const key = (i: DisplayItem) => {
    const c = itemCentre(i);
    return `${i.tag}:${Math.round(c.x)},${Math.round(c.y)},${Math.round(i.box.w)}`;
  };
  const other = new Set(b.map(key));
  return a
    .filter(
      (i) => i.tag !== 5 && i.box.w > 0 && i.box.w <= 30 && i.box.h <= 30 && !other.has(key(i)),
    )
    .map(itemCentre);
}
const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
function distToPath(pts: Point[], c: Point): number {
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const l2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
    const f =
      l2 === 0
        ? 0
        : Math.max(0, Math.min(1, ((c.x - a.x) * (b.x - a.x) + (c.y - a.y) * (b.y - a.y)) / l2));
    best = Math.min(best, dist(c, { x: a.x + f * (b.x - a.x), y: a.y + f * (b.y - a.y) }));
  }
  return best;
}

describe("anchored connectors in the WASM engine", () => {
  it("packets leave and reach the anchored ports on straight, curved and orthogonal connectors", async () => {
    const r = await prepare("drawio", XML);
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    const engine = JSON.parse(r.engineJson) as EngineDocument;
    const node = (id: string) => engine.nodes.find((n) => n.id === id)!;
    const port = (nodeId: string, id: string | undefined): Point => {
      const n = node(nodeId);
      const p = n.ports!.find((q) => q.id === id)!;
      return { x: n.x + p.dx, y: n.y + p.dy };
    };
    const packets = r.document.scenario!.events.filter(
      (e): e is PacketEvent => e.type === "packet",
    );
    const times = packets.flatMap((p) => [0.05, 0.5, 0.95].map((f) => p.t + p.durationMs * f));
    const run = await renderDisplayLists(browser, loadArtifacts(repoRoot), r.engineJson, times, {
      raw: true,
    });
    if (!run.ok) throw new Error(run.error);
    const frames = run.frames.map((f) => displayListItems(f.raw!.data, f.raw!.strings));
    const routings = new Set<string>();
    packets.forEach((p, k) => {
      const e = engine.edges.find((x) => x.id === p.edgeId)!;
      routings.add(e.style.routing!);
      const forward = p.from === e.from;
      const fromPort = port(e.from, e.fromPort);
      const toPort = port(e.to, e.toPort);
      const [start, end] = forward ? [fromPort, toPort] : [toPort, fromPort];
      const [early, mid, late] = [frames[3 * k]!, frames[3 * k + 1]!, frames[3 * k + 2]!];
      const step = `${p.id} ${p.from}->${p.to} on ${e.id} (${e.style.routing})`;
      // nearest moving shape to each port (other packets may be in flight elsewhere)
      const near = (pts: Point[], to: Point) => Math.min(...pts.map((c) => dist(c, to)));
      // measured: about 1 px from a bare port, up to 13 px from an arrowhead end (12 px arrow)
      const tolerance = 15;
      expect(near(moved(early, mid), start), `${step}: at 5 % next to its start port`).toBeLessThan(
        tolerance,
      );
      expect(near(moved(late, mid), end), `${step}: at 95 % next to its end port`).toBeLessThan(
        tolerance,
      );
      if (e.style.routing !== "curved") {
        const path = enginePath(node(e.from), node(e.to), e.waypoints ?? [], false, false, {
          from: fromPort,
          to: toPort,
        });
        const onPath = Math.min(...moved(mid, early).map((c) => distToPath(path, c)));
        expect(onPath, `${step}: on the anchored path at 50 %`).toBeLessThanOrEqual(3);
      }
    });
    expect([...routings].sort()).toEqual(["curved", "orthogonal", "straight"]);
  }, 120_000);
});
