/** Circuit breaker lifecycle and snapshot version handling, on the real kernel. */
import { describe, expect, it } from "vitest";
import type { Simulation, SimulationConfigInput } from "../src/index.ts";
import type { RunState } from "../src/state.ts";
import { create } from "./helpers.ts";

const runState = (sim: Simulation): RunState =>
  (JSON.parse(sim.snapshot()) as { run: RunState }).run;

/** Failures overlap the end of traffic, so runs often finish with a breaker half open. */
function breakerRun(seed: number): Simulation {
  const pick = <T>(list: readonly T[], salt: number): T => list[(seed + salt) % list.length]!;
  const config: Partial<SimulationConfigInput> = {
    seed,
    durationMs: 600_000,
    traffic: { ratePerSec: pick([3, 10, 40], 0), stopAtMs: pick([1500, 3000, 4000], 1) },
    resilience: {
      circuitBreaker: {
        minimumCalls: pick([1, 3], 2),
        openMs: pick([100, 400, 900], 3),
        halfOpenTrials: pick([1, 2, 4], 4),
      },
      ...pick([{}, { timeoutMs: 80 }, { processingTimeoutMs: 40 }, { connectTimeoutMs: 8 }], 5),
      ...pick([{}, { retry: { maxAttempts: 3, baseMs: 20 } }], 6),
      ...pick([{}, { bulkhead: { maxConcurrent: 1 } }], 7),
    },
    components: {
      api: { dispatch: pick(["sequential", "parallel"] as const, 8) },
      db: { serviceMs: pick([10, 60, 200], 9), concurrency: pick([1, 4], 10) },
    },
    failures: [
      {
        id: "f",
        target: pick(["db", "search"], 11),
        type: pick(["error", "unavailable", "latency", "intermittent"] as const, 12),
        startMs: 0,
        durationMs: pick([500, 2500, 5000], 13),
      },
    ],
  };
  return create("User -> API\nAPI -> DB\nAPI -> Search", config);
}

/** Everything that must be empty or idle once a run has drained. */
function leftovers(sim: Simulation): string[] {
  const r = runState(sim);
  const out: string[] = [];
  if (sim.inFlightRequests) out.push("requests");
  if (r.inFlightCalls || Object.keys(r.calls).length) out.push("calls");
  if (Object.keys(r.works).length) out.push("works");
  if (r.scheduler.heap.length) out.push("scheduled events");
  if (Object.values(r.bulkheads).some((n) => n !== 0)) out.push("bulkhead");
  if (Object.values(r.components).some((c) => c.busy || c.waiting.length)) out.push("component");
  // a trial that started and neither succeeded nor reopened the breaker was never resolved
  for (const [link, b] of Object.entries(r.breakers))
    if (b.phase === "half_open" && b.trialsStarted !== b.trialsSucceeded)
      out.push(`unresolved trial on ${link}`);
  return out;
}

const halfOpen = (sim: Simulation): number =>
  Object.values(runState(sim).breakers).filter((b) => b.phase === "half_open").length;

describe("circuit breaker lifecycle", () => {
  it("leaves no pending work or unresolved trial, also when a breaker ends half open", () => {
    const bad: string[] = [];
    let endedHalfOpen = 0;
    for (let seed = 0; seed < 600; seed++) {
      const sim = breakerRun(seed);
      sim.run();
      endedHalfOpen += halfOpen(sim);
      const left = leftovers(sim);
      if (left.length || sim.status !== "finished" || sim.limitReached)
        bad.push(`seed ${seed}: ${sim.status} ${sim.limitReached} ${left.join(", ")}`);
    }
    expect(bad.slice(0, 8)).toEqual([]);
    // otherwise the half-open check above proves nothing
    expect(endedHalfOpen).toBeGreaterThan(20);
  }, 60_000);

  it("reset clears breakers and a repeated run is identical", () => {
    let checked = 0;
    for (let seed = 0; seed < 600 && checked < 10; seed++) {
      const sim = breakerRun(seed);
      sim.run();
      if (!halfOpen(sim)) continue;
      checked++;
      const first = sim.snapshot();
      for (let again = 0; again < 3; again++) {
        sim.reset();
        const clean = runState(sim);
        expect(clean.breakers).toEqual({});
        expect(clean.bulkheads).toEqual({});
        expect(clean.calls).toEqual({});
        expect(sim.status).toBe("ready");
        sim.run();
        expect(sim.snapshot()).toBe(first);
      }
    }
    expect(checked).toBe(10);
  });

  it("reset in the middle of a trial drops it", () => {
    const sim = breakerRun(0);
    const fresh = sim.snapshot();
    sim.start();
    const trialPending = (): boolean =>
      Object.values(runState(sim).breakers).some(
        (b) => b.phase === "half_open" && b.trialsStarted > b.trialsSucceeded,
      );
    while (!trialPending() && sim.status === "running") sim.advanceTo(600_000, 1);
    expect(trialPending()).toBe(true);
    sim.reset();
    expect(sim.snapshot()).toBe(fresh);
  });
});

describe("snapshot versions", () => {
  it("rejects a version 1 snapshot explicitly and keeps the current run", () => {
    const sim = create("User -> API");
    sim.start();
    sim.advanceTo(500);
    const before = sim.snapshot();
    const current = JSON.parse(before) as { version: number };
    expect(current.version).toBe(2);
    expect(sim.restore(JSON.stringify({ ...current, version: 1 }))).toEqual({
      ok: false,
      errors: [{ code: "sim.snapshot_invalid", message: "unknown snapshot version" }],
    });
    expect(sim.snapshot()).toBe(before);
  });
});
