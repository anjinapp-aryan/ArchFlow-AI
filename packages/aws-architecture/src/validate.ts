import type { CanonicalDocument, CanonicalGroup, GroupKind } from "@archflow/canonical-model";
import { getService } from "./catalog.ts";
import { AWS_GROUP_PARENTS } from "./groups.ts";
import { iconAsset } from "./icons.ts";
import { createAwsHierarchy, isSubnetKind, isTypedKind, SUBNET_KINDS } from "./hierarchy.ts";
import type { AwsServiceEntry, AwsValidationResult } from "./types.ts";
import type { AWS_ERROR_CODES, AWS_WARNING_CODES } from "./contract.ts";

type ErrorCode = (typeof AWS_ERROR_CODES)[number];
type WarningCode = (typeof AWS_WARNING_CODES)[number];

/** Lookups used by the checks; tests may substitute them. Defaults: the bundled catalogue. */
export interface AwsValidationOptions {
  lookupService?: (id: string) => AwsServiceEntry | undefined;
  /** Whether an icon key resolves to a vendored icon. */
  hasIcon?: (key: string) => boolean;
}

/**
 * Containers that describe membership (who may talk to whom), not placement. A service inside a
 * security group or network ACL is placed by the nearest container above them, unless its
 * catalogue entry lists the security group / ACL kind explicitly.
 */
const MEMBERSHIP_KINDS: readonly GroupKind[] = ["aws.security-group", "aws.network-acl"];

/**
 * Deterministic AWS structural checks over a canonical document. Never throws; issue order
 * follows document order (groups, then nodes, then VPC-level checks). Codes come only from
 * `AWS_ERROR_CODES` / `AWS_WARNING_CODES`; paths are JSON pointers into the document.
 *
 * Untyped and `aws.generic` groups are transparent (checks look through them). A document with
 * no typed group and no `node.service` produces no issue.
 *
 * Errors:
 * - `aws.unknown_service` — `node.service` is not in the catalogue.
 * - `aws.unknown_icon` — a catalogue service whose icon key does not resolve.
 * - `aws.subnet_outside_vpc`, `aws.az_outside_region`, `aws.vpc_outside_region` — the
 *   specialised forms of a bad parent (used instead of the generic code where they apply).
 * - `aws.group_bad_parent` — a typed group whose nearest typed ancestor is not allowed by
 *   `AWS_GROUP_PARENTS`.
 *
 * Warnings (never block rendering):
 * - `aws.vpc_service_outside_vpc`, `aws.global_service_in_region`,
 *   `aws.regional_service_in_subnet` — placement contradicts the catalogue `placement`.
 * - `aws.service_bad_parent` — the nearest placement container is not in the service's
 *   `parents` (reported only when no placement warning was reported for the node).
 * - `aws.single_az` — a VPC with Availability Zone groups whose subnets all sit in one AZ.
 * - `aws.typed_group_without_frame` — a typed group without a frame (the AWS renderer needs it).
 */
export function validateAwsHierarchy(
  doc: CanonicalDocument,
  options: AwsValidationOptions = {},
): AwsValidationResult {
  const result: AwsValidationResult = { errors: [], warnings: [] };
  try {
    check(doc, options, result);
  } catch {
    // unvalidated input of an unexpected shape: report what was found so far
  }
  return result;
}

function check(
  doc: CanonicalDocument,
  options: AwsValidationOptions,
  out: AwsValidationResult,
): void {
  const lookup = options.lookupService ?? getService;
  const hasIcon = options.hasIcon ?? ((key: string) => iconAsset(key) !== undefined);
  const error = (code: ErrorCode, path: string, message: string): void =>
    void out.errors.push({ code, path, message });
  const warn = (code: WarningCode, path: string, message: string): void =>
    void out.warnings.push({ code, path, message });

  const h = createAwsHierarchy(doc);
  const groups = doc.diagram.groups ?? [];
  const nodes = doc.diagram.nodes ?? [];
  const kindsOf = (chain: readonly CanonicalGroup[]): Set<GroupKind> =>
    new Set(chain.map((g) => g.kind!));

  // ---- typed groups ----
  groups.forEach((g, i) => {
    if (g.kind === undefined) return;
    if (!g.frame)
      warn(
        "aws.typed_group_without_frame",
        `/diagram/groups/${i}/frame`,
        `typed group "${g.id}" (${g.kind}) has no frame`,
      );
    if (!isTypedKind(g.kind) || h.group(g.id) !== g) return;
    const parent = h.typedParent(g.id);
    const parentKind = parent?.kind ?? null;
    const allowed = AWS_GROUP_PARENTS[g.kind];
    if (allowed.includes(parentKind)) return;
    const above = h.parentOf(g.id) !== undefined ? kindsOf(h.typedChain(h.parentOf(g.id))) : new Set<GroupKind>();
    const path = `/diagram/groups/${i}/parentId`;
    const where = parent ? `inside ${parent.kind} "${parent.id}"` : "at the top level";
    if (isSubnetKind(g.kind) && !above.has("aws.vpc"))
      error("aws.subnet_outside_vpc", path, `subnet "${g.id}" is not inside a VPC (${where})`);
    else if (g.kind === "aws.availability-zone" && !above.has("aws.region"))
      error(
        "aws.az_outside_region",
        path,
        `Availability Zone "${g.id}" is not inside a Region (${where})`,
      );
    else if (g.kind === "aws.vpc" && !above.has("aws.region"))
      error("aws.vpc_outside_region", path, `VPC "${g.id}" is not inside a Region (${where})`);
    else
      error(
        "aws.group_bad_parent",
        path,
        `${g.kind} "${g.id}" cannot be ${where}; allowed parents: ${allowed
          .map((k) => k ?? "top level")
          .join(", ")}`,
      );
  });

  // ---- services ----
  nodes.forEach((n, i) => {
    if (n.service === undefined) return;
    const path = `/diagram/nodes/${i}/service`;
    const entry = lookup(n.service);
    if (!entry) {
      error("aws.unknown_service", path, `unknown AWS service "${n.service}" on node "${n.id}"`);
      return;
    }
    if (!hasIcon(entry.icon))
      error("aws.unknown_icon", path, `icon "${entry.icon}" of service "${entry.id}" is missing`);
    const chain = h.typedChain(h.containerOf(n));
    const kinds = kindsOf(chain);
    const name = `${entry.shortName || entry.id} "${n.id}"`;
    let placementIssue = true;
    if (entry.placement === "vpc" && !kinds.has("aws.vpc"))
      warn("aws.vpc_service_outside_vpc", path, `${name} runs in a VPC but is not inside one`);
    else if (entry.placement === "global" && kinds.has("aws.region"))
      warn("aws.global_service_in_region", path, `${name} is a global service inside a Region`);
    else if (entry.placement === "regional" && SUBNET_KINDS.some((k) => kinds.has(k)))
      warn(
        "aws.regional_service_in_subnet",
        path,
        `${name} is a regional service (outside any VPC) but sits in a subnet`,
      );
    else placementIssue = false;
    if (placementIssue || entry.parents.length === 0) return;
    const container = chain.find(
      (g) => entry.parents.includes(g.kind!) || !MEMBERSHIP_KINDS.includes(g.kind!),
    );
    if (container === undefined || !entry.parents.includes(container.kind!))
      warn(
        "aws.service_bad_parent",
        path,
        `${name} sits ${
          container ? `in ${container.kind} "${container.id}"` : "outside any AWS container"
        }; expected one of: ${entry.parents.join(", ")}`,
      );
  });

  // ---- VPC-level checks ----
  groups.forEach((vpc, i) => {
    if (vpc.kind !== "aws.vpc" || h.group(vpc.id) !== vpc) return;
    let hasAz = false;
    const subnetAzs = new Set<string>();
    for (const g of groups) {
      if (g === vpc || h.vpcOf(g.id)?.id !== vpc.id) continue;
      if (g.kind === "aws.availability-zone") hasAz = true;
      if (isSubnetKind(g.kind)) {
        const az = h.availabilityZoneOf(g.id);
        // a subnet outside any AZ group spans nothing: it counts as its own zone
        subnetAzs.add(az ? az.id : `subnet:${g.id}`);
      }
    }
    if (hasAz && subnetAzs.size === 1)
      warn(
        "aws.single_az",
        `/diagram/groups/${i}`,
        `VPC "${vpc.id}" has subnets in only one Availability Zone`,
      );
  });
}

