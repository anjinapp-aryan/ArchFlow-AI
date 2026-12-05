import { describe, expect, it } from "vitest";
import type { SimEvent, SimEventType } from "../src/events.ts";
import {
  COMPARISON_ROWS,
  compareMetrics,
  computeMetrics,
  createMetrics,
  observeEvent,
  summarizeMetrics,
  type SimulationMetrics,
} from "../src/metrics.ts";

type Fields = Omit<Partial<SimEvent>, "id" | "seq" | "t" | "type">;

/** Builds events with incrementing seq and `e<seq>` ids. */
function recorder() {
  const events: SimEvent[] = [];
  const add = (type: SimEventType, t: number, fields: Fields = {}): SimEvent => {
    const seq = events.length;
    const ev: SimEvent = { id: `e${seq}`, seq, t, type, ...fields };
    events.push(ev);
    return ev;
  };
  return { events, add };
}

/** One successful (or failed) request with known latency. */
function request(
  add: ReturnType<typeof recorder>["add"],
  id: string,
  start: number,
  end: number,
  outcome: "ok" | "failed" = "ok",
  reason?: SimEvent["reason"],
): void {
  add("request.start", start, { correlationId: id, source: "client" });
  add("request.end", end, {
    correlationId: id,
    outcome,
    durationMs: end - start,
    ...(reason ? { reason } : {}),
  });
}

/** Fails if any number in the value is NaN or infinite. */
function assertFinite(value: unknown, path = "$"): void {
  if (typeof value === "number") {
    expect(Number.isFinite(value), `${path} = ${value}`).toBe(true);
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => assertFinite(v, `${path}[${i}]`));
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) assertFinite(v, `${path}.${k}`);
  }
}

describe("metrics: empty input", () => {
  it("reports zeros and nulls, never NaN", () => {
    const m = computeMetrics([]);
    assertFinite(m);
    expect(m.elapsedMs).toBe(0);
    expect(m.events).toBe(0);
    expect(m.truncated).toBe(false);
    expect(m.requests).toEqual({
      total: 0,
      ok: 0,
      failed: 0,
      shed: 0,
      inFlight: 0,
      byReason: {},
      successRate: null,
      throughputPerSec: null,
      latency: { avg: null, p50: null, p95: null, p99: null, max: null },
      failedLatency: { avg: null },
    });
    expect(m.calls.attempts).toBe(0);
    expect(m.failures.recoveryTimeMs).toEqual({ avg: null, list: [] });
    expect(m.series.buckets).toEqual([
      {
        t: 0,
        started: 0,
        ok: 0,
        failed: 0,
        shed: 0,
        retries: 0,
        timeouts: 0,
        p95: null,
        maxQueueDepth: null,
        activeRequests: 0,
      },
    ]);
    expect(m.components).toEqual({});
  });

  it("reports known components at t = 0 even with no events", () => {
    const m = computeMetrics([], { components: [{ id: "api", role: "service" }] });
    expect(m.components.api).toMatchObject({
      role: "service",
      state: "healthy",
      availability: 1,
      errorRate: null,
      latency: { avg: null, p95: null },
      timeInState: { healthy: 0 },
    });
    assertFinite(m);
  });
});

describe("metrics: requests", () => {
  it("counts success, failure and nearest-rank latency percentiles", () => {
    const { events, add } = recorder();
    for (let i = 1; i <= 10; i++) request(add, `r${i}`, 0, i * 10); // 10, 20, ..., 100
    request(add, "r11", 100, 400, "failed", "timeout");
    request(add, "r12", 100, 200, "failed", "error");
    const m = computeMetrics(events, { untilMs: 2000 });
    expect(m.requests.total).toBe(12);
    expect(m.requests.ok).toBe(10);
    expect(m.requests.failed).toBe(2);
    expect(m.requests.inFlight).toBe(0);
    expect(m.requests.byReason).toEqual({ timeout: 1, error: 1 });
    expect(m.requests.successRate).toBeCloseTo(10 / 12);
    expect(m.requests.throughputPerSec).toBe(5);
    expect(m.requests.latency).toEqual({ avg: 55, p50: 50, p95: 100, p99: 100, max: 100 });
    expect(m.requests.failedLatency.avg).toBe(200);
  });

  it("p95 of 100 values is the 95th value", () => {
    const { events, add } = recorder();
    for (let i = 100; i >= 1; i--) request(add, `r${i}`, 0, i);
    const m = computeMetrics(events);
    expect(m.requests.latency.p50).toBe(50);
    expect(m.requests.latency.p95).toBe(95);
    expect(m.requests.latency.p99).toBe(99);
    expect(m.elapsedMs).toBe(1);
  });

  it("counts shed requests separately and reports in-flight requests", () => {
    const { events, add } = recorder();
    add("request.start", 0, { correlationId: "r1" });
    add("request.start", 1, { correlationId: "r2" });
    add("request.start", 2, { correlationId: "r3" });
    add("request.shed", 3, { reason: "rejected" });
    add("request.end", 10, { correlationId: "r1", outcome: "ok", durationMs: 10 });
    const m = computeMetrics(events);
    expect(m.requests).toMatchObject({ total: 3, ok: 1, failed: 0, shed: 1, inFlight: 2 });
    expect(m.requests.latency.max).toBe(10);
  });

  it("flags truncated runs", () => {
    const { events, add } = recorder();
    add("sim.limit", 5, { detail: "max events" });
    expect(computeMetrics(events).truncated).toBe(true);
  });
});

describe("metrics: calls and resilience", () => {
  it("does not double count timeouts", () => {
    const { events, add } = recorder();
    const call = { source: "api", target: "db", link: "l1", callId: "c1" };
    add("call.send", 0, { ...call, attempt: 1 });
    add("call.timeout", 100, { ...call, attempt: 1 });
    add("call.complete", 100, {
      ...call,
      attempt: 1,
      outcome: "failed",
      reason: "timeout",
      durationMs: 100,
    });
    add("call.late", 150, { ...call, attempt: 1 });
    const m = computeMetrics(events);
    expect(m.calls).toMatchObject({ attempts: 1, ok: 0, failed: 1, timeouts: 1, late: 1 });
    expect(m.calls.failedByReason).toEqual({ timeout: 1 });
    expect(m.components.db?.errorRate).toBe(1);
  });

  it("counts retries, exhaustion, short-circuits, bulkhead rejections and lost attempts", () => {
    const { events, add } = recorder();
    const call = { source: "api", target: "pay", link: "l2", callId: "c1" };
    add("call.send", 0, { ...call, attempt: 1 });
    add("call.lost", 1, { ...call, attempt: 1 });
    add("call.complete", 50, { ...call, attempt: 1, outcome: "failed", reason: "network" });
    add("retry.scheduled", 50, { ...call, attempt: 2, value: 20 });
    add("call.send", 70, { ...call, attempt: 2 });
    add("call.complete", 90, { ...call, attempt: 2, outcome: "failed", reason: "error" });
    add("retry.exhausted", 90, { ...call, attempt: 2 });
    add("circuit.short_circuit", 100, { ...call, callId: "c2", attempt: 1 });
    add("call.complete", 100, {
      ...call,
      callId: "c2",
      attempt: 1,
      outcome: "failed",
      reason: "circuit_open",
      durationMs: 0,
    });
    add("bulkhead.rejected", 110, { ...call, callId: "c3", attempt: 1 });
    add("call.complete", 110, {
      ...call,
      callId: "c3",
      attempt: 1,
      outcome: "failed",
      reason: "bulkhead_full",
      durationMs: 0,
    });
    const m = computeMetrics(events);
    expect(m.calls).toEqual({
      attempts: 4,
      ok: 0,
      failed: 4,
      failedByReason: { network: 1, error: 1, circuit_open: 1, bulkhead_full: 1 },
      timeouts: 0,
      retries: 1,
      retryExhausted: 1,
      shortCircuits: 1,
      bulkheadRejections: 1,
      late: 0,
      lost: 1,
      connectTimeouts: 0,
      processingTimeouts: 0,
    });
    expect(m.series.buckets[0]?.retries).toBe(1);
  });

  it("lists circuit transitions and counts openings, capped at 200", () => {
    const { events, add } = recorder();
    const c = { source: "api", target: "db", link: "l1" };
    add("circuit.transition", 10, { ...c, from: "closed", to: "open" });
    add("circuit.transition", 20, { ...c, from: "open", to: "half_open" });
    add("circuit.transition", 30, { ...c, from: "half_open", to: "open" });
    add("circuit.transition", 40, { ...c, from: "open", to: "half_open" });
    add("circuit.transition", 50, { ...c, from: "half_open", to: "closed" });
    const m = computeMetrics(events);
    expect(m.circuits.transitions).toBe(5);
    expect(m.circuits.opened).toBe(2);
    expect(m.circuits.list[0]).toEqual({
      t: 10,
      link: "l1",
      source: "api",
      target: "db",
      from: "closed",
      to: "open",
    });

    const many = recorder();
    for (let i = 0; i < 250; i++) {
      many.add("circuit.transition", i, {
        ...c,
        from: i % 2 ? "open" : "closed",
        to: i % 2 ? "closed" : "open",
      });
    }
    const mm = computeMetrics(many.events);
    expect(mm.circuits.transitions).toBe(250);
    expect(mm.circuits.opened).toBe(125);
    expect(mm.circuits.list).toHaveLength(200);
  });
});

describe("metrics: components", () => {
  function scenario() {
    const { events, add } = recorder();
    add("component.state", 2000, { source: "db", from: "healthy", to: "unavailable" });
    add("component.state", 5000, { source: "db", from: "unavailable", to: "recovering" });
    add("component.state", 6000, { source: "db", from: "recovering", to: "healthy" });
    const call = { source: "api", target: "db", link: "l1" };
    for (const [i, d] of [10, 20, 30].entries()) {
      add("call.arrive", 7000 + i, call);
      add("call.complete", 7000 + i + d, { ...call, outcome: "ok", durationMs: d });
    }
    add("call.arrive", 7100, call);
    add("call.queued", 7100, { ...call, value: 3 });
    add("call.queued", 7101, { ...call, value: 5 });
    add("call.queued", 7102, { ...call, value: 2 });
    add("call.rejected", 7103, { ...call, reason: "rejected" });
    const back = { ...call, source: call.target, target: call.source };
    add("call.reply", 7104, { ...back, outcome: "failed", reason: "error" });
    add("call.reply", 7105, { ...back, outcome: "ok" });
    add("call.complete", 7200, { ...call, outcome: "failed", reason: "error", durationMs: 5 });
    return events;
  }

  it("reports error rate, latency, availability and time in state", () => {
    const m = computeMetrics(scenario(), {
      untilMs: 10_000,
      components: [
        { id: "api", role: "service" },
        { id: "db", role: "db" },
      ],
    });
    const db = m.components.db;
    expect(db).toEqual({
      role: "db",
      state: "healthy",
      callsIn: 4,
      rejected: 1,
      failedReplies: 1,
      errorRate: 0.25,
      latency: { avg: 20, p50: 20, p95: 30, p99: 30 },
      availability: 0.7,
      timeInState: { healthy: 6000, unavailable: 3000, recovering: 1000 },
      maxWaiting: 5,
      callsOk: 3,
      callsFailed: 1,
      timeouts: 0,
      connectTimeouts: 0,
      processingTimeouts: 0,
      retries: 0,
      throughputPerSec: 0.3,
      active: 0,
      peakActive: 0,
      requestsStarted: 0,
      requestsOk: 0,
      requestsFailed: 0,
    });
    expect(m.components.api).toMatchObject({
      role: "service",
      state: "healthy",
      availability: 1,
      errorRate: null,
      timeInState: { healthy: 10_000 },
    });
    expect(Object.keys(m.components)).toEqual(["api", "db"]);
  });

  it("integrates the current state up to atMs", () => {
    const { events, add } = recorder();
    add("component.state", 400, { source: "x", from: "healthy", to: "unavailable" });
    const m = computeMetrics(events, { untilMs: 1000 });
    expect(m.components.x?.state).toBe("unavailable");
    expect(m.components.x?.timeInState).toEqual({ healthy: 400, unavailable: 600 });
    expect(m.components.x?.availability).toBeCloseTo(0.4);
    expect(m.components.x?.role).toBeUndefined();
  });
});

describe("metrics: queues", () => {
  it("tracks depth, lag, backpressure and consumer throughput", () => {
    const { events, add } = recorder();
    add("queue.enqueue", 100, { source: "orders", target: "q", value: 1 });
    add("queue.enqueue", 200, { source: "orders", target: "q", value: 2 });
    add("queue.enqueue", 300, { source: "orders", target: "q", value: 3 });
    add("queue.backpressure", 300, { target: "q", value: 1 });
    add("queue.reject", 310, { source: "orders", target: "q", reason: "queue_full", value: 3 });
    add("queue.drop", 320, { target: "q", detail: "oldest" });
    add("producer.blocked", 330, { source: "orders", target: "q" });
    add("queue.dispatch", 400, { source: "q", target: "worker", value: 2, durationMs: 50 });
    add("queue.backpressure", 500, { target: "q", value: 0 });
    add("queue.dispatch", 600, { source: "q", target: "worker", value: 1, durationMs: 150 });
    add("queue.backpressure", 650, { target: "q", value: 1 });
    add("queue.ack", 700, { source: "worker", target: "q", outcome: "ok", durationMs: 10 });
    add("queue.ack", 800, { source: "worker", target: "q", outcome: "failed", durationMs: 10 });
    add("queue.redeliver", 810, { source: "worker", target: "q" });
    add("queue.dispatch", 1500, { source: "q", target: "worker", value: 0, durationMs: 0 });
    add("queue.ack", 1600, { source: "worker", target: "q", outcome: "ok", durationMs: 10 });
    add("queue.dead_letter", 1700, { source: "worker", target: "q" });
    const m = computeMetrics(events, { untilMs: 2000 });
    expect(m.queues.q).toEqual({
      enqueued: 3,
      rejected: 1,
      dropped: 1,
      dispatched: 3,
      acked: 2,
      failedAcks: 1,
      redelivered: 1,
      deadLettered: 1,
      producerBlocked: 1,
      depth: 0,
      maxDepth: 3,
      avgLagMs: 200 / 3,
      maxLagMs: 150,
      backpressureEvents: 2,
      consumerThroughputPerSec: 1,
    });
    expect(m.series.buckets.map((b) => b.maxQueueDepth)).toEqual([3, 0]);
  });
});

describe("metrics: caches and replicas", () => {
  it("computes hit ratio with stale and coalesced lookups, and stampedes", () => {
    const { events, add } = recorder();
    const c = { source: "api", target: "cache" };
    for (let i = 0; i < 3; i++) add("cache.hit", i, { ...c, key: "k1" });
    add("cache.stale_hit", 3, { ...c, key: "k1" });
    add("cache.miss", 4, { ...c, key: "k2" });
    add("cache.miss", 5, { ...c, key: "k3" });
    add("cache.coalesced", 6, { ...c, key: "k2" });
    add("cache.coalesced", 7, { ...c, key: "k2" });
    add("cache.stampede", 8, { ...c, key: "k3", value: 3 });
    add("cache.stampede", 9, { ...c, key: "k3", value: 5 });
    add("cache.fill", 10, { ...c, key: "k2" });
    add("cache.invalidate", 11, { ...c, key: "k1" });
    const m = computeMetrics(events);
    expect(m.caches.cache).toEqual({
      hits: 3,
      misses: 2,
      staleHits: 1,
      coalesced: 2,
      hitRatio: 0.5,
      fills: 1,
      invalidations: 1,
      stampedes: 2,
      maxStampede: 5,
    });
  });

  it("computes replication lag and stale-read ratio", () => {
    const { events, add } = recorder();
    add("replica.write", 0, { target: "rep", key: "k1" });
    add("replica.write", 10, { target: "rep", key: "k2" });
    add("replica.apply", 100, { target: "rep", key: "k1", durationMs: 100 });
    add("replica.apply", 310, { target: "rep", key: "k2", durationMs: 300 });
    for (let i = 0; i < 4; i++) add("replica.read", 50 + i, { target: "rep", key: "k1" });
    add("replica.stale_read", 53, { target: "rep", key: "k1", value: 250 });
    const m = computeMetrics(events);
    expect(m.replicas.rep).toEqual({
      writes: 2,
      applied: 2,
      reads: 4,
      staleReads: 1,
      staleReadRatio: 0.25,
      avgLagMs: 200,
      maxLagMs: 300,
      maxStaleByMs: 250,
    });
  });
});

describe("metrics: failures and recovery time", () => {
  it("measures time to the first success of a request started after the failure ended", () => {
    const { events, add } = recorder();
    add("failure.start", 1000, { target: "db", failureId: "f1", detail: "crash" });
    add("request.start", 2500, { correlationId: "r1" });
    add("failure.end", 3000, { target: "db", failureId: "f1", detail: "crash" });
    add("request.start", 3000, { correlationId: "r2" });
    add("request.start", 3100, { correlationId: "r3" });
    add("request.end", 3100, { correlationId: "r2", outcome: "failed", reason: "error" });
    add("request.end", 3200, { correlationId: "r1", outcome: "ok", durationMs: 700 });
    add("request.end", 3400, { correlationId: "r3", outcome: "ok", durationMs: 300 });
    add("recovery.end", 3500, { target: "db" });
    add("failure.start", 4000, { target: "db", failureId: "f2", detail: "crash" });
    add("failure.end", 5000, { target: "db", failureId: "f2", detail: "crash" });
    const m = computeMetrics(events);
    expect(m.failures).toEqual({
      injected: 2,
      ended: 2,
      recoveries: 1,
      recoveryTimeMs: {
        avg: 400,
        list: [
          { failureId: "f1", target: "db", endedAt: 3000, recoveryMs: 400 },
          { failureId: "f2", target: "db", endedAt: 5000, recoveryMs: null },
        ],
      },
    });
  });
});

describe("metrics: series", () => {
  it("buckets requests and computes per-bucket p95", () => {
    const { events, add } = recorder();
    request(add, "r1", 0, 100);
    request(add, "r2", 50, 500);
    request(add, "r3", 1200, 1300);
    request(add, "r4", 2900, 3000, "failed", "timeout");
    add("call.timeout", 3000, { source: "a", target: "b" });
    const m = computeMetrics(events, { untilMs: 3000 });
    expect(m.series.bucketMs).toBe(1000);
    expect(
      m.series.buckets.map((b) => [b.t, b.started, b.ok, b.failed, b.timeouts, b.p95]),
    ).toEqual([
      [0, 2, 2, 0, 0, 450],
      [1000, 1, 1, 0, 0, 100],
      // t = 3000 = atMs stays in the last bucket
      [2000, 1, 0, 1, 1, null],
    ]);
  });

  it("widens buckets (doubling) when more than 600 would be needed", () => {
    const { events, add } = recorder();
    for (let t = 0; t <= 10_000; t += 5) add("request.start", t, { correlationId: `r${t}` });
    const m = computeMetrics(events, { bucketMs: 10 });
    expect(m.series.bucketMs).toBe(20);
    expect(m.series.buckets).toHaveLength(500);
    expect(m.series.buckets.reduce((s, b) => s + b.started, 0)).toBe(2001);
    expect(m.series.buckets[0]).toMatchObject({ t: 0, started: 4 });
    expect(m.series.buckets[499]).toMatchObject({ t: 9980, started: 5 });

    // A short horizon over the same accumulator width is not widened.
    const short = computeMetrics(events, { bucketMs: 10, untilMs: 6000 });
    expect(short.series.bucketMs).toBe(10);
    expect(short.series.buckets).toHaveLength(600);
  });

  it("reports a wider bucket for a summary far beyond the last event", () => {
    const { events, add } = recorder();
    add("request.start", 0, { correlationId: "r1" });
    const m = computeMetrics(events, { untilMs: 1_000_000 });
    expect(m.series.bucketMs).toBe(2000);
    expect(m.series.buckets).toHaveLength(500);
    expect(m.series.buckets[0]?.started).toBe(1);
  });
});

/** A mixed run touching most metric families. */
function mixedRun(): SimEvent[] {
  const { events, add } = recorder();
  for (let i = 0; i < 40; i++) {
    const t = i * 250;
    add("request.start", t, { correlationId: `r${i}`, source: "client" });
    add("call.send", t + 1, { source: "api", target: "db", link: "l1", callId: `c${i}` });
    add("call.arrive", t + 2, { source: "api", target: "db", link: "l1" });
    add("queue.enqueue", t + 3, { source: "api", target: "q", value: (i % 5) + 1 });
    add("cache.hit", t + 4, { source: "api", target: "cache", key: "k1" });
    if (i === 10) add("failure.start", t + 5, { target: "db", failureId: "f1" });
    if (i === 10) add("component.state", t + 5, { source: "db", from: "healthy", to: "degraded" });
    if (i === 20) add("failure.end", t + 5, { target: "db", failureId: "f1" });
    if (i === 20) add("component.state", t + 5, { source: "db", from: "degraded", to: "healthy" });
    const ok = i < 10 || i > 20;
    add("call.complete", t + 30, {
      source: "api",
      target: "db",
      link: "l1",
      outcome: ok ? "ok" : "failed",
      reason: ok ? undefined : "timeout",
      durationMs: 29,
    });
    if (!ok) add("retry.scheduled", t + 30, { value: 10, attempt: 2 });
    add("queue.dispatch", t + 40, { source: "q", target: "w", value: 0, durationMs: 37 });
    add("request.end", t + 50 + i, {
      correlationId: `r${i}`,
      outcome: ok ? "ok" : "failed",
      durationMs: 50 + i,
    });
  }
  return events;
}

describe("metrics: incremental, snapshot and determinism", () => {
  it("computeMetrics with untilMs equals incremental observe + summarize", () => {
    const events = mixedRun();
    const options = { components: [{ id: "db", role: "db" as const }], bucketMs: 500 };
    for (const until of [0, 1234, 5000, 9999]) {
      const acc = createMetrics(options);
      for (const ev of events) if (ev.t <= until) observeEvent(acc, ev);
      expect(computeMetrics(events, { ...options, untilMs: until })).toEqual(
        summarizeMetrics(acc, until),
      );
    }
  });

  it("restores from a JSON snapshot with identical summaries", () => {
    const events = mixedRun();
    const half = Math.floor(events.length / 2);
    const acc = createMetrics({ bucketMs: 100 });
    for (const ev of events.slice(0, half)) observeEvent(acc, ev);
    const restored = JSON.parse(JSON.stringify(acc)) as typeof acc;
    const at = events[half - 1]?.t ?? 0;
    expect(summarizeMetrics(restored, at)).toEqual(summarizeMetrics(acc, at));
    for (const ev of events.slice(half)) {
      observeEvent(acc, ev);
      observeEvent(restored, ev);
    }
    expect(JSON.stringify(restored)).toBe(JSON.stringify(acc));
    expect(summarizeMetrics(restored, 10_000)).toEqual(summarizeMetrics(acc, 10_000));
  });

  it("summarizeMetrics does not mutate the accumulator", () => {
    const acc = createMetrics({ bucketMs: 1 });
    for (const ev of mixedRun()) observeEvent(acc, ev);
    const before = JSON.stringify(acc);
    summarizeMetrics(acc, 10_000);
    summarizeMetrics(acc, 5_000_000);
    expect(JSON.stringify(acc)).toBe(before);
  });

  it("is deterministic and finite", () => {
    const a = computeMetrics(mixedRun(), { untilMs: 10_000 });
    const b = computeMetrics(mixedRun(), { untilMs: 10_000 });
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    assertFinite(a);
    // failure.end at 5005; first request started after it is r21 (5250), ok at 5250 + 71.
    expect(a.failures.recoveryTimeMs.avg).toBe(316);
  });
});

describe("metrics: comparison", () => {
  function base(): SimulationMetrics {
    return computeMetrics(mixedRun(), { untilMs: 10_000 });
  }

  it("has a fixed row set and direction", () => {
    const rows = compareMetrics(base(), base());
    expect(rows.map((r) => r.key)).toEqual(COMPARISON_ROWS.map((r) => r.key));
    expect(rows.find((r) => r.key === "requests.successRate")?.direction).toBe("higher");
    expect(rows.find((r) => r.key === "requests.latency.p95")?.direction).toBe("lower");
    for (const r of rows) {
      if (r.a === null) expect(r.better).toBe("n/a");
      else expect(r.better).toBe("same");
    }
  });

  it("chooses the better side by direction and gives n/a for nulls", () => {
    const a = base();
    const b = structuredClone(a);
    b.requests.successRate = 0.99;
    b.requests.latency.p95 = (a.requests.latency.p95 ?? 0) + 100;
    b.calls.retries = a.calls.retries - 1;
    b.requests.total = a.requests.total + 5;
    b.failures.recoveryTimeMs.avg = null;
    const rows = Object.fromEntries(compareMetrics(a, b).map((r) => [r.key, r]));
    expect(rows["requests.successRate"]).toMatchObject({ b: 0.99, better: "b" });
    expect(rows["requests.latency.p95"]).toMatchObject({ delta: 100, better: "a" });
    expect(rows["calls.retries"]).toMatchObject({ delta: -1, better: "b" });
    expect(rows["requests.total"]).toMatchObject({ delta: 5, better: "n/a" });
    expect(rows["failures.recoveryTimeMs.avg"]).toMatchObject({
      b: null,
      delta: null,
      better: "n/a",
    });
    expect(rows["replicas.staleReadRatio"]).toMatchObject({ a: null, b: null, better: "n/a" });
    expect(rows["caches.hitRatio"]).toMatchObject({ a: 1, b: 1, delta: 0, better: "same" });
  });

  it("compares empty summaries without NaN", () => {
    const rows = compareMetrics(computeMetrics([]), computeMetrics([]));
    assertFinite(rows);
    expect(rows.find((r) => r.key === "requests.successRate")?.better).toBe("n/a");
    expect(rows.find((r) => r.key === "requests.total")?.better).toBe("same");
  });
});
