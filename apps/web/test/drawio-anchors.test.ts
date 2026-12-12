import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { anchorPort, enginePath, type PacketEvent } from "@archflow/canonical-model";
import type { EngineDocument } from "@archflow/renderer-adapter";
import { prepare } from "../src/pipeline.ts";

/**
 * Full path for draw.io connection points (Phase 1, A1, canonical minor 3):
 * draw.io XML -> canonical anchors -> scenario synthesis -> engine ports.
 * Packet geometry in the real WASM engine: drawio-anchors.browser.test.ts.
 */
const xml = readFileSync(
  new URL("../../../fixtures/drawio/connection-points.drawio", import.meta.url),
  "utf8",
);

async function run() {
  const r = await prepare("drawio", xml);
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  const engine = JSON.parse(r.engineJson) as EngineDocument;
  const packets = (r.document.scenario?.events ?? []).filter(
    (e): e is PacketEvent => e.type === "packet",
  );
  return { r, engine, packets };
}
const port = (engine: EngineDocument, nodeId: string, id: string | undefined) => {
  const n = engine.nodes.find((x) => x.id === nodeId)!;
  const p = n.ports?.find((q) => q.id === id);
  return p && { x: n.x + p.dx, y: n.y + p.dy };
};

describe("draw.io connection points through the whole pipeline", () => {
  it("every anchored connector reaches the engine with the anchored source and target ports", async () => {
    const { r, engine } = await run();
    expect(r.document.schemaMinor).toBe(6);
    for (const e of r.document.diagram.edges) {
      const ee = engine.edges.find((x) => x.id === e.id)!;
      const from = r.document.diagram.nodes.find((n) => n.id === e.from)!;
      const to = r.document.diagram.nodes.find((n) => n.id === e.to)!;
      expect([e.id, port(engine, e.from, ee.fromPort)]).toEqual([
        e.id,
        anchorPort(from, e.fromAnchor!),
      ]);
      expect([e.id, port(engine, e.to, ee.toPort)]).toEqual([e.id, anchorPort(to, e.toAnchor!)]);
      expect(ee.style.routing).toBe(e.routing);
    }
  });

  it("straight, curved and orthogonal connectors are all anchored", async () => {
    const { engine } = await run();
    const routing = Object.fromEntries(engine.edges.map((e) => [e.id, e.style.routing]));
    expect(routing).toMatchObject({ straight: "straight", curved: "curved", ortho: "orthogonal" });
    expect(port(engine, "api", engine.edges.find((e) => e.id === "straight")!.fromPort)).toEqual({
      x: 340, // api x 300 + 0.25 * 160
      y: 196, // top side 200 - PORT_GAP
    });
    expect(port(engine, "db", engine.edges.find((e) => e.id === "curved")!.toPort)).toEqual({
      x: 380,
      y: 416,
    });
  });

  it("packets travel along the anchored connectors, both ways", async () => {
    const { r, engine, packets } = await run();
    for (const p of packets) {
      const e = r.document.diagram.edges.find((x) => x.id === p.edgeId)!;
      expect([p.from, p.to].sort()).toEqual([e.from, e.to].sort());
      const ee = engine.edges.find((x) => x.id === e.id)!;
      if (e.routing !== "orthogonal") continue;
      const a = r.document.diagram.nodes.find((n) => n.id === e.from)!;
      const b = r.document.diagram.nodes.find((n) => n.id === e.to)!;
      const path = enginePath(a, b, ee.waypoints ?? [], false, false, {
        from: port(engine, e.from, ee.fromPort)!,
        to: port(engine, e.to, ee.toPort)!,
      });
      // the drawn path starts at the source port, leaves it perpendicular, and ends at the target
      expect(path[0]).toEqual(anchorPort(a, e.fromAnchor!));
      expect(path[path.length - 1]).toEqual(anchorPort(b, e.toAnchor!));
      for (let i = 1; i < path.length; i++)
        expect(
          path[i]!.x === path[i - 1]!.x || path[i]!.y === path[i - 1]!.y,
          `${e.id}: segment ${i} is axis-aligned`,
        ).toBe(true);
    }
    expect(packets.map((p) => p.edgeId)).toEqual(
      expect.arrayContaining(["ortho", "straight", "curved", "offset", "wrapped"]),
    );
  });

  it("A2/A3 metadata and kinds are unaffected by anchors", async () => {
    const { r } = await run();
    const kinds = Object.fromEntries(r.document.diagram.nodes.map((n) => [n.id, n.kind]));
    expect(kinds).toEqual({
      client: "client", // explicit kind
      api: "service",
      cache: "cache", // label "Redis"
      db: "db", // cylinder shape
      svc: "service",
      kafka: "queue", // label "Kafka"
    });
    expect(r.document.diagram.edges.find((e) => e.id === "wrapped")!.interaction).toBe(
      "sync_request",
    );
    expect(r.issues.filter((i) => /anchor|jetty/.test(i.code))).toEqual([]);
  });

  it("unchanged limitation: a connector into a queue-like component stays asynchronous even when declared async=false", async () => {
    // documented in PHASE1_BATCH1_A1_IMPLEMENTATION.md; synthesizer semantics deliberately not changed
    const { packets } = await run();
    const toKafka = packets.filter((p) => p.from === "svc" && p.to === "kafka");
    expect(toKafka).toHaveLength(1);
    expect(toKafka[0]!.variant).toBe("event");
    expect(packets.filter((p) => p.from === "kafka")).toEqual([]);
  });
});
