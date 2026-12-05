import { describe, expect, it } from "vitest";
import type { SimEvent, SimEventType } from "../src/events.ts";
import {
  computeMetrics,
  createMetrics,
  MAX_BUCKETS,
  observeEvent,
  summarizeMetrics,
} from "../src/metrics.ts";
import { library, ran } from "./helpers.ts";

type Fields = Omit<Partial<SimEvent>, "id" | "seq" | "t" | "type">;

function recorder() {
  const events: SimEvent[] = [];
  const add = (type: SimEventType, t: number, fields: Fields = {}): void => {
    const seq = events.length;
    events.push({ id: `e${seq}`, seq, t, type, ...fields });
  };
  return { events, add };
}

const call = (callId: string, target = "db") => ({ source: "api", target, callId });

describe("metrics 3.1: component aggregation", () => {
  it("counts calls, staged timeouts, retries and throughput toward the target", () => {
    const { events, add } = recorder();
    add("call.send", 0, call("c1"));
    add("call.timeout", 10, { ...call("c1"), stage: "connect" });
    add("call.complete", 10, { ...call("c1"), outcome: "failed", reason: "timeout" });
    add("retry.scheduled", 10, call("c1"));
    add("call.send", 20, call("c1"));
    add("call.timeout", 30, { ...call("c1"), stage: "processing" });
    add("call.complete", 30, { ...call("c1"), outcome: "failed", reason: "timeout" });
    add("call.send", 40, call("c2"));
    add("call.timeout", 50, call("c2"));
    add("call.complete", 50, { ...call("c2"), outcome: "failed", reason: "timeout" });
    add("call.send", 60, call("c3"));
    add("call.complete", 70, { ...call("c3"), outcome: "ok", durationMs: 10 });
    const m = computeMetrics(events, { untilMs: 2000 });
    expect(m.components.db).toMatchObject({
      callsOk: 1,
      callsFailed: 3,
      timeouts: 3,
      connectTimeouts: 1,
      processingTimeouts: 1,
      retries: 1,
      throughputPerSec: 0.5,
      active: 0,
      peakActive: 1,
    });
    expect(m.calls).toMatchObject({ timeouts: 3, connectTimeouts: 1, processingTimeouts: 1 });
    expect(m.components.api).toMatchObject({ callsOk: 0, timeouts: 0, retries: 0, peakActive: 0 });
  });

  it("computes nearest-rank percentiles per component", () => {
    const { events, add } = recorder();
    for (let i = 100; i >= 1; i--) {
      add("call.complete", 0, { ...call(`c${i}`), outcome: "ok", durationMs: i });
      add("call.complete", 0, { ...call(`x${i}`, "pay"), outcome: "ok", durationMs: i * 2 });
    }
    const m = computeMetrics(events);
    expect(m.components.db?.latency).toEqual({ avg: 50.5, p50: 50, p95: 95, p99: 99 });
    expect(m.components.pay?.latency).toEqual({ avg: 101, p50: 100, p95: 190, p99: 198 });
  });

  it("tracks open attempts and ignores completions that were never sent", () => {
    const { events, add } = recorder();
    add("call.send", 0, call("c1"));
    add("call.send", 1, call("c2"));
    add("circuit.short_circuit", 2, call("c3"));
    add("call.complete", 2, { ...call("c3"), outcome: "failed", reason: "circuit_open" });
    add("bulkhead.rejected", 3, call("c4"));
    add("call.complete", 3, { ...call("c4"), outcome: "failed", reason: "bulkhead_full" });
    add("call.send", 4, call("c5"));
    add("call.complete", 5, { ...call("c1"), outcome: "ok" });
    const m = computeMetrics(events);
    expect(m.components.db).toMatchObject({ active: 2, peakActive: 3, callsFailed: 2 });
  });

  it("counts end-to-end requests at the entry component; shed ones are not active", () => {
    const { events, add } = recorder();
    add("request.start", 0, { source: "client", correlationId: "r1" });
    add("request.start", 1, { source: "client", correlationId: "r2" });
    add("request.shed", 2, { source: "client", correlationId: "r3" });
    add("request.end", 3, { source: "client", correlationId: "r1", outcome: "ok" });
    add("request.start", 4, { source: "client", correlationId: "r4" });
    add("request.end", 5, { source: "client", correlationId: "r2", outcome: "failed" });
    const m = computeMetrics(events);
    expect(m.active).toEqual({ current: 1, peak: 2, completed: 1, failed: 1 });
    expect(m.components.client).toMatchObject({
      requestsStarted: 3,
      requestsOk: 1,
      requestsFailed: 1,
      callsOk: 0,
      callsFailed: 0,
    });
  });
});

describe("metrics 3.1: empty states", () => {
  it("reports zeros", () => {
    const m = computeMetrics([], { components: [{ id: "db", role: "db" }] });
    expect(m.active).toEqual({ current: 0, peak: 0, completed: 0, failed: 0 });
    expect(m.componentSeries).toEqual({});
    expect(m.series.buckets[0]?.activeRequests).toBe(0);
    expect(m.components.db).toMatchObject({
      callsOk: 0,
      active: 0,
      peakActive: 0,
      requestsStarted: 0,
      throughputPerSec: null,
      latency: { avg: null, p50: null, p95: null, p99: null },
    });
  });
});

/** Two requests and two calls spanning silent buckets. */
function gapped(): SimEvent[] {
  const { events, add } = recorder();
  add("request.start", 100, { correlationId: "r1" });
  add("call.send", 100, call("c1"));
  add("request.start", 200, { correlationId: "r2" });
  add("call.send", 200, call("c2"));
  add("request.end", 3500, { correlationId: "r1", outcome: "ok" });
  add("call.complete", 3500, { ...call("c1"), outcome: "ok", durationMs: 3400 });
  add("request.end", 5500, { correlationId: "r2", outcome: "failed" });
  add("call.complete", 5500, { ...call("c2"), outcome: "failed", reason: "error" });
  return events;
}

describe("metrics 3.1: series", () => {
  it("carries active levels over silent buckets", () => {
    const m = computeMetrics(gapped(), { untilMs: 8000 });
    expect(m.series.buckets.map((b) => b.activeRequests)).toEqual([2, 2, 2, 2, 1, 1, 0, 0]);
    const db = m.componentSeries.db!;
    expect(db.map((b) => b.active)).toEqual([2, 2, 2, 2, 1, 1, 0, 0]);
    expect(db.map((b) => b.ok)).toEqual([0, 0, 0, 1, 0, 0, 0, 0]);
    expect(db.map((b) => b.failed)).toEqual([0, 0, 0, 0, 0, 1, 0, 0]);
    expect(db[3]?.avgLatencyMs).toBe(3400);
    expect(db[1]?.avgLatencyMs).toBeNull();
    expect(Object.keys(m.componentSeries)).toEqual(["db"]);
  });

  it("merges levels by maximum when widening", () => {
    const acc = createMetrics({ bucketMs: 10 });
    for (const ev of gapped()) observeEvent(acc, ev);
    const m = summarizeMetrics(acc, 8000);
    expect(m.series.bucketMs).toBe(20);
    const db = m.componentSeries.db!;
    expect(db).toHaveLength(m.series.buckets.length);
    expect(db.length).toBeLessThanOrEqual(MAX_BUCKETS);
    expect(db.reduce((s, b) => s + b.ok + b.failed, 0)).toBe(2);
    const at = (t: number) => [m.series.buckets[t / 20]?.activeRequests, db[t / 20]?.active];
    expect([at(0), at(200), at(2000), at(3500 - 20), at(4000), at(6000)]).toEqual([
      [0, 0],
      [2, 2],
      [2, 2],
      [2, 2],
      [1, 1],
      [0, 0],
    ]);
  });

  it("widens at summary time too, without mutating the accumulator", () => {
    const acc = createMetrics();
    for (const ev of gapped()) observeEvent(acc, ev);
    const before = JSON.stringify(acc);
    const m = summarizeMetrics(acc, 1_000_000);
    expect(m.series.bucketMs).toBe(2000);
    expect(m.componentSeries.db).toHaveLength(500);
    expect(m.componentSeries.db!.slice(0, 4).map((b) => b.active)).toEqual([2, 2, 1, 0]);
    expect(m.series.buckets.slice(0, 4).map((b) => b.activeRequests)).toEqual([2, 2, 1, 0]);
    expect(JSON.stringify(acc)).toBe(before);
  });
});

describe("metrics 3.1: real runs", () => {
  for (const id of ["circuit-breaker", "retry-backoff", "queue-saturation", "database-outage"]) {
    it(`${id}: incremental, replayed and repeated results agree`, () => {
      const sim = ran(library(id));
      const m = sim.metrics();
      expect(m).toEqual(ran(library(id)).metrics());
      const history = sim.events();
      const components = Object.entries(m.components).map(([c, x]) => ({ id: c, role: x.role! }));
      const replayed = computeMetrics(history, { components, untilMs: m.elapsedMs });
      expect(replayed).toEqual(m);

      const half = history.length >> 1;
      const first = createMetrics({ components });
      for (const ev of history.slice(0, half)) observeEvent(first, ev);
      const restored = JSON.parse(JSON.stringify(first)) as typeof first;
      for (const ev of history.slice(half)) observeEvent(restored, ev);
      expect(summarizeMetrics(restored, m.elapsedMs)).toEqual(m);

      const all = Object.values(m.components);
      const sum = (f: (c: (typeof all)[number]) => number) => all.reduce((s, c) => s + f(c), 0);
      expect(sum((c) => c.callsOk)).toBe(m.calls.ok);
      expect(sum((c) => c.callsFailed)).toBe(m.calls.failed);
      expect(sum((c) => c.timeouts)).toBe(m.calls.timeouts);
      expect(sum((c) => c.retries)).toBe(m.calls.retries);
      expect(sum((c) => c.requestsStarted)).toBe(m.requests.total);
      expect(m.active.current).toBe(m.requests.inFlight);
      expect(Math.max(...m.series.buckets.map((b) => b.activeRequests))).toBe(m.active.peak);
      for (const [c, row] of Object.entries(m.componentSeries)) {
        expect(row).toHaveLength(m.series.buckets.length);
        expect(Math.max(...row.map((b) => b.active))).toBe(m.components[c]!.peakActive);
        expect(row.reduce((s, b) => s + b.ok, 0)).toBe(m.components[c]!.callsOk);
      }
    });
  }
});
