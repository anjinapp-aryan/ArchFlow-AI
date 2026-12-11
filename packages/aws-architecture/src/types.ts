import type { GroupKind, NODE_KINDS } from "@archflow/canonical-model";

/**
 * Shared contracts of the AWS architecture domain. Owned by the lead: other modules implement
 * these types, they do not change them.
 */

export type NodeKind = (typeof NODE_KINDS)[number];

/** AWS service category, aligned with the official icon package's `Arch_<Category>` folders. */
export type AwsCategory =
  | "analytics"
  | "application-integration"
  | "compute"
  | "containers"
  | "database"
  | "developer-tools"
  | "general"
  | "management"
  | "ml"
  | "networking"
  | "security"
  | "storage";

/**
 * Where a resource lives:
 * - `global`: outside any region (CloudFront, Route 53, IAM).
 * - `regional`: inside a region, outside any VPC (S3, DynamoDB, SQS, SNS, API Gateway).
 * - `vpc`: inside a VPC (EC2, RDS, ElastiCache, NAT gateway, load balancers).
 * - `regional-or-vpc`: either (Lambda, ECS/Fargate tasks with awsvpc networking).
 * - `any`: no placement rule (users, clients, internet, on-premises).
 */
export type AwsPlacement = "global" | "regional" | "vpc" | "regional-or-vpc" | "any";

/** One supported AWS service or resource. Canonical id is the `node.service` value. */
export interface AwsServiceEntry {
  /** Canonical id, e.g. `aws.ec2`; matches `ServiceIdSchema`. */
  readonly id: string;
  /** Official full name, e.g. "Amazon Elastic Compute Cloud (Amazon EC2)" shortened to "Amazon EC2". */
  readonly name: string;
  /** Short display label, e.g. "EC2". */
  readonly shortName: string;
  readonly category: AwsCategory;
  /** Generic canonical kind used by simulation, synthesis and non-AWS-aware tools. */
  readonly kind: NodeKind;
  /** Key into the icon manifest (`iconAsset`). Every entry must resolve. */
  readonly icon: string;
  /** Lower-case search aliases (e.g. "alb", "application load balancer"). */
  readonly aliases: readonly string[];
  /** Terraform resource types that map to this service, e.g. `aws_instance`. */
  readonly terraform: readonly string[];
  /** CloudFormation resource types, e.g. `AWS::EC2::Instance`. */
  readonly cloudformation: readonly string[];
  readonly placement: AwsPlacement;
  /**
   * Group kinds this service may sit in directly. Empty = no restriction beyond `placement`.
   * Example: RDS -> private/isolated subnet; ALB -> public or private subnet, or VPC (spanning AZs).
   */
  readonly parents: readonly GroupKind[];
  /** Default interaction of a connector that ends at this service. */
  readonly inbound: "sync_request" | "async_message";
  /** Known `node.config` keys with a short description (shown in the inspector). */
  readonly configKeys: Readonly<Record<string, string>>;
}

/** Visual style of a typed container, from the AWS Architecture Icons toolkit (Release 24). */
export interface AwsGroupStyle {
  readonly kind: GroupKind;
  /** Display name, e.g. "Availability Zone". */
  readonly name: string;
  readonly stroke: string;
  readonly strokeDark: string;
  /** Background fill or null for none. */
  readonly fill: string | null;
  readonly fillDark: string | null;
  readonly line: "solid" | "dashed" | "dotted";
  /** Group icon key drawn in the top-left corner, or null (AZ and security group have none). */
  readonly icon: string | null;
  readonly labelAlign: "left" | "center";
  /** Label colour (light / dark theme). */
  readonly text: string;
  readonly textDark: string;
}

/** One vendored official icon. `svg` is the unmodified file text. */
export interface AwsIconAsset {
  readonly key: string;
  /** Repository-relative path of the vendored file. */
  readonly file: string;
  /** Path inside the official package, for provenance. */
  readonly source: string;
  readonly sha256: string;
  readonly kind: "service" | "resource" | "group" | "category";
  readonly svg: string;
}

/** Issue emitted by AWS checks; same shape as canonical `Issue`. */
export interface AwsIssue {
  code: string;
  path: string;
  message: string;
}

export interface AwsValidationResult {
  errors: AwsIssue[];
  warnings: AwsIssue[];
}
