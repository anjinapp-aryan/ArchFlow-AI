import { serviceForCloudFormation } from "@archflow/aws-architecture/catalog";
import type { CanonicalNode, GroupKind } from "@archflow/canonical-model";
import { Issues, checkInput, type ImportOptions, type ImportResult } from "../common.ts";
import {
  buildArchitecture,
  isSecretKey,
  type SpecEdge,
  type SpecGroup,
  type SpecNode,
} from "../infra/graph.ts";
import { asString, isRecord, parseYamlStream } from "../infra/yaml.ts";

/**
 * AWS CloudFormation importer (JSON and YAML templates, including SAM resource types). The
 * template is read as data: intrinsic functions (`Ref`, `Fn::GetAtt`, `Fn::Sub`, ... and their
 * YAML short forms `!Ref`, `!GetAtt`, `!Sub`) are never evaluated, only read for the resources
 * they name; macros and transforms are not run; nested stack templates, S3 objects and SSM
 * parameters are never fetched.
 *
 * Mapping (same rules as the Terraform importer, on CloudFormation types):
 * - Every resource type is classified as a component (kind from the table below, else from the
 *   AWS catalogue), a boundary (`AWS::EC2::VPC`, `AWS::EC2::Subnet`), a security group, or
 *   plumbing (IAM, routing, listeners, target groups, subnet groups, permissions, ...). Unknown
 *   types become `service` components (warning `cloudformation.unknown_resource_type`). Every
 *   component gets `service` from the catalogue (`serviceForCloudFormation`) when it has one.
 * - Edges go from the dependent to what it uses: `DependsOn` and references (`Ref`,
 *   `Fn::GetAtt`, `${Name}` in `Fn::Sub`), followed through up to 5 hidden resources.
 *   Connector resources (load balancer listeners and rules, Lambda event source mappings, SNS
 *   subscriptions, API Gateway methods/integrations, WAF associations) link the two components
 *   they connect, e.g. load balancer -> the instances or Auto Scaling group behind its target
 *   group.
 * - Boundaries: VPCs (`aws.vpc`) in a Region container ("Region (not stated)": a template is
 *   deployed to a Region of the deployer's choice); subnets in their VPC, typed public / private /
 *   isolated from `MapPublicIpOnLaunch` and their route table (as for Terraform), inside an
 *   Availability Zone container when the zone is a literal or `Fn::Select [i, Fn::GetAZs]`.
 *   Components are placed in the subnet(s) they reference (directly or through one hidden
 *   resource); regional services outside any VPC are placed in the Region.
 * - Security groups are attrs of the components using them (`security_groups`, `ingress`,
 *   `public` for 0.0.0.0/0 or ::/0), plus inferred edges for ingress from another group.
 * - Standard attrs only from literal values; literal secrets set `secrets_inline` and are never
 *   copied (dynamic references `{{resolve:...}}` are not literals).
 */

export interface CloudFormationOptions extends ImportOptions {
  fileName?: string;
}

/** Bounds beyond the shared input limit (4 MB). CloudFormation itself allows 500 resources. */
export const CLOUDFORMATION_LIMITS = {
  maxResources: 2000,
  maxDepth: 64,
  /** Values visited when collecting references, over the whole template. */
  maxValues: 200_000,
} as const;
const MAX_EDGES_PER_SOURCE = 200;
const MAX_COLLAPSE_HOPS = 5;

/** YAML short-form intrinsic functions (`!Ref`, `!GetAtt`, ...), rewritten to their long form. */
export const CFN_INTRINSIC_TAGS: ReadonlySet<string> = new Set([
  "Ref",
  "Condition",
  "GetAtt",
  "Sub",
  "Join",
  "Select",
  "Split",
  "If",
  "Equals",
  "And",
  "Or",
  "Not",
  "FindInMap",
  "GetAZs",
  "ImportValue",
  "Base64",
  "Cidr",
  "Transform",
  "ToJsonString",
  "Length",
]);

type Kind = CanonicalNode["kind"];
type Role = "component" | "vpc" | "subnet" | "sg" | "plumbing" | "unknown";
type Tier = "public" | "private" | "isolated";

interface Use {
  path: string;
  ref: string;
}
interface Res {
  id: string;
  type: string;
  props: Record<string, unknown>;
  line: number | undefined;
  uses: Use[];
  dependsOn: string[];
  role: Role;
  kind: Kind;
}

const COMPONENT: [RegExp, Kind][] = [
  [/^AWS::ElasticLoadBalancing(V2)?::LoadBalancer$/, "balancer"],
  [
    /^AWS::(ApiGateway::RestApi|ApiGatewayV2::Api|Serverless::(Api|HttpApi)|CloudFront::Distribution|AppSync::GraphQLApi|WAFv2::WebACL|GlobalAccelerator::Accelerator)$/,
    "gateway",
  ],
  [
    /^AWS::(RDS::DB(Instance|Cluster)|DynamoDB::(Global)?Table|Serverless::SimpleTable|DocDB::DBCluster|Neptune::DBCluster|Redshift::Cluster|OpenSearchService::Domain|Elasticsearch::Domain|Cassandra::Table|Timestream::Table|QLDB::Ledger)$/,
    "db",
  ],
  [
    /^AWS::(ElastiCache::(CacheCluster|ReplicationGroup|ServerlessCache)|MemoryDB::Cluster|DAX::Cluster)$/,
    "cache",
  ],
  [
    /^AWS::(SQS::Queue|SNS::Topic|Kinesis::Stream|KinesisFirehose::DeliveryStream|MSK::(Cluster|ServerlessCluster)|AmazonMQ::Broker|Events::(EventBus|Rule)|Scheduler::Schedule|Pipes::Pipe)$/,
    "queue",
  ],
  [
    /^AWS::(S3::Bucket|EFS::FileSystem|EC2::Volume|ECR::Repository|Backup::BackupVault|FSx::FileSystem)$/,
    "document",
  ],
  [
    /^AWS::(EC2::Instance|Lambda::Function|Serverless::(Function|StateMachine)|ECS::Service|EKS::(Cluster|Nodegroup|FargateProfile)|AutoScaling::AutoScalingGroup|Batch::(ComputeEnvironment|JobQueue)|StepFunctions::StateMachine|ElasticBeanstalk::Environment|AppRunner::Service|EMR::Cluster|Glue::Job|SageMaker::Endpoint|Cognito::UserPool|Amplify::App)$/,
    "service",
  ],
  [/^AWS::Route53::RecordSet(Group)?$/, "external"],
  [/^AWS::CloudFormation::Stack$/, "cloud"],
];

/** Hidden: still used to connect components, place them and fill attributes. */
const PLUMBING =
  /^AWS::(IAM|Logs|KMS|SecretsManager|SSM|CertificateManager|ApplicationAutoScaling|CloudFormation|CDK|Config|CloudWatch|ServiceDiscovery)::|^AWS::EC2::(Route|RouteTable|SubnetRouteTableAssociation|InternetGateway|EgressOnlyInternetGateway|VPCGatewayAttachment|NatGateway|EIP|EIPAssociation|SecurityGroupIngress|SecurityGroupEgress|LaunchTemplate|NetworkAcl|NetworkAclEntry|SubnetNetworkAclAssociation|VPCEndpoint|NetworkInterface|NetworkInterfaceAttachment|KeyPair|VolumeAttachment|DHCPOptions|VPCDHCPOptionsAssociation|FlowLog|PlacementGroup|SubnetCidrBlock|VPCCidrBlock|TransitGatewayAttachment|TransitGatewayVpcAttachment|PrefixList)$|^AWS::ElasticLoadBalancingV2::(Listener|ListenerRule|ListenerCertificate|TargetGroup)$|^AWS::Lambda::(Permission|EventSourceMapping|LayerVersion|LayerVersionPermission|Alias|Version|Url|EventInvokeConfig)$|^AWS::SNS::(Subscription|TopicPolicy|TopicInlinePolicy)$|^AWS::SQS::(QueuePolicy|QueueInlinePolicy)$|^AWS::S3::(BucketPolicy|AccessPoint)$|^AWS::(RDS|DocDB|Neptune)::(DBSubnetGroup|DBParameterGroup|DBClusterParameterGroup|OptionGroup)$|^AWS::(DocDB|Neptune)::DBInstance$|^AWS::ElastiCache::(SubnetGroup|ParameterGroup)$|^AWS::ApiGateway::(?!RestApi$)|^AWS::ApiGatewayV2::(?!Api$)|^AWS::AutoScaling::(LaunchConfiguration|ScalingPolicy|ScheduledAction|LifecycleHook|WarmPool)$|^AWS::ECS::(Cluster|TaskDefinition|CapacityProvider|ClusterCapacityProviderAssociations|TaskSet|PrimaryTaskSet)$|^AWS::EKS::(Addon|AccessEntry|PodIdentityAssociation|IdentityProviderConfig)$|^AWS::WAFv2::(WebACLAssociation|IPSet|RegexPatternSet|RuleGroup|LoggingConfiguration)$|^AWS::Route53::(HostedZone|HealthCheck)$|^AWS::CloudFront::(OriginAccessControl|CloudFrontOriginAccessIdentity|CachePolicy|OriginRequestPolicy|ResponseHeadersPolicy|Function)$|^AWS::Cognito::(UserPoolClient|UserPoolDomain|UserPoolGroup|IdentityPool\w*)$|^AWS::Backup::(BackupPlan|BackupSelection)$/;

/** Hidden resources that link two components: [from property paths, to property paths]. */
const CONNECTORS: Record<string, { from: string[]; to: string[]; async?: boolean }> = {
  "AWS::ElasticLoadBalancingV2::Listener": {
    from: ["LoadBalancerArn"],
    to: [
      "DefaultActions.TargetGroupArn",
      "DefaultActions.ForwardConfig.TargetGroups.TargetGroupArn",
    ],
  },
  "AWS::ElasticLoadBalancingV2::ListenerRule": {
    from: ["ListenerArn"],
    to: ["Actions.TargetGroupArn", "Actions.ForwardConfig.TargetGroups.TargetGroupArn"],
  },
  "AWS::Lambda::EventSourceMapping": {
    from: ["FunctionName"],
    to: ["EventSourceArn"],
    async: true,
  },
  "AWS::SNS::Subscription": { from: ["TopicArn"], to: ["Endpoint"], async: true },
  "AWS::ApiGateway::Method": { from: ["RestApiId"], to: ["Integration.Uri"] },
  "AWS::ApiGatewayV2::Integration": { from: ["ApiId"], to: ["IntegrationUri"] },
  "AWS::WAFv2::WebACLAssociation": { from: ["WebACLArn"], to: ["ResourceArn"] },
};
const TARGET_GROUP = "AWS::ElasticLoadBalancingV2::TargetGroup";
const LISTENER = "AWS::ElasticLoadBalancingV2::Listener";

/** Route properties naming where traffic leaves a route table (`GatewayId` may be an IGW). */
const ROUTE_TARGETS = [
  "GatewayId",
  "NatGatewayId",
  "TransitGatewayId",
  "VpcPeeringConnectionId",
  "EgressOnlyInternetGatewayId",
  "NetworkInterfaceId",
  "InstanceId",
  "VpcEndpointId",
  "CarrierGatewayId",
  "LocalGatewayId",
  "CoreNetworkArn",
];

const LABEL_PROPS = [
  "Name",
  "BucketName",
  "FunctionName",
  "DBInstanceIdentifier",
  "DBClusterIdentifier",
  "TableName",
  "QueueName",
  "TopicName",
  "ClusterName",
  "ReplicationGroupId",
  "CacheClusterId",
  "AutoScalingGroupName",
  "ServiceName",
  "StateMachineName",
  "DomainName",
];

/** Literal scalar (dynamic references `{{resolve:...}}` are not literals), else undefined. */
function lit(v: unknown): string | undefined {
  if (typeof v === "string") return v.startsWith("{{resolve:") ? undefined : v;
  return typeof v === "number" || typeof v === "boolean" ? String(v) : undefined;
}

/** Values at a dotted property path; arrays on the way are looked through. */
function valuesAt(o: unknown, path: string): unknown[] {
  let cur: unknown[] = [o];
  for (const k of path.split(".")) {
    const next: unknown[] = [];
    for (const x of cur)
      for (const y of Array.isArray(x) ? x : [x])
        if (isRecord(y) && Object.hasOwn(y, k) && y[k] !== undefined) next.push(y[k]);
    cur = next;
  }
  return cur;
}
const litAt = (o: unknown, path: string): string | undefined => lit(valuesAt(o, path)[0]);
const boolAt = (o: unknown, path: string): boolean | undefined => {
  const s = litAt(o, path)?.toLowerCase();
  return s === "true" ? true : s === "false" ? false : undefined;
};

/**
 * References to resources (`Ref`, `Fn::GetAtt`, `${Name}` / `${Name.Attr}` in `Fn::Sub`) in a
 * value, with the property path where they occur. Iterative; `budget.n` bounds the work over
 * the whole template.
 */
function collectRefs(
  value: unknown,
  path: string,
  ids: ReadonlySet<string>,
  out: Use[],
  budget: { n: number },
): void {
  const stack: [unknown, string][] = [[value, path]];
  while (stack.length > 0) {
    if (--budget.n < 0) return;
    const [v, p] = stack.pop()!;
    if (Array.isArray(v)) {
      for (const x of v) stack.push([x, p]);
      continue;
    }
    if (!isRecord(v)) continue;
    const keys = Object.keys(v);
    if (keys.length === 1) {
      const k = keys[0]!;
      const x = v[k];
      if (k === "Ref") {
        if (typeof x === "string" && ids.has(x)) out.push({ path: p, ref: x });
        continue;
      }
      if (k === "Fn::GetAtt") {
        const name = Array.isArray(x)
          ? asString(x[0])
          : typeof x === "string"
            ? x.split(".")[0]
            : undefined;
        if (name !== undefined && ids.has(name)) out.push({ path: p, ref: name });
        continue;
      }
      if (k === "Fn::Sub") {
        const str = typeof x === "string" ? x : Array.isArray(x) ? asString(x[0]) : undefined;
        const vars = Array.isArray(x) && isRecord(x[1]) ? x[1] : undefined;
        for (const m of (str ?? "").matchAll(/\$\{([A-Za-z0-9_:-]+)(\.[A-Za-z0-9_.]+)?\}/g)) {
          const name = m[1]!;
          if (vars && Object.hasOwn(vars, name)) continue;
          if (ids.has(name)) out.push({ path: p, ref: name });
        }
        if (vars) stack.push([vars, p]);
        continue;
      }
    }
    for (const k of keys)
      stack.push([v[k], k.startsWith("Fn::") || k === "Condition" ? p : p ? `${p}.${k}` : k]);
  }
}

/**
 * One pass over JSON text: maximum nesting depth (checked before `JSON.parse`) and the line of
 * each key directly under `Resources` (for provenance). Linear; strings are skipped as a whole.
 */
function scanJson(text: string): { depth: number; lines: Map<string, number> } {
  const lines = new Map<string, number>();
  let depth = 0;
  let max = 0;
  let line = 1;
  let top: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) line++;
    else if (c === 123 || c === 91) max = Math.max(max, ++depth);
    else if (c === 125 || c === 93) depth--;
    else if (c === 34) {
      let j = i + 1;
      while (j < text.length && text.charCodeAt(j) !== 34) j += text.charCodeAt(j) === 92 ? 2 : 1;
      let k = j + 1;
      while (k < text.length && /\s/.test(text[k]!)) k++;
      if (text[k] === ":" && j - i < 300) {
        const key = text.slice(i + 1, j);
        if (depth === 1) top = key;
        else if (depth === 2 && top === "Resources" && !lines.has(key)) lines.set(key, line);
      }
      i = j;
    }
  }
  return { depth: max, lines };
}

/** One template (`.json`, `.yaml`, `.yml`, `.template`). */
export function importCloudFormation(
  text: string,
  options: CloudFormationOptions = {},
): ImportResult {
  const { fileName, ...rest } = options;
  const issues = new Issues();
  const fail = (): ImportResult => ({
    ok: false,
    errors: issues.errors,
    warnings: issues.warnings,
  });
  if (!checkInput(text, issues, "cloudformation")) return fail();
  const file = fileName ?? "template";

  // ---- parse
  let root: unknown;
  let lineOf: (id: string) => number | undefined;
  if (text.trimStart().startsWith("{")) {
    const scan = scanJson(text);
    if (scan.depth > CLOUDFORMATION_LIMITS.maxDepth) {
      issues.error(
        "cloudformation.too_deep",
        `the template is nested more than ${CLOUDFORMATION_LIMITS.maxDepth} levels`,
      );
      return fail();
    }
    try {
      root = JSON.parse(text);
    } catch (e) {
      issues.error(
        "cloudformation.syntax_error",
        `JSON could not be read: ${(e as Error).message.slice(0, 200)}`,
      );
      return fail();
    }
    lineOf = (id) => scan.lines.get(id);
  } else {
    const docs = parseYamlStream(text, issues, "cloudformation", CFN_INTRINSIC_TAGS);
    if (issues.errors.length > 0) return fail();
    if (docs.length > 1)
      issues.warn("cloudformation.multiple_documents", "only the first YAML document is read");
    const d = docs[0];
    root = d?.value;
    lineOf = (id) => d?.lineAt(["Resources", id]);
  }
  if (!isRecord(root) || !isRecord(root["Resources"])) {
    issues.error("cloudformation.no_resources", "the template has no Resources section");
    return fail();
  }

  // ---- resources
  const all = Object.entries(root["Resources"]);
  if (all.length > CLOUDFORMATION_LIMITS.maxResources)
    issues.warn(
      "cloudformation.too_many_resources",
      `more than ${CLOUDFORMATION_LIMITS.maxResources} resources; the rest were not read`,
    );
  const entries = all.slice(0, CLOUDFORMATION_LIMITS.maxResources);
  const ids = new Set(entries.map(([k]) => k));
  const budget = { n: CLOUDFORMATION_LIMITS.maxValues };
  const res = new Map<string, Res>();
  const order: Res[] = [];
  let invalid = 0;
  for (const [id, def] of entries) {
    const type = isRecord(def) ? asString(def["Type"]) : undefined;
    if (!isRecord(def) || !type || !/^[A-Za-z0-9]+(::[A-Za-z0-9-]+){1,3}$/.test(type)) {
      invalid++;
      continue;
    }
    const props = isRecord(def["Properties"]) ? def["Properties"] : {};
    const raw: Use[] = [];
    collectRefs(props, "", ids, raw, budget);
    const seen = new Set<string>();
    const uses = raw.reverse().filter((u) => {
      const k = `${u.path}\u0000${u.ref}`;
      if (u.ref === id || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const dep = def["DependsOn"];
    const dependsOn = (Array.isArray(dep) ? dep : [dep]).filter(
      (d): d is string => typeof d === "string" && ids.has(d) && d !== id,
    );
    let role: Role = "unknown";
    let kind: Kind = "service";
    const listed = COMPONENT.find(([re]) => re.test(type));
    if (type === "AWS::EC2::VPC") role = "vpc";
    else if (type === "AWS::EC2::Subnet") role = "subnet";
    else if (type === "AWS::EC2::SecurityGroup") role = "sg";
    // an Aurora cluster member is counted as a replica of its cluster, not drawn
    else if (type === "AWS::RDS::DBInstance" && props["DBClusterIdentifier"] !== undefined)
      role = "plumbing";
    else if (listed) [role, kind] = ["component", listed[1]];
    else if (PLUMBING.test(type)) role = "plumbing";
    else {
      const svc = serviceForCloudFormation(type);
      if (svc) [role, kind] = ["component", svc.kind];
    }
    const r: Res = { id, type, props, line: lineOf(id), uses, dependsOn, role, kind };
    res.set(id, r);
    order.push(r);
  }
  if (budget.n < 0)
    issues.warn(
      "cloudformation.too_complex",
      `the template has more than ${CLOUDFORMATION_LIMITS.maxValues} values; references beyond them were not read`,
    );
  if (invalid > 0)
    issues.warn(
      "cloudformation.invalid_resource",
      `${invalid} resource(s) without a valid Type were skipped`,
    );

  const kept = new Set(
    order.filter((r) => r.role === "component" || r.role === "unknown").map((r) => r.id),
  );
  const referrers = new Map<string, Res[]>();
  for (const r of order)
    for (const u of r.uses) {
      const l = referrers.get(u.ref) ?? [];
      if (l[l.length - 1] !== r) l.push(r);
      referrers.set(u.ref, l);
    }
  const refsAt = (r: Res, paths: readonly string[]): string[] => {
    const out: Use[] = [];
    for (const p of paths)
      for (const v of valuesAt(r.props, p)) collectRefs(v, p, ids, out, budget);
    return out.map((u) => u.ref);
  };
  const refsFrom = (v: unknown): string[] => {
    const out: Use[] = [];
    collectRefs(v, "", ids, out, budget);
    return out.map((u) => u.ref);
  };
  const nameOf = (r: Res): string => {
    const tags = r.props["Tags"];
    const t = Array.isArray(tags) ? tags.find((x) => isRecord(x) && x["Key"] === "Name") : tags;
    const tag = isRecord(t) ? lit(Array.isArray(tags) ? t["Value"] : t["Name"]) : undefined;
    return tag ?? LABEL_PROPS.map((k) => lit(r.props[k])).find((x) => x) ?? r.id;
  };

  // ---- boundaries: Region, VPCs, Availability Zones, subnets (typed by route tables)
  const groups: SpecGroup[] = [];
  const groupOf = new Map<string, SpecGroup>();
  const addGroup = (g: SpecGroup): string => {
    if (!groupOf.has(g.key)) {
      groupOf.set(g.key, g);
      groups.push(g);
    }
    return g.key;
  };
  const region = (): string =>
    addGroup({ key: "aws-region", label: "Region (not stated)", kind: "aws.region" });
  const cidr = (r: Res): string => {
    const c = litAt(r.props, "CidrBlock");
    return c ? ` (${c})` : "";
  };
  for (const r of order)
    if (r.role === "vpc")
      addGroup({
        key: r.id,
        label: `VPC ${nameOf(r)}${cidr(r)}`,
        kind: "aws.vpc",
        parent: region(),
      });

  const RANK: Record<Tier, number> = { isolated: 0, private: 1, public: 2 };
  const tableTier = new Map<string, Tier>();
  const markTier = (rt: string, t: Tier): void => {
    const prev = tableTier.get(rt);
    if (prev === undefined || RANK[t] > RANK[prev]) tableTier.set(rt, t);
  };
  const subnetTable = new Map<string, string>();
  for (const r of order) if (r.type === "AWS::EC2::RouteTable") markTier(r.id, "isolated");
  for (const r of order) {
    if (r.type === "AWS::EC2::Route") {
      let t: Tier | undefined;
      for (const k of ROUTE_TARGETS) {
        const v = r.props[k];
        if (v === undefined || v === null || v === "") continue;
        const igw =
          k === "GatewayId" &&
          (/^igw-/.test(lit(v) ?? "") ||
            refsAt(r, [k]).some((x) => res.get(x)?.type === "AWS::EC2::InternetGateway"));
        t = igw ? "public" : (t ?? "private");
      }
      if (t) for (const rt of refsAt(r, ["RouteTableId"])) markTier(rt, t);
    } else if (r.type === "AWS::EC2::SubnetRouteTableAssociation") {
      const [rt] = refsAt(r, ["RouteTableId"]);
      for (const s of refsAt(r, ["SubnetId"]))
        if (rt && !subnetTable.has(s)) subnetTable.set(s, rt);
    }
  }
  let untypedSubnets = 0;
  const subnetVpc = new Map<string, string>();
  for (const r of order) {
    if (r.role !== "subnet") continue;
    const vpc = refsAt(r, ["VpcId"]).find((v) => res.get(v)?.role === "vpc");
    if (vpc) subnetVpc.set(r.id, vpc);
    let tier: Tier | undefined;
    if (boolAt(r.props, "MapPublicIpOnLaunch") === true) tier = "public";
    else {
      const rt = subnetTable.get(r.id);
      tier = rt ? tableTier.get(rt) : undefined;
    }
    if (!tier || !vpc) untypedSubnets++;
    let parent = vpc;
    if (vpc) {
      const zone = r.props["AvailabilityZone"] ?? r.props["AvailabilityZoneId"];
      const sel = isRecord(zone) ? zone["Fn::Select"] : undefined;
      const index =
        Array.isArray(sel) && isRecord(sel[1]) && sel[1]["Fn::GetAZs"] !== undefined
          ? Number(lit(sel[0]))
          : NaN;
      const named = lit(zone);
      const az = named ?? (Number.isInteger(index) && index >= 0 ? `index-${index}` : undefined);
      if (az)
        parent = addGroup({
          key: `${vpc}/az:${az}`,
          label: named ?? `Availability Zone ${index + 1}`,
          kind: "aws.availability-zone",
          parent: vpc,
        });
    }
    addGroup({
      key: r.id,
      label: `subnet ${nameOf(r)}${cidr(r)}`,
      ...(parent ? { parent } : {}),
      ...(tier && vpc ? { kind: `aws.subnet.${tier}` as GroupKind } : {}),
    });
  }

  /** Network items referenced directly or through one hidden resource. */
  const networkOf = (r: Res): string | undefined => {
    const subnets = new Set<string>();
    const vpcs = new Set<string>();
    const scan = (x: Res, hop: number): void => {
      for (const u of x.uses) {
        const t = res.get(u.ref);
        if (!t) continue;
        if (t.role === "subnet") subnets.add(t.id);
        else if (t.role === "vpc") vpcs.add(t.id);
        else if (hop === 0 && !kept.has(t.id)) scan(t, 1);
      }
    };
    scan(r, 0);
    if (subnets.size === 1) return [...subnets][0];
    if (subnets.size > 1) {
      const parents = new Set([...subnets].map((s) => subnetVpc.get(s)));
      const [p] = parents;
      if (parents.size === 1 && p) return p;
    }
    return vpcs.size === 1 ? [...vpcs][0] : undefined;
  };

  // ---- security groups
  interface SgInfo {
    public: boolean;
    ports: Set<string>;
    sources: Set<string>;
    rules: string[];
  }
  const sgs = new Map<string, SgInfo>();
  for (const r of order)
    if (r.role === "sg")
      sgs.set(r.id, { public: false, ports: new Set(), sources: new Set(), rules: [] });
  const addRule = (sgId: string, rule: unknown, srcRefs: string[]): void => {
    const sg = sgs.get(sgId);
    if (!sg || !isRecord(rule)) return;
    const from = litAt(rule, "FromPort");
    const to = litAt(rule, "ToPort");
    const port =
      from === undefined || from === "-1"
        ? "all"
        : to === undefined || to === from
          ? from
          : `${from}-${to}`;
    const cidrs = [litAt(rule, "CidrIp"), litAt(rule, "CidrIpv6")].filter((c) => c !== undefined);
    if (cidrs.some((c) => c === "0.0.0.0/0" || c === "::/0")) {
      sg.public = true;
      sg.ports.add(port);
    }
    const src = srcRefs.filter((s) => sgs.has(s));
    for (const s of src) sg.sources.add(s);
    const proto = litAt(rule, "IpProtocol");
    if (sg.rules.length < 12)
      sg.rules.push(
        `${proto && proto !== "-1" ? `${proto} ` : ""}${port} from ${[...cidrs, ...src].join(" ") || "?"}`,
      );
  };
  for (const r of order) {
    if (r.role === "sg") {
      const list = r.props["SecurityGroupIngress"];
      for (const rule of Array.isArray(list) ? list : [])
        addRule(r.id, rule, isRecord(rule) ? refsFrom(rule["SourceSecurityGroupId"]) : []);
    } else if (r.type === "AWS::EC2::SecurityGroupIngress")
      for (const sg of refsAt(r, ["GroupId"]))
        addRule(sg, r.props, refsAt(r, ["SourceSecurityGroupId"]));
  }
  const sgsOf = (r: Res): string[] => {
    const out = new Set<string>();
    for (const u of r.uses) {
      if (sgs.has(u.ref)) out.add(u.ref);
      else {
        const t = res.get(u.ref);
        if (t && t.role === "plumbing") for (const v of t.uses) if (sgs.has(v.ref)) out.add(v.ref);
      }
    }
    return [...out];
  };

  // ---- connectors, target groups, listeners
  const tgMembers = (tg: Res): Set<string> => {
    const m = new Set<string>();
    for (const x of referrers.get(tg.id) ?? []) if (kept.has(x.id)) m.add(x.id);
    for (const t of refsAt(tg, ["Targets.Id"])) if (kept.has(t)) m.add(t);
    return m;
  };
  const collapse = (key: string): string[] => {
    const out: string[] = [];
    const seen = new Set<string>([key]);
    let frontier = [key];
    for (let hop = 0; hop < MAX_COLLAPSE_HOPS && frontier.length; hop++) {
      const next: string[] = [];
      for (const k of frontier) {
        const r = res.get(k);
        if (!r || CONNECTORS[r.type] || r.role === "vpc" || r.role === "subnet" || r.role === "sg")
          continue;
        for (const u of r.uses) {
          if (seen.has(u.ref)) continue;
          seen.add(u.ref);
          if (kept.has(u.ref)) out.push(u.ref);
          else next.push(u.ref);
          if (seen.size > 2000) return out;
        }
      }
      frontier = next;
    }
    return out;
  };
  const resolve = (key: string, depth = 0): string[] => {
    if (kept.has(key)) return [key];
    const r = res.get(key);
    if (!r || depth > 4) return [];
    if (r.type === TARGET_GROUP) return [...tgMembers(r)];
    if (r.type === LISTENER)
      return refsAt(r, ["LoadBalancerArn"]).flatMap((x) => resolve(x, depth + 1));
    if (CONNECTORS[r.type]) return [];
    return collapse(key);
  };

  // ---- nodes and attributes
  const listeners = new Map<string, { ports: Set<string>; tls: boolean[] }>();
  const healthy = new Set<string>();
  const members = new Map<string, number>();
  for (const r of order) {
    if (r.type === LISTENER)
      for (const lb of refsAt(r, ["LoadBalancerArn"])) {
        const e = listeners.get(lb) ?? { ports: new Set(), tls: [] };
        const port = litAt(r.props, "Port");
        if (port) e.ports.add(port);
        const proto = litAt(r.props, "Protocol");
        if (proto) e.tls.push(/^(HTTPS|TLS)$/i.test(proto));
        listeners.set(lb, e);
      }
    if (
      r.type === TARGET_GROUP &&
      boolAt(r.props, "HealthCheckEnabled") !== false &&
      (r.props["HealthCheckPath"] !== undefined || boolAt(r.props, "HealthCheckEnabled") === true)
    )
      for (const m of tgMembers(r)) healthy.add(m);
    if (/^AWS::(RDS|DocDB|Neptune)::DBInstance$/.test(r.type))
      for (const c of refsAt(r, ["DBClusterIdentifier"])) members.set(c, (members.get(c) ?? 0) + 1);
  }
  const outputs = new Map<string, string[]>();
  if (isRecord(root["Outputs"]))
    for (const [name, o] of Object.entries(root["Outputs"]).slice(0, 200))
      for (const ref of refsFrom(isRecord(o) ? o["Value"] : undefined))
        if (kept.has(ref)) outputs.set(ref, [...(outputs.get(ref) ?? []), name]);

  const hasInlineSecret = (v: unknown, depth = 0): boolean => {
    if (depth > CLOUDFORMATION_LIMITS.maxDepth) return false;
    if (Array.isArray(v)) return v.some((x) => hasInlineSecret(x, depth + 1));
    if (!isRecord(v)) return false;
    for (const [k, x] of Object.entries(v)) {
      if (
        typeof x === "string" &&
        x !== "" &&
        lit(x) !== undefined &&
        isSecretKey(k) &&
        !/(Id|Arn|Name|Type)$/.test(k)
      )
        return true;
      if (typeof x === "object" && x !== null && hasInlineSecret(x, depth + 1)) return true;
    }
    return false;
  };

  const nodes: SpecNode[] = [];
  const nodeAttrs = new Map<string, Map<string, string>>();
  const unknownTypes = new Set<string>();
  let plumbing = 0;
  let stacks = 0;
  for (const r of order) {
    if (!kept.has(r.id)) {
      if (r.role === "plumbing") plumbing++;
      continue;
    }
    if (r.role === "unknown") unknownTypes.add(r.type);
    if (r.type === "AWS::CloudFormation::Stack") stacks++;
    const p = r.props;
    const a = new Map<string, string>();
    const set = (k: string, v: string | undefined): void => {
      if (v !== undefined && v !== "" && !a.has(k)) a.set(k, v);
    };
    const firstLit = (...paths: string[]): string | undefined =>
      paths.map((x) => litAt(p, x)).find((x) => x !== undefined);
    set("instance_type", firstLit("InstanceType", "DBInstanceClass", "CacheNodeType", "NodeType"));
    set("engine", firstLit("Engine"));
    set("version", firstLit("EngineVersion"));
    set("runtime", firstLit("Runtime"));
    set("image", firstLit("ImageId"));
    set("memory_mb", firstLit("MemorySize"));
    set("storage_gb", firstLit("AllocatedStorage"));
    set("billing_mode", firstLit("BillingMode"));
    set("fifo", firstLit("FifoQueue"));
    set("source", firstLit("TemplateURL"));
    if (r.kind === "balancer") set("lb_type", firstLit("Type"));
    // public
    const scheme = firstLit("Scheme");
    if (scheme) set("public", String(scheme === "internet-facing"));
    for (const k of ["PubliclyAccessible", "NetworkInterfaces.AssociatePublicIpAddress"]) {
      const v = boolAt(p, k);
      if (v !== undefined) set("public", String(v));
    }
    if (
      ["BlockPublicAcls", "BlockPublicPolicy", "IgnorePublicAcls", "RestrictPublicBuckets"].every(
        (k) => boolAt(p, `PublicAccessBlockConfiguration.${k}`) === true,
      )
    )
      set("public", "false");
    // encryption and transport
    for (const k of [
      "StorageEncrypted",
      "Encrypted",
      "AtRestEncryptionEnabled",
      "SSESpecification.SSEEnabled",
      "EncryptionAtRestOptions.Enabled",
    ]) {
      const v = boolAt(p, k);
      if (v !== undefined) set("encrypted", String(v));
    }
    if (["KmsKeyId", "KmsMasterKeyId", "BucketEncryption"].some((k) => p[k] !== undefined))
      set("encrypted", "true");
    const transit = boolAt(p, "TransitEncryptionEnabled");
    if (transit !== undefined) set("tls", String(transit));
    const vpp = litAt(p, "DistributionConfig.DefaultCacheBehavior.ViewerProtocolPolicy");
    if (vpp) set("tls", String(vpp !== "allow-all"));
    const lis = listeners.get(r.id);
    if (lis?.tls.length) set("tls", String(lis.tls.some((x) => x)));
    if (lis?.ports.size) set("ports", [...lis.ports].join(","));
    set("ports", firstLit("Port"));
    // availability and recovery
    for (const k of ["MultiAZ", "MultiAZEnabled"]) {
      const v = boolAt(p, k);
      if (v !== undefined) set("multi_az", String(v));
    }
    set(
      "replicas",
      firstLit(
        "DesiredCapacity",
        "DesiredCount",
        "MinSize",
        "NumCacheNodes",
        "NumCacheClusters",
        "NumberOfBrokerNodes",
      ) ?? (members.has(r.id) ? String(members.get(r.id)) : undefined),
    );
    set("min_replicas", firstLit("MinSize", "MinCapacity"));
    set("max_replicas", firstLit("MaxSize", "MaxCapacity"));
    if (firstLit("HealthCheckType") === "ELB" || healthy.has(r.id)) set("healthcheck", "true");
    set("backup_retention", firstLit("BackupRetentionPeriod"));
    const pitr = boolAt(p, "PointInTimeRecoverySpecification.PointInTimeRecoveryEnabled");
    if (pitr !== undefined) set("pitr", String(pitr));
    // security groups
    const mine = sgsOf(r);
    if (mine.length) {
      set("security_groups", mine.join(","));
      const infos = mine.map((k) => sgs.get(k)!);
      if (infos.some((s) => s.public)) {
        set("public", "true");
        set("public_ports", [...new Set(infos.flatMap((s) => [...s.ports]))].join(","));
      }
      const rules = infos.flatMap((s) => s.rules);
      if (rules.length) set("ingress", rules.join("; "));
    }
    if (outputs.has(r.id)) set("outputs", outputs.get(r.id)!.join(",").slice(0, 150));
    if (hasInlineSecret(p)) a.set("secrets_inline", "true");
    nodeAttrs.set(r.id, a);

    const svc = serviceForCloudFormation(r.type, {
      Type: firstLit("Type"),
      Engine: firstLit("Engine"),
      LaunchType: firstLit("LaunchType"),
    });
    const group =
      networkOf(r) ??
      (svc && (svc.placement === "regional" || svc.placement === "regional-or-vpc")
        ? region()
        : undefined);
    nodes.push({
      key: r.id,
      label: nameOf(r),
      subtitle: r.type,
      kind: r.kind,
      ...(group ? { group } : {}),
      ...(svc ? { service: svc.id } : {}),
      provenance: {
        format: "cloudformation",
        ref: r.id,
        type: r.type,
        file,
        ...(r.line !== undefined ? { line: r.line } : {}),
        ...(a.size ? { attrs: Object.fromEntries(a) } : {}),
      },
    });
  }

  // ---- edges
  const edges: SpecEdge[] = [];
  const edgeSeen = new Set<string>();
  const perSource = new Map<string, number>();
  const kindOf = new Map(nodes.map((n) => [n.key, n.kind]));
  const addEdge = (
    from: string,
    to: string,
    evidence: string,
    async = false,
    inferred = false,
  ): void => {
    const k = `${from}>${to}`;
    const n = perSource.get(from) ?? 0;
    if (from === to || edgeSeen.has(k) || n >= MAX_EDGES_PER_SOURCE) return;
    perSource.set(from, n + 1);
    edgeSeen.add(k);
    edges.push({
      from,
      to,
      ...(async || kindOf.get(to) === "queue" ? { interaction: "async_message" as const } : {}),
      provenance: {
        format: "cloudformation",
        ref: `${from}->${to}`,
        evidence,
        ...(inferred ? { inferred: true } : {}),
      },
    });
  };
  for (const r of order) {
    if (!kept.has(r.id)) continue;
    for (const d of r.dependsOn) {
      if (kept.has(d)) addEdge(r.id, d, "DependsOn");
    }
    for (const u of r.uses) {
      const t = res.get(u.ref)!;
      if (kept.has(u.ref)) addEdge(r.id, u.ref, `reference: ${u.path}`);
      else if (
        t.role !== "vpc" &&
        t.role !== "subnet" &&
        t.role !== "sg" &&
        !CONNECTORS[t.type] &&
        t.type !== TARGET_GROUP
      )
        for (const x of collapse(u.ref)) addEdge(r.id, x, `reference: ${u.path} via ${u.ref}`);
    }
  }
  for (const r of order) {
    const c = CONNECTORS[r.type];
    if (!c) continue;
    const froms = refsAt(r, c.from).flatMap((x) => resolve(x));
    const tos = refsAt(r, c.to).flatMap((x) => resolve(x));
    for (const f of froms) for (const t of tos) addEdge(f, t, `${r.type} ${r.id}`, !!c.async);
  }
  const usersOf = new Map<string, string[]>();
  for (const r of order)
    if (kept.has(r.id))
      for (const sg of sgsOf(r)) usersOf.set(sg, [...(usersOf.get(sg) ?? []), r.id]);
  for (const [sg, info] of sgs)
    for (const src of info.sources)
      for (const f of usersOf.get(src) ?? [])
        for (const t of usersOf.get(sg) ?? []) {
          if ((perSource.get(f) ?? 0) >= MAX_EDGES_PER_SOURCE) break;
          addEdge(f, t, `security group ${sg} allows ingress from ${src}`, false, true);
        }

  // ---- info
  issues.warn(
    "cloudformation.aws_region_unknown",
    'a template does not state its Region (it is chosen when the stack is deployed); the Region container is labelled "Region (not stated)"',
  );
  if (root["Transform"] !== undefined)
    issues.warn(
      "cloudformation.transform_not_expanded",
      "transforms and macros are not run; resources are read as written (AWS::Serverless types are mapped directly)",
    );
  if (stacks > 0)
    issues.warn(
      "cloudformation.nested_stack_not_expanded",
      "nested stacks are drawn as single components; their templates are never fetched",
    );
  if (plumbing > 0)
    issues.warn(
      "cloudformation.plumbing_hidden",
      `${plumbing} networking/IAM/configuration resource(s) are not drawn (used for relationships, boundaries and attributes)`,
    );
  if (unknownTypes.size > 0)
    issues.warn(
      "cloudformation.unknown_resource_type",
      `resource(s) of unrecognised type were drawn as services: ${[...unknownTypes].slice(0, 10).join(", ")}${unknownTypes.size > 10 ? ", …" : ""}`,
    );
  if (untypedSubnets > 0)
    issues.warn(
      "cloudformation.subnet_tier_unknown",
      `${untypedSubnets} subnet(s) could not be classified as public, private or isolated (no MapPublicIpOnLaunch: true and no route table association in the template, or no VPC); drawn as plain subnet boundaries`,
    );

  const params = isRecord(root["Parameters"]) ? Object.keys(root["Parameters"]) : [];
  const desc = lit(root["Description"]);
  const base = file.replace(/^.*[\\/]/, "").replace(/\.(json|ya?ml|template)$/i, "");
  return buildArchitecture(
    {
      format: "cloudformation",
      id: rest.diagramId ?? "cloudformation",
      name: rest.name ?? `CloudFormation: ${base}`,
      description: `Imported from CloudFormation (${order.length} resource(s)).${desc ? ` ${desc.slice(0, 300)}` : ""}${
        params.length
          ? ` Parameters: ${params.slice(0, 40).join(", ")}${params.length > 40 ? ", …" : ""}.`
          : ""
      }`,
      nodes,
      edges,
      groups: groups.filter((g) => groupOf.has(g.key)),
    },
    issues,
  );
}
