/** QA: end-to-end behaviour of the kernel, observed through recorded events and metrics. */
import { describe, expect, it } from "vitest";
import { SCENARIOS, type SimEvent, type Simulation } from "../src/index.ts";
import { create, library, ran } from "./helpers.ts";

type Type = SimEvent["type"];

const of = (sim: Simulation, type: Type, where: Partial<SimEvent> = {}): SimEvent[] =>
  sim
    .events()
    .filter(
      (e) =>
        e.type === type && Object.entries(where).every(([k, v]) => e[k as keyof SimEvent] === v),
    );
const states = (sim: Simulation, comp: string): string[] =>
  of(sim, "component.state", { source: comp }).map((e) => e.to!);
const between = (events: SimEvent[], from: number, to: number): SimEvent[] =>
  events.filter((e) => e.t >= from && e.t < to);

const SHOP = "User -> API\nAPI -> Order Service\nOrder Service -> Orders DB";
const PAY = "User -> Checkout\nCheckout -> Payment";
const QUEUE = "User -> Order Service\nOrder Service -> Order Queue\nOrder Queue -> Worker";
const CACHE = "User -> Product Service\nProduct Service -> Redis Cache\nProduct Service -> DB";

describe("request path", () => {
  it("goes API -> service -> database and back, hop by hop", () => {
    const sim = ran(create(SHOP, { traffic: { ratePerSec: 1, stopAtMs: 500 } }));
    expect(of(sim, "call.arrive").map((e) => e.target)).toEqual([
      "api",
      "order-service",
      "orders-db",
    ]);
    expect(of(sim, "call.reply").map((e) => e.source)).toEqual([
      "orders-db",
      "order-service",
      "api",
    ]);
    const [end] = of(sim, "request.end");
    expect(end!.outcome).toBe("ok");
    // 6 network hops of 20 ms, two services of 30 ms, a database of 20 ms
    expect(end!.durationMs).toBe(6 * 20 + 30 + 30 + 20);
    expect(sim.status).toBe("finished");
    expect(sim.inFlightRequests).toBe(0);
  });

  it("propagates a database outage to every caller and recovers", () => {
    const sim = ran(
      create(SHOP, {
        durationMs: 20_000,
        traffic: { ratePerSec: 8 },
        failures: [
          { id: "down", target: "orders-db", type: "unavailable", startMs: 5000, durationMs: 5000 },
        ],
      }),
    );
    const ends = of(sim, "request.end");
    expect(between(ends, 5300, 10_000).every((e) => e.outcome === "failed")).toBe(true);
    expect(between(ends, 0, 5000).every((e) => e.outcome === "ok")).toBe(true);
    expect(between(ends, 10_500, 20_000).every((e) => e.outcome === "ok")).toBe(true);
    expect(states(sim, "orders-db")).toEqual(["unavailable", "healthy"]);
    for (const comp of ["order-service", "api"]) {
      expect(states(sim, comp)).toContain("degraded");
      expect(sim.componentState(comp)).toBe("healthy");
    }
    expect(sim.metrics().failures.recoveryTimeMs.avg).not.toBeNull();
  });

  it("times out on a slow dependency, retries with backoff, and ignores the late reply", () => {
    const sim = ran(
      create(PAY, {
        traffic: { ratePerSec: 1, stopAtMs: 500 },
        links: {
          e2: { timeoutMs: 200, retry: { maxAttempts: 3, backoff: "exponential", baseMs: 100 } },
        },
        failures: [{ id: "slow", target: "payment", type: "latency", startMs: 0, intensity: 1000 }],
      }),
    );
    expect(of(sim, "call.timeout", { link: "e2" }).map((e) => e.attempt)).toEqual([1, 2, 3]);
    expect(of(sim, "retry.scheduled").map((e) => [e.attempt, e.value])).toEqual([
      [2, 100],
      [3, 200],
    ]);
    expect(of(sim, "retry.exhausted")).toHaveLength(1);
    expect(of(sim, "call.late", { link: "e2" })).toHaveLength(3);
    expect(of(sim, "request.end")[0]).toMatchObject({ outcome: "failed" });
  });

  it("opens a breaker, probes half-open, reopens and finally closes", () => {
    const sim = ran(library("circuit-breaker"));
    const phases = of(sim, "circuit.transition").map((e) => e.to);
    expect(phases.slice(0, 3)).toEqual(["open", "half_open", "open"]);
    expect(phases.at(-1)).toBe("closed");
    const legal = ["closed>open", "open>half_open", "half_open>open", "half_open>closed"];
    for (const e of of(sim, "circuit.transition")) expect(legal).toContain(`${e.from}>${e.to}`);
    expect(of(sim, "circuit.short_circuit").length).toBeGreaterThan(0);
    expect(sim.componentState("checkout-service")).toBe("healthy");
  });

  it("never sends a call while its breaker is open", () => {
    const sim = ran(library("circuit-breaker"));
    let open = false;
    for (const e of sim.events()) {
      if (e.type === "circuit.transition") open = e.to === "open";
      if (e.type === "call.send" && e.target === "payment-service") expect(open).toBe(false);
    }
  });
});

describe("queues", () => {
  const overloaded = (
    overflow: "reject" | "drop_newest" | "drop_oldest" | "block",
    timeoutMs?: number,
  ): Simulation =>
    ran(
      create(QUEUE, {
        durationMs: 60_000,
        traffic: { ratePerSec: 20, writeRatio: 1, stopAtMs: 5000 },
        components: {
          "order-queue": { queue: { capacity: 10, overflow } },
          worker: { serviceMs: 200 },
        },
        ...(timeoutMs === undefined ? {} : { links: { e2: { timeoutMs } } }),
      }),
    );

  it("grows while the consumer is slow, signals backpressure and clears it", () => {
    const sim = overloaded("reject");
    const q = sim.metrics().queues["order-queue"]!;
    expect(q.maxDepth).toBe(10);
    expect(of(sim, "queue.backpressure").map((e) => e.value)).toEqual([1, 0]);
    expect(states(sim, "order-queue")).toEqual(expect.arrayContaining(["saturated", "queue_full"]));
    expect(sim.componentState("order-queue")).toBe("healthy");
  });

  it("reject: fails the producer; every accepted message is acked", () => {
    const sim = overloaded("reject");
    const q = sim.metrics().queues["order-queue"]!;
    expect(q.rejected).toBeGreaterThan(0);
    expect(q.enqueued + q.rejected).toBe(100);
    expect(q.acked).toBe(q.enqueued);
    expect(sim.metrics().requests.failed).toBe(q.rejected);
  });

  it("drop_newest: the producer succeeds although the message is gone", () => {
    const sim = overloaded("drop_newest");
    const q = sim.metrics().queues["order-queue"]!;
    expect(q.dropped).toBeGreaterThan(0);
    expect(q.enqueued + q.dropped).toBe(100);
    expect(q.acked).toBe(q.enqueued);
    expect(sim.metrics().requests.ok).toBe(100);
  });

  it("drop_oldest: all are accepted and the dropped ones are never processed", () => {
    const sim = overloaded("drop_oldest");
    const q = sim.metrics().queues["order-queue"]!;
    expect(q.enqueued).toBe(100);
    expect(q.acked + q.dropped).toBe(100);
    const dropped = new Set(of(sim, "queue.drop").map((e) => e.correlationId));
    for (const e of of(sim, "queue.dispatch")) expect(dropped.has(e.correlationId)).toBe(false);
  });

  it("block without a timeout: producers wait and nothing is lost", () => {
    const sim = overloaded("block");
    const q = sim.metrics().queues["order-queue"]!;
    expect(q.producerBlocked).toBeGreaterThan(0);
    expect(q.enqueued).toBe(100);
    expect(q.acked).toBe(100);
    expect(sim.metrics().requests).toMatchObject({ ok: 100, failed: 0, inFlight: 0 });
    const order = of(sim, "queue.dispatch").map((e) => Number(e.correlationId!.slice(1)));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("block with a producer timeout: a producer that gave up leaves no message", () => {
    const sim = overloaded("block", 300);
    const q = sim.metrics().queues["order-queue"]!;
    expect(of(sim, "call.timeout", { link: "e2" }).length).toBeGreaterThan(0);
    expect(q.acked).toBe(q.enqueued);
    expect(q.enqueued).toBeLessThan(100);
    const enqueued = of(sim, "queue.enqueue").map((e) => e.correlationId);
    expect(new Set(enqueued).size).toBe(enqueued.length);
    expect(sim.metrics().requests.inFlight).toBe(0);
  });

  it("fan-out delivers every message to every consumer exactly once", () => {
    const sim = ran(
      create("User -> API\nAPI -> Event Topic\nEvent Topic -> Email\nEvent Topic -> Billing", {
        traffic: { ratePerSec: 5, stopAtMs: 2000 },
        components: { "event-topic": { queue: { delivery: "fanout" } } },
      }),
    );
    for (const consumer of ["email", "billing"]) {
      const got = of(sim, "queue.dispatch", { target: consumer }).map((e) => e.correlationId);
      expect(got).toHaveLength(10);
      expect(new Set(got).size).toBe(10);
    }
    expect(of(sim, "queue.ack", { outcome: "ok" })).toHaveLength(20);
  });

  it("dead-letters a poisoned message after maxDeliveries", () => {
    const sim = ran(
      create(QUEUE, {
        traffic: { ratePerSec: 1, stopAtMs: 500 },
        components: { "order-queue": { queue: { maxDeliveries: 4 } } },
        failures: [{ id: "bug", target: "worker", type: "error", startMs: 0 }],
      }),
    );
    expect(of(sim, "queue.dispatch").map((e) => e.attempt)).toEqual([1, 2, 3, 4]);
    expect(of(sim, "queue.redeliver")).toHaveLength(3);
    expect(of(sim, "queue.dead_letter")).toHaveLength(1);
  });

  it("keeps messages during a consumer outage and drains afterwards", () => {
    const sim = ran(library("consumer-outage"));
    const q = sim.metrics().queues["order-queue"]!;
    expect(q.maxDepth).toBeGreaterThan(60);
    expect(q.deadLettered).toBe(0);
    expect(q.dropped + q.rejected).toBe(0);
    expect(q.enqueued - q.acked).toBeLessThan(5);
  });
});

describe("cache and replication", () => {
  const dbCalls = (sim: Simulation): number => of(sim, "call.arrive", { target: "db" }).length;
  const stampede = (mitigation: "none" | "coalesce" | "stale_while_revalidate"): Simulation =>
    ran(
      create(CACHE, {
        durationMs: 15_000,
        traffic: { ratePerSec: 80, keys: 1 },
        components: {
          "redis-cache": { cache: { ttlMs: 4000, prewarm: true, mitigation } },
          db: { serviceMs: 300, concurrency: 5, waitLimit: 500 },
        },
      }),
    );

  it("stampedes at expiry, and both mitigations reduce backend load", () => {
    const none = stampede("none");
    const coalesce = stampede("coalesce");
    const swr = stampede("stale_while_revalidate");
    expect(of(none, "cache.stampede").length).toBeGreaterThan(0);
    expect(of(coalesce, "cache.stampede")).toHaveLength(0);
    expect(of(swr, "cache.stampede")).toHaveLength(0);
    expect(dbCalls(coalesce)).toBeLessThan(dbCalls(none) / 5);
    expect(dbCalls(swr)).toBeLessThan(dbCalls(none) / 5);
    expect(of(coalesce, "cache.coalesced").length).toBeGreaterThan(0);
    expect(of(swr, "cache.stale_hit").length).toBeGreaterThan(0);
  });

  it.each(["coalesce", "stale_while_revalidate"] as const)(
    "%s: releases every fill lock when the backend fails",
    (mitigation) => {
      const sim = ran(
        create(CACHE, {
          durationMs: 30_000,
          traffic: { ratePerSec: 40, keys: 2, stopAtMs: 10_000 },
          components: {
            "redis-cache": { cache: { ttlMs: 1000, mitigation } },
            db: { serviceMs: 200 },
          },
          failures: [
            { id: "down", target: "db", type: "unavailable", startMs: 2000, durationMs: 3000 },
          ],
        }),
      );
      const { run } = JSON.parse(sim.snapshot()) as { run: Record<string, unknown> };
      expect(run.calls).toEqual({});
      expect(run.works).toEqual({});
      expect(run.caches).toMatchObject({ "redis-cache": { filling: {}, waiting: {} } });
      expect(sim.inFlightRequests).toBe(0);
    },
  );

  it("misses again after an invalidation", () => {
    const sim = ran(
      create(CACHE, {
        traffic: { ratePerSec: 5, keys: 1 },
        components: {
          "redis-cache": { cache: { ttlMs: 60_000, invalidations: [{ atMs: 5000, key: "k0" }] } },
        },
      }),
    );
    expect(between(of(sim, "cache.miss"), 1000, 5000)).toHaveLength(0);
    expect(between(of(sim, "cache.miss"), 5000, 6000).length).toBeGreaterThan(0);
    expect(of(sim, "cache.invalidate")).toHaveLength(1);
  });

  it("serves stale reads while the replica lags, then catches up", () => {
    const sim = ran(library("replica-lag"));
    const stale = of(sim, "replica.stale_read");
    expect(between(stale, 6000, 17_000).length).toBeGreaterThan(0);
    // after the lag has drained only the normal 50 ms delay can be seen
    for (const e of between(stale, 18_000, 25_000)) expect(e.value).toBeLessThan(200);
    expect(states(sim, "read-replica")).toContain("stale_replica");
    expect(sim.componentState("read-replica")).toBe("healthy");
  });

  it("applies the writes missed during a replica outage", () => {
    const sim = ran(library("replica-recovery"));
    const m = sim.metrics().replicas["read-replica"]!;
    expect(m.maxLagMs).toBeGreaterThan(5000);
    expect(m.writes - m.applied).toBeLessThan(10);
  });
});

describe("built-in scenarios", () => {
  it.each(SCENARIOS.map((s) => s.id))("%s runs to finished", (id) => {
    const sim = ran(library(id));
    expect(sim.status).toBe("finished");
    expect(sim.limitReached).toBeUndefined();
    expect(sim.historyTruncated).toBe(false);
    expect(sim.now).toBe(sim.config.durationMs);
    expect(sim.metrics().requests.total).toBeGreaterThan(0);
  });
});
