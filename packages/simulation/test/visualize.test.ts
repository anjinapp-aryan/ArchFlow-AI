import { describe, expect, it } from "vitest";
import { validateCanonical } from "@archflow/canonical-model";
import { toEngineDocument } from "@archflow/renderer-adapter";
import {
  markers,
  resolveScenarioConfig,
  SCENARIOS,
  simulationStory,
  Simulation,
  visualize,
} from "../src/index.ts";
import { diagram } from "./helpers.ts";

function run(id: string) {
  const s = SCENARIOS.find((x) => x.id === id)!;
  const doc = diagram(s.architecture);
  const r = Simulation.create(doc, resolveScenarioConfig(s, doc.diagram.edges));
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  r.simulation.run();
  return { doc, sim: r.simulation };
}

describe("visualization adapter", () => {
  it.each(SCENARIOS.map((s) => s.id))(
    "%s becomes a valid, renderable animation and story",
    (id) => {
      const { doc, sim } = run(id);
      const v = visualize(doc, sim.events(), sim.config.durationMs);
      if (!v.ok) throw new Error(v.message);
      const { document, timeScale, shownRequests, totalRequests } = v.value;
      expect(shownRequests.length).toBeGreaterThan(0);
      expect(shownRequests.length).toBeLessThanOrEqual(totalRequests);
      expect(document.scenario!.events.some((e) => e.type === "packet")).toBe(true);
      const engine = toEngineDocument(document, { groups: "flatten" });
      expect(engine.ok).toBe(true);
      const story = simulationStory(document, sim.events(), timeScale, sim.config.name);
      const told = validateCanonical({ ...document, story }, { directionPolicy: "off" });
      expect(told.errors).toEqual([]);
    },
  );

  it("draws only recorded attempts, with retries linked to the attempt that failed", () => {
    const { doc, sim } = run("retry-backoff");
    const v = visualize(doc, sim.events(), sim.config.durationMs);
    if (!v.ok) throw new Error(v.message);
    const packets = v.value.document.scenario!.events.filter((e) => e.type === "packet");
    const retries = packets.filter((p) => p.variant === "retry");
    expect(retries.length).toBeGreaterThan(0);
    for (const p of retries) expect(packets.find((q) => q.id === p.retryOf)).toBeDefined();
  });

  it("shows a component as down exactly while it was unavailable", () => {
    const { doc, sim } = run("database-outage");
    const v = visualize(doc, sim.events(), sim.config.durationMs);
    if (!v.ok) throw new Error(v.message);
    const down = v.value.document.scenario!.events.filter(
      (e) => e.type === "node_state" && e.state === "down",
    );
    expect(down.map((e) => [e.t / v.value.timeScale, e.type === "node_state" && e.nodeId])).toEqual(
      [[5000, "orders-db"]],
    );
  });

  it("is deterministic", () => {
    const a = run("circuit-breaker");
    const b = run("circuit-breaker");
    expect(visualize(a.doc, a.sim.events(), 30_000)).toEqual(
      visualize(b.doc, b.sim.events(), 30_000),
    );
  });

  it("lists failure, recovery and breaker markers", () => {
    const { sim } = run("circuit-breaker");
    const kinds = new Set(markers(sim.events(), (x) => x).map((m) => m.kind));
    expect([...kinds].sort()).toEqual(["circuit", "failure", "recovery"]);
  });
});
