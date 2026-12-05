import { describe, expect, it } from "vitest";
import { type SimEvent, type SimulationConfigInput, type Simulation } from "../src/index.ts";
import { create, diagram, ran } from "./helpers.ts";
import { Simulation as Engine } from "../src/index.ts";

const FAN = [
  "Client -> API Gateway",
  "API Gateway -> Order Service",
  "Order Service -> Payment Service",
  "Order Service -> Inventory Service",
  "Order Service -> Mail Service",
].join("\n");

const ONE: Partial<SimulationConfigInput> = {
  durationMs: 5000,
  traffic: { ratePerSec: 1, stopAtMs: 500 },
  network: { latencyMs: 10 },
};

const parallel = (
  extra: Partial<SimulationConfigInput> = {},
  services: Record<string, number> = { "payment-service": 100, "inventory-service": 200 },
): Simulation =>
  ran(
    create(FAN, {
      ...ONE,
      components: {
        "order-service": { dispatch: "parallel", serviceMs: 10 },
        ...Object.fromEntries(Object.entries(services).map(([k, v]) => [k, { serviceMs: v }])),
      },
      ...extra,
    }),
  );

const of = (sim: Simulation, type: SimEvent["type"], match: Partial<SimEvent> = {}): SimEvent[] =>
  sim
    .events()
    .filter(
      (e) =>
        e.type === type && Object.entries(match).every(([k, v]) => e[k as keyof SimEvent] === v),
    );

const link = (sim: Simulation, from: string, to: string): string =>
  sim.topology.links.find((l) => l.from === from && l.to === to)!.id;

const end = (sim: Simulation): SimEvent => of(sim, "request.end")[0]!;

const down = (target: string) => ({
  id: `d-${target}`,
  target,
  type: "error" as const,
  startMs: 0,
});

describe("parallel fan-out", () => {
  it("sends every dependency at once and waits for the slowest", () => {
    const sim = parallel();
    const sends = of(sim, "call.send", { source: "order-service" });
    expect(sends.map((e) => e.target)).toEqual([
      "payment-service",
      "inventory-service",
      "mail-service",
    ]);
    expect(new Set(sends.map((e) => e.t)).size).toBe(1);
    const done = of(sim, "call.complete", { source: "order-service" }).map((e) => e.target);
    expect(done).toEqual(["mail-service", "payment-service", "inventory-service"]);
    expect(end(sim).outcome).toBe("ok");
    // the same work one after another takes longer
    const sequential = ran(
      create(FAN, {
        ...ONE,
        components: {
          "order-service": { serviceMs: 10 },
          "payment-service": { serviceMs: 100 },
          "inventory-service": { serviceMs: 200 },
        },
      }),
    );
    expect(end(sequential).durationMs! - end(sim).durationMs!).toBeGreaterThanOrEqual(150);
  });

  it("keeps the correlation id and records which call each call was made for", () => {
    const sim = parallel();
    const into = of(sim, "call.send", { target: "order-service" })[0]!;
    for (const e of of(sim, "call.send", { source: "order-service" })) {
      expect(e.correlationId).toBe(into.correlationId);
      expect(e.parentCallId).toBe(into.callId);
    }
    expect(into.parentCallId).toBeDefined();
    expect(of(sim, "call.send", { source: "client" })[0]!.parentCallId).toBeUndefined();
  });

  it.each([
    ["one", ["payment-service"]],
    ["several", ["payment-service", "inventory-service"]],
  ])("fails the request after %s required dependency failed, once all answered", (_, broken) => {
    const sim = parallel({ failures: broken.map(down) });
    expect(end(sim).outcome).toBe("failed");
    expect(of(sim, "request.end")).toHaveLength(1);
    expect(of(sim, "call.complete", { source: "order-service" })).toHaveLength(3);
    expect(of(sim, "call.late")).toHaveLength(0);
    expect(sim.inFlightRequests).toBe(0);
  });

  it("succeeds when only an optional dependency fails (partial failure)", () => {
    const probe = create(FAN, ONE);
    const mail = link(probe, "order-service", "mail-service");
    const sim = parallel({
      links: { [mail]: { optional: true } },
      failures: [down("mail-service")],
    });
    expect(of(sim, "call.complete", { target: "mail-service" })[0]!.outcome).toBe("failed");
    expect(end(sim).outcome).toBe("ok");
  });

  it("times out one branch while the others succeed", () => {
    const probe = create(FAN, ONE);
    const slow = link(probe, "order-service", "inventory-service");
    const sim = parallel({ links: { [slow]: { timeoutMs: 60 } } }, { "inventory-service": 400 });
    expect(of(sim, "call.timeout", { target: "inventory-service" })).toHaveLength(1);
    expect(of(sim, "call.complete", { target: "payment-service" })[0]!.outcome).toBe("ok");
    expect(end(sim)).toMatchObject({ outcome: "failed", reason: "dependency" });
    expect(sim.inFlightRequests).toBe(0);
  });

  it("is deterministic however the run is split", () => {
    const config = { failures: [{ ...down("mail-service"), probability: 0.5 }] };
    const whole = parallel(config);
    const stepped = create(FAN, {
      ...ONE,
      components: {
        "order-service": { dispatch: "parallel", serviceMs: 10 },
        "payment-service": { serviceMs: 100 },
        "inventory-service": { serviceMs: 200 },
      },
      ...config,
    });
    while (stepped.status !== "finished") stepped.step(1);
    expect(stepped.events()).toEqual(whole.events());
  });

  it("stops at a cycle in the diagram", () => {
    const sim = ran(
      create(
        "Client -> A Service\nA Service -> B Service\nB Service -> A Service\nB Service -> C Service",
        {
          ...ONE,
          components: { "b-service": { dispatch: "parallel" } },
        },
      ),
    );
    expect(end(sim).outcome).toBe("ok");
    expect(of(sim, "call.send", { source: "b-service", target: "a-service" })).toHaveLength(0);
  });
});

describe("multiple entry components", () => {
  const TWO = "Web Gateway -> Order Service\nMobile Gateway -> Order Service";

  it("takes requests in turn and traces each to its entry", () => {
    const sim = ran(
      create(TWO, {
        durationMs: 5000,
        traffic: { ratePerSec: 2, entries: ["web-gateway", "mobile-gateway"] },
      }),
    );
    const starts = of(sim, "request.start").map((e) => e.source);
    expect(starts.slice(0, 4)).toEqual([
      "web-gateway",
      "mobile-gateway",
      "web-gateway",
      "mobile-gateway",
    ]);
    expect(of(sim, "request.end").every((e) => e.outcome === "ok")).toBe(true);
    expect(sim.entries).toHaveLength(2);
  });

  it.each([
    [{ entries: ["web-gateway", "nobody"] }, "sim.unknown_component"],
    [{ entries: ["web-gateway", "web-gateway"] }, "sim.entry_conflict"],
    [{ entries: ["web-gateway"], entry: "mobile-gateway" }, "sim.entry_conflict"],
    [{ entries: ["order-service"] }, "sim.entry_no_route"],
    [{ entries: [] }, "sim.schema.too_small"],
  ])("rejects %j", (traffic, code) => {
    const r = Engine.create(diagram(TWO), {
      schema: "archflow.simulation/1",
      id: "t",
      name: "t",
      seed: 1,
      durationMs: 5000,
      traffic,
    });
    expect(!r.ok && r.errors.map((e) => e.code)).toContain(code);
  });
});

describe("connect and processing timeouts", () => {
  const PAIR = "Client -> Api Service";
  const one = (
    policy: NonNullable<SimulationConfigInput["resilience"]>,
    api: NonNullable<SimulationConfigInput["components"]>[string] = { serviceMs: 100 },
    extra: Partial<SimulationConfigInput> = {},
  ): Simulation =>
    ran(create(PAIR, { ...ONE, resilience: policy, components: { "api-service": api }, ...extra }));

  it("connects and processes within both limits", () => {
    const sim = one({ connectTimeoutMs: 50, processingTimeoutMs: 200 });
    expect(of(sim, "call.timeout")).toHaveLength(0);
    expect(of(sim, "call.connected")[0]).toMatchObject({ durationMs: 10 });
    expect(end(sim).outcome).toBe("ok");
  });

  it("times out connecting when the network is slower than the limit", () => {
    const sim = one({ connectTimeoutMs: 5, processingTimeoutMs: 200 });
    expect(of(sim, "call.timeout")[0]).toMatchObject({ stage: "connect", durationMs: 5 });
    expect(of(sim, "call.arrive")).toHaveLength(0);
    expect(end(sim)).toMatchObject({ outcome: "failed", reason: "timeout" });
  });

  it("times out connecting while waiting for a worker and withdraws the waiting call", () => {
    const sim = one(
      { connectTimeoutMs: 100 },
      { serviceMs: 2000, concurrency: 1 },
      { traffic: { ratePerSec: 10, stopAtMs: 150 } },
    );
    expect(of(sim, "call.queued")).toHaveLength(1);
    expect(of(sim, "call.timeout")).toHaveLength(1);
    expect(of(sim, "call.cancelled")).toHaveLength(1);
    // the withdrawn call is never worked on
    expect(of(sim, "call.reply")).toHaveLength(1);
    expect(sim.inFlightRequests).toBe(0);
  });

  it("fails before the connect limit when the callee refuses", () => {
    const sim = one(
      { connectTimeoutMs: 500 },
      { serviceMs: 10 },
      {
        failures: [{ id: "d", target: "api-service", type: "unavailable", startMs: 0 }],
      },
    );
    expect(of(sim, "call.timeout")).toHaveLength(0);
    expect(end(sim)).toMatchObject({ outcome: "failed", reason: "unavailable" });
  });

  it("times out processing; the answer arrives late and is ignored", () => {
    const sim = one({ connectTimeoutMs: 50, processingTimeoutMs: 60 });
    expect(of(sim, "call.timeout")[0]).toMatchObject({ stage: "processing", durationMs: 70 });
    expect(of(sim, "call.late")).toHaveLength(1);
    expect(sim.inFlightRequests).toBe(0);
  });

  it.each([
    ["connect", { connectTimeoutMs: 5 }],
    ["processing", { processingTimeoutMs: 50 }],
  ] as const)("retries after a %s timeout and counts it toward the breaker", (stage, limits) => {
    const sim = one(
      {
        ...limits,
        retry: { maxAttempts: 3, backoff: "fixed", baseMs: 10 },
        circuitBreaker: { minimumCalls: 3, failureRate: 1, openMs: 1000 },
      },
      { serviceMs: 200 },
    );
    expect(of(sim, "call.timeout").map((e) => [e.stage, e.attempt])).toEqual([
      [stage, 1],
      [stage, 2],
      [stage, 3],
    ]);
    expect(of(sim, "retry.exhausted")).toHaveLength(1);
    expect(of(sim, "circuit.transition")[0]).toMatchObject({ to: "open" });
    expect(sim.metrics().calls[`${stage}Timeouts`]).toBe(3);
  });

  it("detects a lost call by the connect timeout", () => {
    const sim = one(
      { connectTimeoutMs: 100 },
      { serviceMs: 10 },
      {
        failures: [{ id: "n", target: "api-service", type: "network", startMs: 0, probability: 1 }],
      },
    );
    expect(of(sim, "call.lost")).toHaveLength(1);
    expect(of(sim, "call.timeout")[0]).toMatchObject({ stage: "connect" });
    expect(sim.inFlightRequests).toBe(0);
  });

  it("restores a snapshot taken while a stage timer runs", () => {
    const make = (): Simulation =>
      create(PAIR, {
        ...ONE,
        resilience: { processingTimeoutMs: 60 },
        components: { "api-service": { serviceMs: 100 } },
      });
    const first = make();
    first.start();
    first.advanceTo(30);
    const second = make();
    expect(second.restore(first.snapshot()).ok).toBe(true);
    first.run();
    second.run();
    expect(second.events()).toEqual(first.events());
    expect(of(second, "call.timeout")).toHaveLength(1);
  });
});
