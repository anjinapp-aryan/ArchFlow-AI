import type {
  AlternativeSet,
  ArchitectureProposal,
  RequirementsSpec,
} from "../src/assistant/contracts.ts";

/** Hand-written proposals for the seven architecture styles (compact helper, plain data). */

type C = [id: string, label: string, kind: string, boundary: string | undefined, reqs: string[]];
type R = [id: string, from: string, to: string, interaction: string, label?: string];

export function proposal(
  id: string,
  style: string,
  boundaries: [string, string, string?][],
  comps: C[],
  rels: R[],
): ArchitectureProposal {
  return {
    schema: "archflow.architecture/1",
    id,
    name: `${style} option`,
    style,
    overview: `A ${style} design.`,
    styleRationale: "Fits the stated requirements.",
    boundaries: boundaries.map(([bid, label, parentId]) => ({
      id: bid,
      label,
      ...(parentId ? { parentId } : {}),
    })),
    components: comps.map(([cid, label, kind, boundaryId, requirementIds]) => ({
      id: cid,
      label,
      kind,
      responsibility: `${label} responsibility`,
      ...(boundaryId ? { boundaryId } : {}),
      requirementIds,
      rationale: `Needed for ${requirementIds.join(", ") || "structure"}.`,
    })),
    relationships: rels.map(([rid, from, to, interaction, label]) => ({
      id: rid,
      from,
      to,
      interaction,
      ...(label ? { label } : {}),
    })),
    flows: [],
    coverage: [],
    assumptions: [],
    limitations: [],
    advantages: [],
    disadvantages: [],
    costDrivers: [],
    tradeoffs: {
      complexity: { rating: "low", note: "few parts" },
      scalability: { rating: "medium", note: "scale as a whole" },
    },
    scalability: "s",
    reliability: "r",
    security: "x",
    operationalComplexity: "o",
    dataStorage: "d",
    communication: "c",
  } as unknown as ArchitectureProposal;
}

export const SPEC: RequirementsSpec = {
  schema: "archflow.requirements/1",
  title: "Shop",
  summary: "Online shop",
  requirements: ["REQ-001", "REQ-002", "REQ-003"].map((id, i) => ({
    id,
    description: `Requirement ${i + 1}`,
    category: "functional",
    kind: "functional",
    priority: i === 0 ? "must" : "should",
    sourceText: `requirement ${i + 1}`,
    confidence: "high",
    origin: "explicit",
    dependsOn: [],
    openQuestions: [],
  })),
  assumptions: [],
  gaps: [],
  conflicts: [],
};

export const STYLE_FIXTURES: Record<string, ArchitectureProposal> = {
  monolith: proposal(
    "ALT-MONO",
    "monolith",
    [],
    [
      ["web", "Browser", "client", undefined, []],
      ["app", "Shop Application", "service", undefined, ["REQ-001", "REQ-002"]],
      ["db", "Database", "db", undefined, ["REQ-003"]],
    ],
    [
      ["r1", "web", "app", "sync_request", "HTTPS"],
      ["r2", "app", "db", "sync_request", "SQL"],
    ],
  ),
  modular_monolith: proposal(
    "ALT-MOD",
    "modular_monolith",
    [["b-app", "Application"]],
    [
      ["web", "Browser", "client", undefined, []],
      ["orders", "Orders Module", "service", "b-app", ["REQ-001"]],
      ["billing", "Billing Module", "service", "b-app", ["REQ-002"]],
      ["db", "Database", "db", undefined, ["REQ-003"]],
    ],
    [
      ["r1", "web", "orders", "sync_request"],
      ["r2", "orders", "billing", "sync_request"],
      ["r3", "orders", "db", "sync_request"],
      ["r4", "billing", "db", "sync_request"],
    ],
  ),
  microservices: proposal(
    "ALT-MS",
    "microservices",
    [
      ["b-edge", "Edge"],
      ["b-svc", "Services"],
      ["b-data", "Data"],
    ],
    [
      ["web", "Browser", "client", undefined, []],
      ["gw", "API Gateway", "gateway", "b-edge", ["REQ-001"]],
      ["orders", "Order Service", "service", "b-svc", ["REQ-001"]],
      ["pay", "Payment Service", "service", "b-svc", ["REQ-002"]],
      ["odb", "Orders DB", "db", "b-data", ["REQ-003"]],
      ["pdb", "Payments DB", "db", "b-data", []],
    ],
    [
      ["r1", "web", "gw", "sync_request"],
      ["r2", "gw", "orders", "sync_request"],
      ["r3", "gw", "pay", "sync_request"],
      ["r4", "orders", "odb", "sync_request"],
      ["r5", "pay", "pdb", "sync_request"],
      ["r6", "orders", "pay", "sync_request", "charge"],
    ],
  ),
  event_driven: proposal(
    "ALT-EVT",
    "event_driven",
    [],
    [
      ["api", "Order API", "service", undefined, ["REQ-001"]],
      ["bus", "Event Bus", "queue", undefined, ["REQ-002"]],
      ["bill", "Billing Consumer", "service", undefined, ["REQ-002"]],
      ["mail", "Email Consumer", "service", undefined, []],
      ["db", "Store", "db", undefined, ["REQ-003"]],
    ],
    [
      ["r1", "api", "bus", "event", "OrderPlaced"],
      ["r2", "bus", "bill", "async_message"],
      ["r3", "bus", "mail", "async_message"],
      ["r4", "bill", "db", "sync_request"],
    ],
  ),
  serverless: proposal(
    "ALT-SLS",
    "serverless",
    [],
    [
      ["cdn", "CDN", "cloud", undefined, []],
      ["gw", "API Gateway", "gateway", undefined, ["REQ-001"]],
      ["fn1", "Order Function", "service", undefined, ["REQ-001", "REQ-002"]],
      ["tbl", "Orders Table", "db", undefined, ["REQ-003"]],
    ],
    [
      ["r1", "cdn", "gw", "sync_request"],
      ["r2", "gw", "fn1", "sync_request"],
      ["r3", "fn1", "tbl", "data_flow"],
    ],
  ),
  three_tier: proposal(
    "ALT-3T",
    "three_tier",
    [
      ["t-pres", "Presentation"],
      ["t-logic", "Logic"],
      ["t-data", "Data"],
    ],
    [
      ["ui", "Web UI", "client", "t-pres", []],
      ["lb", "Load Balancer", "balancer", "t-pres", []],
      ["app", "App Server", "service", "t-logic", ["REQ-001", "REQ-002"]],
      ["db", "Primary DB", "db", "t-data", ["REQ-003"]],
      ["rep", "Replica DB", "db", "t-data", []],
    ],
    [
      ["r1", "ui", "lb", "sync_request"],
      ["r2", "lb", "app", "sync_request"],
      ["r3", "app", "db", "sync_request"],
      ["r4", "db", "rep", "replication"],
    ],
  ),
  cloud_native: proposal(
    "ALT-CN",
    "cloud_native",
    [
      ["vpc", "Cluster"],
      ["ns", "Namespace shop", "vpc"],
    ],
    [
      ["user", "Customer", "user", undefined, []],
      ["lb", "Ingress", "balancer", "vpc", []],
      ["api", "API", "service", "ns", ["REQ-001"]],
      ["cache", "Redis", "cache", "ns", ["REQ-002"]],
      ["q", "Queue", "queue", "ns", []],
      ["worker", "Worker", "service", "ns", ["REQ-003"]],
      ["db", "Managed DB", "db", undefined, []],
    ],
    [
      ["r1", "user", "lb", "sync_request"],
      ["r2", "lb", "api", "sync_request"],
      ["r3", "api", "cache", "sync_request"],
      ["r4", "api", "q", "async_message"],
      ["r5", "q", "worker", "async_message"],
      ["r6", "worker", "db", "sync_request"],
    ],
  ),
};

export function alternativeSet(): AlternativeSet {
  const a = STYLE_FIXTURES.monolith!;
  const b = STYLE_FIXTURES.microservices!;
  return {
    schema: "archflow.alternatives/1",
    alternatives: [
      a,
      {
        ...b,
        tradeoffs: {
          complexity: { rating: "high", note: "many services" },
          infrastructure_cost: { rating: "high", note: "more infra" },
        },
      },
    ],
    recommendation: {
      alternativeId: a.id,
      why: "Smallest option that meets the needs.",
      sacrifices: "Independent scaling.",
      keyAssumptions: [],
      betterAlternativeWhen: ["the team grows"],
    },
  };
}
