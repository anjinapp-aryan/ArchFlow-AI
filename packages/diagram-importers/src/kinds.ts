import { NODE_KINDS, type CanonicalNode } from "@archflow/canonical-model";

/**
 * Component-kind inference shared by the text-description parser and the diagram importers.
 *
 * Two modes over ONE keyword table:
 * - `inferKind` (text parser, unchanged behaviour): first matching rule wins, default `service`.
 * - `inferImportedKind` (diagram importers, strict): used only when the source states no kind.
 *   It returns a kind only when exactly one infrastructure kind matches, and never when the label
 *   names a role ("User Service", "Kafka Consumer", "Database Proxy"): such components are
 *   services that talk to the infrastructure, not the infrastructure itself.
 */

type Kind = CanonicalNode["kind"];

interface KindRule {
  re: RegExp;
  kind: Kind;
  /** Part of the original text-parser table (order and patterns must not change). */
  legacy: boolean;
}

const KIND_RULES: readonly KindRule[] = [
  // ---- original text-parser table (packages/scenario-synthesizer/src/text.ts until 0.2.0) ----
  { re: /\b(user|customer|person|actor|admin|operator)s?\b/i, kind: "user", legacy: true },
  {
    re: /\b(client|browser|mobile|frontend|front-end|web\s*app|spa|ui)\b/i,
    kind: "client",
    legacy: true,
  },
  { re: /\bgateway\b/i, kind: "gateway", legacy: true },
  { re: /\b(load\s*balancer|lb|nginx|haproxy|alb|elb)\b/i, kind: "balancer", legacy: true },
  {
    re: /\b(kafka|queue|rabbit\s*mq|rabbitmq|sqs|sns|pub\s*\/?\s*sub|kinesis|event\s*(bus|hub)|topic|nats|broker)\b/i,
    kind: "queue",
    legacy: true,
  },
  { re: /\b(redis|memcached|cache)\b/i, kind: "cache", legacy: true },
  {
    re: /\b(postgres(ql)?|mysql|mariadb|mongo(db)?|dynamo(db)?|cassandra|sqlite|oracle|database|db|sql\s*server|elasticsearch|warehouse)\b/i,
    kind: "db",
    legacy: true,
  },
  { re: /\b(s3|bucket|blob|storage|cdn)\b/i, kind: "cloud", legacy: true },
  {
    re: /\b(stripe|paypal|twilio|sendgrid|third[- ]party|external)\b/i,
    kind: "external",
    legacy: true,
  },
  // ---- importer-only additions (never used by the text parser) ----
  { re: /\bingress\b/i, kind: "gateway", legacy: false },
  { re: /\b(nlb|load\s*balancing)\b/i, kind: "balancer", legacy: false },
  { re: /\b(memcache|valkey|elasticache|memorystore)\b/i, kind: "cache", legacy: false },
  { re: /\b(aurora|cosmos\s*db|spanner|bigtable|firestore|neptune)\b/i, kind: "db", legacy: false },
  {
    re: /\b(rabbit|activemq|event\s*grid|service\s*bus|eventbridge)\b/i,
    kind: "queue",
    legacy: false,
  },
];

/** Text-parser inference: first matching original rule, else `service`. Behaviour frozen. */
export function inferKind(label: string): Kind {
  for (const r of KIND_RULES) if (r.legacy && r.re.test(label)) return r.kind;
  return "service";
}

/** Kinds the importers infer from labels; the rest need an explicit kind or shape. */
export const IMPORT_INFERRED_KINDS: readonly Kind[] = [
  "queue",
  "cache",
  "db",
  "gateway",
  "balancer",
];

/**
 * Words naming a component that USES infrastructure rather than being it. A label containing
 * one is never inferred ("User Service", "Kafka Consumer", "Cache Warmer Job", "DB Proxy").
 */
const ROLE_WORDS =
  /\b(service|services|svc|microservice|worker|consumer|producer|publisher|subscriber|listener|handler|processor|adapter|connector|proxy|driver|job|scheduler|lambda|function|exporter|writer|reader|controller|operator|warmer|loader|client|sdk|library|monitor|dashboard)\b/i;

export type ImportedKindInference =
  { kind: Kind; keyword: string } | { ambiguous: Kind[] } | { role: string } | undefined;

/**
 * Strict label inference for imported diagrams.
 * - Role word present: no inference (`{ role }`).
 * - Exactly one inferable kind matches: that kind and the matched keyword.
 * - Several different kinds match ("Redis DB", "Kafka gateway"): `{ ambiguous }`, no inference.
 * - Nothing matches: `undefined`.
 */
export function inferImportedKind(label: string): ImportedKindInference {
  const text = label.trim();
  if (text === "") return undefined;
  const role = ROLE_WORDS.exec(text);
  const found = new Map<Kind, string>();
  for (const r of KIND_RULES) {
    if (!IMPORT_INFERRED_KINDS.includes(r.kind)) continue;
    const m = r.re.exec(text);
    if (m && !found.has(r.kind)) found.set(r.kind, m[0]);
  }
  if (found.size === 0) return undefined;
  if (role) return { role: role[0] };
  if (found.size > 1) return { ambiguous: [...found.keys()] };
  const [[kind, keyword]] = [...found.entries()] as [[Kind, string]];
  return { kind, keyword };
}

/** Accepted spellings of an explicit kind besides the canonical names. */
const KIND_ALIASES: Readonly<Record<string, Kind>> = {
  database: "db",
  load_balancer: "balancer",
  loadbalancer: "balancer",
  lb: "balancer",
  api_gateway: "gateway",
  message_queue: "queue",
  actor: "user",
};

/** An explicitly stated kind (e.g. a draw.io `kind` attribute), or undefined when not valid. */
export function parseKindName(value: string): Kind | undefined {
  const v = value
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if ((NODE_KINDS as readonly string[]).includes(v)) return v as Kind;
  return KIND_ALIASES[v];
}

/**
 * Cloud-provider icon names -> kind, as `"<library> <kind>": "<name> <name> ..."`. Names verified
 * in the draw.io shape libraries at jgraph/drawio 44dc33fb1ec64c9675b4346e667191a4e0de24de
 * (Apache-2.0; names only, no stencil or icon data, see THIRD_PARTY_NOTICES.md):
 * src/main/webapp/js/diagramly/sidebar/Sidebar-AWS4.js (`shape=mxgraph.aws4.<name>` and
 * `resIcon=mxgraph.aws4.<name>`), Sidebar-Azure.js (`shape=mxgraph.azure.<name>`),
 * Sidebar-Azure2.js (`image=img/lib/azure2/<category>/<Name>.svg`, lower-cased here),
 * Sidebar-GCP2.js (`shape=mxgraph.gcp2.<name>`), Sidebar-Kubernetes.js
 * (`shape=mxgraph.kubernetes.icon2;prIcon=<name>`).
 * Only icons that unambiguously denote one canonical kind are listed. Container platforms
 * (ECS, EKS, AKS, GKE, Kubernetes pods/services) have no canonical kind and stay `service`;
 * network gateways (NAT, internet, transit, VPN) are not API gateways and are not listed.
 */
const ICON_TABLE: Readonly<Record<string, string>> = {
  "aws4 queue":
    "sqs sns mq mq_broker queue eventbridge eventbridge_custom_event_bus_resource eventbridge_default_event_bus_resource eventbridge_saas_partner_event_bus_resource kinesis kinesis_data_streams kinesis_data_firehose managed_streaming_for_kafka",
  "aws4 cache":
    "elasticache elasticache_for_memcached elasticache_for_redis elasticache_for_valkey cache_node memorydb_for_redis dynamodb_dax",
  "aws4 db":
    "rds rds_instance rds_mariadb_instance rds_mysql_instance rds_postgresql_instance rds_oracle_instance rds_sql_server_instance rds_multi_az rds_multi_az_db_cluster aurora aurora_instance dynamodb documentdb_with_mongodb_compatibility documentdb_elastic_clusters neptune keyspaces redshift database generic_database oracle_database_at_aws",
  "aws4 gateway": "api_gateway",
  "aws4 balancer":
    "application_load_balancer network_load_balancer classic_load_balancer gateway_load_balancer elastic_load_balancing",
  "azure cache": "azure_cache",
  "azure balancer": "azure_load_balancer load_balancer_generic",
  "azure db": "database mysql_database sql_database sql_database_sql_azure",
  "azure queue":
    "queue_generic service_bus service_bus_queues service_bus_topics_and_subscriptions storage_queue",
  "azure2 db":
    "azure_cosmos_db sql_database azure_sql sql_server sql_managed_instance azure_database_mysql_server azure_database_postgresql_server azure_database_mariadb_server managed_database",
  "azure2 cache": "cache_redis azure_managed_redis cache",
  "azure2 queue": "service_bus event_hubs event_grid_topics storage_queue azure_pubsub",
  "azure2 balancer": "load_balancers application_gateways",
  "azure2 gateway": "api_management_services",
  "gcp2 balancer": "load_balancing",
  "gcp2 queue": "task_queues_2",
  // Kubernetes Ingress
  "kubernetes gateway": "ing",
};

const ICON_KINDS: ReadonlyMap<string, Kind> = new Map(
  Object.entries(ICON_TABLE).flatMap(([key, list]) => {
    const [library, kind] = key.split(" ") as [string, Kind];
    return list.split(" ").map((name): [string, Kind] => [`${library}.${name}`, kind]);
  }),
);

/** Icon keys (`aws4.<name>`, `azure2.<name>`, ...) named by a draw.io style. */
function iconKeys(style: ReadonlyMap<string, string>): string[] {
  const keys: string[] = [];
  for (const k of ["resIcon", "shape"]) {
    // `_alt` icons are drawing variants of the same AWS service
    const m = /^mxgraph\.(aws4|azure|gcp2)\.([a-z0-9_]+?)(_alt)?$/i.exec(style.get(k) ?? "");
    if (m) keys.push(`${m[1]!.toLowerCase()}.${m[2]!.toLowerCase()}`);
  }
  if (/^mxgraph\.kubernetes\.icon2?$/i.test(style.get("shape") ?? "")) {
    const pr = style.get("prIcon");
    if (pr) keys.push(`kubernetes.${pr.toLowerCase()}`);
  }
  const img = /^img\/lib\/azure2\/[a-z_]+\/([A-Za-z0-9_]+)\.svg$/.exec(style.get("image") ?? "");
  if (img) keys.push(`azure2.${img[1]!.toLowerCase()}`);
  return keys;
}

/**
 * Kind from a draw.io cloud icon in a parsed style, with the icon key that decided it.
 * `style` maps style keys (`shape`, `resIcon`, `prIcon`, `image`) to values.
 */
export function kindFromIcon(
  style: ReadonlyMap<string, string>,
): { kind: Kind; icon: string } | undefined {
  for (const key of iconKeys(style)) {
    const kind = ICON_KINDS.get(key);
    if (kind) return { kind, icon: key };
  }
  return undefined;
}

/**
 * draw.io AWS4 icon names -> AWS service id, as `name` (id `aws.<name with _ as ->`) or
 * `name:id` (id `aws.<id>`). Only ids the AWS catalogue guarantees (`REQUIRED_SERVICE_IDS`,
 * checked by a unit test) are used, so the importer does not need the catalogue itself.
 */
const AWS4_SERVICES = new Map(
  (
    "ec2 instance:ec2 instances:ec2 lambda lambda_function:lambda ecs elastic_container_service:ecs " +
    "eks elastic_kubernetes_service:eks ecr elastic_container_registry:ecr fargate elastic_beanstalk " +
    "ec2_auto_scaling auto_scaling2:ec2-auto-scaling elastic_load_balancing:elb classic_load_balancer:elb " +
    "application_load_balancer:elb.alb network_load_balancer:elb.nlb cloudfront route_53:route53 " +
    "api_gateway nat_gateway:vpc.nat-gateway internet_gateway:vpc.internet-gateway endpoints:vpc.endpoint " +
    "direct_connect transit_gateway rds rds_instance:rds aurora aurora_instance:aurora dynamodb " +
    "elasticache elasticache_for_redis:elasticache elasticache_for_memcached:elasticache " +
    "elasticache_for_valkey:elasticache redshift s3 simple_storage_service:s3 elastic_file_system:efs " +
    "elastic_block_store:ebs backup sqs sns eventbridge step_functions kinesis kinesis_data_streams:kinesis " +
    "mq identity_and_access_management:iam cognito waf shield key_management_service:kms secrets_manager " +
    "certificate_manager cloudwatch cloudwatch_2:cloudwatch cloudtrail systems_manager " +
    "users:general.users user:general.users client:general.client mobile_client:general.mobile-client " +
    "internet:general.internet internet_alt1:general.internet internet_alt2:general.internet " +
    "traditional_server:general.on-premises corporate_data_center:general.on-premises"
  )
    .split(" ")
    .map((e): [string, string] => {
      const [name, id] = e.split(":") as [string, string | undefined];
      return [`aws4.${name}`, `aws.${id ?? name.replace(/_/g, "-")}`];
    }),
);

/** AWS service id (e.g. `aws.rds`) of a draw.io AWS4 icon in a parsed style, if known. */
export function serviceFromIcon(style: ReadonlyMap<string, string>): string | undefined {
  for (const key of iconKeys(style)) {
    const id = AWS4_SERVICES.get(key);
    if (id) return id;
  }
  return undefined;
}

/** The draw.io AWS4 icon table (for tests). */
export const AWS4_SERVICE_IDS: ReadonlyMap<string, string> = AWS4_SERVICES;
