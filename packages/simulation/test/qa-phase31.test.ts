/** QA: seeded random runs over the phase 3.1 options, plus targeted edge cases. */
import { describe, expect, it } from "vitest";
import type { SimulationConfigInput, Simulation } from "../src/index.ts";
import type { RunState } from "../src/state.ts";
import { create } from "./helpers.ts";

const TOPOLOGIES = [
  "User -> API\nAPI -> Profile\nAPI -> Search\nProfile -> Redis Cache\nProfile -> DB\nSearch -> DB\nSearch -> Redis Cache\nDB -> Read Replica",
  "User -> API\nAPI -> Redis Cache\nAPI -> Products DB\nAPI -> Billing\nAPI -> Job Queue\nJob Queue -> Worker\nWorker -> Redis Cache\nWorker -> Products DB\nWorker -> Billing",
  "User -> API\nAPI -> Redis Cache\nAPI -> Search\nRedis Cache -> Products DB\nSearch -> Products DB",
  "User -> API\nAdmin -> API\nAdmin -> Billing\nAPI -> Billing\nAPI -> Ledger\nBilling -> Ledger\nLedger -> API\nBilling -> Event Topic\nLedger -> Event Topic\nEvent Topic -> Email\nEvent Topic -> Audit\nEmail -> Mailer\nEmail -> Audit",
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
  const g = generator(n * 104729 + 3);
  const text = TOPOLOGIES[n % TOPOLOGIES.length]!;
  const probe = create(text);
  const halfOpenTrials = g.int(1, 3);
  const policy = () => ({
    ...g.maybe(0.4, () => ({ timeoutMs: g.pick([30, 100, 400, 2000]) })),
    ...g.maybe(0.4, () => ({ connectTimeoutMs: g.pick([5, 25, 60, 300]) })),
    ...g.maybe(0.4, () => ({ processingTimeoutMs: g.pick([5, 50, 200, 1000]) })),
    ...g.maybe(0.5, () => ({
      retry: {
        maxAttempts: g.int(1, 4),
        baseMs: g.int(0, 100),
        retryOn: ["timeout" as const, "error" as const, "rejected" as const],
      },
    })),
    ...g.maybe(0.3, () => ({
      circuitBreaker: { minimumCalls: g.int(1, 6), openMs: g.int(50, 1500), halfOpenTrials },
    })),
    ...g.maybe(0.3, () => ({ bulkhead: { maxConcurrent: g.int(1, 5) } })),
    ...g.maybe(0.25, () => ({ optional: true })),
  });
  const components: NonNullable<SimulationConfigInput["components"]> = {};
  for (const c of probe.topology.components) {
    if (c.role === "client") continue;
    components[c.id] = {
      ...g.maybe(0.7, () => ({ dispatch: "parallel" as const })),
      ...g.maybe(0.5, () => ({ concurrency: g.int(1, 4), waitLimit: g.int(0, 10) })),
      ...g.maybe(0.5, () => ({ serviceMs: g.int(0, 150), jitterMs: g.int(0, 50) })),
      ...(c.role === "queue"
        ? {
            queue: {
              capacity: g.int(1, 8),
              overflow: g.pick(["reject", "drop_newest", "drop_oldest", "block"] as const),
              delivery: text.includes("Email ->") ? ("fanout" as const) : ("competing" as const),
              maxDeliveries: g.int(1, 3),
            },
          }
        : {}),
      ...(c.role === "cache"
        ? {
            cache: {
              ttlMs: g.int(20, 1000),
              prewarm: g.next() < 0.5,
              mitigation: g.pick(["none", "coalesce", "stale_while_revalidate"] as const),
              invalidations: [{ atMs: g.int(0, 4000) }],
            },
          }
        : {}),
    };
  }
  const targets = probe.topology.components.filter((c) => c.role !== "client").map((c) => c.id);
  const failures = Array.from({ length: g.int(0, 4) }, (_, i) => ({
    id: `f${i}`,
    target: g.pick(targets),
    type: g.pick([
      "unavailable",
      "latency",
      "intermittent",
      "error",
      "network",
      "saturation",
      "connection_exhaustion",
    ] as const),
    startMs: g.int(0, 4000),
    durationMs: g.int(1, 3000),
  }));
  const links: NonNullable<SimulationConfigInput["links"]> = {};
  for (const l of probe.topology.links) if (g.next() < 0.5) links[l.id] = policy();
  return create(text, {
    seed: n,
    durationMs: 600_000,
    traffic: {
      ...(text.includes("Admin") ? { entries: ["user", "admin"] } : {}),
      ratePerSec: g.int(1, 60),
      pattern: g.pick(["fixed", "burst"] as const),
      burstSize: g.int(1, 30),
      burstEveryMs: g.int(100, 1500),
      writeRatio: g.next() * 0.7,
      keys: g.int(1, 3),
      hotKeyShare: g.next(),
      stopAtMs: 5000,
    },
    network: { latencyMs: g.pick([0, 5, 20]), jitterMs: g.pick([0, 10]) },
    resilience: policy(),
    links,
    components,
    failures,
  });
}

const runState = (sim: Simulation): RunState =>
  (JSON.parse(sim.snapshot()) as { run: RunState }).run;

function leaks(sim: Simulation): string[] {
  const r = runState(sim);
  const out: string[] = [];
  if (sim.inFlightRequests) out.push(`requests ${sim.inFlightRequests}`);
  if (Object.keys(r.works).length) out.push(`works ${JSON.stringify(Object.values(r.works)[0])}`);
  if (Object.keys(r.calls).length) out.push(`calls ${Object.keys(r.calls).length}`);
  if (r.inFlightCalls) out.push(`inFlightCalls ${r.inFlightCalls}`);
  for (const [k, v] of Object.entries(r.bulkheads)) if (v) out.push(`bulkhead ${k} ${v}`);
  for (const [k, c] of Object.entries(r.caches))
    if (Object.keys(c.filling).length || Object.keys(c.waiting).length)
      out.push(`cache ${k} ${JSON.stringify([c.filling, c.waiting])}`);
  for (const [k, c] of Object.entries(r.components))
    if (c.busy || c.waiting.length) out.push(`component ${k} ${c.busy}/${c.waiting.length}`);
  for (const [k, q] of Object.entries(r.queues))
    if (q.blocked.length || Object.values(q.lanes).some((l) => l.length)) out.push(`queue ${k}`);
  for (const [k, b] of Object.entries(r.breakers))
    if (b.phase === "half_open") out.push(`breaker ${k} ${JSON.stringify(b)}`);
  const ev = sim.events();
  const count = (t: string) => ev.filter((e) => e.type === t).length;
  if (!sim.historyTruncated && count("request.start") !== count("request.end"))
    out.push(`start ${count("request.start")} end ${count("request.end")}`);
  return out;
}

describe("phase 3.1 random runs", () => {
  it("drain completely with entries, parallel dispatch and staged timeouts", () => {
    const bad: string[] = [];
    for (let n = 0; n < 600; n++) {
      try {
        const sim = randomRun(n);
        sim.run();
        const l = leaks(sim).filter((x) => !x.startsWith("breaker"));
        if (l.length || sim.limitReached)
          bad.push(`seed ${n}: ${sim.limitReached} ${l.join("; ")}`);
      } catch (e) {
        bad.push(`seed ${n}: ${(e as Error).stack?.slice(0, 600)}`);
      }
    }
    expect(bad.slice(0, 8)).toEqual([]);
  }, 120_000);

  it("are identical when stepped, batched and restored from a snapshot", () => {
    const bad: number[] = [];
    for (let n = 0; n < 80; n++) {
      const whole = randomRun(n);
      whole.run();
      const parts = randomRun(n);
      parts.start();
      for (let t = 137; t < 9000; t += 137) {
        parts.advanceTo(t, 7);
        parts.advanceTo(t);
        const copy = parts.snapshot();
        parts.reset();
        parts.restore(copy);
      }
      parts.run();
      if (JSON.stringify(whole.events()) !== JSON.stringify(parts.events())) bad.push(n);
    }
    expect(bad).toEqual([]);
  }, 120_000);
});
