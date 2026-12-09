import type { CanonicalDocument, CanonicalNode } from "@archflow/canonical-model";
import { attr, cmp, nameOf, nodeEvidence, replicasOf } from "./graph-utils.ts";
import type {
  ArchitectureInsight,
  ComponentInfo,
  ComponentRole,
  Confidence,
  Evidence,
  PatternFinding,
  PatternId,
  RelationshipInfo,
} from "./types.ts";

/**
 * Architecture pattern recognition. Every detector states its evidence threshold below and
 * reports nothing unless the threshold is met; a pattern recognised only from names is at most
 * `low` (or `medium` where the name is the defining trait, e.g. "event store"). A plain diagram
 * with a couple of boxes yields no pattern at all.
 *
 * Thresholds:
 * - three_tier: a path presentation -> logic -> data, where presentation is a client, gateway or
 *   load balancer, logic is a compute component and data is a data store.
 * - microservices: at least MICROSERVICE_MIN compute services that each own a private data store
 *   (a store no other compute component uses), and no data store shared by two services.
 * - event_driven: a queue/topic with at least one producer and one consumer, and at least one of
 *   those connections asynchronous.
 * - api_gateway: a gateway with synchronous relationships to at least 2 distinct services.
 * - cqrs: a write side and a read side that are separate (command/write and query/read named
 *   services or data stores, with distinct data stores).
 * - event_sourcing: a component that is an event store by type, image or name, with a writer.
 * - service_discovery: a registry by type/image/name (Consul, Eureka, etcd, ZooKeeper, Cloud Map),
 *   or at least 2 Kubernetes Services fronting workloads (cluster DNS).
 * - cache_aside: a service that talks to both a cache and a data store directly, with no
 *   cache -> data store relationship (which would be read-through instead).
 * - read_replicas: a data store declared a replica (`replicate_source_db`, replica attrs) or named
 *   a replica next to a primary data store.
 * - load_balancing: a load balancer with at least 2 distinct targets, or a target with
 *   replicas >= 2.
 */

export const MICROSERVICE_MIN = 3;

const NAMES: Record<PatternId, string> = {
  three_tier: "Three-tier architecture",
  microservices: "Microservices",
  event_driven: "Event-driven messaging",
  api_gateway: "API gateway",
  cqrs: "CQRS (separate command and query sides)",
  event_sourcing: "Event sourcing",
  service_discovery: "Service discovery",
  cache_aside: "Cache-aside",
  read_replicas: "Read replicas",
  load_balancing: "Load balancing",
};

interface Ctx {
  doc: CanonicalDocument;
  insight: ArchitectureInsight;
  comp: Map<string, ComponentInfo>;
  node: Map<string, CanonicalNode>;
  out: Map<string, RelationshipInfo[]>;
  inc: Map<string, RelationshipInfo[]>;
}

const isDep = (r: RelationshipInfo) =>
  r.from !== r.to && (r.interaction === "sync_request" || r.interaction === "async_message");

function role(ctx: Ctx, id: string): ComponentRole {
  return ctx.comp.get(id)?.role ?? "other";
}

/** Confidence given the role bases involved: any name heuristic caps it at `low`. */
function confidenceFor(ctx: Ctx, ids: readonly string[], strong: Confidence): Confidence {
  return ids.some((id) => ctx.comp.get(id)?.roleBasis === "name") ? "low" : strong;
}

function roleEvidence(ctx: Ctx, id: string): Evidence {
  const c = ctx.comp.get(id)!;
  const n = ctx.node.get(id)!;
  const why =
    c.roleBasis === "type"
      ? `source type ${c.type ?? "?"}${attr(n, "image") ? `, image ${attr(n, "image")}` : ""}`
      : c.roleBasis === "kind"
        ? `kind ${c.kind}`
        : `name "${c.label}"`;
  return nodeEvidence(
    n,
    `${nameOf(n, id)} is a ${c.role.replace("_", " ")} (${why})`,
    c.roleBasis === "name",
  );
}

const relEvidence = (r: RelationshipInfo): Evidence => r.evidence;

function finding(
  id: PatternId,
  confidence: Confidence,
  explanation: string,
  nodeIds: Iterable<string>,
  evidence: Evidence[],
): PatternFinding {
  return {
    id,
    name: NAMES[id],
    confidence,
    explanation,
    nodeIds: [...new Set(nodeIds)].sort(cmp),
    evidence,
  };
}

const text = (ctx: Ctx, id: string): string => {
  const n = ctx.node.get(id);
  return `${n?.label ?? ""} ${n?.subtitle ?? ""} ${n?.provenance?.ref ?? ""}`;
};

// --- detectors ------------------------------------------------------------------------------

function threeTier(ctx: Ctx): PatternFinding | undefined {
  const presentation: ReadonlySet<ComponentRole> = new Set(["client", "gateway", "load_balancer"]);
  for (const c of ctx.insight.components) {
    if (!presentation.has(c.role)) continue;
    for (const r1 of ctx.out.get(c.id) ?? []) {
      if (role(ctx, r1.to) !== "compute") continue;
      const r2 = (ctx.out.get(r1.to) ?? []).find((r) => role(ctx, r.to) === "data_store");
      if (!r2) continue;
      const ids = [c.id, r1.to, r2.to];
      return finding(
        "three_tier",
        confidenceFor(ctx, ids, "medium"),
        "Requests pass from a presentation tier through an application tier to a data tier.",
        ids,
        [...ids.map((id) => roleEvidence(ctx, id)), relEvidence(r1), relEvidence(r2)],
      );
    }
  }
  return undefined;
}

function microservices(ctx: Ctx): PatternFinding | undefined {
  const services = ctx.insight.components.filter((c) => c.role === "compute");
  const storeUsers = new Map<string, Set<string>>();
  for (const c of ctx.insight.components) {
    if (c.role !== "data_store") continue;
    const users = new Set(
      (ctx.inc.get(c.id) ?? []).map((r) => r.from).filter((f) => role(ctx, f) === "compute"),
    );
    for (const r of ctx.out.get(c.id) ?? []) if (role(ctx, r.to) === "compute") users.add(r.to);
    storeUsers.set(c.id, users);
  }
  const shared = [...storeUsers].filter(([, u]) => u.size >= 2);
  if (shared.length > 0) return undefined;
  const owners: [string, string][] = [];
  for (const [store, users] of storeUsers)
    if (users.size === 1) owners.push([[...users][0]!, store]);
  const owning = new Set(owners.map(([s]) => s));
  if (owning.size < MICROSERVICE_MIN || services.length < MICROSERVICE_MIN) return undefined;
  const ids = owners.flat();
  return finding(
    "microservices",
    confidenceFor(ctx, ids, "high"),
    `${owning.size} services each own a private data store and no data store is shared.`,
    ids,
    owners.map(([s, d]) => {
      const ev = nodeEvidence(
        ctx.node.get(d)!,
        `${nameOf(ctx.node.get(d), d)} is used only by ${nameOf(ctx.node.get(s), s)}`,
      );
      ev.nodeIds = [s, d].sort(cmp);
      return ev;
    }),
  );
}

function eventDriven(ctx: Ctx): PatternFinding | undefined {
  const ids: string[] = [];
  const evidence: Evidence[] = [];
  let strong = false;
  for (const c of ctx.insight.components) {
    if (c.role !== "queue") continue;
    const producers = (ctx.inc.get(c.id) ?? []).filter((r) => role(ctx, r.from) !== "queue");
    const consumers = (ctx.out.get(c.id) ?? []).filter((r) => role(ctx, r.to) !== "queue");
    if (producers.length === 0 || consumers.length === 0) continue;
    const all = [...producers, ...consumers];
    if (!all.some((r) => r.interaction === "async_message")) continue;
    ids.push(c.id, ...producers.map((r) => r.from), ...consumers.map((r) => r.to));
    evidence.push(roleEvidence(ctx, c.id), ...all.map(relEvidence));
    if (producers.length + consumers.length >= 3) strong = true;
  }
  if (ids.length === 0) return undefined;
  const queues = ids.filter((id) => role(ctx, id) === "queue");
  return finding(
    "event_driven",
    confidenceFor(ctx, queues, strong ? "high" : "medium"),
    "Producers publish asynchronously to a queue or topic that consumers read from.",
    ids,
    evidence,
  );
}

function apiGateway(ctx: Ctx): PatternFinding | undefined {
  for (const c of ctx.insight.components) {
    if (c.role !== "gateway") continue;
    const targets = (ctx.out.get(c.id) ?? []).filter(
      (r) => r.interaction === "sync_request" && ["compute", "api"].includes(role(ctx, r.to)),
    );
    const distinct = [...new Set(targets.map((r) => r.to))];
    if (distinct.length < 2) continue;
    return finding(
      "api_gateway",
      confidenceFor(ctx, [c.id], "high"),
      `${c.label || c.id} is the single front door routing requests to ${distinct.length} services.`,
      [c.id, ...distinct],
      [roleEvidence(ctx, c.id), ...targets.map(relEvidence)],
    );
  }
  return undefined;
}

const WRITE_RE = /\b(command|commands|write|writer|cmd)\b/i;
const READ_RE = /\b(query|queries|read|reader|projection|read ?model|view)\b/i;
const REPLICA_RE = /\b(replica|replicas|read[- ]?only|readonly|secondary|standby|follower)\b/i;

function cqrs(ctx: Ctx): PatternFinding | undefined {
  const candidates = ctx.insight.components.filter(
    (c) => (c.role === "compute" || c.role === "data_store") && !REPLICA_RE.test(text(ctx, c.id)),
  );
  const write = candidates.filter(
    (c) => WRITE_RE.test(text(ctx, c.id)) && !READ_RE.test(text(ctx, c.id)),
  );
  const read = candidates.filter(
    (c) => READ_RE.test(text(ctx, c.id)) && !WRITE_RE.test(text(ctx, c.id)),
  );
  const storesOf = (c: ComponentInfo): Set<string> =>
    c.role === "data_store"
      ? new Set([c.id])
      : new Set(
          (ctx.out.get(c.id) ?? []).map((r) => r.to).filter((t) => role(ctx, t) === "data_store"),
        );
  for (const w of write) {
    for (const r of read) {
      if (w.role !== r.role) continue;
      const ws = storesOf(w);
      const rs = storesOf(r);
      if (ws.size === 0 || rs.size === 0 || [...ws].some((s) => rs.has(s))) continue;
      const ids = [w.id, r.id, ...ws, ...rs];
      return finding(
        "cqrs",
        "medium",
        "Commands (writes) and queries (reads) are handled by separate components with separate data stores.",
        ids,
        [
          nodeEvidence(
            ctx.node.get(w.id)!,
            `${w.label || w.id} is named as the command/write side`,
            true,
          ),
          nodeEvidence(
            ctx.node.get(r.id)!,
            `${r.label || r.id} is named as the query/read side`,
            true,
          ),
        ],
      );
    }
  }
  return undefined;
}

const EVENT_STORE_RE = /\b(event ?store(db)?|event[-_ ]?log|event[-_ ]?journal|eventstore(db)?)\b/i;

function eventSourcing(ctx: Ctx): PatternFinding | undefined {
  for (const c of ctx.insight.components) {
    if (!["data_store", "queue", "storage", "compute"].includes(c.role)) continue;
    const n = ctx.node.get(c.id)!;
    const byImage = EVENT_STORE_RE.test(`${attr(n, "image") ?? ""} ${n.provenance?.type ?? ""}`);
    const byName = !byImage && EVENT_STORE_RE.test(text(ctx, c.id));
    if (!byImage && !byName) continue;
    const writers = (ctx.inc.get(c.id) ?? []).filter((r) => role(ctx, r.from) === "compute");
    if (writers.length === 0) continue;
    return finding(
      "event_sourcing",
      byImage ? "high" : "medium",
      `${c.label || c.id} stores state changes as an append-only sequence of events.`,
      [c.id, ...writers.map((r) => r.from)],
      [
        nodeEvidence(
          n,
          `${nameOf(n, c.id)} is an event store (${byImage ? "source type/image" : "name"})`,
          byName,
        ),
        ...writers.map(relEvidence),
      ],
    );
  }
  return undefined;
}

const REGISTRY_RE =
  /\b(consul|eureka|etcd|zookeeper|cloud ?map|service ?registry|service ?discovery|nacos)\b/i;

function serviceDiscovery(ctx: Ctx): PatternFinding | undefined {
  for (const c of ctx.insight.components) {
    const n = ctx.node.get(c.id)!;
    const source = `${attr(n, "image") ?? ""} ${n.provenance?.type ?? ""}`;
    const byType =
      REGISTRY_RE.test(source) || /^aws_service_discovery/.test(n.provenance?.type ?? "");
    const byName = !byType && REGISTRY_RE.test(text(ctx, c.id));
    if (!byType && !byName) continue;
    return finding(
      "service_discovery",
      byType ? "high" : "medium",
      `${c.label || c.id} acts as a service registry that components use to find each other.`,
      [c.id],
      [
        nodeEvidence(
          n,
          `${nameOf(n, c.id)} is a service registry (${byType ? "source type/image" : "name"})`,
          byName,
        ),
      ],
    );
  }
  const k8sServices = ctx.insight.components.filter(
    (c) =>
      c.format === "kubernetes" &&
      c.type === "Service" &&
      (ctx.out.get(c.id) ?? []).some((r) => role(ctx, r.to) === "compute"),
  );
  if (k8sServices.length >= 2) {
    return finding(
      "service_discovery",
      "medium",
      "Kubernetes Services give workloads stable DNS names (cluster service discovery).",
      k8sServices.map((c) => c.id),
      k8sServices.map((c) =>
        nodeEvidence(ctx.node.get(c.id)!, `${c.label || c.id} is a Kubernetes Service`),
      ),
    );
  }
  return undefined;
}

function cacheAside(ctx: Ctx): PatternFinding | undefined {
  const ids: string[] = [];
  const evidence: Evidence[] = [];
  for (const c of ctx.insight.components) {
    if (c.role !== "compute") continue;
    const out = ctx.out.get(c.id) ?? [];
    const caches = out.filter((r) => role(ctx, r.to) === "cache");
    const stores = out.filter((r) => role(ctx, r.to) === "data_store");
    if (caches.length === 0 || stores.length === 0) continue;
    const readThrough = caches.some((rc) =>
      (ctx.out.get(rc.to) ?? []).some((r) => role(ctx, r.to) === "data_store"),
    );
    if (readThrough) continue;
    ids.push(c.id, caches[0]!.to, stores[0]!.to);
    evidence.push(relEvidence(caches[0]!), relEvidence(stores[0]!));
  }
  if (ids.length === 0) return undefined;
  return finding(
    "cache_aside",
    confidenceFor(ctx, ids, "medium"),
    "Services consult a cache and fall back to the data store themselves.",
    ids,
    evidence,
  );
}

function readReplicas(ctx: Ctx): PatternFinding | undefined {
  const stores = ctx.insight.components.filter((c) => c.role === "data_store");
  const ids: string[] = [];
  const evidence: Evidence[] = [];
  let declared = false;
  for (const c of stores) {
    const n = ctx.node.get(c.id)!;
    const source =
      attr(n, "replicate_source_db") ?? attr(n, "replica_of") ?? attr(n, "read_replicas");
    if (source !== undefined && source !== "" && source !== "0") {
      ids.push(c.id);
      evidence.push(nodeEvidence(n, `${nameOf(n, c.id)} is declared a read replica (${source})`));
      declared = true;
    }
  }
  // Terraform states replication as a reference (`replicate_source_db = aws_db_instance.x.id`),
  // which the importer records as the evidence of an explicit relationship replica -> primary.
  for (const e of ctx.doc.diagram.edges) {
    const ev = e.provenance?.evidence ?? "";
    if (
      e.provenance?.inferred ||
      !/\b(replicate_source_db|source_db_instance_identifier|master_instance_name|replica_of)\b/.test(
        ev,
      )
    )
      continue;
    const from = ctx.node.get(e.from);
    if (!from || ids.includes(e.from)) continue;
    ids.push(e.from);
    evidence.push({
      text: `${nameOf(from, e.from)} replicates ${nameOf(ctx.node.get(e.to) ?? from, e.to)} (${ev})`,
      nodeIds: [e.from, e.to],
      edgeIds: [e.id],
      inferred: false,
    });
    declared = true;
  }
  if (!declared && stores.length >= 2) {
    for (const c of stores) {
      if (!REPLICA_RE.test(text(ctx, c.id))) continue;
      ids.push(c.id);
      evidence.push(
        nodeEvidence(ctx.node.get(c.id)!, `${c.label || c.id} is named as a replica`, true),
      );
    }
    if (ids.length > 0 && !stores.some((c) => !REPLICA_RE.test(text(ctx, c.id)))) return undefined;
  }
  if (ids.length === 0) return undefined;
  return finding(
    "read_replicas",
    declared ? "high" : "low",
    "Reads are served by replicas of a primary data store.",
    ids,
    evidence,
  );
}

function loadBalancing(ctx: Ctx): PatternFinding | undefined {
  for (const c of ctx.insight.components) {
    const isLb = c.role === "load_balancer" || (c.format === "kubernetes" && c.type === "Service");
    if (!isLb) continue;
    const targets = (ctx.out.get(c.id) ?? []).filter((r) => r.interaction === "sync_request");
    const distinct = [...new Set(targets.map((r) => r.to))];
    const replicated = distinct.filter((t) => (replicasOf(ctx.node.get(t)!) ?? 0) >= 2);
    if (c.role === "load_balancer" && distinct.length >= 2) {
      return finding(
        "load_balancing",
        confidenceFor(ctx, [c.id], "high"),
        `${c.label || c.id} spreads traffic across ${distinct.length} targets.`,
        [c.id, ...distinct],
        [roleEvidence(ctx, c.id), ...targets.map(relEvidence)],
      );
    }
    if (replicated.length > 0) {
      const t = replicated[0]!;
      const tn = ctx.node.get(t)!;
      return finding(
        "load_balancing",
        "high",
        `${c.label || c.id} spreads traffic across ${replicasOf(tn)} replicas of ${nameOf(tn, t)}.`,
        [c.id, t],
        [
          roleEvidence(ctx, c.id),
          nodeEvidence(tn, `${nameOf(tn, t)} declares replicas=${replicasOf(tn)}`),
        ],
      );
    }
  }
  return undefined;
}

const DETECTORS: readonly ((ctx: Ctx) => PatternFinding | undefined)[] = [
  threeTier,
  microservices,
  eventDriven,
  apiGateway,
  cqrs,
  eventSourcing,
  serviceDiscovery,
  cacheAside,
  readReplicas,
  loadBalancing,
];

/** Patterns present in the document, in `PATTERN_IDS` order. */
export function detectPatterns(
  doc: CanonicalDocument,
  insight: ArchitectureInsight,
): PatternFinding[] {
  const out = new Map<string, RelationshipInfo[]>();
  const inc = new Map<string, RelationshipInfo[]>();
  for (const r of insight.relationships) {
    if (!isDep(r)) continue;
    (out.get(r.from) ?? out.set(r.from, []).get(r.from)!).push(r);
    (inc.get(r.to) ?? inc.set(r.to, []).get(r.to)!).push(r);
  }
  const ctx: Ctx = {
    doc,
    insight,
    comp: new Map(insight.components.map((c) => [c.id, c])),
    node: new Map(doc.diagram.nodes.map((n) => [n.id, n])),
    out,
    inc,
  };
  const found: PatternFinding[] = [];
  for (const d of DETECTORS) {
    const f = d(ctx);
    if (f) found.push(f);
  }
  return found;
}
