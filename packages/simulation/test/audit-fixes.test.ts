/** Regressions for findings 2, 3 and 4 of the Phase 3.1 independent review. */
import { describe, expect, it } from "vitest";
import { limitNote } from "../../../apps/web/src/simulate-model.ts";
import type { Simulation, SimulationConfigInput } from "../src/index.ts";
import { create, ran } from "./helpers.ts";

const replicated = (failure?: Partial<NonNullable<SimulationConfigInput["failures"]>[0]>) =>
  ran(
    create("User -> API\nAPI -> DB\nDB -> Read Replica", {
      durationMs: 60_000,
      traffic: { ratePerSec: 20, writeRatio: 1 },
      failures: failure
        ? [{ id: "down", target: "read-replica", type: "unavailable", startMs: 0, ...failure }]
        : [],
    }),
  );
const applies = (sim: Simulation): number =>
  sim.events().filter((e) => e.type === "replica.apply").length;

describe("replica that is down", () => {
  it("is not retried when the outage never ends", () => {
    const healthy = replicated();
    const down = replicated({});
    expect(applies(down)).toBe(0);
    // each write costs its one refused apply, plus one event that starts the outage
    expect(down.processed).toBeLessThanOrEqual(healthy.processed + 1);
  });

  it("still catches up after an outage that ends", () => {
    expect(applies(replicated({ durationMs: 5000 }))).toBe(applies(replicated()));
  });
});

describe("restore", () => {
  const busy = (): Simulation => {
    const sim = create("User -> API\nAPI -> Redis Cache\nAPI -> DB\nDB -> Read Replica", {
      resilience: { circuitBreaker: {} },
    });
    sim.start();
    sim.advanceTo(500);
    return sim;
  };

  it.each([
    ["components", {}],
    ["components", { api: {} }],
    ["replicas", {}],
    ["caches", {}],
    ["metrics", {}],
    ["works", { w: {} }],
    ["calls", { c: null }],
    ["breakers", { e1: {} }],
  ])("refuses a run with malformed %s and keeps the current one", (part, value) => {
    const sim = busy();
    const before = sim.snapshot();
    const data = JSON.parse(before) as { run: Record<string, unknown> };
    data.run[part] = value;
    expect(sim.restore(JSON.stringify(data))).toMatchObject({
      ok: false,
      errors: [{ message: "incomplete snapshot" }],
    });
    expect(sim.snapshot()).toBe(before);
  });

  it("accepts its own snapshot", () => {
    const sim = busy();
    expect(sim.restore(sim.snapshot())).toEqual({ ok: true });
  });
});

describe("limit wording", () => {
  it("says shed, not stopped, when the run carried on", () => {
    const sim = ran(
      create("User -> API", {
        durationMs: 3000,
        traffic: { ratePerSec: 50 },
        limits: { maxInFlight: 1 },
      }),
    );
    expect(sim.now).toBe(3000);
    expect(limitNote(sim.limitReached)).toContain("shed");
    expect(limitNote(sim.limitReached)).not.toContain("Stopped");
    expect(limitNote("sim.limit_events")).toBe("Stopped early: sim.limit_events.");
    expect(limitNote(undefined)).toBe("");
  });
});
