import { parseDescription } from "@archflow/scenario-synthesizer";
import {
  resolveScenarioConfig,
  scenarioById,
  Simulation,
  type SimulationConfigInput,
} from "../src/index.ts";

export function diagram(text: string) {
  const d = parseDescription(text);
  if (!d.ok || !d.document) throw new Error(JSON.stringify(d.errors));
  return d.document;
}

export function create(text: string, config: Partial<SimulationConfigInput> = {}): Simulation {
  const r = Simulation.create(diagram(text), {
    schema: "archflow.simulation/1",
    id: "t",
    name: "t",
    seed: 1,
    durationMs: 10_000,
    ...config,
  });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.simulation;
}

export function library(id: string, change: Partial<SimulationConfigInput> = {}): Simulation {
  const s = scenarioById(id)!;
  const doc = diagram(s.architecture);
  const r = Simulation.create(doc, { ...resolveScenarioConfig(s, doc.diagram.edges), ...change });
  if (!r.ok) throw new Error(`${id}: ${JSON.stringify(r.errors)}`);
  return r.simulation;
}

export function ran(sim: Simulation): Simulation {
  sim.run();
  return sim;
}
