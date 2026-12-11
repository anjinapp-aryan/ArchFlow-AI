import type { ArchitectureProposal, RequirementsSpec } from "../src/assistant/contracts.ts";

/**
 * Hand-written AWS assistant replies (plain data, as a model would send them). Shared by the
 * architecture-intelligence tests and the server tests in llm-instructions.
 */

export const AWS_REQUEST =
  "Design a highly available three-tier AWS architecture across two Availability Zones. Use an " +
  "Application Load Balancer, EC2 Auto Scaling, private application subnets and an RDS Multi-AZ " +
  "database.";

const req = (
  id: string,
  description: string,
  category: string,
  sourceText: string,
  origin: "explicit" | "inferred" = "explicit",
) => ({
  id,
  description,
  category,
  kind: "non_functional",
  priority: "must",
  sourceText,
  confidence: origin === "explicit" ? "high" : "medium",
  origin,
  dependsOn: [],
  openQuestions: [],
});

export const AWS_SPEC = {
  schema: "archflow.requirements/1",
  title: "Highly available three-tier web application on AWS",
  summary: "Three tiers across two Availability Zones with a managed Multi-AZ database.",
  requirements: [
    req(
      "REQ-001",
      "Highly available across two Availability Zones",
      "availability",
      "highly available three-tier AWS architecture across two Availability Zones",
    ),
    req(
      "REQ-002",
      "Traffic enters through an Application Load Balancer",
      "technology",
      "Use an Application Load Balancer",
    ),
    req(
      "REQ-003",
      "The application tier scales with EC2 Auto Scaling",
      "scalability",
      "EC2 Auto Scaling",
    ),
    req(
      "REQ-004",
      "Application servers run in private subnets",
      "security",
      "private application subnets",
    ),
    req(
      "REQ-005",
      "The database is RDS with Multi-AZ failover",
      "reliability",
      "an RDS Multi-AZ database",
    ),
    req(
      "REQ-006",
      "Servers reach the internet for updates only through NAT gateways",
      "security",
      "",
      "inferred",
    ),
  ],
  assumptions: [
    {
      id: "ASM-001",
      text: "One Region; the Region itself is not yet chosen.",
      requirementIds: ["REQ-001"],
      status: "proposed",
    },
    {
      id: "ASM-002",
      text: "Private servers need outbound internet access for patches.",
      requirementIds: ["REQ-006"],
      status: "proposed",
    },
  ],
  gaps: [
    {
      id: "GAP-001",
      question: "Which Region, and what peak traffic is expected?",
      whyItMatters: "Sizes the Auto Scaling limits and the database class.",
      defaultAssumptionId: "ASM-001",
    },
  ],
  conflicts: [],
} as unknown as RequirementsSpec;

type B = [id: string, label: string, kind: string, parentId?: string];
type C = [
  id: string,
  label: string,
  kind: string,
  service: string | undefined,
  boundary: string | undefined,
  reqs: string[],
  config?: Record<string, string>,
];
type R = [id: string, from: string, to: string, interaction: string, label: string, step?: number];

export function awsProposal(
  id: string,
  style: string,
  boundaries: B[],
  comps: C[],
  rels: R[],
): ArchitectureProposal {
  return {
    schema: "archflow.architecture/1",
    id,
    name: `${style} on AWS`,
    style,
    overview: `A ${style} design on AWS.`,
    styleRationale: "Matches the stated availability and scaling requirements.",
    boundaries: boundaries.map(([bid, label, kind, parentId]) => ({
      id: bid,
      label,
      kind,
      ...(parentId ? { parentId } : {}),
    })),
    components: comps.map(([cid, label, kind, service, boundaryId, requirementIds, config]) => ({
      id: cid,
      label,
      kind,
      ...(service ? { service } : {}),
      responsibility: `${label} responsibility`,
      ...(boundaryId ? { boundaryId } : {}),
      requirementIds,
      rationale: `Needed for ${requirementIds.join(", ") || "structure"}.`,
      ...(config ? { config } : {}),
    })),
    relationships: rels.map(([rid, from, to, interaction, label, step]) => ({
      id: rid,
      from,
      to,
      interaction,
      label,
      ...(step ? { step } : {}),
    })),
    flows: [
      {
        id: "F-1",
        name: "Web request",
        kind: "request",
        relationshipIds: rels.filter((r) => r[5] !== undefined).map((r) => r[0]),
        description: "A user request through the load balancer to the application and database.",
      },
    ],
    coverage: [],
    assumptions: ["One Region, not yet chosen."],
    limitations: ["Single Region: no protection against a Region outage."],
    advantages: ["Survives the loss of one Availability Zone."],
    disadvantages: ["Two NAT gateways and a Multi-AZ database cost more."],
    costDrivers: ["NAT gateways", "Multi-AZ database", "cross-AZ data transfer"],
    tradeoffs: {
      availability: { rating: "high", note: "two AZs, Multi-AZ database" },
      infrastructure_cost: { rating: "medium", note: "redundant NAT and standby database" },
    },
    scalability: "EC2 Auto Scaling groups in each AZ scale the application tier.",
    reliability: "Two AZs; RDS Multi-AZ fails over to the standby automatically.",
    security: "Servers and database in private subnets; only the load balancer is public.",
    operationalComplexity:
      "Managed load balancer and database; instances are replaced by Auto Scaling.",
    dataStorage: "RDS PostgreSQL with a synchronous standby.",
    communication: "HTTPS to the load balancer, HTTP to the instances, SQL to the database.",
  } as unknown as ArchitectureProposal;
}

/** Boundaries of a two-AZ VPC with public, private application and private data subnets. */
export const TWO_AZ_BOUNDARIES: B[] = [
  ["cloud", "AWS Cloud", "aws.cloud"],
  ["region", "Region", "aws.region", "cloud"],
  ["vpc", "VPC", "aws.vpc", "region"],
  ["az-a", "Availability Zone A", "aws.availability-zone", "vpc"],
  ["az-b", "Availability Zone B", "aws.availability-zone", "vpc"],
  ["pub-a", "Public subnet A", "aws.subnet.public", "az-a"],
  ["pub-b", "Public subnet B", "aws.subnet.public", "az-b"],
  ["app-a", "App subnet A", "aws.subnet.private", "az-a"],
  ["app-b", "App subnet B", "aws.subnet.private", "az-b"],
  ["data-a", "Data subnet A", "aws.subnet.private", "az-a"],
  ["data-b", "Data subnet B", "aws.subnet.private", "az-b"],
  ["asg-a", "Auto Scaling group", "aws.auto-scaling-group", "app-a"],
  ["asg-b", "Auto Scaling group", "aws.auto-scaling-group", "app-b"],
];

/** The mocked model reply for `AWS_REQUEST` (architecture workflow). */
export const AWS_THREE_TIER = awsProposal(
  "ALT-A",
  "three_tier",
  TWO_AZ_BOUNDARIES,
  [
    ["users", "Users", "user", "aws.general.users", undefined, []],
    ["igw", "Internet gateway", "gateway", "aws.vpc.internet-gateway", "vpc", ["REQ-002"]],
    [
      "alb",
      "Application Load Balancer",
      "balancer",
      "aws.elb.alb",
      "vpc",
      ["REQ-002", "REQ-001"],
      { scheme: "internet-facing" },
    ],
    ["nat-a", "NAT gateway A", "gateway", "aws.vpc.nat-gateway", "pub-a", ["REQ-006"]],
    ["nat-b", "NAT gateway B", "gateway", "aws.vpc.nat-gateway", "pub-b", ["REQ-006"]],
    [
      "web-a",
      "App server A",
      "service",
      "aws.ec2",
      "asg-a",
      ["REQ-003", "REQ-004"],
      { minSize: "2", maxSize: "6" },
    ],
    [
      "web-b",
      "App server B",
      "service",
      "aws.ec2",
      "asg-b",
      ["REQ-003", "REQ-004"],
      { minSize: "2", maxSize: "6" },
    ],
    [
      "db",
      "RDS primary",
      "db",
      "aws.rds",
      "data-a",
      ["REQ-005"],
      { engine: "postgres", multiAz: "true", role: "primary" },
    ],
    [
      "db-standby",
      "RDS standby",
      "db",
      "aws.rds",
      "data-b",
      ["REQ-005"],
      { engine: "postgres", multiAz: "true", role: "standby" },
    ],
  ],
  [
    ["r1", "users", "igw", "sync_request", "HTTPS", 1],
    ["r2", "igw", "alb", "sync_request", "HTTPS", 2],
    ["r3", "alb", "web-a", "sync_request", "HTTP", 3],
    ["r4", "alb", "web-b", "sync_request", "HTTP", 3],
    ["r5", "web-a", "db", "sync_request", "SQL", 4],
    ["r6", "web-b", "db", "sync_request", "SQL", 4],
    ["r7", "db", "db-standby", "replication", "synchronous replication"],
    ["r8", "web-a", "nat-a", "sync_request", "outbound updates"],
    ["r9", "web-b", "nat-b", "sync_request", "outbound updates"],
    ["r10", "nat-a", "igw", "sync_request", "egress"],
    ["r11", "nat-b", "igw", "sync_request", "egress"],
  ],
);

/** A serverless alternative (no VPC): API Gateway, Lambda, DynamoDB. */
export const AWS_SERVERLESS = awsProposal(
  "ALT-B",
  "serverless",
  [
    ["cloud", "AWS Cloud", "aws.cloud"],
    ["region", "Region", "aws.region", "cloud"],
  ],
  [
    ["users", "Users", "user", "aws.general.users", undefined, []],
    ["api", "API Gateway", "gateway", "aws.api-gateway", "region", ["REQ-002"]],
    ["fn", "Order function", "service", "aws.lambda", "region", ["REQ-003"]],
    ["table", "Orders table", "db", "aws.dynamodb", "region", ["REQ-005"]],
  ],
  [
    ["r1", "users", "api", "sync_request", "HTTPS", 1],
    ["r2", "api", "fn", "sync_request", "invoke", 2],
    ["r3", "fn", "table", "sync_request", "PutItem", 3],
  ],
);

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Copy of the three-tier reply with one component changed. */
export function withComponent(
  p: ArchitectureProposal,
  id: string,
  change: Partial<ArchitectureProposal["components"][number]>,
): ArchitectureProposal {
  const out = clone(p);
  const c = out.components.find((x) => x.id === id)!;
  Object.assign(c, change);
  return out;
}
