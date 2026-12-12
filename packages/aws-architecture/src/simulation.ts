import type { CanonicalDocument, CanonicalNode } from "@archflow/canonical-model";
import type { Role, SimulationConfigInput, SimulationMetrics } from "@archflow/simulation";
import { createAwsHierarchy } from "./hierarchy.ts";

/**
 * Simulation presets for AWS diagrams. They map AWS services to the component roles of the
 * deterministic simulation (`@archflow/simulation`) and build ready-to-run configurations:
 * steady traffic, a traffic spike, an instance failure behind a load balancer, the loss of one
 * Availability Zone, a Multi-AZ database failover window, a dead-letter queue fallback, a cold
 * and a warm cache and a slow database.
 *
 * Everything here is a MODEL, not a measurement. Service times, capacities, failure windows and
 * retry settings are illustrative values chosen to make behaviour visible; they are not taken
 * from AWS documentation or from any real workload. Every name, description and metric label
 * produced by this module says "Simulated" so that the output cannot be mistaken for a real AWS
 * measurement. Pure and deterministic: fixed seeds, no clock, no randomness.
 */

export const AWS_SIMULATED_LABEL = "Simulated";

export const AWS_SIMULATION_NOTICE =
  "Simulated example: a deterministic model of this diagram with illustrative settings. It is not a measurement of real AWS services and does not predict real latency, capacity, cost or failover time.";

type ComponentInput = NonNullable<SimulationConfigInput["components"]>[string];
type FailureInput = NonNullable<SimulationConfigInput["failures"]>[number];

/** Simulation role of a node (the same result as the simulation's own inference, with AWS specifics). */
export function awsSimulationRole(node: CanonicalNode): Role {
  // an event bus or topic (EventBridge, SNS) routes to queues: modelled as a router, not as a
  // queue, because the simulation does not feed one queue into another
  switch (node.service) {
    case "aws.elb":
    case "aws.elb.alb":
    case "aws.elb.nlb":
      return "balancer";
    case "aws.api-gateway":
    case "aws.cloudfront":
    case "aws.vpc.internet-gateway":
    case "aws.vpc.nat-gateway":
    case "aws.eventbridge":
    case "aws.sns":
      return "gateway";
    case "aws.sqs":
      return "queue";
    case "aws.elasticache":
      return "cache";
    case "aws.rds": {
      const role = node.config?.role;
      return role === "standby" || role === "replica" ? "replica" : "db";
    }
    default:
      break;
  }
  switch (node.kind) {
    case "user":
    case "client":
      return "client";
    case "gateway":
      return "gateway";
    case "balancer":
      return "balancer";
    case "db":
      return "db";
    case "queue":
      return "queue";
    case "cache":
      return "cache";
    case "external":
      return "external";
    default:
      return "service";
  }
}

/** Illustrative work time and parallelism per service (simulated, not AWS figures). */
const PROFILE: Readonly<Record<string, { serviceMs: number; concurrency: number }>> = {
  "aws.elb": { serviceMs: 2, concurrency: 500 },
  "aws.elb.alb": { serviceMs: 2, concurrency: 500 },
  "aws.elb.nlb": { serviceMs: 1, concurrency: 500 },
  "aws.api-gateway": { serviceMs: 10, concurrency: 500 },
  "aws.cloudfront": { serviceMs: 5, concurrency: 500 },
  "aws.ec2": { serviceMs: 40, concurrency: 20 },
  "aws.fargate": { serviceMs: 40, concurrency: 20 },
  "aws.lambda": { serviceMs: 60, concurrency: 50 },
  "aws.rds": { serviceMs: 15, concurrency: 40 },
  "aws.dynamodb": { serviceMs: 8, concurrency: 200 },
  "aws.elasticache": { serviceMs: 2, concurrency: 200 },
  "aws.cognito": { serviceMs: 25, concurrency: 100 },
};

const isDeadLetterEdge = (doc: CanonicalDocument, from: string, to: string): boolean => {
  const byId = new Map(doc.diagram.nodes.map((n) => [n.id, n]));
  return byId.get(from)?.service === "aws.sqs" && byId.get(to)?.service === "aws.sqs";
};

/**
 * The document to simulate and animate. Connectors between two Amazon SQS queues (a dead-letter
 * queue) are marked as monitoring connectors: the simulation dead-letters messages itself
 * (counted in the queue metrics) and does not simulate a queue feeding a queue. The drawing is
 * otherwise unchanged. Input is not modified.
 */
export function awsSimulationDocument(doc: CanonicalDocument): CanonicalDocument {
  if (!doc.diagram.edges.some((e) => isDeadLetterEdge(doc, e.from, e.to))) return doc;
  return {
    ...doc,
    diagram: {
      ...doc.diagram,
      edges: doc.diagram.edges.map((e) =>
        isDeadLetterEdge(doc, e.from, e.to) ? { ...e, interaction: "monitoring" as const } : e,
      ),
    },
  };
}

export interface AwsSimulationPreset {
  /** Stable id; also the simulation configuration id. */
  id: string;
  title: string;
  /** What the preset shows. Always starts with "Simulated". */
  summary: string;
  /** Whether the diagram has what the preset needs (decided from structure, not from fixture ids). */
  applies(doc: CanonicalDocument): boolean;
  /** The configuration to run on `awsSimulationDocument(doc)`. */
  config(doc: CanonicalDocument): SimulationConfigInput;
}

// ---- structure helpers ----------------------------------------------------------------------------

const rolesOf = (doc: CanonicalDocument): Map<string, Role> =>
  new Map(doc.diagram.nodes.map((n) => [n.id, awsSimulationRole(n)]));

/** Targets of load balancers, in document order (instances, tasks or tiers that share traffic). */
function balancedTargets(doc: CanonicalDocument): string[] {
  const roles = rolesOf(doc);
  const out: string[] = [];
  for (const e of doc.diagram.edges)
    if (roles.get(e.from) === "balancer" && roles.get(e.to) === "service" && !out.includes(e.to))
      out.push(e.to);
  return out;
}

/** The first Availability Zone (document order) that holds nodes, and its nodes, when there are at least two zones. */
function firstZone(doc: CanonicalDocument): { id: string; nodes: CanonicalNode[] } | undefined {
  const h = createAwsHierarchy(doc);
  const zones = new Map<string, CanonicalNode[]>();
  for (const n of doc.diagram.nodes) {
    const az = h.availabilityZoneOf(n.groupId);
    if (az) zones.set(az.id, [...(zones.get(az.id) ?? []), n]);
  }
  if (zones.size < 2) return undefined;
  const [id, nodes] = [...zones.entries()][0]!;
  return { id, nodes };
}

const dbNodes = (doc: CanonicalDocument, pred: (n: CanonicalNode) => boolean = () => true) =>
  doc.diagram.nodes.filter((n) => awsSimulationRole(n) === "db" && pred(n));

const cacheNode = (doc: CanonicalDocument): CanonicalNode | undefined =>
  doc.diagram.nodes.find((n) => awsSimulationRole(n) === "cache" && n.config?.role !== "replica");

/** A queue consumer and its queue, when a dead-letter connector exists. */
function deadLetterTarget(
  doc: CanonicalDocument,
): { queue: string; consumer: string; dlq: string } | undefined {
  const roles = rolesOf(doc);
  for (const e of doc.diagram.edges) {
    if (!isDeadLetterEdge(doc, e.from, e.to)) continue;
    const consumer = doc.diagram.edges.find(
      (c) => c.from === e.from && roles.get(c.to) === "service",
    );
    if (consumer) return { queue: e.from, consumer: consumer.to, dlq: e.to };
  }
  return undefined;
}

// ---- configuration building -------------------------------------------------------------------------

function components(doc: CanonicalDocument): Record<string, ComponentInput> {
  const out: Record<string, ComponentInput> = {};
  for (const n of doc.diagram.nodes) {
    const role = awsSimulationRole(n);
    const p = n.service !== undefined ? PROFILE[n.service] : undefined;
    out[n.id] = {
      role,
      ...(p !== undefined && role !== "client" ? { ...p } : {}),
    };
  }
  return out;
}

interface Extra {
  durationMs?: number;
  traffic?: NonNullable<SimulationConfigInput["traffic"]>;
  failures?: FailureInput[];
  components?: Record<string, ComponentInput>;
}

function build(
  doc: CanonicalDocument,
  id: string,
  title: string,
  summary: string,
  seed: number,
  extra: Extra = {},
): SimulationConfigInput {
  const base = components(doc);
  for (const [k, v] of Object.entries(extra.components ?? {})) base[k] = { ...base[k], ...v };
  return {
    schema: "archflow.simulation/1",
    id,
    name: `${AWS_SIMULATED_LABEL}: ${title}`,
    description: `${summary} ${AWS_SIMULATION_NOTICE}`,
    seed,
    durationMs: extra.durationMs ?? 30_000,
    traffic: { ratePerSec: 10, ...extra.traffic },
    network: { latencyMs: 15 },
    components: base,
    failures: extra.failures ?? [],
    resilience: {
      timeoutMs: 2000,
      retry: { maxAttempts: 3, backoff: "exponential", baseMs: 100, maxMs: 1000 },
    },
  };
}

const failure = (
  id: string,
  target: string,
  type: FailureInput["type"],
  startMs: number,
  durationMs: number,
  extra: Partial<FailureInput> = {},
): FailureInput => ({ id, target, type, startMs, durationMs, ...extra });

/** Window used by failure presets (simulated milliseconds). */
const FAIL_AT = 8000;
const FAIL_FOR = 10_000;
/** Modelled Multi-AZ database failover window: much shorter than a real one, so it fits a short run. */
const DB_FAILOVER_MS = 6000;

export const AWS_SIMULATION_PRESETS: readonly AwsSimulationPreset[] = [
  {
    id: "aws-steady",
    title: "Steady traffic",
    summary: "Simulated steady traffic of 10 requests per second through the whole architecture.",
    applies: () => true,
    config: (doc) =>
      build(doc, "aws-steady", "Steady traffic", AWS_SIMULATION_PRESETS[0]!.summary, 101),
  },
  {
    id: "aws-spike",
    title: "Traffic spike",
    summary:
      "Simulated traffic spike: six times the normal rate for eight seconds. Shows queueing and rejected calls when capacity is exceeded.",
    applies: () => true,
    config: (doc) =>
      build(doc, "aws-spike", "Traffic spike", AWS_SIMULATION_PRESETS[1]!.summary, 102, {
        traffic: {
          pattern: "spike",
          ratePerSec: 25,
          spike: { atMs: 10_000, durationMs: 8000, multiplier: 6 },
        },
      }),
  },
  {
    id: "aws-instance-failure",
    title: "Instance failure behind a load balancer",
    summary:
      "Simulated failure of one instance, task or tier behind a load balancer. The load balancer retries on the other targets.",
    applies: (doc) => balancedTargets(doc).length >= 2,
    config: (doc) =>
      build(
        doc,
        "aws-instance-failure",
        "Instance failure behind a load balancer",
        AWS_SIMULATION_PRESETS[2]!.summary,
        103,
        {
          failures: [
            failure("fail-instance", balancedTargets(doc)[0]!, "unavailable", FAIL_AT, FAIL_FOR),
          ],
        },
      ),
  },
  {
    id: "aws-az-failure",
    title: "Availability Zone failure",
    summary:
      "Simulated loss of every component in the first Availability Zone. Databases and caches in that zone are down only for a short modelled failover window, then the other zone carries on.",
    applies: (doc) => firstZone(doc) !== undefined,
    config: (doc) => {
      const zone = firstZone(doc)!;
      const failures = zone.nodes
        .filter((n) => awsSimulationRole(n) !== "client")
        .map((n) => {
          const stateful = ["db", "cache", "replica"].includes(awsSimulationRole(n));
          return failure(
            `fail-${n.id}`,
            n.id,
            "unavailable",
            FAIL_AT,
            stateful ? DB_FAILOVER_MS : FAIL_FOR + 2000,
          );
        });
      return build(
        doc,
        "aws-az-failure",
        "Availability Zone failure",
        AWS_SIMULATION_PRESETS[3]!.summary,
        104,
        { failures },
      );
    },
  },
  {
    id: "aws-db-failover",
    title: "Multi-AZ database failover",
    summary:
      "Simulated failover of a Multi-AZ database: the primary is unavailable for a short modelled window while callers retry. The simulation does not promote the standby; the window stands for the failover.",
    applies: (doc) => dbNodes(doc, (n) => n.config?.multiAz === "true").length > 0,
    config: (doc) =>
      build(
        doc,
        "aws-db-failover",
        "Multi-AZ database failover",
        AWS_SIMULATION_PRESETS[4]!.summary,
        105,
        {
          failures: [
            failure(
              "fail-db",
              dbNodes(doc, (n) => n.config?.multiAz === "true")[0]!.id,
              "unavailable",
              FAIL_AT,
              DB_FAILOVER_MS,
            ),
          ],
        },
      ),
  },
  {
    id: "aws-dlq-fallback",
    title: "Dead-letter queue fallback",
    summary:
      "Simulated processing failures of a queue consumer. A message that fails three deliveries is dead-lettered; the dead-letter count is shown in the queue metrics.",
    applies: (doc) => deadLetterTarget(doc) !== undefined,
    config: (doc) => {
      const t = deadLetterTarget(doc)!;
      return build(
        doc,
        "aws-dlq-fallback",
        "Dead-letter queue fallback",
        AWS_SIMULATION_PRESETS[5]!.summary,
        106,
        {
          traffic: { ratePerSec: 5, writeRatio: 1 },
          components: { [t.queue]: { queue: { capacity: 100, maxDeliveries: 3 } } },
          failures: [
            failure("fail-consumer", t.consumer, "error", 6000, FAIL_FOR, { probability: 1 }),
          ],
        },
      );
    },
  },
  {
    id: "aws-cache-cold",
    title: "Cold cache",
    summary:
      "Simulated cold cache: every entry starts empty, so early requests miss and reach the database. Compare with the warm cache.",
    applies: (doc) => cacheNode(doc) !== undefined,
    config: (doc) =>
      build(doc, "aws-cache-cold", "Cold cache", AWS_SIMULATION_PRESETS[6]!.summary, 107, {
        durationMs: 15_000,
        traffic: { ratePerSec: 40, keys: 4, hotKeyShare: 0.8 },
        components: { [cacheNode(doc)!.id]: { cache: { ttlMs: 4000, prewarm: false } } },
      }),
  },
  {
    id: "aws-cache-warm",
    title: "Warm cache",
    summary:
      "Simulated warm cache: every entry is present at the start. Compare with the cold cache.",
    applies: (doc) => cacheNode(doc) !== undefined,
    config: (doc) =>
      build(doc, "aws-cache-warm", "Warm cache", AWS_SIMULATION_PRESETS[7]!.summary, 107, {
        durationMs: 15_000,
        traffic: { ratePerSec: 40, keys: 4, hotKeyShare: 0.8 },
        components: { [cacheNode(doc)!.id]: { cache: { ttlMs: 4000, prewarm: true } } },
      }),
  },
  {
    id: "aws-slow-database",
    title: "Slow database",
    summary:
      "Simulated added latency of 400 ms on the first database for ten seconds. Shows how a slow dependency raises request latency and timeouts.",
    applies: (doc) => dbNodes(doc).length > 0,
    config: (doc) =>
      build(doc, "aws-slow-database", "Slow database", AWS_SIMULATION_PRESETS[8]!.summary, 108, {
        failures: [
          failure("slow-db", dbNodes(doc)[0]!.id, "latency", FAIL_AT, FAIL_FOR, { intensity: 400 }),
        ],
      }),
  },
];

/** Presets that fit this diagram, in a stable order. */
export function awsSimulationPresetsFor(doc: CanonicalDocument): AwsSimulationPreset[] {
  return AWS_SIMULATION_PRESETS.filter((p) => p.applies(doc));
}

export const awsSimulationPreset = (id: string): AwsSimulationPreset | undefined =>
  AWS_SIMULATION_PRESETS.find((p) => p.id === id);

// ---- labelled results -------------------------------------------------------------------------------

export interface AwsMetricRow {
  /** Always starts with "Simulated". */
  label: string;
  value: string;
}

const pct = (n: number | null): string => (n === null ? "n/a" : `${Math.round(n * 1000) / 10}%`);
const ms = (n: number | null): string => (n === null ? "n/a" : `${Math.round(n)} ms`);

/**
 * Headline figures of a run, every label prefixed "Simulated" (and the values are of the model,
 * not of AWS). Queue and cache rows appear only when the run has queues or caches.
 */
export function awsMetricRows(metrics: SimulationMetrics): AwsMetricRow[] {
  const rows: AwsMetricRow[] = [
    { label: "Simulated requests", value: String(metrics.requests.total) },
    { label: "Simulated success rate", value: pct(metrics.requests.successRate) },
    { label: "Simulated p95 latency", value: ms(metrics.requests.latency.p95) },
    { label: "Simulated retries", value: String(metrics.calls.retries) },
  ];
  const dead = Object.values(metrics.queues).reduce((n, q) => n + q.deadLettered, 0);
  if (Object.keys(metrics.queues).length > 0)
    rows.push({ label: "Simulated dead-lettered messages", value: String(dead) });
  for (const c of Object.values(metrics.caches).slice(0, 1))
    rows.push({ label: "Simulated cache hit ratio", value: pct(c.hitRatio) });
  return rows;
}
