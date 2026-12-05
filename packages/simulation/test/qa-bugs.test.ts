/**
 * QA regression tests: kernel bugs found in review, each stating the correct behaviour.
 */
import { describe, expect, it } from "vitest";
import { Simulation } from "../src/index.ts";
import type { RunState } from "../src/state.ts";
import { create, diagram, ran } from "./helpers.ts";

const runState = (sim: Simulation): RunState =>
  (JSON.parse(sim.snapshot()) as { run: RunState }).run;

describe("fixed bugs", () => {
  // Bug 1 (high): kernel.ts cacheAccess / callDone. A miss without a reachable data store answers
  // hit=false with the fill lock taken. Only a "lookup" step releases it; a "call" step (balancer
  // in front of a cache, or a read-through cache whose store is already on the path) never does.
  it("releases the fill lock after a miss reached by a plain call", () => {
    const sim = ran(
      create("User -> Load Balancer\nLoad Balancer -> Redis Cache", {
        traffic: { ratePerSec: 20, keys: 1, stopAtMs: 2000 },
      }),
    );
    expect(runState(sim).caches["redis-cache"]!.filling).toEqual({});
  });

  it("coalesced lookups behind a balancer are not stuck forever", () => {
    const sim = ran(
      create("User -> Load Balancer\nLoad Balancer -> Redis Cache", {
        traffic: { ratePerSec: 20, keys: 1, stopAtMs: 2000 },
        components: { "redis-cache": { cache: { mitigation: "coalesce" } } },
      }),
    );
    expect(sim.inFlightRequests).toBe(0);
  });

  // Bug 2 (high): kernel.ts settle() dispatches only its own queue, and finishWork never dispatches
  // after a direct call. A consumer that was busy with other work is never offered the message.
  it("a worker that consumes two queues drains both", () => {
    const sim = ran(
      create(
        "User -> API\nAPI -> Orders Queue\nAPI -> Email Queue\nOrders Queue -> Worker\nEmail Queue -> Worker",
        {
          durationMs: 60_000,
          traffic: { ratePerSec: 5, stopAtMs: 2000 },
          components: { worker: { serviceMs: 150 } },
        },
      ),
    );
    const queued = Object.values(runState(sim).queues).map((q) => q.lanes[""]!.length);
    expect(queued).toEqual([0, 0]);
  });

  it("a consumer that is also called directly drains its queue", () => {
    const sim = ran(
      create("User -> API\nAPI -> Job Queue\nJob Queue -> Worker\nUser -> Worker", {
        durationMs: 60_000,
        traffic: { ratePerSec: 8, stopAtMs: 2000 },
        components: { worker: { serviceMs: 100 } },
      }),
    );
    expect(runState(sim).queues["job-queue"]!.lanes[""]).toHaveLength(0);
  });

  // Bug 3 (high): kernel.ts sendAttempt. breakerAdmit consumes a half-open trial before the
  // bulkhead is checked; a bulkhead refusal records nothing, so the trial is never given back and
  // the breaker stays half open (refusing everything) for the rest of the run.
  it("a bulkhead refusal does not use up a half-open trial", () => {
    const sim = ran(
      create("User -> API", {
        durationMs: 20_000,
        traffic: { ratePerSec: 20 },
        resilience: {
          circuitBreaker: { minimumCalls: 1, openMs: 500, halfOpenTrials: 2 },
          bulkhead: { maxConcurrent: 1 },
        },
        defaults: { serviceMs: 200 },
        failures: [{ id: "x", target: "api", type: "error", startMs: 0, durationMs: 1000 }],
      }),
    );
    expect(runState(sim).breakers.e1!.phase).toBe("closed");
  });

  // Bug 4 (medium): state lookups by id use plain objects (s.queues[comp], s.replicas[comp],
  // s.breakers[link], s.bulkheads[link], s.linkFailures[link]), so ids such as "constructor" or
  // "__proto__" read Object.prototype members.
  it.each(["Constructor", "__proto__"])("runs with a component named %s", (name) => {
    expect(ran(create(`User -> ${name}`)).metrics().requests.ok).toBeGreaterThan(0);
  });

  const withEdge = (id: string, extra: object): Simulation => {
    const doc = diagram("User -> API");
    doc.diagram.edges[0]!.id = id;
    const r = Simulation.create(doc, {
      schema: "archflow.simulation/1",
      id: "t",
      name: "t",
      seed: 1,
      durationMs: 5000,
      ...extra,
    });
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    return r.simulation;
  };

  it("runs with a connector whose id is 'constructor'", () => {
    expect(ran(withEdge("constructor", {})).metrics().requests.ok).toBeGreaterThan(0);
  });

  it("breaks no circuit on a healthy connector named 'constructor'", () => {
    const sim = ran(withEdge("constructor", { resilience: { circuitBreaker: {} } }));
    expect(sim.metrics().requests.failed).toBe(0);
  });

  // Bug 5 (low-medium): kernel.ts enqueue/dispatch. Entries of producers that timed out stay in
  // q.blocked until space opens, so with a stopped consumer the list (and the snapshot) grows with
  // every attempt although almost no call is in flight.
  it("forgets blocked producers that gave up", () => {
    const sim = ran(
      create("User -> Job Queue\nJob Queue -> Worker", {
        traffic: { ratePerSec: 100 },
        resilience: { timeoutMs: 100 },
        components: { "job-queue": { queue: { capacity: 1, overflow: "block" } } },
        failures: [{ id: "down", target: "worker", type: "unavailable", startMs: 0 }],
      }),
    );
    const run = runState(sim);
    expect(run.queues["job-queue"]!.blocked.length).toBeLessThanOrEqual(
      Object.keys(run.calls).length,
    );
  });

  // Bug 6 (low): advanceTo(NaN) / advanceBy(NaN) compare `next.at > NaN` (false) and run the whole
  // simulation instead of doing nothing.
  it("advanceTo(NaN) does not run the simulation", () => {
    const sim = create("User -> API");
    sim.start();
    sim.advanceTo(Number.NaN);
    expect(sim.processed).toBe(0);
  });

  // Bug 7 (low): restore() accepts a snapshot with most of `run` missing and any status; the next
  // call then throws a TypeError.
  it("restore rejects an incomplete run state", () => {
    const sim = create("User -> API");
    const r = sim.restore(
      JSON.stringify({
        version: 2,
        fingerprint: sim.fingerprint,
        status: "running",
        run: { now: 0, history: [], scheduler: {} },
      }),
    );
    // the message matters: a wrong version would also give ok: false
    expect(r).toMatchObject({ ok: false, errors: [{ message: "incomplete snapshot" }] });
  });
});
