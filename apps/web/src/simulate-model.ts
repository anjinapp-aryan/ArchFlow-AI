/**
 * Pure logic of the Simulate tab (no DOM, unit tested in Node): a default configuration for a
 * diagram, running in batches, what the inspector shows at an instant, and run comparison.
 */
import type { CanonicalDocument } from "@archflow/canonical-model";
import {
  buildTopology,
  compareMetrics,
  computeMetrics,
  explainEvent,
  Simulation,
  type FailureType,
  type MetricComparisonRow,
  type SimEvent,
  type SimIssue,
  type SimulationConfigInput,
  type SimulationMetrics,
} from "@archflow/simulation";

export const TRAFFIC_PRESETS: Record<string, { label: string; ratePerSec: number; spike?: true }> =
  {
    low: { label: "Low traffic", ratePerSec: 2 },
    normal: { label: "Normal traffic", ratePerSec: 10 },
    high: { label: "High traffic", ratePerSec: 60 },
    spike: { label: "Traffic spike", ratePerSec: 10, spike: true },
  };

export const FAILURE_LABELS: Record<FailureType, string> = {
  unavailable: "Unavailable (down)",
  latency: "Added latency (ms)",
  intermittent: "Intermittent errors",
  error: "Error responses",
  network: "Network failure",
  saturation: "Saturation (capacity left, 0-1)",
  connection_exhaustion: "Connection exhaustion (connections left)",
  degraded: "Degraded (times slower)",
  replica_lag: "Replica lag (added ms)",
};

export function customConfig(): SimulationConfigInput {
  return {
    schema: "archflow.simulation/1",
    id: "custom",
    name: "Custom simulation",
    seed: 1,
    durationMs: 20_000,
    traffic: { ratePerSec: 5 },
  };
}

export const withPreset = (c: SimulationConfigInput, preset: string): SimulationConfigInput => {
  const p = TRAFFIC_PRESETS[preset];
  if (!p) return c;
  const traffic = { ...c.traffic, ratePerSec: p.ratePerSec, pattern: "fixed" as const };
  delete traffic.spike;
  return { ...c, traffic: p.spike ? { ...traffic, pattern: "spike" as const } : traffic };
};

export interface RunResult {
  config: Simulation["config"];
  metrics: SimulationMetrics;
  events: readonly SimEvent[];
  componentIds: string[];
  /** Identifies the architecture, so unlike runs can be flagged. */
  architecture: string;
  limit?: string;
  historyTruncated: boolean;
}

const BATCH = 20_000;

/**
 * Run a configuration to its end in batches, yielding between them so the page stays usable.
 * Resolves to undefined when cancelled. The result does not depend on the batch boundaries.
 */
export async function runSimulation(
  doc: CanonicalDocument,
  config: unknown,
  options: {
    cancelled?: () => boolean;
    progress?: (fraction: number) => void;
    pause?: () => Promise<void>;
  } = {},
): Promise<{ ok: true; result: RunResult } | { ok: false; errors: SimIssue[] } | undefined> {
  const created = Simulation.create(doc, config);
  if (!created.ok) return created;
  const sim = created.simulation;
  const pause = options.pause ?? (() => new Promise<void>((r) => setTimeout(r)));
  sim.start();
  while (sim.status === "running") {
    sim.advanceTo(sim.config.durationMs, BATCH);
    options.progress?.(sim.now / sim.config.durationMs);
    if (sim.status === "running") await pause();
    if (options.cancelled?.()) {
      sim.stop();
      return undefined;
    }
  }
  return { ok: true, result: toResult(sim) };
}

/** What to tell the user about a limit the run hit. */
export function limitNote(limit: string | undefined): string {
  if (!limit) return "";
  if (limit === "sim.limit_in_flight")
    return "Some requests were shed: too many calls were in flight.";
  return `Stopped early: ${limit}.`;
}

/** What the run has recorded so far. */
export function toResult(sim: Simulation): RunResult {
  return {
    config: sim.config,
    metrics: sim.metrics(),
    events: sim.events(),
    componentIds: sim.topology.components.map((c) => c.id),
    architecture: JSON.stringify([
      sim.topology.components.map((c) => c.id),
      sim.topology.links.map((l) => [l.from, l.to]),
    ]),
    ...(sim.limitReached ? { limit: sim.limitReached } : {}),
    historyTruncated: sim.historyTruncated,
  };
}

/** Why two runs may not be comparable; empty when they differ only in what is being tested. */
export function comparisonWarnings(a: RunResult, b: RunResult): string[] {
  const out: string[] = [];
  if (a.architecture !== b.architecture) out.push("The two runs use different architectures.");
  if (a.config.durationMs !== b.config.durationMs) out.push("The runs have different durations.");
  if (a.config.seed !== b.config.seed) out.push("The runs use different seeds.");
  if (JSON.stringify(a.config.traffic) !== JSON.stringify(b.config.traffic))
    out.push("The runs receive different traffic.");
  return out;
}

export const compareRuns = (a: RunResult, b: RunResult): MetricComparisonRow[] =>
  compareMetrics(a.metrics, b.metrics);

export interface ComponentSeries {
  /** Simulated ms covered by one bucket. */
  bucketMs: number;
  ok: number[];
  failed: number[];
  timeouts: number[];
  retries: number[];
  active: number[];
  latency: (number | null)[];
}

export interface Inspection {
  id: string;
  label: string;
  role: string;
  /** Only the figures that mean something for this component's role. */
  facts: [string, string][];
  /** Per-bucket figures of calls toward the component; empty when it received none. */
  series: ComponentSeries;
  recent: string[];
}

const num = (n: number | null | undefined, unit = ""): string =>
  n === null || n === undefined ? "–" : `${Math.round(n * 10) / 10}${unit}`;
const pct = (n: number | null | undefined): string =>
  n === null || n === undefined ? "–" : `${Math.round(n * 1000) / 10}%`;

/** What the inspector shows about one component at simulated time `atMs`. */
export function inspect(
  doc: CanonicalDocument,
  run: RunResult,
  id: string,
  atMs: number,
): Inspection | undefined {
  const topology = buildTopology(doc, run.config.components);
  const component = topology.byId.get(id);
  if (!component) return undefined;
  const upTo = run.events.filter((e) => e.t <= atMs);
  const metrics = computeMetrics(upTo, {
    untilMs: atMs,
    components: topology.components.map((c) => ({ id: c.id, role: c.role })),
  });
  const name = (x: string): string => topology.byId.get(x)?.label ?? x;
  const facts: [string, string][] = [];
  const m = metrics.components[id];
  const outgoing = upTo.filter((e) => e.type === "call.send" && e.source === id).length;
  facts.push(["State", (m?.state ?? "healthy").replaceAll("_", " ")]);
  if (m && m.requestsStarted > 0)
    facts.push([
      "Requests started (ok / failed)",
      `${m.requestsStarted} (${m.requestsOk} / ${m.requestsFailed})`,
    ]);
  if (component.role !== "client") {
    facts.push(["Incoming calls", num(m?.callsIn ?? 0)]);
    facts.push(["Error rate", pct(m?.errorRate)]);
    facts.push([
      "Latency (avg / P95)",
      `${num(m?.latency.avg, " ms")} / ${num(m?.latency.p95, " ms")}`,
    ]);
    facts.push(["Availability", pct(m?.availability)]);
    facts.push(["Succeeded / failed", `${m?.callsOk ?? 0} / ${m?.callsFailed ?? 0}`]);
    facts.push([
      "Latency P50 / P99",
      `${num(m?.latency.p50, " ms")} / ${num(m?.latency.p99, " ms")}`,
    ]);
    facts.push(["Throughput", num(m?.throughputPerSec, " /s")]);
    facts.push([
      "Timeouts (connect / processing)",
      `${m?.timeouts ?? 0} (${m?.connectTimeouts ?? 0} / ${m?.processingTimeouts ?? 0})`,
    ]);
    facts.push(["Retries", String(m?.retries ?? 0)]);
    facts.push(["Active calls (now / peak)", `${m?.active ?? 0} / ${m?.peakActive ?? 0}`]);
    facts.push(["Refused", num(m?.rejected ?? 0)]);
    facts.push(["Most calls waiting", num(m?.maxWaiting ?? 0)]);
  }
  if (outgoing > 0) facts.push(["Outgoing calls", String(outgoing)]);
  const breakers = new Map<string, string>();
  for (const e of upTo)
    if (e.type === "circuit.transition" && e.source === id)
      breakers.set(e.target!, e.to!.replaceAll("_", " "));
  for (const [to, phase] of breakers) facts.push([`Breaker to ${name(to)}`, phase]);
  const q = metrics.queues[id];
  // before the first event of its kind a component has no figures yet: show dashes, not nothing
  if (component.role === "queue" && !q) facts.push(["Depth (now / max)", "0 / 0"]);
  if (component.role === "queue" && q) {
    facts.push(["Depth (now / max)", `${q.depth} / ${q.maxDepth}`]);
    facts.push(["Enqueued / dispatched", `${q.enqueued} / ${q.dispatched}`]);
    facts.push(["Rejected / dropped", `${q.rejected} / ${q.dropped}`]);
    facts.push(["Lag (avg / max)", `${num(q.avgLagMs, " ms")} / ${num(q.maxLagMs, " ms")}`]);
    facts.push(["Consumed per second", num(q.consumerThroughputPerSec)]);
    facts.push(["Dead-lettered", String(q.deadLettered)]);
  }
  const c = metrics.caches[id];
  if (component.role === "cache" && !c) facts.push(["Hit ratio", "–"]);
  if (component.role === "cache" && c) {
    facts.push(["Hits / misses", `${c.hits} / ${c.misses}`]);
    facts.push(["Hit ratio", pct(c.hitRatio)]);
    facts.push(["Stale hits / coalesced", `${c.staleHits} / ${c.coalesced}`]);
    facts.push(["Stampedes (peak fetches)", `${c.stampedes} (${c.maxStampede})`]);
  }
  const r = metrics.replicas[id];
  if (component.role === "replica" && !r) facts.push(["Stale reads", "0"]);
  if (component.role === "replica" && r) {
    facts.push(["Writes applied", `${r.applied} of ${r.writes}`]);
    facts.push(["Stale reads", `${r.staleReads} (${pct(r.staleReadRatio)})`]);
    facts.push([
      "Replication lag (avg / max)",
      `${num(r.avgLagMs, " ms")} / ${num(r.maxLagMs, " ms")}`,
    ]);
  }
  const recent = upTo
    .filter((e) => e.source === id || e.target === id)
    .slice(-6)
    .map((e) => `${(e.t / 1000).toFixed(2)} s  ${explainEvent(e, name)}`);
  const buckets = metrics.componentSeries[id] ?? [];
  const series: ComponentSeries = {
    bucketMs: metrics.series.bucketMs,
    ok: buckets.map((b) => b.ok),
    failed: buckets.map((b) => b.failed),
    timeouts: buckets.map((b) => b.timeouts),
    retries: buckets.map((b) => b.retries),
    active: buckets.map((b) => b.active),
    latency: buckets.map((b) => b.avgLatencyMs),
  };
  return { id, label: component.label, role: component.role, facts, series, recent };
}

/** Headline figures of a run, in display order. */
export function headline(m: SimulationMetrics): [string, string][] {
  const out: [string, string][] = [
    ["Requests", String(m.requests.total)],
    ["Succeeded / failed", `${m.requests.ok} / ${m.requests.failed}`],
    ["Success rate", pct(m.requests.successRate)],
    ["Throughput", num(m.requests.throughputPerSec, " /s")],
    ["Latency avg", num(m.requests.latency.avg, " ms")],
    [
      "P50 / P95 / P99",
      `${num(m.requests.latency.p50)} / ${num(m.requests.latency.p95)} / ${num(m.requests.latency.p99, " ms")}`,
    ],
    ["Still in flight", String(m.requests.inFlight)],
    ["Most requests in flight", String(m.active.peak)],
  ];
  if (m.requests.shed > 0) out.push(["Shed", String(m.requests.shed)]);
  if (m.calls.timeouts > 0) out.push(["Timeouts", String(m.calls.timeouts)]);
  if (m.calls.retries > 0)
    out.push(["Retries / exhausted", `${m.calls.retries} / ${m.calls.retryExhausted}`]);
  if (m.circuits.transitions > 0)
    out.push([
      "Breaker transitions / short circuits",
      `${m.circuits.transitions} / ${m.calls.shortCircuits}`,
    ]);
  if (m.failures.injected > 0) {
    out.push(["Failures injected", String(m.failures.injected)]);
    out.push(["Recovery time", num(m.failures.recoveryTimeMs.avg, " ms")]);
  }
  return out;
}

export interface ComponentRow {
  id: string;
  label: string;
  calls: number;
  errorRate: number | null;
  p95: number | null;
  timeouts: number;
  peakActive: number;
}

/** The components that received calls, side by side, busiest first. */
export function componentRows(run: RunResult, name: (id: string) => string): ComponentRow[] {
  return Object.entries(run.metrics.components)
    .filter(([, c]) => c.callsIn > 0)
    .map(([id, c]) => ({
      id,
      label: name(id),
      calls: c.callsIn,
      errorRate: c.errorRate,
      p95: c.latency.p95,
      timeouts: c.timeouts,
      peakActive: c.peakActive,
    }))
    .sort((a, b) => b.calls - a.calls || a.label.localeCompare(b.label));
}
