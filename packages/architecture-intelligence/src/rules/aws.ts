import {
  createAwsHierarchy,
  validateAwsHierarchy,
  type AwsHierarchy,
} from "@archflow/aws-architecture";
import type {
  CanonicalDocument,
  CanonicalEdge,
  CanonicalGroup,
  CanonicalNode,
} from "@archflow/canonical-model";
import {
  attr,
  cmp,
  edgeEvidence,
  interactionOf,
  nameOf,
  nodeEvidence,
  replicasOf,
} from "../graph-utils.ts";
import type { Evidence, FindingNature, RuleContext, ValidationRule } from "../types.ts";
import { facts, type RuleFinding } from "./common.ts";

/**
 * AWS rule pack: deterministic checks over typed AWS containers (`group.kind`) and AWS service ids
 * (`node.service`), canonical minor 6. Every finding states its nature:
 * - `fact`: a validated structural fact about the diagram (container hierarchy);
 * - `check`: a deterministic architecture check of what the diagram states;
 * - `advisory`: a recommendation inspired by the AWS Well-Architected Framework (reliability
 *   pillar), not a defect;
 * - `unknown`: deployment configuration the diagram cannot show (security group rules, backups),
 *   reported so that someone verifies it.
 * These are design-review aids over the diagram, not an assessment of a deployed account. A
 * document without typed AWS containers and AWS service ids gets no finding from this pack.
 */

// ---- shared helpers -------------------------------------------------------------------------

/** Service id classes (prefix matches, so `aws.elb.alb` is a load balancer). */
const RELATIONAL = /^aws\.(rds|aurora)(\.|$)/;
const DB = /^aws\.(rds|aurora|redshift|documentdb|neptune|opensearch|keyspaces|timestream)(\.|$)/;
const CACHE = /^aws\.(elasticache|memorydb)(\.|$)/;
const LB = /^aws\.elb(\.|$)/;
const APP_COMPUTE =
  /^aws\.(ec2|ec2-auto-scaling|ecs|ecs\.service|ecs\.task|fargate|eks|elastic-beanstalk|lightsail)$/;
const OUTSIDE = /^aws\.general\.(users?|client|internet|mobile-client)$/;
/** Ways into a private subnet that do not expose it: load balancers, API front doors, NAT, private connectivity. */
const PRIVATE_ENTRY =
  /^aws\.(elb|api-gateway|appsync|vpc\.nat-gateway|vpc\.endpoint|privatelink|vpc\.peering|vpc\.vpn-gateway|transit-gateway|direct-connect|site-to-site-vpn|client-vpn|vpc-lattice|global-accelerator)(\.|$)/;
/** Stateful stores whose data needs a backup / point-in-time recovery. */
const BACKUP_STORES =
  /^aws\.(rds|aurora|dynamodb|efs|ebs|fsx|redshift|documentdb|neptune|elasticache|memorydb|opensearch|s3)(\.|$)/;
const NO_BACKUP_VALUE = /^(0|false|no|none|disabled|off)$/i;
const YES = /^(true|yes|enabled|on)$/i;

const svc = (n: CanonicalNode | undefined): string => n?.service ?? "";
const isDb = (n: CanonicalNode): boolean => DB.test(svc(n)) || (!n.service && n.kind === "db");
const isCache = (n: CanonicalNode): boolean =>
  CACHE.test(svc(n)) || (!n.service && n.kind === "cache");
const isLb = (n: CanonicalNode): boolean =>
  LB.test(svc(n)) || (!n.service && n.kind === "balancer");
const isOutside = (n: CanonicalNode): boolean =>
  OUTSIDE.test(svc(n)) || (!n.service && (n.kind === "user" || n.kind === "client"));
const conf = (n: CanonicalNode, ...keys: string[]): string | undefined => {
  for (const k of keys) {
    const v = n.config?.[k];
    if (v !== undefined && v.trim() !== "") return v.trim();
  }
  return undefined;
};

/** True when the document uses the AWS vocabulary of canonical minor 6. */
export function isAwsDocument(doc: CanonicalDocument): boolean {
  return (
    (doc.diagram.groups ?? []).some((g) => g.kind?.startsWith("aws.")) ||
    doc.diagram.nodes.some((n) => n.service?.startsWith("aws."))
  );
}

interface AwsFacts {
  h: AwsHierarchy;
  node: Map<string, CanonicalNode>;
  /** Edges with both endpoints present, sorted by id. */
  edges: CanonicalEdge[];
  inbound: Map<string, CanonicalEdge[]>;
  outbound: Map<string, CanonicalEdge[]>;
  az(n: CanonicalNode): CanonicalGroup | undefined;
  subnet(n: CanonicalNode): CanonicalGroup | undefined;
  vpc(n: CanonicalNode): CanonicalGroup | undefined;
  /** Nodes sorted by id. */
  nodes: CanonicalNode[];
}

const cache = new WeakMap<object, AwsFacts | null>();

function awsFacts(ctx: RuleContext): AwsFacts | null {
  const hit = cache.get(ctx.insight);
  if (hit !== undefined) return hit;
  if (!isAwsDocument(ctx.doc)) {
    cache.set(ctx.insight, null);
    return null;
  }
  const f = facts(ctx);
  const h = createAwsHierarchy(ctx.doc);
  const inbound = new Map<string, CanonicalEdge[]>();
  const outbound = new Map<string, CanonicalEdge[]>();
  for (const e of f.edges) {
    if (e.from === e.to) continue;
    (inbound.get(e.to) ?? inbound.set(e.to, []).get(e.to)!).push(e);
    (outbound.get(e.from) ?? outbound.set(e.from, []).get(e.from)!).push(e);
  }
  const out: AwsFacts = {
    h,
    node: f.node,
    edges: f.edges,
    inbound,
    outbound,
    az: (n) => h.availabilityZoneOf(h.containerOf(n)),
    subnet: (n) => h.subnetOf(h.containerOf(n)),
    vpc: (n) => h.vpcOf(h.containerOf(n)),
    nodes: [...f.node.values()].sort((a, b) => cmp(a.id, b.id)),
  };
  cache.set(ctx.insight, out);
  return out;
}

const tierName = (g: CanonicalGroup): string =>
  g.kind === "aws.subnet.public"
    ? "public"
    : g.kind === "aws.subnet.private"
      ? "private"
      : "isolated";
const groupText = (g: CanonicalGroup): string => `${g.kind ?? "group"} "${g.label || g.id}"`;

/** One finding of the pack (nature and confidence always set). */
function finding(f: Omit<RuleFinding, "nature"> & { nature: FindingNature }): RuleFinding {
  return f;
}

// ---- 1. hierarchy ---------------------------------------------------------------------------

export const awsHierarchy: ValidationRule = {
  id: "aws.hierarchy",
  category: "structure",
  severity: "error",
  nature: "fact",
  title: "AWS container hierarchy",
  description:
    "Surfaces the structural AWS checks of @archflow/aws-architecture (validateAwsHierarchy): a subnet outside a VPC, an Availability Zone or VPC outside a Region, a container in a parent AWS does not allow, an unknown service id, services placed against their catalogue placement. Errors there block AWS rendering; the rest are warnings. The single-AZ VPC warning is left to aws.single_az_workload.",
  run(ctx) {
    if (!awsFacts(ctx)) return [];
    const r = validateAwsHierarchy(ctx.doc);
    const nodes = ctx.doc.diagram.nodes;
    const groups = ctx.doc.diagram.groups ?? [];
    const out: RuleFinding[] = [];
    const add = (
      severity: "error" | "warning",
      i: { code: string; path: string; message: string },
    ) => {
      if (i.code === "aws.single_az") return;
      const m = /^\/diagram\/(nodes|groups)\/(\d+)/.exec(i.path);
      const n = m?.[1] === "nodes" ? nodes[Number(m[2])] : undefined;
      const g = m?.[1] === "groups" ? groups[Number(m[2])] : undefined;
      const ev: Evidence = n
        ? nodeEvidence(n, `${i.code}: ${i.message}`)
        : { text: `${i.code}: ${i.message}${g ? ` (group ${g.id})` : ""}`, inferred: false };
      out.push(
        finding({
          severity,
          title: `${this.title}: ${i.code.replace(/^aws\./, "").replace(/_/g, " ")}`,
          nodeIds: n ? [n.id] : [],
          edgeIds: [],
          evidence: [ev],
          explanation: i.message,
          remediation:
            severity === "error"
              ? "Nest the container as AWS does (Region > VPC > Availability Zone > subnet) or use a known service id."
              : "Move the component into the container its service belongs to (for example a database into a private subnet, a regional service outside the VPC).",
          confidence: "high",
          nature: "fact",
        }),
      );
    };
    for (const e of r.errors) add("error", e);
    for (const w of r.warnings) add("warning", w);
    return out;
  },
};

// ---- 2. subnet placement --------------------------------------------------------------------

export const awsSubnetPlacement: ValidationRule = {
  id: "aws.subnet_placement",
  category: "security",
  severity: "warning",
  nature: "check",
  title: "Tier placed in a public subnet",
  description:
    "A database or cache inside a public subnet (warning), and EC2/container application compute in a public subnet that no load balancer fronts: warning when users or the internet call it directly, info otherwise (it may be a bastion host). Only typed subnets count; untyped groups say nothing.",
  run(ctx) {
    const a = awsFacts(ctx);
    if (!a) return [];
    const out: RuleFinding[] = [];
    for (const n of a.nodes) {
      const s = a.subnet(n);
      if (s?.kind !== "aws.subnet.public") continue;
      const name = nameOf(n, n.id);
      if (isDb(n) || isCache(n)) {
        out.push(
          finding({
            severity: "warning",
            title: isDb(n) ? "Database in a public subnet" : "Cache in a public subnet",
            nodeIds: [n.id],
            edgeIds: [],
            evidence: [nodeEvidence(n, `${name} is inside ${groupText(s)}`)],
            explanation: `${name} holds data but sits in a public subnet, whose route table sends traffic to an internet gateway; a data tier belongs in a private or isolated subnet.`,
            remediation:
              "Move it to a private or isolated subnet (one per Availability Zone) and reach it only from the application tier.",
            confidence: "high",
            nature: "check",
          }),
        );
        continue;
      }
      if (!APP_COMPUTE.test(svc(n))) continue;
      const callers = (a.inbound.get(n.id) ?? []).map((e) => a.node.get(e.from)!);
      if (callers.some(isLb)) continue;
      const direct = (a.inbound.get(n.id) ?? []).filter((e) => isOutside(a.node.get(e.from)!));
      out.push(
        finding({
          severity: direct.length > 0 ? "warning" : "info",
          title: "Application compute in a public subnet without a load balancer",
          nodeIds: [n.id],
          edgeIds: direct.map((e) => e.id),
          evidence: [
            nodeEvidence(n, `${name} (${svc(n)}) is inside ${groupText(s)}`),
            ...(direct.length
              ? direct.map((e) =>
                  edgeEvidence(e, `${nameOf(a.node.get(e.from), e.from)} calls ${name} directly`),
                )
              : [
                  {
                    text: `no load balancer in the diagram sends traffic to ${name}`,
                    nodeIds: [n.id],
                    inferred: false,
                  },
                ]),
          ],
          explanation: `${name} runs in a public subnet and nothing in front of it spreads or filters traffic${direct.length ? "; clients reach the instance itself" : ""}.`,
          remediation:
            "Put the application tier in private subnets behind an internet-facing load balancer in the public subnets. A bastion host is the usual exception (prefer Session Manager).",
          confidence: direct.length > 0 ? "high" : "medium",
          nature: "check",
        }),
      );
    }
    return out;
  },
};

// ---- 3. load balancer placement -------------------------------------------------------------

export const awsLoadBalancerPlacement: ValidationRule = {
  id: "aws.load_balancer_placement",
  category: "infrastructure",
  severity: "warning",
  nature: "check",
  title: "Load balancer placement",
  description:
    "An internet-facing load balancer (config scheme=internet-facing, attr public=true, or called by users/internet) inside a private or isolated subnet; and a load balancer whose targets all sit in one Availability Zone while the diagram has typed zones (only when every target's zone is known).",
  run(ctx) {
    const a = awsFacts(ctx);
    if (!a) return [];
    const out: RuleFinding[] = [];
    const hasAz = (ctx.doc.diagram.groups ?? []).some((g) => g.kind === "aws.availability-zone");
    for (const n of a.nodes) {
      if (!isLb(n)) continue;
      const name = nameOf(n, n.id);
      const scheme = conf(n, "scheme", "Scheme")?.toLowerCase();
      const fromOutside = (a.inbound.get(n.id) ?? []).filter((e) => isOutside(a.node.get(e.from)!));
      const facing =
        scheme === "internet-facing" ||
        (scheme === undefined && attr(n, "public")?.toLowerCase() === "true") ||
        fromOutside.length > 0;
      const s = a.subnet(n);
      if (facing && s && s.kind !== "aws.subnet.public")
        out.push(
          finding({
            severity: "warning",
            title: "Internet-facing load balancer in a non-public subnet",
            nodeIds: [n.id],
            edgeIds: fromOutside.map((e) => e.id),
            evidence: [
              nodeEvidence(n, `${name} is inside ${groupText(s)} (${tierName(s)})`),
              nodeEvidence(
                n,
                scheme === "internet-facing"
                  ? `${name} states scheme=internet-facing`
                  : fromOutside.length
                    ? `users or the internet call ${name}`
                    : `${name} states public=true`,
              ),
            ],
            explanation: `${name} receives internet traffic, but an internet-facing load balancer needs nodes in public subnets (a route to an internet gateway); in a ${tierName(s)} subnet it cannot be reached.`,
            remediation:
              "Place it in public subnets of at least two Availability Zones (or directly in the VPC, spanning them), with targets in private subnets.",
            confidence: "high",
            nature: "check",
          }),
        );
      if (!hasAz) continue;
      const targets = (a.outbound.get(n.id) ?? [])
        .filter((e) => interactionOf(e) === "sync_request")
        .map((e) => a.node.get(e.to)!)
        .filter((t) => !isOutside(t));
      if (targets.length === 0) continue;
      const zones = targets.map((t) => a.az(t)?.id ?? a.subnet(t)?.id);
      if (zones.some((z) => z === undefined)) continue;
      const distinct = new Set(zones);
      if (distinct.size !== 1) continue;
      const zone = a.h.group([...distinct][0]!)!;
      out.push(
        finding({
          severity: "warning",
          title: "Load balancer targets in one Availability Zone",
          nodeIds: [n.id, ...targets.map((t) => t.id)],
          edgeIds: [],
          evidence: targets.map((t) =>
            nodeEvidence(t, `${nameOf(t, t.id)} is in ${groupText(zone)}`),
          ),
          explanation: `Every target of ${name} sits in ${zone.label || zone.id}; if that zone fails, the load balancer has nothing healthy to route to.`,
          remediation:
            "Register targets in at least two Availability Zones (for example an Auto Scaling group spanning private subnets in two zones).",
          confidence: "high",
          nature: "check",
        }),
      );
    }
    return out;
  },
};

// ---- 4. Auto Scaling distribution ------------------------------------------------------------

export const awsAutoScalingSingleAz: ValidationRule = {
  id: "aws.auto_scaling_single_az",
  category: "resilience",
  severity: "warning",
  nature: "check",
  title: "Auto Scaling group in one Availability Zone",
  description:
    "An Auto Scaling group (aws.auto-scaling-group container, or an aws.ec2-auto-scaling component) that sits inside one subnet or one Availability Zone; containers with the same label in several zones count as one group spanning them. A subnet always lies in exactly one zone, so no zone container is needed for this check.",
  run(ctx) {
    const a = awsFacts(ctx);
    if (!a) return [];
    const out: RuleFinding[] = [];
    /** Zone of a container: its AZ, else its subnet (one zone by definition), else unknown (spans). */
    const zoneOfGroup = (gid: string | undefined): CanonicalGroup | undefined =>
      a.h.availabilityZoneOf(gid) ?? a.h.subnetOf(gid);
    const asgGroups = (ctx.doc.diagram.groups ?? [])
      .filter((g) => g.kind === "aws.auto-scaling-group")
      .sort((x, y) => cmp(x.id, y.id));
    const byLabel = new Map<string, CanonicalGroup[]>();
    for (const g of asgGroups) {
      const k = (g.label || g.id).trim().toLowerCase();
      byLabel.set(k, [...(byLabel.get(k) ?? []), g]);
    }
    for (const list of byLabel.values()) {
      const zones = list.map((g) => zoneOfGroup(a.h.parentOf(g.id)));
      if (zones.some((z) => z === undefined)) continue;
      if (new Set(zones.map((z) => z!.id)).size !== 1) continue;
      const members = list
        .flatMap((g) => a.h.descendantNodes(g.id))
        .sort((x, y) => cmp(x.id, y.id));
      out.push(
        finding({
          severity: "warning",
          title: this.title,
          nodeIds: members.map((m) => m.id),
          edgeIds: [],
          evidence: [
            {
              text: `Auto Scaling group "${list[0]!.label || list[0]!.id}" sits only in ${groupText(zones[0]!)}`,
              nodeIds: members.map((m) => m.id),
              inferred: false,
            },
          ],
          explanation: `The Auto Scaling group launches instances in one zone only; a zone outage takes the whole tier down and scaling cannot replace capacity elsewhere.`,
          remediation:
            "Give the group subnets in at least two Availability Zones (VPCZoneIdentifier / vpc_zone_identifier).",
          confidence: "high",
          nature: "check",
        }),
      );
    }
    for (const n of a.nodes) {
      if (svc(n) !== "aws.ec2-auto-scaling") continue;
      const zone = zoneOfGroup(a.h.containerOf(n));
      if (!zone) continue;
      out.push(
        finding({
          severity: "warning",
          title: this.title,
          nodeIds: [n.id],
          edgeIds: [],
          evidence: [nodeEvidence(n, `${nameOf(n, n.id)} is inside ${groupText(zone)} only`)],
          explanation: `${nameOf(n, n.id)} is placed in a single ${zone.kind === "aws.availability-zone" ? "Availability Zone" : "subnet (one Availability Zone)"}; a zone outage takes the whole group down.`,
          remediation:
            "Give the group subnets in at least two Availability Zones (VPCZoneIdentifier / vpc_zone_identifier).",
          confidence: "high",
          nature: "check",
        }),
      );
    }
    return out;
  },
};

// ---- 5. Multi-AZ databases ------------------------------------------------------------------

const REPLICA_WORD = /\b(standby|replica|secondary|reader|read[- ]?replica|failover)\b/i;

export const awsDatabaseMultiAz: ValidationRule = {
  id: "aws.database_multi_az",
  category: "resilience",
  severity: "warning",
  nature: "advisory",
  title: "Database without Multi-AZ",
  description:
    "Amazon RDS / Aurora components without config multiAz=true (or importer attr multi_az=true) and without a standby or replica of the same service in another Availability Zone (connected to it, or labelled standby/replica/reader). Stated multiAz=false in config is a warning (check); unstated is info (advisory). Stated multi_az=false in imported source is left to resilience.single_point_of_failure. Nodes that are themselves replicas are skipped.",
  run(ctx) {
    const a = awsFacts(ctx);
    if (!a) return [];
    const out: RuleFinding[] = [];
    const dbs = a.nodes.filter((n) => RELATIONAL.test(svc(n)));
    for (const n of dbs) {
      const label = `${n.label} ${n.subtitle ?? ""} ${conf(n, "role") ?? ""}`;
      if (REPLICA_WORD.test(label)) continue;
      const stated = (
        conf(n, "multiAz", "multiAZ", "multi_az") ?? attr(n, "multi_az")
      )?.toLowerCase();
      if (stated !== undefined && YES.test(stated)) continue;
      if (attr(n, "multi_az")?.toLowerCase() === "false") continue;
      const zone = a.az(n)?.id ?? a.subnet(n)?.id;
      const linked = new Set([
        ...(a.inbound.get(n.id) ?? []).map((e) => e.from),
        ...(a.outbound.get(n.id) ?? []).map((e) => e.to),
      ]);
      const standby = dbs.find((o) => {
        if (o === n || svc(o).split(".")[1] !== svc(n).split(".")[1]) return false;
        const oz = a.az(o)?.id ?? a.subnet(o)?.id;
        const otherZone = zone !== undefined && oz !== undefined && oz !== zone;
        return (
          otherZone &&
          (linked.has(o.id) ||
            REPLICA_WORD.test(`${o.label} ${o.subtitle ?? ""} ${conf(o, "role") ?? ""}`))
        );
      });
      if (standby) continue;
      const name = nameOf(n, n.id);
      const statedFalse = stated !== undefined;
      out.push(
        finding({
          severity: statedFalse ? "warning" : "info",
          title: this.title,
          nodeIds: [n.id],
          edgeIds: [],
          evidence: [
            nodeEvidence(
              n,
              statedFalse
                ? `${name} states multiAz=${stated}`
                : `${name} states no multiAz setting and the diagram shows no standby or replica in another Availability Zone`,
            ),
          ],
          explanation: statedFalse
            ? `${name} runs in a single Availability Zone; a zone or instance failure makes the database unavailable until it is restored.`
            : `The diagram does not show that ${name} survives the loss of an Availability Zone. AWS Well-Architected (reliability) recommends Multi-AZ deployments for production databases.`,
          remediation:
            "Enable Multi-AZ (a synchronous standby in another zone; for Aurora, a replica in another zone) and set config multiAz=true, or draw the standby in the second zone.",
          confidence: statedFalse ? "high" : "medium",
          nature: statedFalse ? "check" : "advisory",
        }),
      );
    }
    return out;
  },
};

// ---- 6. network boundaries ------------------------------------------------------------------

export const awsNetworkBoundary: ValidationRule = {
  id: "aws.network_boundary",
  category: "security",
  severity: "warning",
  nature: "check",
  title: "Private resource reached directly from outside",
  description:
    "A connector from users, clients or the internet straight to a component inside a private or isolated subnet, with no load balancer or API front door in between. Load balancers and API gateways themselves are not reported (see aws.load_balancer_placement).",
  run(ctx) {
    const a = awsFacts(ctx);
    if (!a) return [];
    const out: RuleFinding[] = [];
    for (const e of a.edges) {
      const from = a.node.get(e.from)!;
      const to = a.node.get(e.to)!;
      if (e.from === e.to || !isOutside(from) || PRIVATE_ENTRY.test(svc(to)) || isLb(to)) continue;
      const s = a.subnet(to);
      if (!s || s.kind === "aws.subnet.public") continue;
      out.push(
        finding({
          severity: "warning",
          title: this.title,
          nodeIds: [from.id, to.id],
          edgeIds: [e.id],
          evidence: [
            edgeEvidence(e, `${nameOf(from, from.id)} -> ${nameOf(to, to.id)}`),
            nodeEvidence(to, `${nameOf(to, to.id)} is inside ${groupText(s)}`),
          ],
          explanation: `${nameOf(to, to.id)} is in a ${tierName(s)} subnet, which has no route from the internet, yet the diagram shows ${nameOf(from, from.id)} calling it directly. Either the flow is not possible as drawn or the subnet is not really private.`,
          remediation:
            "Route the traffic through a load balancer in the public subnets or an API Gateway (VPC link), and keep the component private.",
          confidence: "high",
          nature: "check",
        }),
      );
    }
    return out;
  },
};

// ---- 7. traffic flow ------------------------------------------------------------------------

export const awsTrafficFlow: ValidationRule = {
  id: "aws.traffic_flow",
  category: "security",
  severity: "warning",
  nature: "check",
  title: "Traffic flow bypasses the application tier",
  description:
    "(a) A connector from users, clients or the internet directly to a relational database, data warehouse or cache (DynamoDB and S3 are excluded: they are designed for direct, IAM-authorised access). (b) A request connector into a private or isolated subnet from a component outside that subnet's VPC that is not a load balancer, API front door, NAT gateway, VPC endpoint or private connectivity service; requests to Lambda functions are excluded (they are invocations through the Lambda API, not network ingress), and (a)/(aws.network_boundary) cases are not repeated.",
  run(ctx) {
    const a = awsFacts(ctx);
    if (!a) return [];
    const out: RuleFinding[] = [];
    for (const e of a.edges) {
      const from = a.node.get(e.from)!;
      const to = a.node.get(e.to)!;
      if (e.from === e.to) continue;
      const fromName = nameOf(from, from.id);
      const toName = nameOf(to, to.id);
      if (isOutside(from)) {
        if (!(isDb(to) || isCache(to))) continue;
        out.push(
          finding({
            severity: "warning",
            title: "Users reach a data store directly",
            nodeIds: [from.id, to.id],
            edgeIds: [e.id],
            evidence: [edgeEvidence(e, `${fromName} -> ${toName}`)],
            explanation: `${fromName} talks to ${toName} without an application tier in between, so the data store must accept connections from clients and enforce all business rules itself.`,
            remediation: "Put an application or API tier between clients and the data store.",
            confidence: "high",
            nature: "check",
          }),
        );
        continue;
      }
      if (interactionOf(e) !== "sync_request") continue;
      const s = a.subnet(to);
      if (!s || s.kind === "aws.subnet.public") continue;
      if (svc(to).startsWith("aws.lambda") || PRIVATE_ENTRY.test(svc(from)) || isLb(from)) continue;
      const vpc = a.vpc(to);
      if (!vpc || a.vpc(from)?.id === vpc.id) continue;
      out.push(
        finding({
          severity: "warning",
          title: "Request enters a private subnet from outside its VPC",
          nodeIds: [from.id, to.id],
          edgeIds: [e.id],
          evidence: [
            edgeEvidence(e, `${fromName} -> ${toName}`),
            nodeEvidence(to, `${toName} is inside ${groupText(s)} of ${groupText(vpc)}`),
            {
              text: `${fromName} is ${a.vpc(from) ? `in another VPC (${a.vpc(from)!.label || a.vpc(from)!.id})` : "outside any VPC"}`,
              nodeIds: [from.id],
              inferred: false,
            },
          ],
          explanation: `${toName} is in a ${tierName(s)} subnet; requests from outside the VPC need a load balancer, API front door, VPC endpoint or peering/transit connection, none of which the diagram shows on this path.`,
          remediation:
            "Draw the entry point the traffic really uses (load balancer, API Gateway with VPC link, VPC endpoint, peering or Transit Gateway), or move the caller into the VPC.",
          confidence: "medium",
          nature: "check",
        }),
      );
    }
    return out;
  },
};

// ---- 8. failure domains ---------------------------------------------------------------------

export const awsSingleAzWorkload: ValidationRule = {
  id: "aws.single_az_workload",
  category: "resilience",
  severity: "info",
  nature: "advisory",
  title: "Single failure domain",
  description:
    "(a) A VPC whose components (in subnets or zone containers) all sit in one Availability Zone while the diagram uses zone containers. (b) An EC2 instance that receives requests, is not in an Auto Scaling group, states no replicas >= 2, and has no peer with the same service and label (a drawn copy). Both are AWS Well-Architected reliability recommendations, reported as info.",
  run(ctx) {
    const a = awsFacts(ctx);
    if (!a) return [];
    const out: RuleFinding[] = [];
    const groups = ctx.doc.diagram.groups ?? [];
    if (groups.some((g) => g.kind === "aws.availability-zone"))
      for (const vpc of [...groups]
        .filter((g) => g.kind === "aws.vpc")
        .sort((x, y) => cmp(x.id, y.id))) {
        const inside = a.h.descendantNodes(vpc.id).filter((n) => a.az(n) || a.subnet(n));
        if (inside.length === 0) continue;
        const zones = new Set(inside.map((n) => a.az(n)?.id ?? `subnet:${a.subnet(n)!.id}`));
        if (zones.size !== 1) continue;
        const ids = inside.map((n) => n.id).sort(cmp);
        out.push(
          finding({
            severity: "info",
            title: "Workload in one Availability Zone",
            nodeIds: ids,
            edgeIds: [],
            evidence: [
              {
                text: `all ${ids.length} component(s) placed in ${groupText(vpc)} sit in one Availability Zone`,
                nodeIds: ids,
                inferred: false,
              },
            ],
            explanation: `Every component of ${vpc.label || vpc.id} runs in a single Availability Zone, so one zone outage stops the whole workload.`,
            remediation:
              "Spread each tier over at least two Availability Zones (subnets per zone, load balancer and Auto Scaling group spanning them, Multi-AZ data stores).",
            confidence: "medium",
            nature: "advisory",
          }),
        );
      }
    const key = (n: CanonicalNode) => `${svc(n)}\u0000${n.label.trim().toLowerCase()}`;
    const counts = new Map<string, number>();
    for (const n of a.nodes) counts.set(key(n), (counts.get(key(n)) ?? 0) + 1);
    for (const n of a.nodes) {
      if (svc(n) !== "aws.ec2") continue;
      if ((a.inbound.get(n.id) ?? []).every((e) => interactionOf(e) !== "sync_request")) continue;
      if (a.h.nearestOfKind(a.h.containerOf(n), ["aws.auto-scaling-group"])) continue;
      const declared =
        replicasOf(n) ?? Number(conf(n, "instances", "count", "desiredCapacity") ?? "1");
      if (declared >= 2 || (counts.get(key(n)) ?? 0) > 1) continue;
      out.push(
        finding({
          severity: "info",
          title: "Single EC2 instance on a request path",
          nodeIds: [n.id],
          edgeIds: [],
          evidence: [
            nodeEvidence(
              n,
              `${nameOf(n, n.id)} receives requests, is not in an Auto Scaling group and no second instance is drawn or declared`,
            ),
          ],
          explanation: `${nameOf(n, n.id)} is one instance; when it fails or is replaced, the requests it serves fail.`,
          remediation:
            "Run at least two instances in different Availability Zones (an Auto Scaling group behind a load balancer).",
          confidence: "medium",
          nature: "advisory",
        }),
      );
    }
    return out;
  },
};

// ---- 9. backup and recovery -----------------------------------------------------------------

const BACKUP_KEYS = [
  "backupRetention",
  "backupRetentionPeriod",
  "backup",
  "backups",
  "pointInTimeRecovery",
  "pitr",
  "snapshotRetentionLimit",
  "versioning",
];

export const awsBackupRecovery: ValidationRule = {
  id: "aws.backup_recovery",
  category: "resilience",
  severity: "info",
  nature: "unknown",
  title: "Backup and recovery not shown",
  description:
    "Stateful AWS stores (RDS, Aurora, DynamoDB, EFS, EBS, FSx, Redshift, DocumentDB, Neptune, ElastiCache, MemoryDB, OpenSearch, S3). A store whose config or imported attrs state backups disabled (backupRetention=0, backup=false, pitr=false) is a warning (check). Stores with no backup setting while the diagram has no AWS Backup component are one info finding (unknown: the diagram cannot show backup configuration). A store connected to an AWS Backup component counts as covered.",
  run(ctx) {
    const a = awsFacts(ctx);
    if (!a) return [];
    const out: RuleFinding[] = [];
    const backups = a.nodes.filter((n) => svc(n) === "aws.backup");
    const covered = new Set<string>();
    for (const b of backups) {
      for (const e of a.outbound.get(b.id) ?? []) covered.add(e.to);
      for (const e of a.inbound.get(b.id) ?? []) covered.add(e.from);
    }
    const unknown: CanonicalNode[] = [];
    for (const n of a.nodes) {
      if (!BACKUP_STORES.test(svc(n))) continue;
      const stated = conf(n, ...BACKUP_KEYS) ?? attr(n, "backup_retention") ?? attr(n, "pitr");
      if (stated !== undefined && NO_BACKUP_VALUE.test(stated)) {
        out.push(
          finding({
            severity: "warning",
            title: "Backups disabled",
            nodeIds: [n.id],
            edgeIds: [],
            evidence: [nodeEvidence(n, `${nameOf(n, n.id)} states backups off (${stated})`)],
            explanation: `${nameOf(n, n.id)} stores data but its stated configuration disables backups or point-in-time recovery; deleted or corrupted data cannot be restored.`,
            remediation:
              "Enable automated backups / point-in-time recovery with a retention that meets the recovery point objective, or protect it with an AWS Backup plan.",
            confidence: "high",
            nature: "check",
          }),
        );
        continue;
      }
      if (stated !== undefined || covered.has(n.id) || backups.length > 0) continue;
      unknown.push(n);
    }
    if (unknown.length > 0)
      out.push(
        finding({
          severity: "info",
          title: this.title,
          nodeIds: unknown.map((n) => n.id),
          edgeIds: [],
          evidence: unknown.map((n) =>
            nodeEvidence(n, `${nameOf(n, n.id)} (${svc(n)}) states no backup or recovery setting`),
          ),
          explanation: `${unknown.length} data store(s) show no backup or point-in-time recovery setting and the diagram has no AWS Backup component. Whether backups exist is deployment configuration the diagram cannot show; verify it.`,
          remediation:
            "Confirm automated backups / point-in-time recovery and a tested restore (AWS Well-Architected, reliability), and record it in the component config (e.g. backupRetention=7) or add AWS Backup to the diagram.",
          confidence: "low",
          nature: "unknown",
        }),
      );
    return out;
  },
};

// ---- 10. security group relationships ---------------------------------------------------------

export const awsSecurityGroupUnverified: ValidationRule = {
  id: "aws.security_group_unverified",
  category: "infrastructure",
  severity: "info",
  nature: "unknown",
  title: "Security group rules not shown",
  description:
    "For each security group container: request connectors that enter it from components outside it. The diagram does not carry security group rules, so whether each flow is allowed cannot be proven; one info finding per group lists the flows to verify. Responses and monitoring connectors are ignored.",
  run(ctx) {
    const a = awsFacts(ctx);
    if (!a) return [];
    const out: RuleFinding[] = [];
    const sgs = (ctx.doc.diagram.groups ?? [])
      .filter((g) => g.kind === "aws.security-group")
      .sort((x, y) => cmp(x.id, y.id));
    for (const sg of sgs) {
      const members = new Set(a.h.descendantNodes(sg.id).map((n) => n.id));
      const flows = a.edges.filter(
        (e) =>
          members.has(e.to) &&
          !members.has(e.from) &&
          (interactionOf(e) === "sync_request" || interactionOf(e) === "async_message"),
      );
      if (flows.length === 0) continue;
      out.push(
        finding({
          severity: "info",
          title: `${this.title}: ${sg.label || sg.id}`,
          nodeIds: [...members].sort(cmp),
          edgeIds: flows.map((e) => e.id),
          evidence: flows.map((e) =>
            edgeEvidence(
              e,
              `${nameOf(a.node.get(e.from), e.from)} -> ${nameOf(a.node.get(e.to), e.to)} enters ${groupText(sg)}`,
            ),
          ),
          explanation: `${flows.length} flow(s) enter security group "${sg.label || sg.id}" from outside it. The diagram does not state its inbound rules, so whether these flows are allowed (and nothing else is) is unverified.`,
          remediation:
            "Check that the group's inbound rules allow exactly these sources and ports, preferably by referencing the callers' security groups instead of CIDR ranges.",
          confidence: "low",
          nature: "unknown",
        }),
      );
    }
    return out;
  },
};

/** The AWS rule pack, in run order (registered in `VALIDATION_RULES`). */
export const AWS_RULES: readonly ValidationRule[] = [
  awsHierarchy,
  awsSubnetPlacement,
  awsLoadBalancerPlacement,
  awsAutoScalingSingleAz,
  awsDatabaseMultiAz,
  awsNetworkBoundary,
  awsTrafficFlow,
  awsSingleAzWorkload,
  awsBackupRecovery,
  awsSecurityGroupUnverified,
];
