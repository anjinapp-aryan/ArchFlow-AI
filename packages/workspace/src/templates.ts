import { AWS_FIXTURE_TITLES, buildAwsFixture, type AwsFixtureId } from "@archflow/aws-architecture";
import type { CanonicalDocument } from "@archflow/canonical-model";
import orderFlow from "../../../fixtures/scenarios/order-flow.canonical.json" with { type: "json" };
import linear3 from "../../../fixtures/scenarios/linear-3.canonical.json" with { type: "json" };
import awsAlb from "../../../fixtures/scenarios/aws-alb.canonical.json" with { type: "json" };
// Generated once from fixtures/infra/kubernetes/medium.yaml by the existing Kubernetes importer
// (secrets redacted by it); templates.test.ts regenerates it and checks it is unchanged. The
// importer itself is not part of the workspace runtime.
import kubernetesShop from "../templates/kubernetes-shop.canonical.json" with { type: "json" };
import type { ArchitectureType, DocumentRecord } from "./db-schema.ts";
import { prepareCanonical } from "./documents.ts";
import { WorkspaceError } from "./provider.ts";
import type { Workspace } from "./workspace.ts";

/**
 * Starter templates, built only from fixtures that already exist in the repository (no new
 * content): the AWS reference architectures A-E (`buildAwsFixture`) and the canonical scenario
 * fixtures. Every template passes the same migrate + validate gate as any stored document.
 */
export type TemplateCategory =
  | "starter"
  | "microservices"
  | "event-driven"
  | "serverless"
  | "containers"
  | "high-availability"
  | "web-tier";

export interface TemplateInfo {
  id: string;
  title: string;
  description: string;
  category: TemplateCategory;
  architectureType: ArchitectureType;
}

interface TemplateDef extends TemplateInfo {
  build: () => unknown;
}

const aws = (
  id: AwsFixtureId,
  templateId: string,
  category: TemplateCategory,
  description: string,
): TemplateDef => ({
  id: templateId,
  title: AWS_FIXTURE_TITLES[id],
  description,
  category,
  architectureType: "aws",
  build: () => buildAwsFixture(id),
});

const DEFS: readonly TemplateDef[] = [
  {
    id: "starter-linear",
    title: "Starter: client, API, database",
    description: "Three components in a line; a small starting point to edit.",
    category: "starter",
    architectureType: "canonical",
    build: () => linear3,
  },
  {
    id: "microservices-order-flow",
    title: "Microservices order flow",
    description:
      "API gateway, authentication and order services, Kafka with two consumers, PostgreSQL.",
    category: "microservices",
    architectureType: "canonical",
    build: () => orderFlow,
  },
  {
    id: "aws-alb-routing",
    title: "AWS Application Load Balancer routing",
    description: "Listener rules route requests to auth, API and web target groups.",
    category: "web-tier",
    // described with plain components (no AWS service ids or AWS containers)
    architectureType: "canonical",
    build: () => awsAlb,
  },
  {
    id: "kubernetes-shop",
    title: "Kubernetes shop services",
    description:
      "Two namespaces: Services, Deployments, a CronJob, a PostgreSQL StatefulSet, config and volumes.",
    category: "containers",
    architectureType: "canonical",
    build: () => kubernetesShop,
  },
  aws(
    "A",
    "aws-multi-az-ha",
    "high-availability",
    "Load balancer and Auto Scaling groups across two Availability Zones with failover.",
  ),
  aws("B", "aws-three-tier", "web-tier", "Web, application and database tiers on EC2 and RDS."),
  aws(
    "C",
    "aws-serverless",
    "serverless",
    "CloudFront, API Gateway, Lambda, DynamoDB, S3 and Cognito.",
  ),
  aws(
    "D",
    "aws-event-driven",
    "event-driven",
    "Order events through EventBridge to queues, a topic and functions, with a dead-letter queue.",
  ),
  aws(
    "E",
    "aws-containers",
    "containers",
    "Containerised services on Amazon ECS with AWS Fargate.",
  ),
];

export const TEMPLATES: readonly TemplateInfo[] = DEFS.map(({ build: _b, ...info }) => info);

/** A fresh, validated copy of a template's canonical document. */
export function buildTemplate(templateId: string): CanonicalDocument {
  const def = DEFS.find((d) => d.id === templateId);
  if (!def) throw new WorkspaceError("not-found", `unknown template ${templateId}`);
  return prepareCanonical(structuredClone(def.build()));
}

/**
 * Create a document from a template in a project, with an initial version (`source:
 * "template"`). Returns the document as stored after the snapshot.
 */
export async function createFromTemplate(
  ws: Workspace,
  projectId: string,
  templateId: string,
  options: { name?: string } = {},
): Promise<DocumentRecord> {
  const def = DEFS.find((d) => d.id === templateId);
  if (!def) throw new WorkspaceError("not-found", `unknown template ${templateId}`);
  const canonical = buildTemplate(templateId);
  const doc = await ws.documents.create(projectId, {
    name: options.name ?? def.title,
    canonical,
    architectureType: def.architectureType,
  });
  await ws.versions.snapshot({
    projectId,
    documentId: doc.id,
    canonical,
    summary: `Created from template "${def.title}"`.slice(0, 200),
    source: "template",
  });
  return (await ws.documents.get(doc.id)) ?? doc;
}
