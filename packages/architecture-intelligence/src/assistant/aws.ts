import {
  AWS_ERROR_CODES,
  AWS_SERVICES,
  REQUIRED_SERVICE_IDS,
  getService,
  validateAwsHierarchy,
  type AwsIssue,
} from "@archflow/aws-architecture";
import {
  GROUP_KINDS,
  type CanonicalDocument,
  type CanonicalGroup,
  type GroupKind,
} from "@archflow/canonical-model";

/**
 * AWS checks of AI output (architecture proposals and change proposals). Everything the model
 * writes is untrusted, so an AWS proposal is held to the rules the AWS prompt states, not only to
 * the structural errors of `validateAwsHierarchy`:
 *
 * - every `service` must be a catalogue id;
 * - errors of `validateAwsHierarchy` reject the proposal;
 * - three placement warnings of `validateAwsHierarchy` are promoted to errors for AI output
 *   (`AI_STRICT_CODES`), because the prompt forbids them outright;
 * - a few prompt rules are checked here as well, so they hold even where the hierarchy validator
 *   does not report them: subnet outside a VPC, AZ or VPC outside a region, a data store in a
 *   public subnet, a global service inside a region, and a component inside an AWS container
 *   without a service id (a generic box standing in for an AWS service). When the hierarchy
 *   validator reports issues with the same code, its issues are used instead of these.
 *
 * Pure and deterministic.
 */

/** Warnings of `validateAwsHierarchy` that are errors for AI-generated architecture. */
export const AI_STRICT_CODES: readonly string[] = [
  "aws.service_bad_parent",
  "aws.global_service_in_region",
  "aws.vpc_service_outside_vpc",
];

/** Data stores that never belong in a public subnet (used when the catalogue has no entry). */
const DATA_STORES = new Set([
  "aws.rds",
  "aws.aurora",
  "aws.elasticache",
  "aws.redshift",
  "aws.dynamodb",
  "aws.efs",
]);
/** Services that live outside every region (used when the catalogue has no entry). */
const GLOBAL_SERVICES = new Set(["aws.cloudfront", "aws.route53", "aws.iam"]);
const REQUIRED = new Set<string>(REQUIRED_SERVICE_IDS);

/** True when `id` names a service of the AWS catalogue. */
export function isKnownAwsService(id: string): boolean {
  return getService(id) !== undefined || REQUIRED.has(id);
}

/**
 * The service ids the AI may use: the catalogue, or the ids every module may rely on while the
 * catalogue is not populated. Bounded (`max`) so a prompt that embeds the list stays small.
 */
export function awsServiceIdsForPrompt(max = 220): string[] {
  const ids = AWS_SERVICES.length ? AWS_SERVICES.map((s) => s.id) : [...REQUIRED_SERVICE_IDS];
  return [...new Set(ids)].slice(0, max);
}

/** The container kinds the AI may use for boundaries. */
export function awsGroupKindsForPrompt(): string[] {
  return [...GROUP_KINDS];
}

const isDataStore = (id: string): boolean => {
  const e = getService(id);
  return e ? e.category === "database" || DATA_STORES.has(id) : DATA_STORES.has(id);
};
const isGlobal = (id: string): boolean => {
  const e = getService(id);
  return e ? e.placement === "global" : GLOBAL_SERVICES.has(id);
};

/** True when a document uses any AWS typing (typed containers or service ids). */
export function isAwsDocument(doc: CanonicalDocument): boolean {
  return (
    doc.diagram.groups.some((g) => g.kind !== undefined) ||
    doc.diagram.nodes.some((n) => n.service !== undefined)
  );
}

/** Kinds of a group and its ancestors, nearest first (cycles cut). */
function chain(groupId: string | undefined, byId: Map<string, CanonicalGroup>): GroupKind[] {
  const out: GroupKind[] = [];
  const seen = new Set<string>();
  for (let g = groupId ? byId.get(groupId) : undefined; g && !seen.has(g.id);) {
    seen.add(g.id);
    if (g.kind) out.push(g.kind);
    g = g.parentId ? byId.get(g.parentId) : undefined;
  }
  return out;
}

const SUBNETS = new Set<GroupKind>([
  "aws.subnet.public",
  "aws.subnet.private",
  "aws.subnet.isolated",
]);
const REGIONAL = new Set<GroupKind>([
  "aws.region",
  "aws.vpc",
  "aws.availability-zone",
  ...SUBNETS,
  "aws.auto-scaling-group",
  "aws.security-group",
  "aws.network-acl",
]);

/** The prompt's placement rules over a canonical document (see the module comment). */
export function awsPromptRuleIssues(doc: CanonicalDocument): AwsIssue[] {
  const d = doc.diagram;
  const byId = new Map(d.groups.map((g) => [g.id, g]));
  const out: AwsIssue[] = [];
  d.groups.forEach((g, i) => {
    if (!g.kind) return;
    const up = chain(g.parentId, byId);
    const path = `/diagram/groups/${i}`;
    if (SUBNETS.has(g.kind) && !up.includes("aws.vpc"))
      out.push({
        code: "aws.subnet_outside_vpc",
        path,
        message: `subnet "${g.id}" must sit inside a VPC`,
      });
    if (g.kind === "aws.availability-zone" && !up.includes("aws.region"))
      out.push({
        code: "aws.az_outside_region",
        path,
        message: `Availability Zone "${g.id}" must sit inside a Region`,
      });
    if (g.kind === "aws.vpc" && !up.includes("aws.region"))
      out.push({
        code: "aws.vpc_outside_region",
        path,
        message: `VPC "${g.id}" must sit inside a Region`,
      });
  });
  d.nodes.forEach((n, i) => {
    const path = `/diagram/nodes/${i}`;
    const up = chain(n.groupId, byId);
    if (n.service === undefined) {
      if (up.some((k) => k !== "aws.cloud" && k !== "aws.account" && k !== "aws.generic"))
        out.push({
          code: "assistant.aws_component_without_service",
          path,
          message: `component "${n.id}" sits inside an AWS container but has no AWS service id`,
        });
      return;
    }
    if (!isKnownAwsService(n.service)) {
      out.push({
        code: "aws.unknown_service",
        path,
        message: `component "${n.id}" uses unknown AWS service "${n.service}"`,
      });
      return;
    }
    if (isDataStore(n.service) && up[0] === "aws.subnet.public")
      out.push({
        code: "aws.service_bad_parent",
        path,
        message: `data store "${n.id}" (${n.service}) must not sit in a public subnet; use a private or isolated subnet`,
      });
    if (isGlobal(n.service) && up.some((k) => REGIONAL.has(k)))
      out.push({
        code: "aws.global_service_in_region",
        path,
        message: `global service "${n.id}" (${n.service}) must sit outside every Region`,
      });
  });
  return out;
}

export interface AwsCheck {
  errors: AwsIssue[];
  warnings: AwsIssue[];
}

/**
 * `validateAwsHierarchy` plus the prompt rules. With `strict` (AI output) the codes in
 * `AI_STRICT_CODES` are errors. Never throws.
 */
export function checkAwsDocument(doc: CanonicalDocument, strict: boolean): AwsCheck {
  let base: AwsCheck;
  try {
    const r = validateAwsHierarchy(doc);
    base = { errors: [...r.errors], warnings: [...r.warnings] };
  } catch (e) {
    base = {
      errors: [
        {
          code: "aws.check_failed",
          path: "/diagram",
          message:
            `the AWS hierarchy check failed: ${e instanceof Error ? e.message : String(e)}`.slice(
              0,
              200,
            ),
        },
      ],
      warnings: [],
    };
  }
  const reported = new Set([...base.errors, ...base.warnings].map((i) => i.code));
  const errors = [...base.errors];
  const warnings: AwsIssue[] = [];
  for (const w of base.warnings)
    (strict && AI_STRICT_CODES.includes(w.code) ? errors : warnings).push(w);
  for (const i of awsPromptRuleIssues(doc)) {
    if (reported.has(i.code)) continue;
    const isError = strict || (AWS_ERROR_CODES as readonly string[]).includes(i.code);
    (isError ? errors : warnings).push(i);
  }
  return { errors, warnings };
}

export const formatAwsIssue = (i: AwsIssue): string => `${i.code} ${i.path}: ${i.message}`;
