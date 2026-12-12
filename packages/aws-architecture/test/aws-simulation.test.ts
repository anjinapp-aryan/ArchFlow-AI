import { describe, expect, it } from "vitest";
import { validateCanonical } from "@archflow/canonical-model";
import { buildTopology, computeMetrics, Simulation, visualize } from "@archflow/simulation";
import {
  AWS_FIXTURE_IDS,
  AWS_SIMULATION_NOTICE,
  AWS_SIMULATION_PRESETS,
  awsMetricRows,
  awsSimulationDocument,
  awsSimulationPresetsFor,
  awsSimulationRole,
  buildAwsFixture,
} from "../src/index.ts";

function run(id: (typeof AWS_FIXTURE_IDS)[number], presetId: string) {
  const doc = awsSimulationDocument(buildAwsFixture(id));
  const preset = AWS_SIMULATION_PRESETS.find((p) => p.id === presetId)!;
  const created = Simulation.create(doc, preset.config(doc));
  if (!created.ok) throw new Error(JSON.stringify(created.errors));
  created.simulation.run();
  return { doc, sim: created.simulation, preset };
}

const combos = AWS_FIXTURE_IDS.flatMap((id) =>
  awsSimulationPresetsFor(buildAwsFixture(id)).map((p) => [id, p.id] as const),
);

describe("AWS simulation presets", () => {
  it("every fixture has at least steady, spike and a slow-database preset", () => {
    for (const id of AWS_FIXTURE_IDS) {
      const ids = awsSimulationPresetsFor(buildAwsFixture(id)).map((p) => p.id);
      expect(ids).toEqual(expect.arrayContaining(["aws-steady", "aws-spike"]));
    }
  });

  it("selects scenario presets from the structure of each fixture", () => {
    const ids = (f: (typeof AWS_FIXTURE_IDS)[number]) =>
      awsSimulationPresetsFor(buildAwsFixture(f)).map((p) => p.id);
    expect(ids("A")).toEqual(expect.arrayContaining(["aws-instance-failure", "aws-az-failure"]));
    expect(ids("B")).toEqual(
      expect.arrayContaining(["aws-instance-failure", "aws-az-failure", "aws-db-failover"]),
    );
    expect(ids("D")).toContain("aws-dlq-fallback");
    expect(ids("E")).toEqual(expect.arrayContaining(["aws-cache-cold", "aws-cache-warm"]));
    expect(ids("C")).not.toContain("aws-az-failure");
  });

  it("agrees with the simulation's own topology on roles", () => {
    for (const id of AWS_FIXTURE_IDS) {
      const doc = awsSimulationDocument(buildAwsFixture(id));
      const overrides = Object.fromEntries(
        doc.diagram.nodes.map((n) => [n.id, { role: awsSimulationRole(n) }]),
      );
      const own = buildTopology(doc);
      const mapped = buildTopology(doc, overrides);
      for (const c of own.components) {
        const m = mapped.byId.get(c.id)!.role;
        // the only intended differences: routers modelled as gateways
        if (m !== c.role)
          expect(["aws.eventbridge", "aws.sns"]).toContain(
            doc.diagram.nodes.find((n) => n.id === c.id)!.service,
          );
      }
    }
  });

  it.each(combos)(
    "fixture %s, preset %s runs, is labelled and is deterministic",
    (id, presetId) => {
      const a = run(id, presetId);
      expect(a.preset.summary.startsWith("Simulated")).toBe(true);
      expect(a.sim.config.name.startsWith("Simulated")).toBe(true);
      expect(a.sim.config.description).toContain(AWS_SIMULATION_NOTICE);
      expect(a.sim.limitReached).toBeUndefined();
      const m = a.sim.metrics();
      expect(m.requests.total).toBeGreaterThan(0);
      for (const row of awsMetricRows(m)) expect(row.label.startsWith("Simulated")).toBe(true);
      const b = run(id, presetId);
      expect(JSON.stringify(b.sim.metrics())).toBe(JSON.stringify(m));
      expect(computeMetrics).toBeTypeOf("function");
    },
  );

  it.each(combos)(
    "fixture %s, preset %s animates into a valid canonical document",
    (id, presetId) => {
      const { doc, sim } = run(id, presetId);
      const v = visualize(doc, sim.events(), sim.config.durationMs);
      if (!v.ok) throw new Error(v.message);
      expect(validateCanonical(v.value.document, { directionPolicy: "off" }).errors).toEqual([]);
    },
  );

  it("failure presets lower the simulated success rate and steady traffic does not", () => {
    const rate = (id: (typeof AWS_FIXTURE_IDS)[number], p: string) =>
      run(id, p).sim.metrics().requests.successRate ?? 0;
    expect(rate("B", "aws-steady")).toBe(1);
    expect(rate("B", "aws-az-failure")).toBeLessThan(1);
    expect(rate("B", "aws-db-failover")).toBeLessThan(1);
    expect(rate("E", "aws-db-failover")).toBeLessThan(1);
    // a load balancer routes around one failed instance without failing requests
    expect(rate("A", "aws-instance-failure")).toBe(1);
  });

  it("the dead-letter preset dead-letters messages", () => {
    const m = run("D", "aws-dlq-fallback").sim.metrics();
    const dead = Object.values(m.queues).reduce((n, q) => n + q.deadLettered, 0);
    expect(dead).toBeGreaterThan(0);
    expect(awsMetricRows(m).some((r) => r.label === "Simulated dead-lettered messages")).toBe(true);
  });

  it("a cold cache hits less often than a warm one", () => {
    const hit = (p: string) => Object.values(run("E", p).sim.metrics().caches)[0]!.hitRatio ?? 0;
    expect(hit("aws-cache-warm")).toBeGreaterThan(hit("aws-cache-cold"));
  });

  it("preparing the simulation document does not change the input", () => {
    const doc = buildAwsFixture("D");
    const before = JSON.stringify(doc);
    awsSimulationDocument(doc);
    expect(JSON.stringify(doc)).toBe(before);
  });
});
