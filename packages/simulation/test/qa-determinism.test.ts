/** QA: determinism, snapshots, the scheduler, configuration rejection and resource limits. */
import { describe, expect, it } from "vitest";
import {
  cancel,
  createScheduler,
  peek,
  pop,
  schedule,
  SCENARIOS,
  Simulation,
  type SimulationConfigInput,
} from "../src/index.ts";
import { create, diagram, library, ran } from "./helpers.ts";

const result = (sim: Simulation): string =>
  JSON.stringify([sim.status, sim.now, sim.processed, sim.events(), sim.metrics()]);

/** Every source of randomness at once. */
const noisy = (seed = 3): Simulation =>
  create(
    "User -> API\nAPI -> Job Queue\nJob Queue -> Worker\nAPI -> Redis Cache\nAPI -> Orders DB\nOrders DB -> Read Replica",
    {
      seed,
      durationMs: 8000,
      traffic: { ratePerSec: 40, arrival: "poisson", writeRatio: 0.3, keys: 5, hotKeyShare: 0.3 },
      network: { latencyMs: 10, jitterMs: 15 },
      defaults: { jitterMs: 20 },
      resilience: {
        timeoutMs: 150,
        retry: { maxAttempts: 3, jitter: "full", baseMs: 40 },
        circuitBreaker: { openMs: 500 },
        bulkhead: { maxConcurrent: 20 },
      },
      components: { "redis-cache": { cache: { ttlMs: 700, ttlJitterMs: 300 } } },
      failures: [
        { id: "a", target: "orders-db", type: "intermittent", startMs: 1000, probability: 0.4 },
        { id: "b", target: "e2", type: "network", startMs: 2000, probability: 0.2 },
        {
          id: "c",
          target: "worker",
          type: "unavailable",
          startMs: 3000,
          durationMs: 1500,
          recovery: { mode: "gradual", rampMs: 1000 },
        },
      ],
    },
  );

describe("determinism", () => {
  it("same seed gives an identical history; a different seed does not", () => {
    expect(result(ran(noisy()))).toBe(result(ran(noisy())));
    expect(JSON.stringify(ran(noisy(4)).events())).not.toBe(JSON.stringify(ran(noisy()).events()));
  });

  it.each(SCENARIOS.map((s) => s.id))("%s is repeatable", (id) => {
    expect(result(ran(library(id)))).toBe(result(ran(library(id))));
  });

  it("reset reproduces the run, also from the middle", () => {
    const sim = ran(noisy());
    const first = result(sim);
    sim.reset();
    expect(sim.status).toBe("ready");
    expect(sim.events()).toHaveLength(0);
    sim.start();
    sim.advanceTo(2500);
    sim.reset();
    expect(result(ran(sim))).toBe(first);
  });

  it("single stepping equals run()", () => {
    const sim = noisy();
    while (sim.step() > 0);
    expect(result(sim)).toBe(result(ran(noisy())));
  });

  it("arbitrary batching with pauses equals run()", () => {
    const sim = noisy();
    sim.start();
    for (let i = 0; sim.status !== "finished"; i++) {
      sim.pause();
      expect(sim.advanceTo(sim.now + 1000)).toBe(0);
      if (i % 3 === 0) sim.step(i % 5);
      sim.resume();
      if (i % 2 === 0) sim.advanceTo(sim.now + (i % 7) * 13.7, (i % 11) + 1);
      else sim.advanceBy((i % 4) * 31);
    }
    expect(result(sim)).toBe(result(ran(noisy())));
  });

  it("never lets time or sequence numbers go backwards", () => {
    const sim = ran(noisy());
    let t = 0;
    sim.events().forEach((e, i) => {
      expect(e.seq).toBe(i);
      expect(e.t).toBeGreaterThanOrEqual(t);
      t = e.t;
    });
    expect(t).toBeLessThanOrEqual(8000);
  });

  it("does nothing after stop()", () => {
    const sim = noisy();
    sim.start();
    sim.advanceTo(1000);
    sim.stop();
    const before = result(sim);
    expect(sim.step(5)).toBe(0);
    sim.run();
    expect(result(sim)).toBe(before);
  });
});

describe("snapshots", () => {
  it.each([0, 1, 37, 400, 1500, 4000])("restore after %i tasks continues identically", (steps) => {
    const whole = ran(noisy());
    const first = noisy();
    first.step(steps);
    const snapshot = first.snapshot();
    const second = noisy();
    expect(second.restore(snapshot)).toEqual({ ok: true });
    expect(second.snapshot()).toBe(snapshot);
    second.run();
    expect(result(second)).toBe(result(whole));
  });

  it.each(["circuit-breaker", "stampede-mitigation", "consumer-outage", "replica-recovery"])(
    "%s survives repeated snapshot and restore",
    (id) => {
      const whole = ran(library(id));
      let sim = library(id);
      sim.start();
      for (let t = 0; t <= sim.config.durationMs; t += 777) {
        sim.advanceTo(t);
        const next = library(id);
        expect(next.restore(sim.snapshot()).ok).toBe(true);
        sim = next;
      }
      sim.run();
      expect(result(sim)).toBe(result(whole));
    },
  );

  it("rejects foreign and malformed snapshots", () => {
    const sim = noisy();
    for (const bad of ["", "not json", "null", "{}", "[]", noisy(9).snapshot()]) {
      const r = sim.restore(bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errors[0]!.code).toBe("sim.snapshot_invalid");
    }
  });
});

describe("scheduler", () => {
  it("runs equal times in scheduling order and skips cancelled tasks", () => {
    const s = createScheduler<number>();
    const handles = Array.from({ length: 200 }, (_, i) => schedule(s, (i * 7) % 5, i));
    for (let i = 0; i < 200; i += 3) cancel(s, handles[i]!);
    cancel(s, -1);
    cancel(s, 10_000);
    const out: [number, number][] = [];
    for (let x = pop(s); x; x = pop(s)) out.push([x.at, x.task]);
    const expected = Array.from({ length: 200 }, (_, i): [number, number] => [(i * 7) % 5, i])
      .filter(([, i]) => i % 3 !== 0)
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    expect(out).toEqual(expected);
    expect(s.cancelled).toEqual({});
    expect(peek(s)).toBeUndefined();
  });

  it("refuses non-finite and negative times", () => {
    const s = createScheduler<number>();
    for (const t of [Number.NaN, Number.POSITIVE_INFINITY, -1])
      expect(() => schedule(s, t, 0)).toThrow(RangeError);
  });
});

describe("configuration", () => {
  const base = { schema: "archflow.simulation/1", id: "t", name: "t", seed: 1, durationMs: 5000 };
  const codes = (extra: object): string[] => {
    const r = Simulation.create(diagram("User -> API"), { ...base, ...extra });
    return r.ok ? [] : r.errors.map((e) => e.code);
  };
  const error = (id: string, startMs: number) => ({ id, target: "api", type: "error", startMs });

  it.each<[string, object, string]>([
    ["an unknown key", { extra: 1 }, "sim.schema.unrecognized_keys"],
    ["a NaN seed", { seed: Number.NaN }, "sim.schema."],
    ["an infinite duration", { durationMs: Number.POSITIVE_INFINITY }, "sim.schema."],
    ["a huge duration", { durationMs: 1e12 }, "sim.schema.too_big"],
    ["a huge rate", { traffic: { ratePerSec: 1e9 } }, "sim.schema.too_big"],
    ["a zero rate", { traffic: { ratePerSec: 0 } }, "sim.schema.too_small"],
    ["fractional concurrency", { defaults: { concurrency: 1.5 } }, "sim.schema."],
    ["a string number", { seed: "1" }, "sim.schema.invalid_type"],
    ["an unknown component", { components: { nope: {} } }, "sim.unknown_component"],
    ["a prototype component key", { components: { constructor: {} } }, "sim.unknown_component"],
    ["an unknown link", { links: { e9: {} } }, "sim.unknown_link"],
    ["an unknown entry", { traffic: { entry: "toString" } }, "sim.unknown_component"],
    ["an entry without a route", { traffic: { entry: "api" } }, "sim.entry_no_route"],
    ["a role mismatch", { components: { api: { queue: {} } } }, "sim.role_mismatch"],
    ["a duplicate failure", { failures: [error("x", 0), error("x", 1)] }, "sim.duplicate_failure"],
    ["a late failure", { failures: [error("x", 5000)] }, "sim.failure_after_end"],
    [
      "a non-network failure on a connector",
      { failures: [{ ...error("x", 0), target: "e1" }] },
      "sim.unknown_component",
    ],
  ])("rejects %s", (_name, extra, code) => {
    expect(codes(extra).some((c) => c.startsWith(code))).toBe(true);
  });

  it("rejects non-objects and does not pollute prototypes", () => {
    for (const input of [null, undefined, 1, "x", []])
      expect(Simulation.create(diagram("User -> API"), input).ok).toBe(false);
    codes(JSON.parse('{"components":{"__proto__":{"serviceMs":1}}}') as object);
    codes(JSON.parse('{"__proto__":{"polluted":true}}') as object);
    expect(({} as Record<string, unknown>).serviceMs).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("survives extreme accepted values", () => {
    const sim = ran(
      create("User -> API", {
        durationMs: 600_000,
        traffic: { ratePerSec: 0.01 },
        network: { latencyMs: 120_000, jitterMs: 120_000 },
        defaults: { serviceMs: 120_000, concurrency: 1, waitLimit: 0 },
        failures: Array.from({ length: 50 }, (_, i) => ({
          id: `f${i}`,
          target: "api",
          type: "degraded" as const,
          startMs: 0,
          intensity: 120_000,
        })),
      }),
    );
    expect(sim.status).toBe("finished");
  });

  it("handles zero latency and zero service time without looping at one instant", () => {
    const sim = ran(
      create("User -> API\nAPI -> Job Queue\nJob Queue -> Worker", {
        traffic: { ratePerSec: 200 },
        network: { latencyMs: 0 },
        defaults: { serviceMs: 0 },
        components: { "job-queue": { serviceMs: 0 } },
        resilience: { retry: { maxAttempts: 10, backoff: "none", retryOn: ["error"] } },
        failures: [{ id: "x", target: "worker", type: "error", startMs: 0 }],
      }),
    );
    expect(sim.status).toBe("finished");
    expect(sim.limitReached).toBeUndefined();
  });
});

describe("resource limits", () => {
  const busy = (limits: NonNullable<SimulationConfigInput["limits"]>): Simulation =>
    create("User -> API\nAPI -> DB", {
      traffic: { pattern: "burst", burstSize: 500, burstEveryMs: 100 },
      limits,
    });

  it("stops at maxProcessedEvents", () => {
    const sim = ran(busy({ maxProcessedEvents: 5000 }));
    expect(sim.processed).toBe(5000);
    expect(sim.status).toBe("finished");
    expect(sim.limitReached).toBe("sim.limit_events");
    expect(sim.events().at(-1)!.type).toBe("sim.limit");
    expect(sim.step()).toBe(0);
  });

  it("sheds new requests at maxInFlight", () => {
    const sim = busy({ maxInFlight: 50 });
    sim.start();
    sim.advanceTo(100);
    // the limit gates admission: an admitted request still makes its nested calls
    expect(sim.inFlightRequests).toBeLessThanOrEqual(50);
    const { run } = JSON.parse(sim.snapshot()) as { run: { inFlightCalls: number } };
    expect(run.inFlightCalls).toBeLessThanOrEqual(50 * 2);
    expect(sim.metrics().requests.shed).toBeGreaterThan(0);
    expect(sim.limitReached).toBe("sim.limit_in_flight");
  });

  it("bounds the history while metrics keep counting", () => {
    const sim = ran(busy({ maxHistory: 100 }));
    const free = ran(busy({}));
    expect(sim.events()).toHaveLength(100);
    expect(sim.historyTruncated).toBe(true);
    expect(sim.metrics().requests).toEqual(free.metrics().requests);
  });
});
