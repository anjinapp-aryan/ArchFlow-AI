import {
  CANONICAL_SCHEMA_ID,
  CANONICAL_SCHEMA_MINOR,
  type CanonicalDocument,
  type CanonicalEdge,
  type CanonicalEvent,
  type CanonicalGroup,
  type CanonicalNode,
  type GroupKind,
  type Interaction,
  type NodeStateEvent,
  type PacketEvent,
} from "@archflow/canonical-model";
import { getService } from "./catalog.ts";
import { layoutAws } from "./layout.ts";

/**
 * Golden AWS fixtures A-E as canonical documents (built from text descriptions; the AWS reference
 * images were not available). Used by the tests, written to `fixtures/aws/*.canonical.json` and
 * meant for the web samples. Every builder returns a laid-out document (`layoutAws`) that passes
 * canonical validation and `validateAwsHierarchy` without errors or warnings.
 */

export const AWS_FIXTURE_IDS = ["A", "B", "C", "D", "E"] as const;
export type AwsFixtureId = (typeof AWS_FIXTURE_IDS)[number];

/** File name of each fixture in `fixtures/aws/`. */
export const AWS_FIXTURE_FILES: Readonly<Record<AwsFixtureId, string>> = {
  A: "a-multi-az-ha.canonical.json",
  B: "b-three-tier.canonical.json",
  C: "c-serverless.canonical.json",
  D: "d-event-driven.canonical.json",
  E: "e-containers.canonical.json",
};

export const AWS_FIXTURE_TITLES: Readonly<Record<AwsFixtureId, string>> = {
  A: "Highly available web application across two Availability Zones",
  B: "Three-tier web application on Amazon EC2 and Amazon RDS",
  C: "Serverless web application",
  D: "Event-driven order processing",
  E: "Containerised application on Amazon ECS with AWS Fargate",
};

/** Build one fixture (laid out). */
export function buildAwsFixture(id: AwsFixtureId): CanonicalDocument {
  return layoutAws(BUILDERS[id]());
}

// ---- small builder DSL ---------------------------------------------------------------------------

interface GroupSpec {
  id: string;
  label: string;
  kind: GroupKind;
  parent?: string;
}
interface NodeSpec {
  id: string;
  label: string;
  service: string;
  in?: string;
  subtitle?: string;
  config?: Record<string, string>;
}
interface EdgeSpec {
  id: string;
  from: string;
  to: string;
  label?: string;
  step?: number;
  /** Asynchronous message or event (interaction `async_message`). */
  async?: boolean;
  dashed?: boolean;
}

const group = (g: GroupSpec): CanonicalGroup => ({
  id: g.id,
  label: g.label,
  ...(g.parent !== undefined ? { parentId: g.parent } : {}),
  kind: g.kind,
});

const node = (n: NodeSpec): CanonicalNode => ({
  id: n.id,
  label: n.label,
  ...(n.subtitle !== undefined ? { subtitle: n.subtitle } : {}),
  kind: getService(n.service)?.kind ?? "service",
  x: 0,
  y: 0,
  w: 120,
  h: 96,
  ...(n.in !== undefined ? { groupId: n.in } : {}),
  service: n.service,
  ...(n.config !== undefined ? { config: n.config } : {}),
});

const edge = (e: EdgeSpec): CanonicalEdge => {
  const interaction: Interaction = e.async ? "async_message" : "sync_request";
  return {
    id: e.id,
    from: e.from,
    to: e.to,
    ...(e.label !== undefined ? { label: e.label } : {}),
    direction: "forward",
    arrowHead: "triangle",
    stroke: e.dashed ? "dashed" : "solid",
    routing: "orthogonal",
    interaction,
    ...(e.step !== undefined ? { step: e.step } : {}),
  };
};

const HOP = 600;
const TRAVEL = 500;

/** Builds scenario events one hop at a time on a cursor (`t`). */
class Timeline {
  readonly events: CanonicalEvent[] = [];
  t = 0;
  // explicit field, not a parameter property: Node's type stripping (web:serve, worker:build)
  // loads this package directly and does not support parameter properties
  private readonly edges: readonly CanonicalEdge[];
  constructor(edges: readonly CanonicalEdge[]) {
    this.edges = edges;
  }

  private edgeId(from: string, to: string): string {
    const e = this.edges.find(
      (x) => (x.from === from && x.to === to) || (x.from === to && x.to === from),
    );
    if (!e) throw new Error(`fixture: no edge between ${from} and ${to}`);
    return e.id;
  }

  packet(
    flowId: string,
    id: string,
    from: string,
    to: string,
    variant: PacketEvent["variant"],
    extra: Partial<PacketEvent> = {},
  ): string {
    this.events.push({
      type: "packet",
      id,
      t: this.t,
      durationMs: TRAVEL,
      flowId,
      from,
      to,
      edgeId: this.edgeId(from, to),
      variant,
      ...extra,
    });
    this.t += HOP;
    return id;
  }

  /** Response to an earlier request packet (reversed endpoints). */
  respond(id: string, requestId: string, label?: string): string {
    const req = this.events.find((e) => e.id === requestId) as PacketEvent;
    return this.packet(req.flowId!, id, req.to, req.from, "response", {
      respondsTo: requestId,
      ...(label !== undefined ? { label } : {}),
    });
  }

  state(
    flowId: string,
    id: string,
    nodeId: string,
    state: NodeStateEvent["state"],
    durationMs: number,
    label: string,
    recovers?: string,
  ): number {
    this.events.push({
      type: "node_state",
      id,
      t: this.t,
      durationMs,
      flowId,
      nodeId,
      state,
      label,
      ...(recovers !== undefined ? { recovers } : {}),
    });
    return this.t + durationMs;
  }

  /** Run `fn` with the cursor at `t`, then restore the cursor to the later of both. */
  at(t: number, fn: () => void): void {
    const keep = this.t;
    this.t = t;
    fn();
    this.t = Math.max(keep, this.t);
  }

  sorted(): CanonicalEvent[] {
    return this.events
      .map((e, i) => ({ e, i }))
      .sort((a, b) => a.e.t - b.e.t || a.i - b.i)
      .map((x) => x.e);
  }

  duration(): number {
    const end = Math.max(...this.events.map((e) => e.t + e.durationMs));
    return Math.ceil((end + 1000) / 1000) * 1000;
  }
}

function document(
  id: string,
  name: string,
  description: string,
  groups: CanonicalGroup[],
  nodes: CanonicalNode[],
  edges: CanonicalEdge[],
  flows: { id: string; label: string; parentFlowId?: string }[],
  script: (t: Timeline) => void,
): CanonicalDocument {
  const t = new Timeline(edges);
  script(t);
  return {
    schema: CANONICAL_SCHEMA_ID,
    schemaMinor: CANONICAL_SCHEMA_MINOR,
    diagram: { id, name, description, nodes, edges, groups },
    scenario: {
      id: `${id}-scenario`,
      name,
      diagramId: id,
      durationMs: t.duration(),
      flows,
      events: t.sorted(),
    },
    presentation: { theme: "light" },
  };
}

const cloudAndRegion = (): CanonicalGroup[] => [
  group({ id: "cloud", label: "AWS Cloud", kind: "aws.cloud" }),
  group({ id: "region", label: "Region us-east-1", kind: "aws.region", parent: "cloud" }),
];

// ---- A: multi-AZ high availability ---------------------------------------------------------------

function fixtureA(): CanonicalDocument {
  const groups = [
    ...cloudAndRegion(),
    group({ id: "vpc", label: "VPC", kind: "aws.vpc", parent: "region" }),
    group({
      id: "az-a",
      label: "Availability Zone us-east-1a",
      kind: "aws.availability-zone",
      parent: "vpc",
    }),
    group({
      id: "az-b",
      label: "Availability Zone us-east-1b",
      kind: "aws.availability-zone",
      parent: "vpc",
    }),
    group({
      id: "asg-a",
      label: "Auto Scaling group",
      kind: "aws.auto-scaling-group",
      parent: "az-a",
    }),
    group({
      id: "asg-b",
      label: "Auto Scaling group",
      kind: "aws.auto-scaling-group",
      parent: "az-b",
    }),
  ];
  const nodes = [
    node({ id: "users", label: "Users", service: "aws.general.users" }),
    node({ id: "elb", label: "Elastic Load Balancing", service: "aws.elb", in: "vpc" }),
    node({ id: "ec2-a1", label: "EC2 instance", service: "aws.ec2", in: "asg-a" }),
    node({ id: "ec2-a2", label: "EC2 instance", service: "aws.ec2", in: "asg-a" }),
    node({ id: "ec2-b1", label: "EC2 instance", service: "aws.ec2", in: "asg-b" }),
    node({ id: "ec2-b2", label: "EC2 instance", service: "aws.ec2", in: "asg-b" }),
  ];
  const edges = [
    edge({ id: "e-users-elb", from: "users", to: "elb", label: "HTTPS", step: 1 }),
    edge({ id: "e-elb-a1", from: "elb", to: "ec2-a1", step: 2 }),
    edge({ id: "e-elb-a2", from: "elb", to: "ec2-a2" }),
    edge({ id: "e-elb-b1", from: "elb", to: "ec2-b1" }),
    edge({ id: "e-elb-b2", from: "elb", to: "ec2-b2" }),
  ];
  return document(
    "aws-a-multi-az-ha",
    AWS_FIXTURE_TITLES.A,
    "Elastic Load Balancing spreads requests over EC2 instances in Auto Scaling groups in two Availability Zones. When an instance fails, traffic fails over to the other zone.",
    groups,
    nodes,
    edges,
    [
      { id: "request", label: "Request served in us-east-1a" },
      { id: "failover", label: "Instance failure and failover to us-east-1b" },
    ],
    (t) => {
      const r1 = t.packet("request", "a.req1", "users", "elb", "request", { label: "GET /" });
      const r2 = t.packet("request", "a.req2", "elb", "ec2-a1", "request");
      t.respond("a.res2", r2, "200 OK");
      t.respond("a.res1", r1, "200 OK");
      t.t += 400;
      const f1 = t.packet("failover", "a.f.req1", "users", "elb", "request", { label: "GET /" });
      const err = t.packet("failover", "a.f.err", "elb", "ec2-a1", "error", {
        label: "Instance unhealthy",
      });
      let downEnd = 0;
      t.at(t.t - HOP + TRAVEL, () => {
        downEnd = t.state("failover", "a.f.down", "ec2-a1", "down", 3000, "Instance failed");
      });
      const fb = t.packet("failover", "a.f.req2", "elb", "ec2-b1", "request", {
        fallbackOf: err,
        label: "Failover",
      });
      t.respond("a.f.res2", fb, "200 OK");
      t.respond("a.f.res1", f1, "200 OK");
      t.t = Math.max(t.t, downEnd);
      t.state("failover", "a.f.up", "ec2-a1", "ok", 1000, "Replaced by Auto Scaling", "a.f.down");
    },
  );
}

// ---- B: three-tier web application ---------------------------------------------------------------

function fixtureB(): CanonicalDocument {
  const groups: CanonicalGroup[] = [
    ...cloudAndRegion(),
    group({ id: "vpc", label: "VPC 10.0.0.0/16", kind: "aws.vpc", parent: "region" }),
  ];
  const nodes: CanonicalNode[] = [
    node({ id: "users", label: "Users", service: "aws.general.users" }),
    node({ id: "igw", label: "Internet gateway", service: "aws.vpc.internet-gateway", in: "vpc" }),
    node({ id: "alb", label: "Internet-facing ALB", service: "aws.elb.alb", in: "vpc" }),
    node({ id: "ialb", label: "Internal ALB", service: "aws.elb.alb", in: "vpc" }),
  ];
  for (const [z, n] of [
    ["a", 0],
    ["b", 1],
  ] as const) {
    const az = `az-${z}`;
    groups.push(
      group({
        id: az,
        label: `Availability Zone us-east-1${z}`,
        kind: "aws.availability-zone",
        parent: "vpc",
      }),
      group({
        id: `pub-${z}`,
        label: `Public subnet 10.0.${n}.0/24`,
        kind: "aws.subnet.public",
        parent: az,
      }),
      group({
        id: `app-${z}`,
        label: `Private subnet (app) 10.0.${2 + n}.0/24`,
        kind: "aws.subnet.private",
        parent: az,
      }),
      group({
        id: `data-${z}`,
        label: `Private subnet (data) 10.0.${4 + n}.0/24`,
        kind: "aws.subnet.private",
        parent: az,
      }),
      group({
        id: `asg-web-${z}`,
        label: "Auto Scaling group",
        kind: "aws.auto-scaling-group",
        parent: `pub-${z}`,
      }),
      group({
        id: `asg-app-${z}`,
        label: "Auto Scaling group",
        kind: "aws.auto-scaling-group",
        parent: `app-${z}`,
      }),
    );
    nodes.push(
      node({
        id: `nat-${z}`,
        label: "NAT gateway",
        service: "aws.vpc.nat-gateway",
        in: `pub-${z}`,
      }),
      node({ id: `web-${z}`, label: "Web tier", service: "aws.ec2", in: `asg-web-${z}` }),
      node({ id: `app-${z}`, label: "App tier", service: "aws.ec2", in: `asg-app-${z}` }),
    );
  }
  nodes.push(
    node({
      id: "rds-a",
      label: "RDS primary",
      service: "aws.rds",
      in: "data-a",
      config: { engine: "postgres", multiAz: "true", role: "primary" },
    }),
    node({
      id: "rds-b",
      label: "RDS standby",
      service: "aws.rds",
      in: "data-b",
      config: { engine: "postgres", multiAz: "true", role: "standby" },
    }),
  );
  const edges = [
    edge({ id: "e-users-igw", from: "users", to: "igw", label: "HTTPS", step: 1 }),
    edge({ id: "e-igw-alb", from: "igw", to: "alb", step: 2 }),
    edge({ id: "e-alb-web-a", from: "alb", to: "web-a", step: 3 }),
    edge({ id: "e-alb-web-b", from: "alb", to: "web-b" }),
    edge({ id: "e-web-a-ialb", from: "web-a", to: "ialb", step: 4 }),
    edge({ id: "e-web-b-ialb", from: "web-b", to: "ialb" }),
    edge({ id: "e-ialb-app-a", from: "ialb", to: "app-a", step: 5 }),
    edge({ id: "e-ialb-app-b", from: "ialb", to: "app-b" }),
    edge({ id: "e-app-a-rds", from: "app-a", to: "rds-a", label: "SQL", step: 6 }),
    edge({ id: "e-app-b-rds", from: "app-b", to: "rds-a", label: "SQL" }),
    edge({
      id: "e-rds-replication",
      from: "rds-a",
      to: "rds-b",
      label: "Synchronous replication",
      async: true,
      dashed: true,
    }),
  ];
  return document(
    "aws-b-three-tier",
    AWS_FIXTURE_TITLES.B,
    "Internet-facing Application Load Balancer in front of a web tier, internal Application Load Balancer in front of an application tier, and a Multi-AZ Amazon RDS database, spread over two Availability Zones.",
    groups,
    nodes,
    edges,
    [
      { id: "request", label: "Request through all three tiers" },
      { id: "replication", label: "Multi-AZ replication", parentFlowId: "request" },
      { id: "failover", label: "Web instance failure and failover" },
    ],
    (t) => {
      const path = ["users", "igw", "alb", "web-a", "ialb", "app-a", "rds-a"];
      const reqs: string[] = [];
      for (let i = 1; i < path.length; i++)
        reqs.push(
          t.packet("request", `b.req${i}`, path[i - 1]!, path[i]!, "request", {
            ...(i === 1 ? { label: "GET /orders" } : {}),
          }),
        );
      t.at(t.t, () =>
        t.packet("replication", "b.repl", "rds-a", "rds-b", "event", { label: "Replicate" }),
      );
      for (let i = reqs.length; i >= 1; i--) t.respond(`b.res${i}`, reqs[i - 1]!);
      t.t += 400;
      const f1 = t.packet("failover", "b.f.req1", "users", "igw", "request");
      const f2 = t.packet("failover", "b.f.req2", "igw", "alb", "request");
      const err = t.packet("failover", "b.f.err", "alb", "web-a", "error", {
        label: "Health check failed",
      });
      let downEnd = 0;
      t.at(t.t - HOP + TRAVEL, () => {
        downEnd = t.state("failover", "b.f.down", "web-a", "down", 4000, "Instance failed");
      });
      const f3 = t.packet("failover", "b.f.req3", "alb", "web-b", "request", {
        fallbackOf: err,
        label: "Failover",
      });
      const f4 = t.packet("failover", "b.f.req4", "web-b", "ialb", "request");
      const f5 = t.packet("failover", "b.f.req5", "ialb", "app-b", "request");
      const f6 = t.packet("failover", "b.f.req6", "app-b", "rds-a", "request");
      for (const [i, r] of [f6, f5, f4, f3, f2, f1].entries()) t.respond(`b.f.res${6 - i}`, r);
      t.t = Math.max(t.t, downEnd);
      t.state("failover", "b.f.up", "web-a", "ok", 1000, "Replaced by Auto Scaling", "b.f.down");
    },
  );
}

// ---- C: serverless web application ---------------------------------------------------------------

function fixtureC(): CanonicalDocument {
  const groups = cloudAndRegion();
  const nodes = [
    node({ id: "users", label: "Users", service: "aws.general.users" }),
    node({ id: "cloudfront", label: "Amazon CloudFront", service: "aws.cloudfront", in: "cloud" }),
    node({ id: "apigw", label: "Amazon API Gateway", service: "aws.api-gateway", in: "region" }),
    node({ id: "lambda", label: "AWS Lambda", service: "aws.lambda", in: "region" }),
    node({ id: "dynamodb", label: "Amazon DynamoDB", service: "aws.dynamodb", in: "region" }),
    node({
      id: "s3",
      label: "Amazon S3",
      subtitle: "Static website",
      service: "aws.s3",
      in: "region",
    }),
    node({ id: "cognito", label: "Amazon Cognito", service: "aws.cognito", in: "region" }),
  ];
  const edges = [
    edge({ id: "e-users-cf", from: "users", to: "cloudfront", label: "HTTPS", step: 1 }),
    edge({ id: "e-cf-s3", from: "cloudfront", to: "s3", label: "Static assets" }),
    edge({ id: "e-cf-api", from: "cloudfront", to: "apigw", label: "/api/*", step: 2 }),
    edge({ id: "e-api-cognito", from: "apigw", to: "cognito", label: "Authorize" }),
    edge({ id: "e-api-lambda", from: "apigw", to: "lambda", label: "Invoke", step: 3 }),
    edge({ id: "e-lambda-ddb", from: "lambda", to: "dynamodb", label: "Read / write", step: 4 }),
  ];
  return document(
    "aws-c-serverless",
    AWS_FIXTURE_TITLES.C,
    "Amazon CloudFront serves the static site from Amazon S3 and forwards API calls to Amazon API Gateway, which authorizes them with Amazon Cognito and invokes AWS Lambda functions backed by Amazon DynamoDB.",
    groups,
    nodes,
    edges,
    [
      { id: "page", label: "Static page load" },
      { id: "api", label: "Authorized API call" },
    ],
    (t) => {
      const p1 = t.packet("page", "c.p.req1", "users", "cloudfront", "request", {
        label: "GET /index.html",
      });
      const p2 = t.packet("page", "c.p.req2", "cloudfront", "s3", "request");
      t.respond("c.p.res2", p2);
      t.respond("c.p.res1", p1, "200 OK");
      t.t += 400;
      const a1 = t.packet("api", "c.a.req1", "users", "cloudfront", "request", {
        label: "GET /api/orders",
      });
      const a2 = t.packet("api", "c.a.req2", "cloudfront", "apigw", "request");
      const a3 = t.packet("api", "c.a.req3", "apigw", "cognito", "request", { label: "Token" });
      t.respond("c.a.res3", a3, "Valid");
      const a4 = t.packet("api", "c.a.req4", "apigw", "lambda", "request");
      const a5 = t.packet("api", "c.a.req5", "lambda", "dynamodb", "request", { label: "Query" });
      t.respond("c.a.res5", a5);
      t.respond("c.a.res4", a4);
      t.respond("c.a.res2", a2);
      t.respond("c.a.res1", a1, "200 OK");
    },
  );
}

// ---- D: event-driven processing ------------------------------------------------------------------

function fixtureD(): CanonicalDocument {
  const groups = cloudAndRegion();
  const r = "region";
  const nodes = [
    node({ id: "client", label: "Client application", service: "aws.general.client" }),
    node({ id: "apigw", label: "Amazon API Gateway", service: "aws.api-gateway", in: r }),
    node({ id: "orders", label: "Order service", service: "aws.lambda", in: r }),
    node({
      id: "bus",
      label: "Amazon EventBridge",
      subtitle: "Event bus",
      service: "aws.eventbridge",
      in: r,
    }),
    node({ id: "q-fulfil", label: "Fulfillment queue", service: "aws.sqs", in: r }),
    node({ id: "topic", label: "Notifications topic", service: "aws.sns", in: r }),
    node({ id: "fulfil", label: "Fulfillment function", service: "aws.lambda", in: r }),
    node({ id: "dlq", label: "Dead-letter queue", service: "aws.sqs", in: r }),
    node({ id: "q-email", label: "Email queue", service: "aws.sqs", in: r }),
    node({ id: "q-analytics", label: "Analytics queue", service: "aws.sqs", in: r }),
    node({ id: "email", label: "Email function", service: "aws.lambda", in: r }),
    node({ id: "analytics", label: "Analytics function", service: "aws.lambda", in: r }),
  ];
  const edges = [
    edge({ id: "e-client-api", from: "client", to: "apigw", label: "POST /orders", step: 1 }),
    edge({ id: "e-api-orders", from: "apigw", to: "orders", step: 2 }),
    edge({
      id: "e-orders-bus",
      from: "orders",
      to: "bus",
      label: "PutEvents",
      step: 3,
      async: true,
    }),
    edge({
      id: "e-bus-fulfil",
      from: "bus",
      to: "q-fulfil",
      label: "Rule: OrderPlaced",
      step: 4,
      async: true,
    }),
    edge({ id: "e-bus-topic", from: "bus", to: "topic", label: "Rule: notify", async: true }),
    edge({
      id: "e-qf-fulfil",
      from: "q-fulfil",
      to: "fulfil",
      label: "Poll",
      step: 5,
      async: true,
    }),
    edge({
      id: "e-qf-dlq",
      from: "q-fulfil",
      to: "dlq",
      label: "After 3 failed receives",
      async: true,
      dashed: true,
    }),
    edge({ id: "e-topic-email", from: "topic", to: "q-email", label: "Fan-out", async: true }),
    edge({ id: "e-topic-analytics", from: "topic", to: "q-analytics", async: true }),
    edge({ id: "e-qe-email", from: "q-email", to: "email", async: true }),
    edge({ id: "e-qa-analytics", from: "q-analytics", to: "analytics", async: true }),
  ];
  return document(
    "aws-d-event-driven",
    AWS_FIXTURE_TITLES.D,
    "An order API publishes events to an Amazon EventBridge bus. Rules route them to an Amazon SQS fulfillment queue and an Amazon SNS topic that fans out to further queues; failed messages go to a dead-letter queue.",
    groups,
    nodes,
    edges,
    [
      { id: "order", label: "Place order" },
      { id: "fulfillment", label: "Fulfillment", parentFlowId: "order" },
      { id: "notify", label: "Notifications fan-out", parentFlowId: "order" },
    ],
    (t) => {
      const q1 = t.packet("order", "d.req1", "client", "apigw", "request", {
        label: "POST /orders",
      });
      const q2 = t.packet("order", "d.req2", "apigw", "orders", "request");
      t.packet("order", "d.evt", "orders", "bus", "event", { label: "OrderPlaced" });
      const start = t.t;
      t.respond("d.res2", q2);
      t.respond("d.res1", q1, "202 Accepted");
      t.at(start, () => {
        t.packet("fulfillment", "d.f1", "bus", "q-fulfil", "event");
        const fail = t.packet("fulfillment", "d.f2", "q-fulfil", "fulfil", "error", {
          label: "Processing failed",
        });
        t.packet("fulfillment", "d.f3", "q-fulfil", "dlq", "event", {
          fallbackOf: fail,
          label: "Moved to DLQ",
        });
      });
      t.at(start, () => {
        t.packet("notify", "d.n1", "bus", "topic", "event");
        const tEmail = t.t;
        t.packet("notify", "d.n2", "topic", "q-email", "event");
        t.packet("notify", "d.n3", "q-email", "email", "event");
        t.at(tEmail, () => {
          t.packet("notify", "d.n4", "topic", "q-analytics", "event");
          t.packet("notify", "d.n5", "q-analytics", "analytics", "event");
        });
      });
    },
  );
}

// ---- E: containers on Amazon ECS with AWS Fargate ------------------------------------------------

function fixtureE(): CanonicalDocument {
  const groups: CanonicalGroup[] = [
    ...cloudAndRegion(),
    group({ id: "vpc", label: "VPC 10.0.0.0/16", kind: "aws.vpc", parent: "region" }),
  ];
  const nodes: CanonicalNode[] = [
    node({ id: "users", label: "Users", service: "aws.general.users" }),
    node({ id: "igw", label: "Internet gateway", service: "aws.vpc.internet-gateway", in: "vpc" }),
    node({ id: "alb", label: "Application Load Balancer", service: "aws.elb.alb", in: "vpc" }),
    node({ id: "ecr", label: "Amazon ECR", service: "aws.ecr", in: "region" }),
  ];
  for (const [z, n] of [
    ["a", 0],
    ["b", 1],
  ] as const) {
    const az = `az-${z}`;
    groups.push(
      group({
        id: az,
        label: `Availability Zone us-east-1${z}`,
        kind: "aws.availability-zone",
        parent: "vpc",
      }),
      group({
        id: `pub-${z}`,
        label: `Public subnet 10.0.${n}.0/24`,
        kind: "aws.subnet.public",
        parent: az,
      }),
      group({
        id: `app-${z}`,
        label: `Private subnet (app) 10.0.${2 + n}.0/24`,
        kind: "aws.subnet.private",
        parent: az,
      }),
      group({
        id: `data-${z}`,
        label: `Private subnet (data) 10.0.${4 + n}.0/24`,
        kind: "aws.subnet.private",
        parent: az,
      }),
    );
    nodes.push(
      node({
        id: `nat-${z}`,
        label: "NAT gateway",
        service: "aws.vpc.nat-gateway",
        in: `pub-${z}`,
      }),
      node({
        id: `task-${z}`,
        label: "Orders service",
        subtitle: "Fargate task",
        service: "aws.fargate",
        in: `app-${z}`,
      }),
    );
  }
  nodes.push(
    node({
      id: "rds-a",
      label: "RDS primary",
      service: "aws.rds",
      in: "data-a",
      config: { engine: "postgres", multiAz: "true", role: "primary" },
    }),
    node({
      id: "cache-a",
      label: "ElastiCache primary",
      service: "aws.elasticache",
      in: "data-a",
      config: { engine: "redis", role: "primary" },
    }),
    node({
      id: "rds-b",
      label: "RDS standby",
      service: "aws.rds",
      in: "data-b",
      config: { engine: "postgres", multiAz: "true", role: "standby" },
    }),
    node({
      id: "cache-b",
      label: "ElastiCache replica",
      service: "aws.elasticache",
      in: "data-b",
      config: { engine: "redis", role: "replica" },
    }),
  );
  const edges = [
    edge({ id: "e-users-igw", from: "users", to: "igw", label: "HTTPS", step: 1 }),
    edge({ id: "e-igw-alb", from: "igw", to: "alb", step: 2 }),
    edge({ id: "e-alb-task-a", from: "alb", to: "task-a", step: 3 }),
    edge({ id: "e-alb-task-b", from: "alb", to: "task-b" }),
    edge({ id: "e-task-a-cache", from: "task-a", to: "cache-a", label: "GET", step: 4 }),
    edge({ id: "e-task-a-rds", from: "task-a", to: "rds-a", label: "SQL", step: 5 }),
    edge({ id: "e-task-b-cache", from: "task-b", to: "cache-a", label: "GET" }),
    edge({ id: "e-task-b-rds", from: "task-b", to: "rds-a", label: "SQL" }),
    edge({
      id: "e-rds-replication",
      from: "rds-a",
      to: "rds-b",
      label: "Replication",
      async: true,
      dashed: true,
    }),
    edge({
      id: "e-cache-replication",
      from: "cache-a",
      to: "cache-b",
      label: "Replication",
      async: true,
      dashed: true,
    }),
    edge({ id: "e-task-a-ecr", from: "task-a", to: "ecr", label: "Pull image", dashed: true }),
    edge({ id: "e-task-b-ecr", from: "task-b", to: "ecr", label: "Pull image", dashed: true }),
  ];
  return document(
    "aws-e-containers",
    AWS_FIXTURE_TITLES.E,
    "An Application Load Balancer in public subnets routes to Amazon ECS services running as AWS Fargate tasks in private subnets, which use Amazon ElastiCache and a Multi-AZ Amazon RDS database in private data subnets. Images come from Amazon ECR.",
    groups,
    nodes,
    edges,
    [
      { id: "cache-miss", label: "Request with cache miss" },
      { id: "cache-hit", label: "Request with cache hit" },
    ],
    (t) => {
      const path = ["users", "igw", "alb", "task-a"];
      const m: string[] = [];
      for (let i = 1; i < path.length; i++)
        m.push(
          t.packet("cache-miss", `e.m.req${i}`, path[i - 1]!, path[i]!, "request", {
            ...(i === 1 ? { label: "GET /orders/42" } : {}),
          }),
        );
      const c = t.packet("cache-miss", "e.m.cache", "task-a", "cache-a", "request", {
        label: "GET order:42",
      });
      t.respond("e.m.cache.res", c, "Miss");
      const d = t.packet("cache-miss", "e.m.db", "task-a", "rds-a", "request", { label: "SELECT" });
      t.respond("e.m.db.res", d);
      for (let i = m.length; i >= 1; i--)
        t.respond(`e.m.res${i}`, m[i - 1]!, i === 1 ? "200 OK" : undefined);
      t.t += 400;
      const h1 = t.packet("cache-hit", "e.h.req1", "users", "igw", "request", {
        label: "GET /orders/42",
      });
      const h2 = t.packet("cache-hit", "e.h.req2", "igw", "alb", "request");
      const h3 = t.packet("cache-hit", "e.h.req3", "alb", "task-b", "request");
      const hc = t.packet("cache-hit", "e.h.cache", "task-b", "cache-a", "request", {
        label: "GET order:42",
      });
      t.respond("e.h.cache.res", hc, "Hit");
      t.respond("e.h.res3", h3);
      t.respond("e.h.res2", h2);
      t.respond("e.h.res1", h1, "200 OK");
    },
  );
}

const BUILDERS: Readonly<Record<AwsFixtureId, () => CanonicalDocument>> = {
  A: fixtureA,
  B: fixtureB,
  C: fixtureC,
  D: fixtureD,
  E: fixtureE,
};
