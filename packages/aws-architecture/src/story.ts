import type { CanonicalDocument, Chapter, Story } from "@archflow/canonical-model";
import { createAwsHierarchy } from "./hierarchy.ts";
import { AWS_FIXTURE_IDS, type AwsFixtureId } from "./fixtures.ts";

/**
 * Story Mode chapters for the AWS golden fixtures A-E. A story walks through the fixture's
 * existing scripted scenario (request path, failover, replication, dead-letter fallback, cache
 * hit and miss) with captions, and the chapters that need it end on a held frame.
 *
 * The animation behind these chapters is a scripted example, not a recording of real AWS
 * behaviour: the story title, description, the first caption of every chapter and every chapter
 * description say "Simulated". Chapter times come from the scenario's events, so the story
 * follows the fixture if its timing changes. Pure and deterministic.
 */

export const AWS_STORY_NOTICE =
  "Simulated example, not a measurement of real AWS services: the animation is a scripted illustration of the architecture.";

const PREFIX = "Simulated example: ";

/** Diagram id of each fixture (see `fixtures.ts`). */
export const AWS_FIXTURE_DIAGRAM_IDS: Readonly<Record<AwsFixtureId, string>> = {
  A: "aws-a-multi-az-ha",
  B: "aws-b-three-tier",
  C: "aws-c-serverless",
  D: "aws-d-event-driven",
  E: "aws-e-containers",
};

/** The fixture a document is, judged by its diagram id; undefined for any other document. */
export function awsFixtureIdOf(doc: CanonicalDocument): AwsFixtureId | undefined {
  return AWS_FIXTURE_IDS.find((id) => AWS_FIXTURE_DIAGRAM_IDS[id] === doc.diagram.id);
}

interface CaptionSpec {
  text: string;
  /** Component the caption is a callout for. */
  node?: string;
}

interface ChapterSpec {
  id: string;
  title: string;
  description: string;
  /** Scenario flows the chapter plays. Without flows the chapter holds the first instant. */
  flows?: string[];
  /** Hold the frame at this event id (an event's start) instead of playing flows. */
  holdAtEvent?: string;
  /** Nodes to frame when there are no flows. */
  nodes?: string[];
  /** Frame the nodes of the first Availability Zone. */
  firstZone?: true;
  captions: CaptionSpec[];
}

const SPECS: Readonly<Record<AwsFixtureId, ChapterSpec[]>> = {
  A: [
    {
      id: "overview",
      title: "Two zones behind one load balancer",
      description:
        "Elastic Load Balancing spreads requests over EC2 instances in Auto Scaling groups in two Availability Zones.",
      nodes: ["elb", "ec2-a1", "ec2-a2", "ec2-b1", "ec2-b2"],
      captions: [
        { text: "Users reach one entry point: Elastic Load Balancing.", node: "elb" },
        { text: "Instances run in Auto Scaling groups in us-east-1a and us-east-1b." },
      ],
    },
    {
      id: "request",
      title: "A request served in us-east-1a",
      description: "The request path from the users through the load balancer to an instance.",
      flows: ["request"],
      captions: [
        { text: "The HTTPS request arrives at the load balancer.", node: "elb" },
        { text: "It forwards the request to a healthy instance in zone a.", node: "ec2-a1" },
        { text: "The response travels back along the same path." },
      ],
    },
    {
      id: "failover",
      title: "Instance failure and failover",
      description:
        "The load balancer sees a failed health check and sends the retry to the other zone; Auto Scaling replaces the instance.",
      flows: ["failover"],
      captions: [
        { text: "The instance in zone a fails its health check.", node: "ec2-a1" },
        { text: "The load balancer fails over to the instance in us-east-1b.", node: "ec2-b1" },
        { text: "Auto Scaling replaces the failed instance.", node: "ec2-a1" },
      ],
    },
    {
      id: "az-loss",
      title: "What losing a whole zone means",
      description:
        "Every component of one zone is outlined to show what a zone loss would take away. The animation itself only shows one instance failing, not a whole zone. With instances in a second zone the application would keep serving, with about half the capacity until the zone returns.",
      holdAtEvent: "a.f.down",
      firstZone: true,
      captions: [
        { text: "If all of us-east-1a were lost, the outlined components would be gone." },
        {
          text: "With a whole zone lost, the instances in us-east-1b would keep serving. The Availability Zone failure preset in the AWS presets of the Simulate tab simulates it.",
        },
      ],
    },
  ],
  B: [
    {
      id: "overview",
      title: "Three tiers over two zones",
      description:
        "An internet-facing load balancer, a web tier, an internal load balancer, an application tier and a Multi-AZ database.",
      nodes: ["alb", "web-a", "web-b", "ialb", "app-a", "app-b", "rds-a", "rds-b"],
      captions: [
        { text: "Each tier has an instance group per Availability Zone." },
        { text: "The database has a primary and a standby in another zone.", node: "rds-a" },
      ],
    },
    {
      id: "request",
      title: "A request through all three tiers",
      description:
        "The request passes the internet gateway, the web tier, the internal load balancer and the application tier to the database.",
      flows: ["request"],
      captions: [
        {
          text: "The internet gateway hands the request to the public load balancer.",
          node: "alb",
        },
        {
          text: "The web tier calls the application tier through the internal load balancer.",
          node: "ialb",
        },
        { text: "The application tier queries the database.", node: "rds-a" },
      ],
    },
    {
      id: "replication",
      title: "Multi-AZ replication",
      description:
        "The primary database replicates synchronously to the standby in the other zone.",
      flows: ["replication"],
      captions: [
        { text: "Each write is copied to the standby before it is acknowledged.", node: "rds-b" },
      ],
    },
    {
      id: "failover",
      title: "Web instance failure and failover",
      description:
        "A web instance fails; the load balancer routes to the web tier in the other zone.",
      flows: ["failover"],
      captions: [
        { text: "The health check of the web instance in zone a fails.", node: "web-a" },
        { text: "The public load balancer sends the request to zone b.", node: "web-b" },
        { text: "The request completes through the other zone's tiers.", node: "app-b" },
      ],
    },
    {
      id: "az-loss",
      title: "What losing a whole zone means",
      description:
        "Every component of one zone is outlined to show what a zone loss would take away. The animation itself only shows one web instance failing, not a whole zone. With a zone lost, the tiers in the other zone would keep serving and the database standby would take over as primary after a failover.",
      holdAtEvent: "b.f.down",
      firstZone: true,
      captions: [
        { text: "If all of zone a were lost, the outlined components would be gone." },
        {
          text: "The database standby would take over after a failover. The Availability Zone failure and Multi-AZ database failover presets in the AWS presets of the Simulate tab simulate this.",
          node: "rds-b",
        },
      ],
    },
  ],
  C: [
    {
      id: "overview",
      title: "A serverless web application",
      description:
        "CloudFront in front of Amazon S3 and Amazon API Gateway, with AWS Lambda and Amazon DynamoDB behind.",
      nodes: ["cloudfront", "s3", "apigw", "cognito", "lambda", "dynamodb"],
      captions: [{ text: "No servers to manage: every component is a managed service." }],
    },
    {
      id: "page",
      title: "Static page load",
      description: "CloudFront fetches the page from Amazon S3.",
      flows: ["page"],
      captions: [
        { text: "CloudFront receives the request for the page.", node: "cloudfront" },
        { text: "It fetches the static file from the bucket.", node: "s3" },
      ],
    },
    {
      id: "api",
      title: "Authorized API call",
      description:
        "API Gateway checks the token with Amazon Cognito, then invokes AWS Lambda, which queries DynamoDB.",
      flows: ["api"],
      captions: [
        { text: "API calls go to Amazon API Gateway.", node: "apigw" },
        { text: "Amazon Cognito validates the token.", node: "cognito" },
        { text: "AWS Lambda runs the function and queries DynamoDB.", node: "dynamodb" },
      ],
    },
  ],
  D: [
    {
      id: "overview",
      title: "Event-driven order processing",
      description:
        "An order API publishes events to an Amazon EventBridge bus; rules feed queues and a topic.",
      nodes: ["apigw", "orders", "bus", "q-fulfil", "fulfil", "dlq", "topic"],
      captions: [
        { text: "Producers and consumers never call each other directly." },
        { text: "Failed messages end up in a dead-letter queue.", node: "dlq" },
      ],
    },
    {
      id: "order",
      title: "Place an order",
      description:
        "The client posts an order; the order service publishes an OrderPlaced event and answers 202.",
      flows: ["order"],
      captions: [
        { text: "The order service accepts the request.", node: "orders" },
        { text: "It publishes OrderPlaced on the event bus and responds at once.", node: "bus" },
      ],
    },
    {
      id: "fulfillment",
      title: "Fulfillment fails, dead-letter queue catches it",
      description:
        "A rule delivers the event to the fulfillment queue. Processing fails, and after repeated failed receives the message moves to the dead-letter queue.",
      flows: ["fulfillment"],
      captions: [
        { text: "The event waits in the fulfillment queue.", node: "q-fulfil" },
        { text: "The fulfillment function fails to process it.", node: "fulfil" },
        {
          text: "After three failed receives the message is moved to the dead-letter queue.",
          node: "dlq",
        },
      ],
    },
    {
      id: "notify",
      title: "Notifications fan-out",
      description:
        "A rule publishes to a topic that fans out to an email queue and an analytics queue.",
      flows: ["notify"],
      captions: [
        { text: "The topic copies the event to two queues.", node: "topic" },
        { text: "Each queue has its own consumer.", node: "email" },
      ],
    },
  ],
  E: [
    {
      id: "overview",
      title: "Containers on Fargate with a cache",
      description:
        "An Application Load Balancer routes to Fargate tasks in private subnets, which use ElastiCache and a Multi-AZ database.",
      nodes: ["alb", "task-a", "task-b", "cache-a", "rds-a", "ecr"],
      captions: [
        { text: "Tasks run in private subnets; images come from Amazon ECR.", node: "ecr" },
        { text: "A cache sits in front of the database.", node: "cache-a" },
      ],
    },
    {
      id: "cache-miss",
      title: "Request with a cache miss",
      description: "The task asks the cache first; on a miss it reads from the database.",
      flows: ["cache-miss"],
      captions: [
        { text: "The task looks up the order in the cache.", node: "cache-a" },
        { text: "Miss: the task reads from the database.", node: "rds-a" },
      ],
    },
    {
      id: "cache-hit",
      title: "Request with a cache hit",
      description: "The same lookup now succeeds in the cache; the database is not called.",
      flows: ["cache-hit"],
      captions: [
        { text: "Hit: the cache answers directly.", node: "cache-a" },
        { text: "The database is not involved, so the response is faster." },
      ],
    },
  ],
};

interface Window {
  from: number;
  to: number;
  nodes: Set<string>;
  edges: Set<string>;
}

function flowWindow(doc: CanonicalDocument, flows: readonly string[]): Window | undefined {
  const w: Window = { from: Infinity, to: 0, nodes: new Set(), edges: new Set() };
  for (const e of doc.scenario?.events ?? []) {
    if (e.flowId === undefined || !flows.includes(e.flowId)) continue;
    w.from = Math.min(w.from, e.t);
    w.to = Math.max(w.to, e.t + e.durationMs);
    if (e.type === "packet") {
      w.nodes.add(e.from).add(e.to);
      if (e.edgeId !== undefined) w.edges.add(e.edgeId);
    } else if (e.type === "node_state") w.nodes.add(e.nodeId);
  }
  return Number.isFinite(w.from) ? w : undefined;
}

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

function chapter(doc: CanonicalDocument, spec: ChapterSpec): Chapter | undefined {
  const known = new Set(doc.diagram.nodes.map((n) => n.id));
  const knownEdges = new Set(doc.diagram.edges.map((e) => e.id));
  let from = 0;
  let to = 0;
  let nodes: string[] = (spec.nodes ?? []).filter((n) => known.has(n));
  let edges: string[] = [];
  let durationMs = 5000;
  if (spec.flows) {
    const w = flowWindow(doc, spec.flows);
    if (!w) return undefined;
    from = w.from;
    to = w.to;
    nodes = [...w.nodes].filter((n) => known.has(n));
    edges = [...w.edges].filter((e) => knownEdges.has(e));
    durationMs = clamp(to - from, 3000, 20_000);
  } else if (spec.holdAtEvent !== undefined) {
    const ev = doc.scenario?.events.find((e) => e.id === spec.holdAtEvent);
    if (!ev) return undefined;
    from = to = ev.t;
  }
  if (spec.firstZone) {
    const h = createAwsHierarchy(doc);
    const zone = doc.diagram.groups?.find((g) => g.kind === "aws.availability-zone");
    if (!zone) return undefined;
    nodes = doc.diagram.nodes
      .filter((n) => h.availabilityZoneOf(n.groupId)?.id === zone.id)
      .map((n) => n.id);
  }
  const caps = spec.captions;
  const step = Math.max(100, Math.floor(durationMs / Math.max(1, caps.length)));
  return {
    id: spec.id,
    title: spec.title.slice(0, 80),
    description: `${spec.description} ${AWS_STORY_NOTICE}`,
    fromMs: Math.round(from),
    toMs: Math.round(to),
    durationMs,
    ...(nodes.length > 0 ? { nodes } : {}),
    ...(edges.length > 0 ? { edges } : {}),
    captions: caps.map((c, i) => ({
      id: `${spec.id}-cap${i + 1}`,
      atMs: Math.min(i * step, Math.max(0, durationMs - 100)),
      durationMs: step,
      text: (i === 0 ? PREFIX : "") + c.text,
      position: "bottom" as const,
      ...(c.node !== undefined && known.has(c.node) ? { nodeId: c.node } : {}),
    })),
  };
}

/** The story of fixture `id` told over `doc` (which must be that fixture). */
export function buildAwsStory(id: AwsFixtureId, doc: CanonicalDocument): Story {
  const chapters = SPECS[id]
    .map((s) => chapter(doc, s))
    .filter((c): c is Chapter => c !== undefined);
  return {
    title: `Simulated walkthrough: ${doc.diagram.name}`.slice(0, 120),
    description: AWS_STORY_NOTICE,
    showCaptions: true,
    chapters,
  };
}

/** The story for a fixture document; undefined for any other document. */
export function awsStoryFor(doc: CanonicalDocument): Story | undefined {
  const id = awsFixtureIdOf(doc);
  return id === undefined ? undefined : buildAwsStory(id, doc);
}

/** `doc` with its fixture story attached (unchanged when it is not a fixture). */
export function withAwsStory(doc: CanonicalDocument): CanonicalDocument {
  const story = awsStoryFor(doc);
  return story === undefined ? doc : { ...doc, story };
}
