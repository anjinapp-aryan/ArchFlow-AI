import { serviceForTerraform } from "@archflow/aws-architecture";
import type { CanonicalNode, GroupKind } from "@archflow/canonical-model";
import {
  Issues,
  MAX_INPUT_CHARS,
  checkInput,
  type ImportOptions,
  type ImportResult,
} from "../common.ts";
import {
  buildArchitecture,
  isSecretKey,
  type SpecEdge,
  type SpecGroup,
  type SpecNode,
} from "./graph.ts";
import { parseHcl, parseTfJson, type HclBody, type HclValue } from "./hcl.ts";

/**
 * Terraform importer (HCL2 native syntax and `.tf.json`). The configuration is parsed by the
 * bounded parser in `hcl.ts`; nothing is evaluated, no module source, provider or file it names
 * is ever fetched or read.
 *
 * Mapping (readable rules, applied in this order):
 * - Every `resource` type is classified by the tables below as a component (with a node kind),
 *   a network boundary (VPC / subnet / VNet / resource group / GCP network), a security group,
 *   or plumbing (IAM, routing, associations, listeners, target groups, parameter groups, ...).
 *   Unknown types become `service` components (info `terraform.unknown_resource_type`).
 *   Plumbing is hidden (info `terraform.plumbing_hidden`) but still used to connect components.
 * - `data` blocks become components only when their type maps to a component kind AND a drawn
 *   component references them. `module` blocks become one `cloud` component each; their source
 *   is recorded as an attribute and never fetched.
 * - Edges go from the dependent to the thing it uses: `depends_on` (evidence "depends_on") and
 *   attribute references (evidence "reference: <attribute path>"). A reference to hidden
 *   plumbing is followed through up to 5 hidden resources to the drawn component behind it
 *   ("... via <address>"). "Connector" resources (load balancer listeners, target group
 *   attachments, Lambda event source mappings, SNS subscriptions, API Gateway integrations,
 *   EventBridge targets, S3 notifications) produce an edge between the two components they link,
 *   e.g. load balancer -> instances behind its target group.
 * - Boundaries: a component is placed in the subnet it references (directly or through one
 *   hidden resource such as a network interface or DB subnet group); several subnets of one VPC
 *   place it in the VPC. Subnets nest in their VPC, VNets in their resource group.
 * - Security groups (AWS): not drawn. Their ingress rules (inline blocks, `aws_security_group_rule`,
 *   `aws_vpc_security_group_ingress_rule`) become attrs `security_groups` / `ingress` of the
 *   components that use them; ingress from 0.0.0.0/0 or ::/0 sets `public: "true"` (unless the
 *   component states otherwise) and `public_ports`. Ingress from another security group yields an
 *   INFERRED edge from the components using the source group to those using the target group.
 *   Azure NSGs and GCP firewalls are treated as plumbing (not analysed).
 * - Standard attrs are filled only from values the source states literally (never defaults).
 *   Literal secret values are never copied; they set `secrets_inline: "true"`.
 * - `variable` blocks: names and descriptions only (in the diagram description); defaults are
 *   never copied. `output` blocks: listed in the `outputs` attr of the components they reference.
 * - AWS structure (canonical minor 6): components get `service` from the AWS catalogue
 *   (`serviceForTerraform`; the kind stays as above). VPC boundaries are typed `aws.vpc` inside an
 *   `aws.region` container (the literal provider region, else "Region (not stated)", warning
 *   `terraform.aws_region_unknown`); regional AWS services outside any VPC are placed in it.
 *   Subnets are typed public (`map_public_ip_on_launch = true`, or a route to an internet
 *   gateway in their route table), private (a route out through anything else, e.g. a NAT
 *   gateway) or isolated (a route table without a route out). A subnet whose route table is not
 *   in the source stays an untyped subnet (warning `terraform.subnet_tier_unknown`). A literal
 *   `availability_zone` puts the subnet in an `aws.availability-zone` container inside its VPC.
 */

/** Options of the infrastructure importers: the file name is used for provenance and ids. */
export interface TerraformOptions extends ImportOptions {
  fileName?: string;
}

const MAX_FILES = 500;
const MAX_COLLAPSE_HOPS = 5;
const MAX_EDGES_PER_SOURCE = 200;

type Kind = CanonicalNode["kind"];
type Net = "vpc" | "subnet" | "rg";
type Role =
  | { role: "component"; kind: Kind }
  | { role: "network"; net: Net }
  | { role: "sg" }
  | { role: "plumbing" }
  | { role: "unknown" };

// ---- classification tables ------------------------------------------------------------------

const NETWORK: [RegExp, Net][] = [
  [/^aws_(default_)?vpc$/, "vpc"],
  [/^aws_(default_)?subnet$/, "subnet"],
  [/^azurerm_virtual_network$/, "vpc"],
  [/^azurerm_subnet$/, "subnet"],
  [/^azurerm_resource_group$/, "rg"],
  [/^google_compute_network$/, "vpc"],
  [/^google_compute_subnetwork$/, "subnet"],
];

const SECURITY_GROUP = /^aws_(default_)?security_group$/;

/** Checked before the component tables. */
const PLUMBING: RegExp[] = [
  // AWS
  /^aws_(iam|route|route_table|main_route_table|internet_gateway|egress_only_internet_gateway|nat_gateway|eip|vpc_endpoint|vpc_peering|network_acl|network_interface|key_pair|kms|acm|cloudwatch_log|cloudwatch_metric_alarm|cloudwatch_dashboard|ssm|secretsmanager|lb_listener|alb_listener|lb_target_group|alb_target_group|lb_cookie|launch_template|launch_configuration|db_subnet_group|db_parameter_group|db_option_group|rds_cluster_parameter_group|rds_cluster_instance|docdb_subnet_group|docdb_cluster_instance|neptune_subnet_group|neptune_cluster_instance|elasticache_subnet_group|elasticache_parameter_group|memorydb_subnet_group|ecs_cluster|ecs_task_definition|ecs_capacity_provider|ecs_cluster_capacity_providers|lambda_permission|lambda_event_source_mapping|lambda_layer_version|lambda_alias|lambda_function_url|sns_topic_subscription|sns_topic_policy|sqs_queue_policy|sqs_queue_redrive|s3_bucket_|s3_object|cloudwatch_event_target|route53_zone|wafv2_web_acl_association|autoscaling_policy|autoscaling_attachment|autoscaling_schedule|appautoscaling|security_group_rule|vpc_security_group_|vpc_dhcp|default_route_table|default_network_acl|flow_log|placement_group|volume_attachment|ebs_snapshot|ami|ecr_lifecycle|ecr_repository_policy|cloudfront_origin_access|cloudfront_cache_policy|cloudfront_origin_request_policy|cloudfront_response_headers_policy|cloudfront_function|eks_addon|eks_access|apigatewayv2_(?!api$)|api_gateway_(?!rest_api$))/,
  // Azure
  /^azurerm_(network_interface|public_ip|network_security|role_assignment|role_definition|key_vault|private_endpoint|private_dns|dns_|lb_|service_plan|app_service_plan|storage_container|storage_blob|user_assigned_identity|log_analytics|application_insights|monitor_|route_table|route$|nat_gateway|management_lock|subnet_)/,
  // GCP
  /^google_(compute_instance_template|compute_region_instance_template|compute_url_map|compute_region_url_map|compute_target_|compute_region_target_|compute_health_check|compute_region_health_check|compute_http_health_check|compute_firewall|compute_router|compute_address|compute_global_address|compute_instance_group$|compute_backend_service|compute_region_backend_service|compute_backend_bucket|compute_ssl_certificate|compute_managed_ssl_certificate|compute_route|project|service_account|dns_|sql_database$|sql_user|pubsub_subscription|kms_|secret_manager|vpc_access_connector|service_networking|organization|folder|billing)/,
  // generic: identity bindings, associations, attachments, policies
  /_(iam_member|iam_binding|iam_policy|association|attachment|policy|policy_attachment|role_policy|authorization_rule|firewall_rule)$/,
  // utility providers
  /^(random|null|time|tls|local|template|archive|terraform|http|external|cloudinit)_/,
  /^(null_resource|terraform_data)$/,
];

const COMPONENT: [RegExp, Kind][] = [
  // AWS
  [/^aws_(lb|alb|elb)$/, "balancer"],
  [
    /^aws_(api_gateway_rest_api|apigatewayv2_api|cloudfront_distribution|appsync_graphql_api|wafv2_web_acl|globalaccelerator_accelerator)$/,
    "gateway",
  ],
  [
    /^aws_(db_instance|rds_cluster|dynamodb_table|docdb_cluster|neptune_cluster|redshift_cluster|opensearch_domain|elasticsearch_domain|keyspaces_table|timestreamwrite_table|qldb_ledger)$/,
    "db",
  ],
  [
    /^aws_(elasticache_cluster|elasticache_replication_group|elasticache_serverless_cache|memorydb_cluster|dax_cluster)$/,
    "cache",
  ],
  [
    /^aws_(sqs_queue|sns_topic|kinesis_stream|kinesis_firehose_delivery_stream|msk_cluster|msk_serverless_cluster|mq_broker|cloudwatch_event_bus|cloudwatch_event_rule|scheduler_schedule|pipes_pipe)$/,
    "queue",
  ],
  // storage-like resources use the `document` shape (S3, EFS, EBS, ECR, Glacier, backups)
  [
    /^aws_(s3_bucket|efs_file_system|ebs_volume|ecr_repository|glacier_vault|backup_vault|fsx_\w+_file_system)$/,
    "document",
  ],
  [
    /^aws_(instance|spot_instance_request|lambda_function|ecs_service|eks_cluster|eks_node_group|eks_fargate_profile|autoscaling_group|batch_compute_environment|batch_job_queue|sfn_state_machine|elastic_beanstalk_environment|apprunner_service|lightsail_instance|emr_cluster|glue_job|sagemaker_endpoint|cognito_user_pool|amplify_app)$/,
    "service",
  ],
  [/^aws_route53_record$/, "external"],
  // Azure
  [/^azurerm_(lb|application_gateway|traffic_manager_profile)$/, "balancer"],
  [
    /^azurerm_(api_management|frontdoor|cdn_frontdoor_profile|cdn_profile|web_application_firewall_policy)$/,
    "gateway",
  ],
  [
    /^azurerm_(mssql_server|mssql_database|mssql_managed_instance|sql_server|sql_database|postgresql_server|postgresql_flexible_server|postgresql_database|postgresql_flexible_server_database|mysql_server|mysql_flexible_server|mysql_database|mariadb_server|cosmosdb_account|cosmosdb_sql_database|cosmosdb_mongo_database)$/,
    "db",
  ],
  [/^azurerm_(redis_cache|redis_enterprise_cluster)$/, "cache"],
  [
    /^azurerm_(servicebus_namespace|servicebus_queue|servicebus_topic|eventhub_namespace|eventhub|eventgrid_topic|eventgrid_domain|storage_queue)$/,
    "queue",
  ],
  [/^azurerm_(storage_account|container_registry|storage_share)$/, "document"],
  [
    /^azurerm_(linux_virtual_machine|windows_virtual_machine|virtual_machine|linux_virtual_machine_scale_set|windows_virtual_machine_scale_set|orchestrated_virtual_machine_scale_set|kubernetes_cluster|kubernetes_cluster_node_pool|app_service|linux_web_app|windows_web_app|function_app|linux_function_app|windows_function_app|container_app|container_group|spring_cloud_app|logic_app_workflow|static_web_app|static_site)$/,
    "service",
  ],
  // GCP
  [/^google_compute_(global_)?forwarding_rule$/, "balancer"],
  [
    /^google_(api_gateway_gateway|api_gateway_api|endpoints_service|compute_security_policy)$/,
    "gateway",
  ],
  [
    /^google_(sql_database_instance|spanner_instance|spanner_database|bigtable_instance|firestore_database|bigquery_dataset|alloydb_cluster)$/,
    "db",
  ],
  [/^google_(redis_instance|memcache_instance)$/, "cache"],
  [/^google_(pubsub_topic|cloud_tasks_queue)$/, "queue"],
  [/^google_(storage_bucket|filestore_instance|artifact_registry_repository)$/, "document"],
  [
    /^google_(compute_instance|compute_instance_group_manager|compute_region_instance_group_manager|container_cluster|container_node_pool|cloud_run_service|cloud_run_v2_service|cloud_run_v2_job|cloudfunctions_function|cloudfunctions2_function|app_engine_application|app_engine_standard_app_version|dataflow_job|composer_environment)$/,
    "service",
  ],
];

function classify(type: string): Role {
  for (const [re, net] of NETWORK) if (re.test(type)) return { role: "network", net };
  if (SECURITY_GROUP.test(type)) return { role: "sg" };
  // explicit component types win over the generic suffix rules (e.g. aws_s3_bucket vs aws_s3_bucket_policy)
  for (const [re, kind] of COMPONENT) if (re.test(type)) return { role: "component", kind };
  for (const re of PLUMBING) if (re.test(type)) return { role: "plumbing" };
  return { role: "unknown" };
}

/** Hidden resources that link two components: [from attribute paths, to attribute paths, async]. */
const CONNECTORS: Record<string, { from: string[]; to: string[]; async?: boolean }> = {
  aws_lb_listener: {
    from: ["load_balancer_arn"],
    to: ["default_action.target_group_arn", "default_action.forward.target_group.arn"],
  },
  aws_lb_listener_rule: {
    from: ["listener_arn"],
    to: ["action.target_group_arn", "action.forward.target_group.arn"],
  },
  aws_lb_target_group_attachment: { from: ["target_group_arn"], to: ["target_id"] },
  aws_autoscaling_attachment: {
    from: ["lb_target_group_arn", "elb"],
    to: ["autoscaling_group_name"],
  },
  aws_lambda_event_source_mapping: {
    from: ["function_name"],
    to: ["event_source_arn"],
    async: true,
  },
  aws_sns_topic_subscription: { from: ["topic_arn"], to: ["endpoint"], async: true },
  aws_api_gateway_integration: { from: ["rest_api_id"], to: ["uri"] },
  aws_apigatewayv2_integration: { from: ["api_id"], to: ["integration_uri"] },
  aws_cloudwatch_event_target: { from: ["rule"], to: ["arn"], async: true },
  aws_s3_bucket_notification: {
    from: ["bucket"],
    to: ["queue.queue_arn", "topic.topic_arn", "lambda_function.lambda_function_arn"],
    async: true,
  },
  aws_wafv2_web_acl_association: { from: ["web_acl_arn"], to: ["resource_arn"] },
};
CONNECTORS["aws_alb_listener"] = CONNECTORS["aws_lb_listener"]!;
CONNECTORS["aws_alb_listener_rule"] = CONNECTORS["aws_lb_listener_rule"]!;
CONNECTORS["aws_alb_target_group_attachment"] = CONNECTORS["aws_lb_target_group_attachment"]!;

/** Attributes that name a resource, in order of preference (after the `Name` tag). */
const LABEL_ATTRS = [
  "name",
  "identifier",
  "function_name",
  "bucket",
  "cluster_identifier",
  "replication_group_id",
  "cluster_id",
  "dataset_id",
];

const TARGET_GROUP = /^aws_(lb|alb)_target_group$/;
/** Route attributes naming where traffic leaves a route table (`gateway_id` may be an IGW). */
const ROUTE_TARGETS = [
  "gateway_id",
  "nat_gateway_id",
  "transit_gateway_id",
  "vpc_peering_connection_id",
  "egress_only_gateway_id",
  "network_interface_id",
  "vpc_endpoint_id",
  "local_gateway_id",
  "carrier_gateway_id",
  "core_network_arn",
  "instance_id",
];
const LISTENER = /^aws_(lb|alb)_listener$/;

// ---- configuration model --------------------------------------------------------------------

interface RefUse {
  path: string;
  ref: string;
}

interface Item {
  /** Address: `aws_lb.web`, `data.aws_ami.x`, `module.vpc`. */
  key: string;
  mode: "resource" | "data" | "module";
  type: string;
  name: string;
  body: HclBody;
  file: string;
  line: number;
  uses: RefUse[];
  dependsOn: string[];
  role: Role;
}

const SKIP_ATTRS = new Set(["depends_on", "provider", "providers", "lifecycle", "count"]);
const SKIP_BLOCKS = new Set(["lifecycle", "provisioner", "connection"]);
const RESOURCE_TYPE = /^[a-z][a-z0-9]*_[a-z0-9_-]*$/;

/** Values of the attribute or nested-block path `a.b.c` (nested blocks and object attributes). */
function valuesAt(body: HclBody, path: string): HclValue[] {
  const segs = path.split(".");
  let bodies: HclBody[] = [body];
  for (let i = 0; i < segs.length - 1; i++) bodies = bodies.flatMap((b) => children(b, segs[i]!));
  const last = segs[segs.length - 1]!;
  const out: HclValue[] = [];
  for (const b of bodies) for (const a of b.attributes) if (a.name === last) out.push(a.value);
  return out;
}

function toBody(v: HclValue): HclBody[] {
  if (v.kind === "object")
    return [
      {
        attributes: v.entries.map((e) => ({ name: e.key, value: e.value, line: e.line })),
        blocks: [],
      },
    ];
  if (v.kind === "list") return v.items.flatMap(toBody);
  return [];
}

/** Nested blocks named `name`, including the JSON / attribute-syntax forms. */
function children(body: HclBody, name: string): HclBody[] {
  const out: HclBody[] = [];
  for (const b of body.blocks) {
    if (b.type === name) out.push(b.body);
    // dynamic "name" { content { ... } }
    if (b.type === "dynamic" && b.labels[0] === name)
      for (const c of b.body.blocks) if (c.type === "content") out.push(c.body);
  }
  for (const a of body.attributes) if (a.name === name) out.push(...toBody(a.value));
  return out;
}

const first = (body: HclBody, path: string): HclValue | undefined => valuesAt(body, path)[0];

/** Literal scalar (string without interpolation, number, bool), else undefined. */
function lit(v: HclValue | undefined): string | undefined {
  if (!v) return undefined;
  if (v.kind === "string") return v.template ? undefined : v.value;
  if (v.kind === "number" || v.kind === "bool") return String(v.value);
  return undefined;
}
const litAt = (body: HclBody, path: string): string | undefined => lit(first(body, path));
const boolAt = (body: HclBody, path: string): boolean | undefined => {
  const s = litAt(body, path);
  return s === "true" ? true : s === "false" ? false : undefined;
};
/** Literal strings in a value (list or scalar). */
function litStrings(v: HclValue | undefined): string[] {
  if (!v) return [];
  if (v.kind === "list") return v.items.flatMap(litStrings);
  const s = lit(v);
  return s === undefined ? [] : [s];
}

function valueRefs(v: HclValue, out: string[]): void {
  if (v.kind === "string" || v.kind === "expr") out.push(...v.refs);
  else if (v.kind === "list") for (const x of v.items) valueRefs(x, out);
  else if (v.kind === "object") for (const e of v.entries) valueRefs(e.value, out);
}

function collectUses(body: HclBody, prefix: string, out: RefUse[], depth = 0): void {
  if (depth > 32) return;
  for (const a of body.attributes) {
    if (depth === 0 && SKIP_ATTRS.has(a.name)) continue;
    walkValue(a.value, prefix + a.name, out);
  }
  for (const b of body.blocks) {
    if (SKIP_BLOCKS.has(b.type)) continue;
    const name = b.type === "dynamic" ? (b.labels[0] ?? "dynamic") : b.type;
    collectUses(b.body, `${prefix}${name}.`, out, depth + 1);
  }
}

function walkValue(v: HclValue, path: string, out: RefUse[]): void {
  if (v.kind === "string" || v.kind === "expr") for (const ref of v.refs) out.push({ path, ref });
  else if (v.kind === "list") for (const x of v.items) walkValue(x, path, out);
  else if (v.kind === "object")
    for (const e of v.entries) walkValue(e.value, `${path}.${e.key}`, out);
}

/** Raw reference -> addresses (`aws_x.y`, `data.t.n`, `module.m`); locals are expanded. */
function normalize(
  raw: string,
  locals: Map<string, string[]>,
  seen: Set<string> = new Set(),
): string[] {
  const s = raw.split(".");
  const h = s[0]!;
  if (h === "data") return s.length >= 3 ? [`data.${s[1]}.${s[2]}`] : [];
  if (h === "module") return s.length >= 2 ? [`module.${s[1]}`] : [];
  if (h === "local") {
    const name = s[1];
    if (!name || seen.has(name) || seen.size > 16) return [];
    seen.add(name);
    return (locals.get(name) ?? []).flatMap((r) => normalize(r, locals, seen));
  }
  if (["var", "count", "each", "self", "path", "terraform"].includes(h)) return [];
  if (s.length >= 2 && RESOURCE_TYPE.test(h)) return [`${h}.${s[1]}`];
  return [];
}

// ---- importer ---------------------------------------------------------------------------------

/** One Terraform file (`.tf` or `.tf.json`). */
export function importTerraform(text: string, options: TerraformOptions = {}): ImportResult {
  const { fileName, ...rest } = options;
  return importTerraformFiles([{ name: fileName ?? "main.tf", text }], rest);
}

/** Several `.tf` / `.tf.json` files of one configuration (a module directory). */
export function importTerraformFiles(
  files: readonly { name: string; text: string }[],
  options: ImportOptions = {},
): ImportResult {
  const issues = new Issues();
  const fail = (): ImportResult => ({
    ok: false,
    errors: issues.errors,
    warnings: issues.warnings,
  });
  if (!Array.isArray(files) || files.length === 0) {
    issues.error("terraform.empty", "no Terraform files were given");
    return fail();
  }
  if (files.length > MAX_FILES) {
    issues.error("terraform.too_many_files", `more than ${MAX_FILES} files`);
    return fail();
  }
  let total = 0;
  for (const f of files) total += typeof f?.text === "string" ? f.text.length : 0;
  if (total > MAX_INPUT_CHARS) {
    issues.error("terraform.too_large", `input exceeds ${MAX_INPUT_CHARS} characters in total`);
    return fail();
  }
  // deterministic regardless of the caller's file order
  const sorted = [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const parsed: { file: string; body: HclBody }[] = [];
  for (const f of sorted) {
    const file = String(f.name ?? "main.tf");
    if (!checkInput(f.text, issues, "terraform")) continue;
    const json = /\.json$/i.test(file) || f.text.trimStart().startsWith("{");
    const r = json ? parseTfJson(f.text) : parseHcl(f.text);
    if (!r.ok) {
      issues.error(
        r.error.limit ? "terraform.too_complex" : "terraform.syntax_error",
        `${file}: line ${r.error.line}: ${r.error.message}`,
        `${file}:${r.error.line}`,
      );
      continue;
    }
    parsed.push({ file, body: r.body });
  }
  if (issues.errors.length > 0) return fail();

  // ---- collect blocks
  const items = new Map<string, Item>();
  const order: Item[] = [];
  const locals = new Map<string, string[]>();
  const providers = new Set<string>();
  /** AWS provider configuration (`aws` or `aws.<alias>`) -> literal region, if stated. */
  const awsRegions = new Map<string, string | undefined>();
  const variables: { name: string; description?: string }[] = [];
  const outputs: { name: string; refs: string[] }[] = [];
  const variableSecrets = new Map<string, boolean>();

  const addItem = (it: Omit<Item, "uses" | "dependsOn" | "role">): void => {
    if (items.has(it.key)) {
      issues.warn(
        "terraform.duplicate_identity",
        `"${it.key}" is declared more than once; the first declaration is kept`,
        it.key,
      );
      return;
    }
    const full: Item = { ...it, uses: [], dependsOn: [], role: { role: "plumbing" } };
    items.set(it.key, full);
    order.push(full);
  };

  for (const { file, body } of parsed) {
    for (const b of body.blocks) {
      const [l0, l1] = b.labels;
      if ((b.type === "resource" || b.type === "data") && l0 && l1) {
        addItem({
          key: b.type === "data" ? `data.${l0}.${l1}` : `${l0}.${l1}`,
          mode: b.type,
          type: l0,
          name: l1,
          body: b.body,
          file,
          line: b.line,
        });
      } else if (b.type === "module" && l0) {
        addItem({
          key: `module.${l0}`,
          mode: "module",
          type: "module",
          name: l0,
          body: b.body,
          file,
          line: b.line,
        });
      } else if (b.type === "provider" && l0) {
        providers.add(l0);
        if (l0 === "aws") {
          const alias = litAt(b.body, "alias");
          const k = alias ? `aws.${alias}` : "aws";
          if (!awsRegions.has(k)) awsRegions.set(k, litAt(b.body, "region"));
        }
      } else if (b.type === "terraform") {
        for (const rp of children(b.body, "required_providers"))
          for (const a of rp.attributes) providers.add(a.name);
      } else if (b.type === "locals") {
        for (const a of b.body.attributes) {
          const r: string[] = [];
          valueRefs(a.value, r);
          if (!locals.has(a.name)) locals.set(a.name, r);
        }
      } else if (b.type === "variable" && l0) {
        const description = litAt(b.body, "description");
        variables.push({ name: l0, ...(description ? { description } : {}) });
        const def = first(b.body, "default");
        const literalDefault = def !== undefined && lit(def) !== undefined && lit(def) !== "";
        variableSecrets.set(
          l0,
          literalDefault && (boolAt(b.body, "sensitive") === true || isSecretKey(l0)),
        );
      } else if (b.type === "output" && l0) {
        const v = first(b.body, "value");
        const r: string[] = [];
        if (v) valueRefs(v, r);
        outputs.push({ name: l0, refs: r });
      }
    }
  }

  // ---- references and classification
  for (const it of order) {
    const raw: RefUse[] = [];
    collectUses(it.body, "", raw);
    const seen = new Set<string>();
    for (const u of raw)
      for (const ref of normalize(u.ref, locals)) {
        if (ref === it.key) continue;
        const k = `${u.path}\u0000${ref}`;
        if (seen.has(k)) continue;
        seen.add(k);
        it.uses.push({ path: u.path, ref });
      }
    for (const v of valuesAt(it.body, "depends_on")) {
      const refs: string[] = [];
      valueRefs(v, refs);
      // JSON syntax: depends_on lists plain address strings
      for (const s of litStrings(v)) refs.push(s);
      for (const r of refs)
        for (const a of normalize(r, locals)) if (!it.dependsOn.includes(a)) it.dependsOn.push(a);
    }
    it.role = it.mode === "module" ? { role: "component", kind: "cloud" } : classify(it.type);
  }

  const isNodeRole = (it: Item): boolean =>
    it.role.role === "component" || it.role.role === "unknown";
  const kept = new Set<string>();
  for (const it of order) if (it.mode !== "data" && isNodeRole(it)) kept.add(it.key);
  // data sources: only when a drawn component (or module) references them
  for (const it of order)
    if (kept.has(it.key))
      for (const u of it.uses) {
        const d = items.get(u.ref);
        if (d && d.mode === "data" && d.role.role === "component") kept.add(d.key);
      }

  // Sets keep insertion order (deterministic) and make this linear when many items share a target
  const referrerSets = new Map<string, Set<Item>>();
  for (const it of order)
    for (const u of it.uses) {
      const l = referrerSets.get(u.ref) ?? new Set<Item>();
      l.add(it);
      referrerSets.set(u.ref, l);
    }
  const referrers = new Map([...referrerSets].map(([k, v]) => [k, [...v]] as const));

  // ---- boundaries
  const groups: SpecGroup[] = [];
  const groupKeys = new Set<string>();
  const netItem = (key: string): Item | undefined => {
    const it = items.get(key);
    return it && it.role.role === "network" ? it : undefined;
  };
  const netKind = (it: Item): Net => (it.role as { net: Net }).net;
  const parentOf = (it: Item): string | undefined => {
    const want: Net[] = netKind(it) === "subnet" ? ["vpc"] : netKind(it) === "vpc" ? ["rg"] : [];
    for (const u of it.uses) {
      const p = netItem(u.ref);
      if (p && want.includes(netKind(p))) return p.key;
    }
    return undefined;
  };
  for (const it of order) {
    if (it.role.role !== "network") continue;
    const nameTag = litAt(it.body, "tags.Name") ?? litAt(it.body, "name") ?? it.name;
    const cidr =
      litAt(it.body, "cidr_block") ??
      litAt(it.body, "ip_cidr_range") ??
      litStrings(first(it.body, "address_space"))[0] ??
      litStrings(first(it.body, "address_prefixes"))[0];
    const what =
      netKind(it) === "rg" ? "resource group" : netKind(it) === "subnet" ? "subnet" : "network";
    const parent = parentOf(it);
    groups.push({
      key: it.key,
      label: `${what} ${nameTag}${cidr ? ` (${cidr})` : ""}`,
      ...(parent ? { parent } : {}),
    });
    groupKeys.add(it.key);
  }

  /** Network items referenced directly or through one hidden resource. */
  const networkOf = (it: Item): string | undefined => {
    const nets = new Set<string>();
    const scan = (x: Item, hop: number): void => {
      for (const u of x.uses) {
        const t = items.get(u.ref);
        if (!t) continue;
        if (t.role.role === "network") nets.add(t.key);
        else if (hop === 0 && !kept.has(t.key)) scan(t, 1);
      }
    };
    scan(it, 0);
    const list = [...nets].map((k) => items.get(k)!);
    const subnets = list.filter((x) => netKind(x) === "subnet");
    if (subnets.length === 1) return subnets[0]!.key;
    if (subnets.length > 1) {
      const parents = new Set(subnets.map((s) => parentOf(s)));
      if (parents.size === 1) {
        const p = [...parents][0];
        if (p) return p;
      }
    }
    const vpcs = list.filter((x) => netKind(x) === "vpc");
    if (vpcs.length === 1) return vpcs[0]!.key;
    const rgs = list.filter((x) => netKind(x) === "rg");
    if (rgs.length === 1 && subnets.length === 0 && vpcs.length === 0) return rgs[0]!.key;
    return undefined;
  };

  // ---- security groups (AWS)
  interface SgInfo {
    public: boolean;
    publicPorts: Set<string>;
    sources: Set<string>;
    rules: string[];
  }
  const sgs = new Map<string, SgInfo>();
  for (const it of order)
    if (it.role.role === "sg")
      sgs.set(it.key, { public: false, publicPorts: new Set(), sources: new Set(), rules: [] });
  const portText = (b: HclBody): string => {
    const f = litAt(b, "from_port");
    const t = litAt(b, "to_port");
    if (f === undefined && t === undefined)
      return first(b, "from_port") || first(b, "to_port") ? "dynamic" : "all";
    if (f === t || t === undefined) return f ?? "all";
    if (f === "0" && (t === "0" || t === "65535")) return "all";
    return `${f}-${t}`;
  };
  const addRule = (sgKey: string, b: HclBody, sourceRefs: string[]): void => {
    const sg = sgs.get(sgKey);
    if (!sg) return;
    const cidrs = [
      ...litStrings(first(b, "cidr_blocks")),
      ...litStrings(first(b, "ipv6_cidr_blocks")),
      ...litStrings(first(b, "cidr_ipv4")),
      ...litStrings(first(b, "cidr_ipv6")),
    ];
    const port = portText(b);
    const proto = litAt(b, "protocol") ?? litAt(b, "ip_protocol") ?? "";
    const proto2 = proto === "-1" ? "all" : proto;
    if (cidrs.some((c) => c === "0.0.0.0/0" || c === "::/0")) {
      sg.public = true;
      sg.publicPorts.add(port);
    }
    const srcSgs = sourceRefs.filter((r) => sgs.has(r));
    for (const s of srcSgs) sg.sources.add(s);
    const from = [...cidrs, ...srcSgs].join(" ") || "?";
    if (sg.rules.length < 12) sg.rules.push(`${proto2 ? proto2 + " " : ""}${port} from ${from}`);
  };
  const refsAt = (b: HclBody, paths: string[]): string[] => {
    const out: string[] = [];
    for (const p of paths)
      for (const v of valuesAt(b, p)) {
        const r: string[] = [];
        valueRefs(v, r);
        for (const x of r) out.push(...normalize(x, locals));
      }
    return out;
  };
  for (const it of order) {
    if (it.role.role === "sg") {
      for (const ing of children(it.body, "ingress"))
        addRule(it.key, ing, refsAt(ing, ["security_groups"]));
    } else if (it.type === "aws_security_group_rule" && litAt(it.body, "type") === "ingress") {
      for (const sg of refsAt(it.body, ["security_group_id"]))
        addRule(sg, it.body, refsAt(it.body, ["source_security_group_id"]));
    } else if (it.type === "aws_vpc_security_group_ingress_rule") {
      for (const sg of refsAt(it.body, ["security_group_id"]))
        addRule(sg, it.body, refsAt(it.body, ["referenced_security_group_id"]));
    }
  }
  /** Security groups a component uses (directly or through one hidden resource, e.g. a launch template). */
  const sgsOf = (it: Item): string[] => {
    const out = new Set<string>();
    for (const u of it.uses) {
      if (sgs.has(u.ref)) out.add(u.ref);
      else {
        const t = items.get(u.ref);
        if (t && !kept.has(t.key) && t.role.role === "plumbing")
          for (const v of t.uses) if (sgs.has(v.ref)) out.add(v.ref);
      }
    }
    return [...out];
  };

  // ---- AWS structure: subnet tiers (route tables), Availability Zones, Region
  type Tier = "public" | "private" | "isolated";
  const RANK: Record<Tier, number> = { isolated: 0, private: 1, public: 2 };
  /** Route table (or VPC, for its main table) -> most open tier of its routes. */
  const tableTier = new Map<string, Tier>();
  const markTier = (rt: string, t: Tier): void => {
    const prev = tableTier.get(rt);
    if (prev === undefined || RANK[t] > RANK[prev]) tableTier.set(rt, t);
  };
  const routeTier = (b: HclBody): Tier | undefined => {
    let t: Tier | undefined;
    for (const k of ROUTE_TARGETS) {
      const v = first(b, k);
      const l = lit(v);
      if (!v || v.kind === "null" || l === "local" || l === "") continue;
      if (
        k === "gateway_id" &&
        (/^igw-/.test(l ?? "") ||
          refsAt(b, [k]).some((r) => items.get(r)?.type === "aws_internet_gateway"))
      )
        return "public";
      t = "private";
    }
    return t;
  };
  const subnetTable = new Map<string, string>();
  const mainTable = new Map<string, string>();
  for (const it of order)
    if (it.type === "aws_route_table" || it.type === "aws_default_route_table") {
      markTier(it.key, "isolated");
      for (const r of children(it.body, "route")) {
        const t = routeTier(r);
        if (t) markTier(it.key, t);
      }
      if (it.type === "aws_default_route_table")
        for (const v of refsAt(it.body, ["default_route_table_id"]))
          if (netItem(v)) mainTable.set(v, it.key);
    }
  for (const it of order) {
    if (it.type === "aws_route") {
      const t = routeTier(it.body);
      for (const rt of refsAt(it.body, ["route_table_id"])) {
        // `aws_vpc.x.main_route_table_id` names the VPC's main route table
        if (netItem(rt) && !mainTable.has(rt)) mainTable.set(rt, rt);
        if (t) markTier(rt, t);
      }
    } else if (/^aws_(main_)?route_table_association$/.test(it.type)) {
      const [rt] = refsAt(it.body, ["route_table_id"]);
      const main = it.type === "aws_main_route_table_association";
      for (const s of refsAt(it.body, [main ? "vpc_id" : "subnet_id"]))
        if (rt && !(main ? mainTable : subnetTable).has(s))
          (main ? mainTable : subnetTable).set(s, rt);
    }
  }
  const providerOf = (it: Item): string => {
    const v = first(it.body, "provider");
    const p = v?.kind === "expr" ? v.text.trim() : lit(v);
    return p && /^aws\.[\w-]+$/.test(p) ? p : "aws";
  };
  let regionUnknown = false;
  /** Key of the Region container of an AWS resource (created on first use). */
  const regionGroup = (it: Item): string => {
    const name = awsRegions.get(providerOf(it));
    const key = `aws-region:${name ?? providerOf(it)}`;
    if (!groupKeys.has(key)) {
      groups.push({ key, label: name ?? "Region (not stated)", kind: "aws.region" });
      groupKeys.add(key);
      if (!name) regionUnknown = true;
    }
    return key;
  };
  const groupByKey = new Map(groups.map((g) => [g.key, g]));
  let untypedSubnets = 0;
  for (const pass of ["vpc", "subnet"] as const)
    for (const it of order) {
      const g = groupByKey.get(it.key);
      if (!g || !it.type.startsWith("aws_") || netKind(it) !== pass) continue;
      if (pass === "vpc") {
        g.kind = "aws.vpc";
        g.parent = regionGroup(it);
        continue;
      }
      const vpc = g.parent;
      if (!vpc || groupByKey.get(vpc)?.kind !== "aws.vpc") {
        untypedSubnets++;
        continue;
      }
      let tier: Tier | undefined;
      if (boolAt(it.body, "map_public_ip_on_launch") === true) tier = "public";
      else {
        const rt = subnetTable.get(it.key) ?? mainTable.get(vpc);
        tier = rt ? tableTier.get(rt) : undefined;
      }
      if (tier) g.kind = `aws.subnet.${tier}` as GroupKind;
      else untypedSubnets++;
      const az = litAt(it.body, "availability_zone") ?? litAt(it.body, "availability_zone_id");
      if (az) {
        const key = `${vpc}/az:${az}`;
        if (!groupKeys.has(key)) {
          groups.push({ key, label: az, kind: "aws.availability-zone", parent: vpc });
          groupKeys.add(key);
        }
        g.parent = key;
      }
    }

  // ---- connectors and target groups
  // plain names (function_name = "my-fn") cannot be resolved; only references count
  const connectorRefs = (it: Item, paths: string[]): string[] => refsAt(it.body, paths);
  const tgMembers = new Map<string, Set<string>>();
  const tgHealth = new Set<string>();
  for (const it of order) {
    if (!TARGET_GROUP.test(it.type)) continue;
    const m = new Set<string>();
    for (const r of referrers.get(it.key) ?? []) if (kept.has(r.key)) m.add(r.key);
    tgMembers.set(it.key, m);
    if (
      children(it.body, "health_check").length > 0 &&
      boolAt(children(it.body, "health_check")[0]!, "enabled") !== false
    )
      tgHealth.add(it.key);
  }

  /** Drawn components reachable from `key` through hidden resources (reference direction). */
  const collapse = (key: string): string[] => {
    const out: string[] = [];
    const seen = new Set<string>([key]);
    let frontier = [key];
    for (let hop = 0; hop < MAX_COLLAPSE_HOPS && frontier.length; hop++) {
      const next: string[] = [];
      for (const k of frontier) {
        const it = items.get(k);
        if (!it || CONNECTORS[it.type] || it.role.role === "network" || it.role.role === "sg")
          continue;
        for (const u of it.uses) {
          if (seen.has(u.ref)) continue;
          seen.add(u.ref);
          if (kept.has(u.ref)) out.push(u.ref);
          else if (items.has(u.ref)) next.push(u.ref);
          if (seen.size > 2000) return out;
        }
      }
      frontier = next;
    }
    return out;
  };

  const resolve = (key: string, depth = 0): string[] => {
    if (kept.has(key)) return [key];
    const it = items.get(key);
    if (!it || depth > 4) return [];
    if (TARGET_GROUP.test(it.type)) {
      const m = new Set(tgMembers.get(key) ?? []);
      // attachments whose target group is this one
      for (const r of referrers.get(key) ?? []) {
        const c = CONNECTORS[r.type];
        if (c && /target_group_attachment$/.test(r.type))
          for (const t of connectorRefs(r, c.to)) for (const x of resolve(t, depth + 1)) m.add(x);
      }
      return [...m];
    }
    if (LISTENER.test(it.type))
      return connectorRefs(it, ["load_balancer_arn"]).flatMap((r) => resolve(r, depth + 1));
    if (CONNECTORS[it.type]) return [];
    return collapse(key);
  };

  // ---- nodes
  const nodes: SpecNode[] = [];
  const nodeAttrs = new Map<string, Map<string, string>>();
  let unknownCount = 0;
  const unknownTypes = new Set<string>();
  let plumbingCount = 0;

  const lbListeners = new Map<string, { ports: Set<string>; tls: boolean[] }>();
  for (const it of order)
    if (LISTENER.test(it.type))
      for (const lb of connectorRefs(it, ["load_balancer_arn"])) {
        const e = lbListeners.get(lb) ?? { ports: new Set(), tls: [] };
        const p = litAt(it.body, "port");
        if (p) e.ports.add(p);
        const proto = litAt(it.body, "protocol");
        if (proto) e.tls.push(/^(HTTPS|TLS)$/i.test(proto));
        else if (first(it.body, "certificate_arn")) e.tls.push(true);
        lbListeners.set(lb, e);
      }
  // helper resources that state properties of a component (S3 bucket settings, RDS cluster instances)
  const helperAttrs = new Map<string, Map<string, string>>();
  const setHelper = (key: string, k: string, v: string): void => {
    const m = helperAttrs.get(key) ?? new Map<string, string>();
    if (!m.has(k)) m.set(k, v);
    helperAttrs.set(key, m);
  };
  const clusterInstances = new Map<string, number>();
  for (const it of order) {
    if (it.type === "aws_s3_bucket_server_side_encryption_configuration")
      for (const b of refsAt(it.body, ["bucket"])) setHelper(b, "encrypted", "true");
    if (it.type === "aws_s3_bucket_public_access_block") {
      const all = [
        "block_public_acls",
        "block_public_policy",
        "ignore_public_acls",
        "restrict_public_buckets",
      ].every((k) => boolAt(it.body, k) === true);
      if (all) for (const b of refsAt(it.body, ["bucket"])) setHelper(b, "public", "false");
    }
    if (it.type === "aws_s3_bucket_acl") {
      const acl = litAt(it.body, "acl");
      if (acl && /^public-read/.test(acl))
        for (const b of refsAt(it.body, ["bucket"])) setHelper(b, "public", "true");
    }
    if (/^aws_(rds|docdb|neptune)_cluster_instance$/.test(it.type)) {
      const n = it.body.attributes.find((a) => a.name === "count");
      const c = n && n.value.kind === "number" ? n.value.value : 1;
      for (const cl of refsAt(it.body, ["cluster_identifier"]))
        clusterInstances.set(cl, (clusterInstances.get(cl) ?? 0) + c);
    }
  }

  const COPY: [string, string][] = [
    ["instance_type", "instance_type"],
    ["instance_class", "instance_type"],
    ["node_type", "instance_type"],
    ["machine_type", "instance_type"],
    ["vm_size", "instance_type"],
    ["size", "instance_type"],
    ["engine", "engine"],
    ["engine_version", "version"],
    ["database_version", "version"],
    ["kubernetes_version", "version"],
    ["runtime", "runtime"],
    ["image", "image"],
    ["ami", "image"],
    ["sku_name", "sku"],
    ["sku", "sku"],
    ["tier", "tier"],
    ["launch_type", "launch_type"],
    ["billing_mode", "billing_mode"],
    ["load_balancer_type", "lb_type"],
    ["memory_size", "memory_mb"],
    ["allocated_storage", "storage_gb"],
    ["location", "location"],
    ["fifo_queue", "fifo"],
    ["source", "source"],
    ["version", "version"],
    ["backup_retention_period", "backup_retention"],
  ];

  /** True when a secret-named attribute anywhere in the body holds a literal value. */
  const hasInlineSecret = (body: HclBody, depth = 0): boolean => {
    if (depth > 32) return false;
    for (const a of body.attributes) {
      const v = a.value;
      if (isSecretKey(a.name)) {
        const s = lit(v);
        if (v.kind === "string" && s !== undefined && s !== "") return true;
        if (v.kind === "expr" || v.kind === "string")
          for (const r of v.refs) {
            const m = /^var\.([^.]+)/.exec(r);
            if (m && variableSecrets.get(m[1]!)) return true;
          }
      }
      if (v.kind === "object" || v.kind === "list")
        for (const b of toBody(v)) if (hasInlineSecret(b, depth + 1)) return true;
    }
    for (const b of body.blocks) if (hasInlineSecret(b.body, depth + 1)) return true;
    return false;
  };

  for (const it of order) {
    if (!kept.has(it.key)) {
      if (it.role.role === "plumbing" && it.mode === "resource") plumbingCount++;
      continue;
    }
    if (it.role.role === "unknown") {
      unknownCount++;
      unknownTypes.add(it.type);
    }
    const kind: Kind = it.role.role === "component" ? it.role.kind : "service";
    const a = new Map<string, string>();
    const set = (k: string, v: string | undefined): void => {
      if (v !== undefined && v !== "" && !a.has(k)) a.set(k, v);
    };
    const b = it.body;
    for (const [src, dst] of COPY) {
      if (src === "source" && it.mode !== "module") continue;
      if (src === "version" && it.mode !== "module") continue;
      set(dst, litAt(b, src));
    }
    if (it.mode === "module") {
      const v = first(b, "source");
      if (v && v.kind === "string") set("source", v.value);
    }
    // public
    const internal = boolAt(b, "internal");
    if (internal !== undefined) set("public", String(!internal));
    for (const k of [
      "publicly_accessible",
      "associate_public_ip_address",
      "public_network_access_enabled",
    ]) {
      const v = boolAt(b, k);
      if (v !== undefined) set("public", String(v));
    }
    const scheme = litAt(b, "load_balancing_scheme");
    if (scheme) set("public", String(/^EXTERNAL/.test(scheme)));
    const ipv4 = boolAt(b, "settings.ip_configuration.ipv4_enabled");
    if (ipv4 !== undefined) set("public", String(ipv4));
    const acl = litAt(b, "acl");
    if (acl && /^public-read/.test(acl)) set("public", "true");
    // encryption
    for (const k of [
      "storage_encrypted",
      "encrypted",
      "at_rest_encryption_enabled",
      "sqs_managed_sse_enabled",
      "server_side_encryption.enabled",
      "encrypt_at_rest.enabled",
      "encryption_at_rest.enabled",
    ]) {
      const v = boolAt(b, k);
      if (v !== undefined) set("encrypted", String(v));
    }
    for (const k of [
      "kms_key_id",
      "kms_key_arn",
      "kms_master_key_id",
      "kms_key_name",
      "encryption.default_kms_key_name",
    ])
      if (first(b, k) && first(b, k)!.kind !== "null") set("encrypted", "true");
    if (children(b, "server_side_encryption_configuration").length > 0) set("encrypted", "true");
    // transport
    const transit = boolAt(b, "transit_encryption_enabled");
    if (transit !== undefined) set("tls", String(transit));
    for (const k of ["https_only", "enable_https_traffic_only", "https_traffic_only_enabled"]) {
      const v = boolAt(b, k);
      if (v !== undefined) set("tls", String(v));
    }
    if (litAt(b, "min_tls_version") || litAt(b, "minimum_tls_version")) set("tls", "true");
    const vpp = litAt(b, "default_cache_behavior.viewer_protocol_policy");
    if (vpp) set("tls", String(vpp !== "allow-all"));
    const lis = lbListeners.get(it.key);
    if (lis) {
      if (lis.tls.length) set("tls", String(lis.tls.some((x) => x)));
      if (lis.ports.size) set("ports", [...lis.ports].join(","));
    }
    set("ports", litAt(b, "port"));
    // availability
    for (const k of ["multi_az", "multi_az_enabled", "zone_redundant"]) {
      const v = boolAt(b, k);
      if (v !== undefined) set("multi_az", String(v));
    }
    const count = it.body.attributes.find((x) => x.name === "count");
    set(
      "replicas",
      litAt(b, "desired_count") ??
        litAt(b, "desired_capacity") ??
        litAt(b, "min_size") ??
        litAt(b, "scaling_config.desired_size") ??
        litAt(b, "num_cache_nodes") ??
        litAt(b, "num_cache_clusters") ??
        litAt(b, "target_size") ??
        litAt(b, "node_count") ??
        litAt(b, "instances") ??
        litAt(b, "number_of_broker_nodes") ??
        (count ? lit(count.value) : undefined),
    );
    if (clusterInstances.has(it.key)) set("replicas", String(clusterInstances.get(it.key)));
    set("min_replicas", litAt(b, "min_size") ?? litAt(b, "min_capacity"));
    set("max_replicas", litAt(b, "max_size") ?? litAt(b, "max_capacity"));
    if (count && lit(count.value) === undefined) set("count", "dynamic");
    if (b.attributes.some((x) => x.name === "for_each")) set("for_each", "true");
    const pitr = boolAt(b, "point_in_time_recovery.enabled");
    if (pitr !== undefined) set("pitr", String(pitr));
    const hct = litAt(b, "health_check_type");
    if (hct === "ELB") set("healthcheck", "true");
    // helper resources
    for (const [k, v] of helperAttrs.get(it.key) ?? []) set(k, v);
    // security groups
    const mine = sgsOf(it);
    if (mine.length) {
      set("security_groups", mine.join(","));
      const infos = mine.map((k) => sgs.get(k)!);
      if (infos.some((s) => s.public)) {
        set("public", "true");
        set("public_ports", [...new Set(infos.flatMap((s) => [...s.publicPorts]))].join(","));
      }
      const rules = infos.flatMap((s) => s.rules);
      if (rules.length) set("ingress", rules.join("; "));
    }
    if (hasInlineSecret(b)) a.set("secrets_inline", "true");
    nodeAttrs.set(it.key, a);

    const label =
      litAt(b, "tags.Name") ??
      (it.mode === "module"
        ? undefined
        : LABEL_ATTRS.map((k) => litAt(b, k)).find((x) => x !== undefined && x !== "")) ??
      it.name;
    const svc =
      it.mode === "module"
        ? undefined
        : serviceForTerraform(it.type, {
            load_balancer_type: litAt(b, "load_balancer_type"),
            engine: litAt(b, "engine"),
            launch_type: litAt(b, "launch_type"),
          });
    const group =
      networkOf(it) ??
      (svc && (svc.placement === "regional" || svc.placement === "regional-or-vpc")
        ? regionGroup(it)
        : undefined);
    nodes.push({
      key: it.key,
      label,
      subtitle: it.mode === "module" ? "module" : it.mode === "data" ? `data.${it.type}` : it.type,
      kind,
      ...(group ? { group } : {}),
      ...(svc ? { service: svc.id } : {}),
      provenance: {
        format: "terraform",
        ref: it.key,
        type: it.mode === "module" ? "module" : it.type,
        file: it.file,
        line: it.line,
      },
    });
  }

  // target-group health checks and outputs
  for (const tg of tgHealth)
    for (const m of resolve(tg)) {
      const attrs = nodeAttrs.get(m);
      if (attrs && !attrs.has("healthcheck")) attrs.set("healthcheck", "true");
    }
  for (const o of outputs) {
    const targets = new Set(
      o.refs.flatMap((r) => normalize(r, locals)).flatMap((r) => (kept.has(r) ? [r] : [])),
    );
    for (const t of targets) {
      const m = nodeAttrs.get(t)!;
      const prev = m.get("outputs");
      if (!prev || prev.length < 150) m.set("outputs", prev ? `${prev},${o.name}` : o.name);
    }
  }
  for (const n of nodes) {
    const m = nodeAttrs.get(n.key)!;
    if (m.size) n.provenance.attrs = Object.fromEntries(m);
  }

  // ---- edges
  const edges: SpecEdge[] = [];
  const edgeSeen = new Set<string>();
  const kindOf = new Map(nodes.map((n) => [n.key, n.kind]));
  const perSource = new Map<string, number>();
  const addEdge = (
    from: string,
    to: string,
    evidence: string,
    opts: { async?: boolean; inferred?: boolean } = {},
  ): void => {
    if (from === to) return;
    const k = `${from}>${to}`;
    if (edgeSeen.has(k)) return;
    const n = perSource.get(from) ?? 0;
    if (n >= MAX_EDGES_PER_SOURCE) return;
    perSource.set(from, n + 1);
    edgeSeen.add(k);
    const async = opts.async || kindOf.get(to) === "queue";
    edges.push({
      from,
      to,
      ...(async ? { interaction: "async_message" as const } : {}),
      provenance: {
        format: "terraform",
        ref: `${from}->${to}`,
        evidence,
        ...(opts.inferred ? { inferred: true } : {}),
      },
    });
  };
  const declared = (ref: string): boolean => items.has(ref);
  const skipDangling = (ref: string): boolean => {
    // undeclared references to boundaries / security groups / plumbing are not relationships
    const t = ref.startsWith("data.") ? ref.split(".")[1]! : ref.split(".")[0]!;
    if (ref.startsWith("module.")) return false;
    const r = classify(t);
    return r.role !== "component" && r.role !== "unknown";
  };

  for (const it of order) {
    if (!kept.has(it.key)) continue;
    for (const d of it.dependsOn) {
      if (kept.has(d)) addEdge(it.key, d, "depends_on");
      else if (!declared(d) && !skipDangling(d)) addEdge(it.key, d, "depends_on");
    }
    for (const u of it.uses) {
      if (kept.has(u.ref)) addEdge(it.key, u.ref, `reference: ${u.path}`);
      else if (!declared(u.ref)) {
        if (!skipDangling(u.ref)) addEdge(it.key, u.ref, `reference: ${u.path}`);
      } else {
        const t = items.get(u.ref)!;
        if (
          t.role.role === "network" ||
          t.role.role === "sg" ||
          CONNECTORS[t.type] ||
          TARGET_GROUP.test(t.type)
        )
          continue;
        for (const x of collapse(u.ref)) addEdge(it.key, x, `reference: ${u.path} via ${u.ref}`);
      }
    }
  }
  for (const it of order) {
    const c = CONNECTORS[it.type];
    if (!c) continue;
    const froms = connectorRefs(it, c.from).flatMap((r) => resolve(r));
    const tos = connectorRefs(it, c.to).flatMap((r) => resolve(r));
    for (const f of froms)
      for (const t of tos) addEdge(f, t, `${it.type}.${it.name}`, { async: !!c.async });
  }
  // security group ingress from another group -> inferred caller -> callee edges
  const usersOf = new Map<string, string[]>();
  for (const it of order)
    if (kept.has(it.key))
      for (const sg of sgsOf(it)) {
        const l = usersOf.get(sg) ?? [];
        l.push(it.key);
        usersOf.set(sg, l);
      }
  // users x users can be quadratic (a group allowing ingress from itself): stop at each
  // caller's edge cap instead of iterating over every pair
  const full = (from: string): boolean => (perSource.get(from) ?? 0) >= MAX_EDGES_PER_SOURCE;
  for (const [sg, info] of sgs)
    for (const src of info.sources)
      for (const f of usersOf.get(src) ?? []) {
        if (full(f)) continue;
        for (const t of usersOf.get(sg) ?? []) {
          addEdge(f, t, `security group ${sg} allows ingress from ${src}`, { inferred: true });
          if (full(f)) break;
        }
      }

  // ---- info
  if (providers.size)
    issues.warn("terraform.providers", `providers: ${[...providers].sort().join(", ")}`);
  if (plumbingCount > 0)
    issues.warn(
      "terraform.plumbing_hidden",
      `${plumbingCount} networking/IAM/configuration resource(s) are not drawn (used for relationships, boundaries and attributes)`,
    );
  if (unknownCount > 0)
    issues.warn(
      "terraform.unknown_resource_type",
      `${unknownCount} resource(s) of unrecognised type were drawn as services: ${[...unknownTypes].slice(0, 10).join(", ")}${unknownTypes.size > 10 ? ", …" : ""}`,
    );
  if (regionUnknown)
    issues.warn(
      "terraform.aws_region_unknown",
      'the AWS provider region is not stated literally (e.g. region = var.region); the Region container is labelled "Region (not stated)"',
    );
  if (untypedSubnets > 0)
    issues.warn(
      "terraform.subnet_tier_unknown",
      `${untypedSubnets} AWS subnet(s) could not be classified as public, private or isolated (no map_public_ip_on_launch = true and no route table for them in the source); drawn as plain subnet boundaries`,
    );
  if (order.some((x) => x.mode === "module" && kept.has(x.key)))
    issues.warn(
      "terraform.modules_not_expanded",
      "modules are drawn as single components; their sources are never read",
    );

  const varText = variables
    .slice(0, 40)
    .map((v) => (v.description ? `${v.name} (${v.description.slice(0, 80)})` : v.name))
    .join(", ");
  const description = `Imported from Terraform (${parsed.length} file(s)).${
    providers.size ? ` Providers: ${[...providers].sort().join(", ")}.` : ""
  }${variables.length ? ` Variables: ${varText}${variables.length > 40 ? ", …" : ""}.` : ""}`;

  const firstName = sorted[0]!.name.replace(/^.*[\\/]/, "").replace(/\.tf(\.json)?$/i, "");
  return buildArchitecture(
    {
      format: "terraform",
      id: options.diagramId ?? "terraform",
      name:
        options.name ??
        (sorted.length === 1 ? `Terraform: ${firstName}` : "Terraform configuration"),
      description,
      nodes,
      edges,
      groups: groups.filter((g) => groupKeys.has(g.key)),
    },
    issues,
  );
}
