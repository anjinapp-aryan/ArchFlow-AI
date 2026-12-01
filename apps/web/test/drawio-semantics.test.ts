import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { PacketEvent } from "@archflow/canonical-model";
import { prepare } from "../src/pipeline.ts";

/**
 * Full path for draw.io semantic metadata (Phase 1, A2 + A3):
 * draw.io XML -> canonical model -> scenario synthesis -> engine document.
 */
const xml = readFileSync(
  new URL("../../../fixtures/drawio/semantic-metadata.drawio", import.meta.url),
  "utf8",
);

interface EngineDoc {
  nodes: { id: string; kind: string }[];
  edges: { id: string; style: { strokeStyle?: string } }[];
}

async function run() {
  const r = await prepare("drawio", xml);
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  const packets = (r.document.scenario?.events ?? []).filter(
    (e): e is PacketEvent => e.type === "packet",
  );
  return { r, packets, engine: JSON.parse(r.engineJson) as EngineDoc };
}

describe("draw.io semantic metadata through the whole pipeline", () => {
  it("imported kinds reach the engine document unchanged", async () => {
    const { r, engine } = await run();
    const canonical = Object.fromEntries(r.document.diagram.nodes.map((n) => [n.id, n.kind]));
    const rendered = Object.fromEntries(engine.nodes.map((n) => [n.id, n.kind]));
    expect(rendered).toEqual(canonical);
    expect(rendered).toMatchObject({
      browser: "client",
      edge: "balancer",
      usersvc: "service",
      redis: "cache",
      sqs: "queue",
      cosmos: "db",
      pg: "db",
    });
  });

  it("the explicit client kind makes the browser the entry of the generated scenario", async () => {
    const { packets } = await run();
    expect(packets[0]).toMatchObject({ from: "browser", to: "edge", variant: "request" });
  });

  it("async=true: one-way message, no response", async () => {
    const { packets } = await run();
    const sent = packets.filter((p) => p.from === "usersvc" && p.to === "sqs");
    expect(sent.length).toBeGreaterThan(0);
    expect(packets.filter((p) => p.from === "sqs" && p.to === "usersvc")).toEqual([]);
  });

  it("async=false on a dashed line: synchronous request and response", async () => {
    const { packets } = await run();
    const request = packets.find((p) => p.from === "usersvc" && p.to === "cosmos");
    expect(request).toBeDefined();
    const response = packets.find((p) => p.respondsTo === request!.id);
    expect(response).toMatchObject({ from: "cosmos", to: "usersvc" });
  });

  it("a dashed line without metadata stays asynchronous (unchanged behaviour)", async () => {
    const { packets } = await run();
    expect(packets.some((p) => p.from === "usersvc" && p.to === "pg")).toBe(true);
    expect(packets.filter((p) => p.from === "pg" && p.to === "usersvc")).toEqual([]);
  });

  it("connector styles follow the explicit interaction", async () => {
    const { engine } = await run();
    const style = (id: string) => engine.edges.find((e) => e.id === id)!.style.strokeStyle;
    // an explicit interaction uses the adapter's interaction style (connector-style.ts):
    // e4 is drawn solid but declared async; e5 is drawn dashed but declared sync
    expect(style("e4")).toBe("dotted");
    expect(style("e5")).toBe("solid");
    // without metadata the drawn line is kept (e6 dashed, e1 solid)
    expect(style("e6")).toBe("dashed");
    expect(style("e1")).toBe("solid");
  });

  it("unsupported and invalid metadata surface as warnings in the app", async () => {
    const { r } = await run();
    const codes = r.issues.map((i) => i.code);
    expect(codes).toEqual(
      expect.arrayContaining([
        "drawio.kind_inferred",
        "drawio.kind_ambiguous",
        "drawio.attribute_unsupported",
        "drawio.attribute_invalid",
        "drawio.attribute_ignored",
      ]),
    );
    expect(r.issues.filter((i) => i.level === "error")).toEqual([]);
  });
});
