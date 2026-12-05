import { describe, expect, it } from "vitest";
import { parseDescription } from "@archflow/scenario-synthesizer";
import type { SimulationConfigInput } from "@archflow/simulation";
import {
  along,
  geometry,
  hitComponent,
  LIVE_ACTIONS,
  liveBadges,
  liveDots,
  LiveRun,
  type LiveAction,
} from "../src/simulate-live.ts";
import { componentRows, inspect, runSimulation } from "../src/simulate-model.ts";

const TEXT = "Client -> API Gateway\nAPI Gateway -> Order Service\nOrder Service -> Orders DB";
const doc = parseDescription(TEXT).document!;
const config: SimulationConfigInput = {
  schema: "archflow.simulation/1",
  id: "t",
  name: "t",
  seed: 7,
  durationMs: 5000,
  traffic: { ratePerSec: 20, arrival: "poisson" },
  failures: [
    { id: "f", target: "orders-db", type: "intermittent", startMs: 1000, probability: 0.3 },
  ],
};

function live(change: Partial<SimulationConfigInput> = {}): LiveRun {
  const made = LiveRun.create(doc, { ...config, ...change });
  if (!made.ok) throw new Error(JSON.stringify(made.errors));
  return made.run;
}

describe("live execution", () => {
  it("processes events only as far as it is advanced", () => {
    const run = live();
    expect(run.state).toBe("ready");
    expect(run.sim.events()).toHaveLength(0);
    run.start();
    run.advance(500);
    expect(run.sim.now).toBe(500);
    const early = run.sim.events().length;
    expect(early).toBeGreaterThan(0);
    run.advance(500);
    expect(run.sim.events().length).toBeGreaterThan(early);
    expect(run.state).toBe("running");
  });

  it("does not move while paused and continues from the same state", () => {
    const run = live();
    run.start();
    run.advance(700);
    run.pause();
    const held = run.sim.snapshot();
    expect(run.advance(5000)).toBe(0);
    expect(run.sim.snapshot()).toBe(held);
    run.resume();
    run.advance(100);
    expect(run.sim.now).toBe(800);
  });

  it("gives the same result however it is driven", async () => {
    const whole = await runSimulation(doc, config);
    if (!whole?.ok) throw new Error("failed");
    const drive: ((run: LiveRun) => void)[] = [
      (r) => {
        r.start();
        while (r.state === "running") r.advance(16);
      },
      (r) => {
        r.start();
        while (r.state === "running") r.advance(1e9, 3);
      },
      (r) => {
        while (r.state !== "completed") r.step(1);
      },
      (r) => {
        while (r.state !== "completed") r.step(25);
      },
      (r) => {
        r.start();
        while (r.state === "running") {
          r.advance(333);
          if (!r.pause()) break; // completed
          r.step(2);
          r.resume();
        }
      },
    ];
    for (const go of drive) {
      const run = live();
      go(run);
      expect(run.state).toBe("completed");
      expect(run.sim.events()).toEqual(whole.result.events);
      expect(run.result().metrics).toEqual(whole.result.metrics);
    }
  });

  it("accepts only the actions of the current state", () => {
    const all: LiveAction[] = ["start", "pause", "resume", "step", "stop", "reset"];
    const check = (run: LiveRun): void => {
      for (const a of all) expect(run.can(a)).toBe(LIVE_ACTIONS[run.state].includes(a));
    };
    const run = live();
    expect([run.pause(), run.resume(), run.stop(), run.reset()]).toEqual([
      false,
      false,
      false,
      false,
    ]);
    run.start();
    check(run);
    expect([run.start(), run.resume(), run.reset(), run.step(1)]).toEqual([false, false, false, 0]);
    run.pause();
    check(run);
    run.stop();
    expect(run.state).toBe("stopped");
    check(run);
  });

  it("stops for good, resets to the start, and starts again after a stop", () => {
    const run = live();
    run.start();
    run.advance(1000);
    run.stop();
    const events = run.sim.events().length;
    expect(run.advance(1000)).toBe(0);
    expect(run.step(5)).toBe(0);
    expect(run.sim.events()).toHaveLength(events);
    run.reset();
    expect([run.state, run.sim.now, run.sim.events().length]).toEqual(["ready", 0, 0]);
    run.start();
    run.stop();
    expect(run.start()).toBe(true);
    expect(run.sim.now).toBe(0);
  });

  it("reports an invalid configuration instead of creating a run", () => {
    const made = LiveRun.create(doc, { ...config, durationMs: 1 });
    expect(!made.ok && made.errors[0]!.code).toMatch(/^sim\.schema/);
  });

  it("fails visibly when processing throws", () => {
    const run = live();
    run.start();
    run.sim.advanceTo = () => {
      throw new Error("boom");
    };
    run.advance(10);
    expect([run.state, run.error]).toEqual(["failed", "boom"]);
    expect(run.reset()).toBe(true);
  });
});

describe("what a live run draws", () => {
  const shown = doc;
  const g = geometry(shown);

  it("finds the component under a point", () => {
    const n = shown.diagram.nodes[2]!;
    expect(hitComponent(g, { x: n.x + n.w / 2, y: n.y + n.h / 2 })).toBe(n.id);
    expect(hitComponent(g, { x: -1e6, y: -1e6 })).toBeUndefined();
  });

  it("walks a polyline", () => {
    const pts = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
    ];
    expect(along(pts, 0.25)).toEqual({ x: 5, y: 0 });
    expect(along(pts, 0.75)).toEqual({ x: 10, y: 5 });
    expect(along(pts, 2)).toEqual({ x: 10, y: 10 });
  });

  it("takes dots and badges from the run's own state", () => {
    const run = live({ components: { "orders-db": { serviceMs: 400, concurrency: 1 } } });
    run.start();
    run.advance(1500);
    const view = run.sim.view();
    expect(liveDots(g, view, 20)).toHaveLength(view.calls.length);
    expect(view.calls.length).toBeGreaterThan(0);
    const db = liveBadges(g, view).find((b) => b.id === "orders-db")!;
    expect(db.text).toContain("waiting");
    run.reset();
  });
});

describe("component figures", () => {
  it("gives a series and facts for a called component, an empty series otherwise", async () => {
    const out = await runSimulation(doc, config);
    if (!out?.ok) throw new Error("failed");
    const db = inspect(doc, out.result, "orders-db", 5000)!;
    const facts = Object.fromEntries(db.facts);
    expect(Object.keys(facts)).toContain("Timeouts (connect / processing)");
    expect(db.series.ok.reduce((a, b) => a + b, 0)).toBe(
      out.result.metrics.components["orders-db"]!.callsOk,
    );
    expect(inspect(doc, out.result, "client", 5000)!.series.ok).toEqual([]);
    const rows = componentRows(out.result, (id) => id);
    expect(rows.map((r) => r.id).sort()).toEqual(["api-gateway", "order-service", "orders-db"]);
  });
});
