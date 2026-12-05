/**
 * QA: seeded random configurations over several topologies. Internal bookkeeping must stay
 * consistent while a run is in progress, and everything must drain once traffic has stopped and
 * all failures have ended.
 */
import { describe, expect, it } from "vitest";
import type { SimEvent, Simulation, SimulationConfigInput } from "../src/index.ts";
import type { RunState } from "../src/state.ts";
import { create } from "./helpers.ts";

const TOPOLOGIES = [
  "User -> API\nAPI -> Order Service\nOrder Service -> Orders DB",
  // cycles
  "User -> API\nAPI -> Billing\nBilling -> Ledger\nLedger -> API\nLedger -> Billing",
  "User -> API\nAPI -> Job Queue\nJob Queue -> Worker\nWorker -> Jobs DB\nWorker -> Job Queue",
  "User -> API\nAPI -> Event Topic\nEvent Topic -> Email\nEvent Topic -> Audit\nEmail -> Mailer",
  "User -> API\nAPI -> Redis Cache\nAPI -> Products DB\nProducts DB -> Read Replica\nAPI -> Read Replica",
  "User -> API\nAPI -> Redis Cache\nRedis Cache -> Products DB",
  "User -> Load Balancer\nLoad Balancer -> Web A\nLoad Balancer -> Web B\nWeb A -> DB\nWeb B -> DB",
  "User -> API\nAPI -> Profile\nAPI -> Search\nProfile -> Redis Cache\nProfile -> DB\nSearch -> DB\nDB -> Read Replica",
];

function generator(seed: number) {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number): number => lo + Math.floor(next() * (hi - lo + 1));
  const pick = <T>(list: readonly T[]): T => list[int(0, list.length - 1)]!;
  const maybe = <T extends object>(p: number, value: () => T): T | Record<never, never> =>
    next() < p ? value() : {};
  return { next, int, pick, maybe };
}

function randomRun(n: number): Simulation {
  const g = generator(n * 7919 + 11);
  const text = TOPOLOGIES[n % TOPOLOGIES.length]!;
  const probe = create(text);
  const halfOpenTrials = g.int(1, 3);
  const policy = () => ({
    ...g.maybe(0.6, () => ({ timeoutMs: g.pick([30, 100, 400, 2000]) })),
    ...g.maybe(0.5, () => ({
      retry: {
        maxAttempts: g.int(1, 4),
        backoff: g.pick(["none", "fixed", "exponential"] as const),
        baseMs: g.int(0, 200),
        jitter: g.pick(["none", "full", "equal"] as const),
        retryOn: ["timeout" as const, "error" as const, "unavailable" as const],
      },
    })),
    ...g.maybe(0.4, () => ({
      circuitBreaker: { minimumCalls: g.int(1, 6), openMs: g.int(50, 1500), halfOpenTrials },
    })),
    ...g.maybe(0.3, () => ({ bulkhead: { maxConcurrent: g.int(1, 5) } })),
    ...g.maybe(0.2, () => ({ optional: true })),
  });
  const components: NonNullable<SimulationConfigInput["components"]> = {};
  for (const c of probe.topology.components) {
    if (c.role === "client") continue;
    components[c.id] = {
      ...g.maybe(0.5, () => ({ concurrency: g.int(1, 4), waitLimit: g.int(0, 10) })),
      ...g.maybe(0.5, () => ({ serviceMs: g.int(0, 150), jitterMs: g.int(0, 50) })),
      ...(c.role === "queue"
        ? {
            queue: {
              capacity: g.int(1, 20),
              overflow: g.pick(["reject", "drop_newest", "drop_oldest", "block"] as const),
              delivery: text.includes("Email") ? ("fanout" as const) : ("competing" as const),
              maxDeliveries: g.int(1, 4),
            },
          }
        : {}),
      ...(c.role === "cache"
        ? {
            cache: {
              ttlMs: g.int(50, 2000),
              prewarm: g.next() < 0.5,
              mitigation: g.pick(["none", "coalesce", "stale_while_revalidate"] as const),
              invalidations: [{ atMs: g.int(0, 4000) }],
            },
          }
        : {}),
      ...(c.role === "replica" ? { replica: { lagMs: g.int(0, 800) } } : {}),
    };
  }
  const targets = probe.topology.components.filter((c) => c.role !== "client").map((c) => c.id);
  const failures = Array.from({ length: g.int(0, 4) }, (_, i) => {
    const type = g.pick([
      "unavailable",
      "latency",
      "intermittent",
      "error",
      "network",
      "saturation",
      "connection_exhaustion",
      "degraded",
      "replica_lag",
    ] as const);
    return {
      id: `f${i}`,
      target:
        type === "network" && g.next() < 0.5 ? g.pick(probe.topology.links).id : g.pick(targets),
      type,
      startMs: g.int(0, 4000),
      durationMs: g.int(1, 3000),
      ...g.maybe(0.5, () => ({ probability: g.next() })),
      ...g.maybe(0.3, () => ({ recovery: { mode: "gradual" as const, rampMs: g.int(1, 1500) } })),
    };
  });
  return create(text, {
    seed: n,
    durationMs: 600_000,
    traffic: {
      pattern: g.pick(["fixed", "burst", "spike"] as const),
      ratePerSec: g.int(1, 60),
      arrival: g.pick(["uniform", "poisson"] as const),
      burstSize: g.int(1, 40),
      burstEveryMs: g.int(100, 1500),
      writeRatio: g.next(),
      keys: g.int(1, 5),
      hotKeyShare: g.next(),
      stopAtMs: 5000,
    },
    network: { latencyMs: g.pick([0, 5, 20]), jitterMs: g.pick([0, 10]) },
    resilience: policy(),
    links: { e2: policy() },
    components,
    failures,
  });
}

const runState = (sim: Simulation): RunState =>
  (JSON.parse(sim.snapshot()) as { run: RunState }).run;

/** enqueued = acked + dead-lettered + dropped oldest + queued + being processed. */
function checkQueues(sim: Simulation, run: RunState): void {
  for (const [id, q] of Object.entries(run.queues)) {
    const here = sim.events().filter((e) => e.target === id);
    const count = (f: (e: SimEvent) => boolean): number => here.filter(f).length;
    const enqueued = count((e) => e.type === "queue.enqueue");
    const acked = count((e) => e.type === "queue.ack" && e.outcome === "ok");
    const dead = count((e) => e.type === "queue.dead_letter");
    const dropped = count((e) => e.type === "queue.drop" && e.detail === "oldest");
    const queued = Object.values(q.lanes).reduce((n, l) => n + l.length, 0);
    const processing = Object.values(run.works).filter(
      (w) => w.source.kind === "message" && w.source.queue === id,
    ).length;
    // every message goes to every lane
    expect(acked + dead + dropped + queued + processing).toBe(
      enqueued * Object.keys(q.lanes).length,
    );
  }
}

function checkBookkeeping(sim: Simulation): void {
  const run = runState(sim);
  const works = Object.values(run.works);
  expect(run.inFlightCalls).toBe(Object.keys(run.calls).length);
  for (const [id, c] of Object.entries(run.components)) {
    expect(c.busy).toBe(works.filter((w) => w.comp === id && w.busy).length);
    expect(c.busy).toBeLessThanOrEqual(sim.config.components[id]?.concurrency ?? 50);
    for (const w of c.waiting) expect(run.works[w]).toBeDefined();
  }
  for (const [link, used] of Object.entries(run.bulkheads))
    expect(used).toBe(
      Object.values(run.calls).filter((c) => c.link === link && c.holdsBulkhead).length,
    );
  for (const b of Object.values(run.breakers)) {
    expect(b.trialsSucceeded).toBeLessThanOrEqual(b.trialsStarted);
    expect(b.window.length).toBeLessThanOrEqual(1000);
  }
  checkQueues(sim, run);
}

function checkRetries(sim: Simulation): void {
  const attempts = new Map<string, number>();
  const exhausted = new Set<string>();
  for (const e of sim.events()) {
    if (e.type !== "retry.scheduled" && e.type !== "retry.exhausted") continue;
    expect(exhausted.has(e.callId!)).toBe(false);
    if (e.type === "retry.exhausted") exhausted.add(e.callId!);
    else {
      expect(e.attempt).toBe((attempts.get(e.callId!) ?? 1) + 1);
      expect(e.attempt).toBeLessThanOrEqual(4);
      attempts.set(e.callId!, e.attempt!);
    }
  }
}

function checkDrained(sim: Simulation): void {
  const run = runState(sim);
  expect(sim.status).toBe("finished");
  expect(sim.limitReached).toBeUndefined();
  expect(run.calls).toEqual({});
  expect(run.works).toEqual({});
  expect(run.requests).toEqual({});
  expect(run.inFlightCalls).toBe(0);
  expect(run.scheduler.heap).toEqual([]);
  expect(run.scheduler.cancelled).toEqual({});
  for (const used of Object.values(run.bulkheads)) expect(used).toBe(0);
  for (const c of Object.values(run.components)) {
    expect(c.busy).toBe(0);
    expect(c.waiting).toEqual([]);
    expect(c.failures).toEqual([]);
  }
  for (const [id, q] of Object.entries(run.queues))
    if ((sim.topology.out.get(id)?.length ?? 0) > 0)
      for (const lane of Object.values(q.lanes)) expect(lane).toEqual([]);
  for (const cache of Object.values(run.caches)) {
    expect(cache.filling).toEqual({});
    expect(cache.waiting).toEqual({});
  }
  for (const r of Object.values(run.replicas)) expect(r.pending).toEqual([]);
  const m = sim.metrics().requests;
  expect(m.total).toBe(m.ok + m.failed);
}

describe("randomised configurations", () => {
  it.each(Array.from({ length: 16 }, (_, i) => i * 10))(
    "configs %i..+9: consistent while running and drained at the end",
    (first) => {
      for (let n = first; n < first + 10; n++) {
        try {
          const sim = randomRun(n);
          sim.start();
          for (const t of [137, 1000, 2500, 5100]) {
            sim.advanceTo(t);
            if (!sim.historyTruncated) checkBookkeeping(sim);
          }
          sim.run();
          expect(sim.historyTruncated).toBe(false);
          checkBookkeeping(sim);
          checkRetries(sim);
          checkDrained(sim);
        } catch (error) {
          throw new Error(`random config ${n}: ${(error as Error).message}`, { cause: error });
        }
      }
    },
    60_000,
  );

  it("is deterministic and restorable for random configurations", () => {
    for (let n = 0; n < 24; n++) {
      const whole = randomRun(n);
      whole.run();
      const half = randomRun(n);
      half.step(Math.floor(whole.processed / 2));
      const resumed = randomRun(n);
      expect(resumed.restore(half.snapshot()).ok).toBe(true);
      resumed.run();
      expect(JSON.stringify(resumed.events())).toBe(JSON.stringify(whole.events()));
    }
  }, 60_000);
});

describe("huge bursts and wide fan-out", () => {
  it("short-circuits a long fan-out synchronously without overflowing the stack", () => {
    const services = Array.from({ length: 50 }, (_, i) => `s${i}`);
    const sim = create(`User -> API\n${services.map((s) => `API -> ${s}`).join("\n")}`, {
      traffic: { ratePerSec: 5, stopAtMs: 8000 },
      resilience: { optional: true, circuitBreaker: { minimumCalls: 1, openMs: 60_000 } },
      failures: services.map((target) => ({ id: target, target, type: "error", startMs: 0 })),
      durationMs: 60_000,
    });
    sim.run();
    expect(sim.metrics().calls.shortCircuits).toBeGreaterThan(500);
    expect(sim.status).toBe("finished");
  }, 60_000);

  it("releases hundreds of coalesced waiters", () => {
    const sim = create("User -> API\nAPI -> Redis Cache\nAPI -> DB", {
      durationMs: 60_000,
      traffic: { pattern: "burst", burstSize: 500, burstEveryMs: 100, keys: 1, stopAtMs: 1000 },
      defaults: { concurrency: 1000, waitLimit: 10_000 },
      components: { "redis-cache": { cache: { ttlMs: 50, mitigation: "coalesce" } } },
      links: { e3: { bulkhead: { maxConcurrent: 1 } } },
    });
    sim.run();
    checkDrained(sim);
  }, 60_000);
});
