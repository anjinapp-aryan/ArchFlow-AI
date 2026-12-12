import type { CanonicalDocument, CanonicalEdge, CanonicalNode } from "@archflow/canonical-model";
import {
  attr,
  buildGraph,
  cmp,
  edgeEvidence,
  interactionOf,
  isDependencyEdge,
  longestDepth,
  nameOf,
  reachable,
  stronglyConnected,
} from "./graph-utils.ts";
import { detectPatterns } from "./patterns.ts";
import type {
  ArchitectureInsight,
  BoundaryInfo,
  ComponentInfo,
  ComponentRole,
  DependencyInfo,
  Evidence,
  RelationshipInfo,
} from "./types.ts";

/**
 * Architecture understanding: what the components are, how they relate, which boundaries
 * contain them and how deep the dependency chains go. Works on imported infrastructure (where
 * `provenance` records source types and attributes) and on hand-drawn diagrams (canonical kind,
 * labels and connector semantics only). Pure and deterministic; never mutates the document.
 */

// --- roles ----------------------------------------------------------------------------------

/**
 * Source resource types -> role. Checked in order; the first match wins. `generic` marks types
 * that only say "this runs something" (a container, a Deployment, a Compose service): for them a
 * more specific canonical kind or container image decides the role.
 */
const TYPE_ROLES: readonly { re: RegExp; role: ComponentRole; generic?: boolean }[] = [
  {
    re: /^aws_(api_gateway|apigatewayv2)|^google_api_gateway|^azurerm_api_management|^Ingress$|^Gateway$|^HTTPRoute$|^VirtualService$/i,
    role: "gateway",
  },
  {
    re: /^aws_(lb|alb|elb)($|_)|^google_compute_(forwarding_rule|backend_service|url_map)|^azurerm_(lb|application_gateway)/i,
    role: "load_balancer",
  },
  { re: /^aws_elasticache|^aws_memorydb|^google_redis|^azurerm_redis/i, role: "cache" },
  {
    re: /^aws_(sqs|sns|kinesis|msk|mq_|eventbridge|cloudwatch_event)|^google_pubsub|^azurerm_(servicebus|eventhub|eventgrid)|^KafkaTopic$/i,
    role: "queue",
  },
  {
    re: /^aws_(db_instance|rds|dynamodb|docdb|neptune|redshift|keyspaces|timestream)|^google_(sql|spanner|bigtable|firestore|bigquery)|^azurerm_(.*sql.*|cosmosdb.*)/i,
    role: "data_store",
  },
  {
    re: /^aws_(s3|efs|ebs|fsx)|^google_storage|^azurerm_storage|^PersistentVolume(Claim)?$|^StorageClass$|^compose\.volume$/i,
    role: "storage",
  },
  { re: /^aws_(cloudfront|route53)|^google_dns|^azurerm_(dns|cdn)/i, role: "network" },
  {
    re: /^aws_(vpc|subnet|nat_gateway|internet_gateway|route_table|eip|network_interface|vpc_endpoint)|^google_compute_(network|subnetwork)|^azurerm_(virtual_network|subnet)|^compose\.network$/i,
    role: "network",
  },
  {
    re: /^aws_(security_group|network_acl|iam|kms|wafv2?|acm|secretsmanager)|^NetworkPolicy$|^(Cluster)?Role(Binding)?$|^ServiceAccount$|^google_(kms|iam)|^azurerm_(key_vault|network_security_group|role)/i,
    role: "security",
  },
  {
    re: /^ConfigMap$|^Secret$|^aws_ssm_parameter|^compose\.(config|secret)$/i,
    role: "configuration",
  },
  { re: /^openapi\./i, role: "api" },
  { re: /^Service$/, role: "network" },
  {
    re: /^aws_(instance|launch_template|autoscaling_group|ecs_|eks_|lambda|batch|elastic_beanstalk|apprunner)|^google_(compute_instance|cloud_run|cloudfunctions|container)|^azurerm_(linux_|windows_|kubernetes|function_app|app_service|container)/i,
    role: "compute",
    generic: true,
  },
  {
    re: /^(Deployment|StatefulSet|DaemonSet|ReplicaSet|Pod|Job|CronJob)$|^compose\.service$/i,
    role: "compute",
    generic: true,
  },
];

/** Container images / engines that state what a generic workload is (`attrs.image`, `attrs.engine`). */
const IMAGE_ROLES: readonly { re: RegExp; role: ComponentRole }[] = [
  { re: /\b(redis|valkey|memcached|keydb|dragonfly)\b/i, role: "cache" },
  { re: /\b(kafka|rabbitmq|nats|activemq|pulsar|redpanda|sqs|mosquitto)\b/i, role: "queue" },
  {
    re: /\b(postgres(ql)?|mysql|mariadb|mongo(db)?|cassandra|cockroach(db)?|couchdb|neo4j|elasticsearch|opensearch|clickhouse|influxdb|eventstore(db)?|sqlserver|mssql|oracle|aurora|dynamodb|scylla)\b/i,
    role: "data_store",
  },
  { re: /\b(minio)\b/i, role: "storage" },
  { re: /\b(nginx|haproxy|envoy|traefik|caddy)\b/i, role: "load_balancer" },
  { re: /\b(kong|tyk|krakend|apigee)\b/i, role: "gateway" },
];

const KIND_ROLES: Record<string, ComponentRole> = {
  service: "compute",
  client: "client",
  user: "client",
  gateway: "gateway",
  balancer: "load_balancer",
  external: "external",
  db: "data_store",
  queue: "queue",
  cache: "cache",
  document: "storage",
  cloud: "external",
  decision: "other",
};

/** Name keywords: last resort, only for nodes whose kind says nothing beyond "service". */
const NAME_ROLES: readonly { re: RegExp; role: ComponentRole }[] = [
  { re: /\b(redis|memcached?|cache)\b/i, role: "cache" },
  {
    re: /\b(queue|topic|kafka|rabbitmq|sqs|sns|pub\/?sub|event ?bus|message ?bus|broker)\b/i,
    role: "queue",
  },
  {
    re: /\b(db|database|postgres(ql)?|mysql|mongo(db)?|dynamo(db)?|cassandra|datastore|data store|event ?store|warehouse|rds)\b/i,
    role: "data_store",
  },
  { re: /\b(api ?gateway|gateway|ingress)\b/i, role: "gateway" },
  { re: /\b(load ?balancer|lb|alb|elb|nlb|haproxy|nginx)\b/i, role: "load_balancer" },
  { re: /\b(s3|bucket|blob|object ?storage|file ?storage)\b/i, role: "storage" },
  { re: /\b(browser|mobile|web ?client|user|client)\b/i, role: "client" },
];

/** AWS service ids (canonical minor 6) -> role, for nodes whose provenance type says nothing. */
const SERVICE_ROLES: readonly { re: RegExp; role: ComponentRole }[] = [
  { re: /^aws\.(api-gateway|appsync)(\.|$)/, role: "gateway" },
  { re: /^aws\.elb(\.|$)/, role: "load_balancer" },
  { re: /^aws\.(elasticache|memorydb)(\.|$)/, role: "cache" },
  { re: /^aws\.(sqs|sns|eventbridge|kinesis|mq|msk|data-firehose)(\.|$)/, role: "queue" },
  {
    re: /^aws\.(rds|aurora|dynamodb|redshift|documentdb|neptune|keyspaces|timestream|opensearch)(\.|$)/,
    role: "data_store",
  },
  { re: /^aws\.(s3|s3-glacier|efs|ebs|fsx|backup|ecr)(\.|$)/, role: "storage" },
  {
    re: /^aws\.(vpc|cloudfront|route53|transit-gateway|direct-connect|privatelink|site-to-site-vpn|client-vpn|global-accelerator)(\.|$)/,
    role: "network",
  },
  {
    re: /^aws\.(iam|kms|waf|shield|secrets-manager|certificate-manager|cognito)(\.|$)/,
    role: "security",
  },
  { re: /^aws\.general\.(users?|client|mobile-client)$/, role: "client" },
  { re: /^aws\.general\.(internet|on-premises)$/, role: "external" },
  {
    re: /^aws\.(ec2|ec2-auto-scaling|lambda|ecs|fargate|eks|elastic-beanstalk|step-functions)(\.|$)/,
    role: "compute",
  },
];

export function classifyRole(n: CanonicalNode): {
  role: ComponentRole;
  basis: ComponentInfo["roleBasis"];
} {
  const kind = n.kind ?? "service";
  // Compose records plain types (`service`, `volume`, `network`); qualify them so they cannot be
  // confused with Kubernetes kinds such as `Service`.
  const raw = n.provenance?.type;
  const type =
    raw && n.provenance?.format === "compose" && !raw.includes(".") ? `compose.${raw}` : raw;
  if (type) {
    const hit = TYPE_ROLES.find((t) => t.re.test(type));
    if (hit && !hit.generic) return { role: hit.role, basis: "type" };
    if (hit) {
      const image = `${attr(n, "image") ?? ""} ${attr(n, "engine") ?? ""}`;
      const img = IMAGE_ROLES.find((t) => t.re.test(image));
      if (img) return { role: img.role, basis: "type" };
      const byKind = KIND_ROLES[kind];
      if (byKind && byKind !== "compute") return { role: byKind, basis: "kind" };
      return { role: hit.role, basis: "type" };
    }
  }
  const bySvc = n.service ? SERVICE_ROLES.find((t) => t.re.test(n.service!)) : undefined;
  if (bySvc) return { role: bySvc.role, basis: "type" };
  const image = `${attr(n, "image") ?? ""} ${attr(n, "engine") ?? ""}`.trim();
  if (image) {
    const img = IMAGE_ROLES.find((t) => t.re.test(image));
    if (img) return { role: img.role, basis: "type" };
  }
  const byKind = KIND_ROLES[kind] ?? "other";
  if (kind !== "service") return { role: byKind, basis: "kind" };
  if (!n.provenance) {
    const text = `${n.label} ${n.subtitle ?? ""}`;
    const byName = NAME_ROLES.find((t) => t.re.test(text));
    if (byName) return { role: byName.role, basis: "name" };
  }
  return { role: byKind, basis: "kind" };
}

// --- protocols ------------------------------------------------------------------------------

const LABEL_PROTOCOLS: readonly { re: RegExp; protocol: string }[] = [
  { re: /\bhttps\b/i, protocol: "HTTPS" },
  { re: /\bgrpcs?\b/i, protocol: "gRPC" },
  { re: /\bgraphql\b/i, protocol: "GraphQL" },
  { re: /\bwss?\b|\bwebsockets?\b/i, protocol: "WebSocket" },
  { re: /\bhttp\b|\brest\b/i, protocol: "HTTP" },
  { re: /\bsql\b|\bjdbc\b|\bodbc\b/i, protocol: "SQL" },
  { re: /\bamqps?\b/i, protocol: "AMQP" },
  { re: /\bkafka\b/i, protocol: "Kafka" },
  { re: /\bmqtt\b/i, protocol: "MQTT" },
  { re: /\bresp\b|\bredis\b/i, protocol: "Redis" },
  { re: /\bsmtp\b/i, protocol: "SMTP" },
  { re: /\btcp\b/i, protocol: "TCP" },
  { re: /\budp\b/i, protocol: "UDP" },
];

/** Well-known ports -> protocol (an inference: the port is stated, the protocol is implied). */
const PORT_PROTOCOLS: Record<string, string> = {
  "80": "HTTP",
  "8080": "HTTP",
  "443": "HTTPS",
  "8443": "HTTPS",
  "5432": "SQL",
  "3306": "SQL",
  "1433": "SQL",
  "1521": "SQL",
  "26257": "SQL",
  "27017": "MongoDB",
  "6379": "Redis",
  "11211": "Memcached",
  "9092": "Kafka",
  "5672": "AMQP",
  "1883": "MQTT",
  "50051": "gRPC",
  "9200": "HTTP",
};

function protocolOf(
  e: CanonicalEdge,
  target: CanonicalNode | undefined,
): { protocol: string; basis: "explicit" | "inferred" } | undefined {
  const stated = attr(e, "protocol");
  if (stated) return { protocol: stated, basis: "explicit" };
  const label = e.label ?? "";
  const byLabel = LABEL_PROTOCOLS.find((p) => p.re.test(label));
  if (byLabel) return { protocol: byLabel.protocol, basis: "explicit" };
  const ports = (attr(e, "ports") ?? attr(e, "port") ?? (target ? attr(target, "ports") : "") ?? "")
    .split(/[,\s]+/)
    .map((p) => /(\d+)(?:\/\w+)?$/.exec(p)?.[1])
    .filter((p): p is string => p !== undefined);
  const protos = [...new Set(ports.map((p) => PORT_PROTOCOLS[p]).filter((p) => p !== undefined))];
  if (protos.length === 1) return { protocol: protos[0]!, basis: "inferred" };
  return undefined;
}

// --- boundaries -----------------------------------------------------------------------------

const BOUNDARY_KINDS: readonly { re: RegExp; kind: BoundaryInfo["kind"] }[] = [
  { re: /\bsubnets?\b/i, kind: "subnet" },
  { re: /\bnamespaces?\b|^ns[:/ ]/i, kind: "namespace" },
  { re: /\b(vpc|vnet|network|net)\b/i, kind: "network" },
  { re: /\bmodules?\b|^module\./i, kind: "module" },
  { re: /\b(account|project|subscription|tenant)\b/i, kind: "account" },
  { re: /\btags?\b/i, kind: "tag" },
];

const FORMAT_BOUNDARY: Record<string, BoundaryInfo["kind"]> = {
  kubernetes: "namespace",
  compose: "network",
};

/** Typed AWS containers (canonical minor 6) decide the boundary kind; labels are not guessed. */
const TYPED_BOUNDARY: Readonly<Record<string, BoundaryInfo["kind"]>> = {
  "aws.account": "account",
  "aws.vpc": "network",
  "aws.subnet.public": "subnet",
  "aws.subnet.private": "subnet",
  "aws.subnet.isolated": "subnet",
  "aws.security-group": "network",
  "aws.network-acl": "network",
};

const PRIVATE_LABEL = /\b(private|internal|isolated|restricted|dmz)\b/i;
const SECURITY_TYPES =
  /^(NetworkPolicy|aws_security_group|aws_network_acl|azurerm_network_security_group|google_compute_firewall)$/;

function boundaries(
  doc: CanonicalDocument,
  nodes: readonly CanonicalNode[],
): { list: BoundaryInfo[]; innermost: Map<string, string> } {
  const groups = doc.diagram.groups ?? [];
  const byId = new Map(groups.map((g) => [g.id, g]));
  const members = new Map<string, string[]>(groups.map((g) => [g.id, []]));
  const innermost = new Map<string, string>();
  for (const n of nodes) {
    if (n.groupId === undefined || !byId.has(n.groupId)) continue;
    innermost.set(n.id, byId.get(n.groupId)!.label || n.groupId);
    const seen = new Set<string>();
    let g = byId.get(n.groupId);
    while (g && !seen.has(g.id)) {
      seen.add(g.id);
      members.get(g.id)!.push(n.id);
      g = g.parentId !== undefined ? byId.get(g.parentId) : undefined;
    }
  }
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const list: BoundaryInfo[] = [];
  for (const g of [...groups].sort((a, b) => cmp(a.id, b.id))) {
    const ids = [...new Set(members.get(g.id)!)].sort(cmp);
    const evidence: Evidence[] = [];
    let kind: BoundaryInfo["kind"] = "other";
    const typed = g.kind ? TYPED_BOUNDARY[g.kind] : undefined;
    const byLabel = BOUNDARY_KINDS.find((b) => b.re.test(g.label));
    if (typed) {
      kind = typed;
      evidence.push({
        text: `group "${g.label}" is typed ${g.kind}`,
        nodeIds: ids,
        inferred: false,
      });
    } else if (byLabel) {
      kind = byLabel.kind;
      evidence.push({
        text: `group "${g.label}" is labelled as a ${kind}`,
        nodeIds: ids,
        inferred: false,
      });
    } else {
      const formats = new Set(ids.map((id) => nodeById.get(id)?.provenance?.format));
      const only = formats.size === 1 ? [...formats][0] : undefined;
      if (only !== undefined && FORMAT_BOUNDARY[only]) {
        kind = FORMAT_BOUNDARY[only]!;
        evidence.push({
          text: `group "${g.label}" groups ${only} resources, which the importer groups by ${kind}`,
          nodeIds: ids,
          inferred: true,
        });
      }
    }
    let security = false;
    if (g.kind === "aws.subnet.private" || g.kind === "aws.subnet.isolated") {
      security = true;
      evidence.push({
        text: `"${g.label}" is a ${g.kind.slice("aws.subnet.".length)} subnet`,
        nodeIds: ids,
        inferred: false,
      });
    } else if (!typed && (kind === "subnet" || kind === "network") && PRIVATE_LABEL.test(g.label)) {
      security = true;
      evidence.push({
        text: `"${g.label}" is stated to be private/internal`,
        nodeIds: ids,
        inferred: false,
      });
    }
    const guards = ids.filter((id) =>
      SECURITY_TYPES.test(nodeById.get(id)?.provenance?.type ?? ""),
    );
    if (guards.length > 0) {
      security = true;
      evidence.push({
        text: `contains access control: ${guards.map((id) => nameOf(nodeById.get(id), id)).join(", ")}`,
        nodeIds: guards,
        inferred: false,
      });
    }
    list.push({ id: g.id, label: g.label, kind, nodeIds: ids, security, evidence });
  }
  return { list, innermost };
}

// --- main -----------------------------------------------------------------------------------

export function understandArchitecture(doc: CanonicalDocument): ArchitectureInsight {
  const nodes = [...doc.diagram.nodes].sort((a, b) => cmp(a.id, b.id));
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const edges = [...doc.diagram.edges]
    .filter((e) => nodeById.has(e.from) && nodeById.has(e.to))
    .sort((a, b) => cmp(a.id, b.id));
  const depEdges = edges.filter((e) => isDependencyEdge(e) && e.from !== e.to);
  const graph = buildGraph(
    nodes.map((n) => n.id),
    depEdges.map((e) => [e.from, e.to] as const),
  );

  const { list: boundaryList, innermost } = boundaries(doc, nodes);

  const components: ComponentInfo[] = nodes.map((n) => {
    const { role, basis } = classifyRole(n);
    const c: ComponentInfo = {
      id: n.id,
      label: n.label,
      kind: n.kind ?? "service",
      role,
      inbound: graph.in.get(n.id)!.length,
      outbound: graph.out.get(n.id)!.length,
      roleBasis: basis,
    };
    if (n.provenance) {
      c.format = n.provenance.format;
      if (n.provenance.type !== undefined) c.type = n.provenance.type;
      c.ref = n.provenance.ref;
    }
    const b = innermost.get(n.id);
    if (b !== undefined) c.boundary = b;
    return c;
  });

  const relationships: RelationshipInfo[] = edges.map((e) => {
    const from = nodeById.get(e.from);
    const to = nodeById.get(e.to);
    const interaction = interactionOf(e);
    const why = e.provenance?.evidence ?? e.label ?? interaction;
    const r: RelationshipInfo = {
      id: e.id,
      from: e.from,
      to: e.to,
      interaction,
      explicit: e.provenance?.inferred !== true,
      evidence: edgeEvidence(e, `${nameOf(from, e.from)} -> ${nameOf(to, e.to)} (${why})`),
    };
    const p = protocolOf(e, to);
    if (p) {
      r.protocol = p.protocol;
      r.protocolBasis = p.basis;
    }
    return r;
  });

  const sccs = stronglyConnected(graph);
  const depth = longestDepth(graph, sccs);
  const dependencies: DependencyInfo[] = nodes.map((n) => ({
    nodeId: n.id,
    dependsOn: graph.out.get(n.id)!,
    dependents: graph.in.get(n.id)!,
    transitive: [...reachable(graph, [n.id])].filter((v) => v !== n.id).length,
    depth: depth.get(n.id)!,
  }));

  const entryPoints = nodes
    .filter((n) => graph.in.get(n.id)!.length === 0 && graph.out.get(n.id)!.length > 0)
    .map((n) => n.id);

  const count = (role: ComponentRole) => components.filter((c) => c.role === role).length;
  const formats = [
    ...new Set(
      [...nodes, ...edges].map((x) => x.provenance?.format).filter((f) => f !== undefined),
    ),
  ].sort(cmp);

  const insight: ArchitectureInsight = {
    summary: {
      components: components.length,
      relationships: relationships.length,
      dataStores: count("data_store"),
      queues: count("queue"),
      caches: count("cache"),
      externals: count("external"),
      boundaries: boundaryList.length,
      explicitRelationships: relationships.filter((r) => r.explicit).length,
      inferredRelationships: relationships.filter((r) => !r.explicit).length,
      formats,
    },
    components,
    relationships,
    boundaries: boundaryList,
    dependencies,
    patterns: [],
    entryPoints,
  };
  insight.patterns = detectPatterns(doc, insight);
  return insight;
}
