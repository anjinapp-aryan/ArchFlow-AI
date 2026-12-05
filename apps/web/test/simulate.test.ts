import { describe, expect, it } from "vitest";
import { resolveScenarioConfig, scenarioById } from "@archflow/simulation";
import { prepare } from "../src/pipeline.ts";
import {
  comparisonWarnings,
  customConfig,
  headline,
  inspect,
  runSimulation,
  withPreset,
  type RunResult,
} from "../src/simulate-model.ts";

const measure = (label: string, px: number): number => label.length * px * 0.6;

async function docOf(id: string) {
  const s = scenarioById(id)!;
  const p = await prepare("text", s.architecture, {}, measure);
  if (!p.ok) throw new Error(JSON.stringify(p.issues));
  return { s, doc: p.document };
}

async function run(
  id: string,
  seed?: number,
): Promise<{ result: RunResult; doc: Awaited<ReturnType<typeof docOf>>["doc"] }> {
  const { s, doc } = await docOf(id);
  const config = resolveScenarioConfig(s, doc.diagram.edges);
  const out = await runSimulation(doc, { ...config, ...(seed ? { seed } : {}) });
  if (!out?.ok) throw new Error(JSON.stringify(out));
  return { result: out.result, doc };
}

describe("simulate tab model", () => {
  it("runs a library scenario on the architecture the application itself builds", async () => {
    const { result } = await run("database-outage");
    expect(result.metrics.requests.failed).toBeGreaterThan(0);
    expect(headline(result.metrics).map(([k]) => k)).toContain("Recovery time");
  });

  it("can be cancelled between batches", async () => {
    const { s, doc } = await docOf("cache-stampede");
    const config = { ...resolveScenarioConfig(s, doc.diagram.edges), durationMs: 600_000 };
    let batches = 0;
    const out = await runSimulation(doc, config, {
      pause: async () => void batches++,
      cancelled: () => batches >= 2,
    });
    expect(out).toBeUndefined();
    expect(batches).toBe(2);
  });

  it("reports invalid configurations with stable codes", async () => {
    const { doc } = await docOf("healthy");
    const out = await runSimulation(doc, { ...customConfig(), durationMs: 5 });
    expect(out && !out.ok && out.errors[0]!.code).toMatch(/^sim\.schema/);
  });

  it("shows only the figures that belong to a component's role, at the chosen instant", async () => {
    const { result, doc } = await run("database-outage");
    const during = inspect(doc, result, "orders-db", 8000)!;
    expect(during.role).toBe("db");
    expect(Object.fromEntries(during.facts)["State"]).toBe("unavailable");
    expect(during.facts.map(([k]) => k)).not.toContain("Hit ratio");
    const before = inspect(doc, result, "orders-db", 4000)!;
    expect(Object.fromEntries(before.facts)["State"]).toBe("healthy");
  });

  it("warns when two runs are not comparable", async () => {
    const a = await run("queue-healthy");
    const b = await run("queue-healthy", 99);
    const c = await run("database-outage");
    expect(comparisonWarnings(a.result, a.result)).toEqual([]);
    expect(comparisonWarnings(a.result, b.result)).toEqual(["The runs use different seeds."]);
    expect(comparisonWarnings(a.result, c.result)).toContain(
      "The two runs use different architectures.",
    );
  });

  it("applies traffic presets without keeping a stale spike", () => {
    const spike = withPreset(customConfig(), "spike");
    expect(spike.traffic?.pattern).toBe("spike");
    expect(withPreset(spike, "low").traffic).toMatchObject({ pattern: "fixed", ratePerSec: 2 });
  });
});
