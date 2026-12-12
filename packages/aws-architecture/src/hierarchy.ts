import type {
  CanonicalDocument,
  CanonicalGroup,
  CanonicalNode,
  GroupKind,
} from "@archflow/canonical-model";

/**
 * Read-only view of the container tree of a canonical document, as the AWS checks and the AWS
 * layout see it.
 *
 * Untyped groups (no `kind`) and `aws.generic` groups are transparent: "typed" helpers look
 * through them to the nearest typed ancestor. Every walk is cycle-safe and ignores unknown
 * parent ids (the canonical validator reports those), so the helpers never throw on unvalidated
 * input.
 */

export const SUBNET_KINDS: readonly GroupKind[] = [
  "aws.subnet.public",
  "aws.subnet.private",
  "aws.subnet.isolated",
];

/**
 * Row a subnet occupies in an AWS reference diagram: `public` (internet-facing), `app` (private
 * application tier) or `data` (private or isolated data tier).
 */
export type SubnetTier = "public" | "app" | "data";

/** Order of tiers from top to bottom in the layout. */
export const SUBNET_TIER_ORDER: readonly SubnetTier[] = ["public", "app", "data"];

/** Is `kind` a structural AWS container (set and not `aws.generic`)? */
export const isTypedKind = (kind: GroupKind | undefined): kind is GroupKind =>
  kind !== undefined && kind !== "aws.generic";

export const isSubnetKind = (kind: GroupKind | undefined): boolean =>
  kind !== undefined && SUBNET_KINDS.includes(kind);

const DATA_LABEL = /\b(data|db|database|databases|storage|persistence|cache)\b/i;
const DATA_NODE_KINDS = new Set(["db", "cache"]);

export interface AwsHierarchy {
  readonly doc: CanonicalDocument;
  /** Group by id (first occurrence). */
  group(id: string): CanonicalGroup | undefined;
  /** Array index of a group in `doc.diagram.groups`. */
  groupIndex(id: string): number | undefined;
  /** Effective parent id of a group: undefined for top level, unknown parents and cycles. */
  parentOf(groupId: string): string | undefined;
  /** Effective container of a node: undefined for top level and unknown groups. */
  containerOf(node: CanonicalNode): string | undefined;
  /** Direct child groups and nodes of a group (`undefined` = top level), in document order. */
  children(groupId: string | undefined): { groups: CanonicalGroup[]; nodes: CanonicalNode[] };
  /** Groups from `groupId` (inclusive) outward to the top level. */
  ancestors(groupId: string | undefined): CanonicalGroup[];
  /** Typed groups (kind set, not `aws.generic`) from `groupId` (inclusive) outward. */
  typedChain(groupId: string | undefined): CanonicalGroup[];
  /** Nearest typed group at or above `groupId`. */
  nearestTyped(groupId: string | undefined): CanonicalGroup | undefined;
  /** Nearest typed ancestor of a group, excluding the group itself. */
  typedParent(groupId: string): CanonicalGroup | undefined;
  /** Nearest group at or above `groupId` whose kind is one of `kinds`. */
  nearestOfKind(
    groupId: string | undefined,
    kinds: readonly GroupKind[],
  ): CanonicalGroup | undefined;
  /** Availability Zone at or above `groupId`. */
  availabilityZoneOf(groupId: string | undefined): CanonicalGroup | undefined;
  /** VPC at or above `groupId`. */
  vpcOf(groupId: string | undefined): CanonicalGroup | undefined;
  /** Region at or above `groupId`. */
  regionOf(groupId: string | undefined): CanonicalGroup | undefined;
  /** Subnet at or above `groupId`. */
  subnetOf(groupId: string | undefined): CanonicalGroup | undefined;
  /** Tier of the subnet at or above `groupId`, or undefined outside any subnet. */
  subnetTier(groupId: string | undefined): SubnetTier | undefined;
  /** All nodes at or below a group (document order). */
  descendantNodes(groupId: string): CanonicalNode[];
}

/** Build the hierarchy view. O(groups + nodes); every query is cheap afterwards. */
export function createAwsHierarchy(doc: CanonicalDocument): AwsHierarchy {
  const groups: readonly CanonicalGroup[] = doc.diagram.groups ?? [];
  const nodes: readonly CanonicalNode[] = doc.diagram.nodes ?? [];
  const byId = new Map<string, CanonicalGroup>();
  const indexOf = new Map<string, number>();
  groups.forEach((g, i) => {
    if (!byId.has(g.id)) {
      byId.set(g.id, g);
      indexOf.set(g.id, i);
    }
  });

  // effective parents: unknown parents and cycles cut to top level
  const parent = new Map<string, string>();
  for (const g of byId.values()) {
    if (g.parentId === undefined || !byId.has(g.parentId)) continue;
    const seen = new Set<string>([g.id]);
    let cur: string | undefined = g.parentId;
    let cyclic = false;
    while (cur !== undefined) {
      if (seen.has(cur)) {
        cyclic = true;
        break;
      }
      seen.add(cur);
      const p: string | undefined = byId.get(cur)?.parentId;
      cur = p !== undefined && byId.has(p) ? p : undefined;
    }
    if (!cyclic) parent.set(g.id, g.parentId);
  }

  const childGroups = new Map<string | undefined, CanonicalGroup[]>();
  const childNodes = new Map<string | undefined, CanonicalNode[]>();
  for (const g of byId.values()) {
    const p = parent.get(g.id);
    const list = childGroups.get(p) ?? [];
    list.push(g);
    childGroups.set(p, list);
  }
  const containerOf = (n: CanonicalNode): string | undefined =>
    n.groupId !== undefined && byId.has(n.groupId) ? n.groupId : undefined;
  for (const n of nodes) {
    const c = containerOf(n);
    const list = childNodes.get(c) ?? [];
    list.push(n);
    childNodes.set(c, list);
  }

  const ancestors = (groupId: string | undefined): CanonicalGroup[] => {
    const out: CanonicalGroup[] = [];
    let cur = groupId !== undefined && byId.has(groupId) ? groupId : undefined;
    while (cur !== undefined) {
      out.push(byId.get(cur)!);
      cur = parent.get(cur);
    }
    return out;
  };
  const typedChain = (groupId: string | undefined): CanonicalGroup[] =>
    ancestors(groupId).filter((g) => isTypedKind(g.kind));
  const nearestOfKind = (
    groupId: string | undefined,
    kinds: readonly GroupKind[],
  ): CanonicalGroup | undefined =>
    ancestors(groupId).find((g) => g.kind !== undefined && kinds.includes(g.kind));

  const descendantNodes = (groupId: string): CanonicalNode[] => {
    const out: CanonicalNode[] = [];
    const visit = (id: string): void => {
      out.push(...(childNodes.get(id) ?? []));
      for (const c of childGroups.get(id) ?? []) visit(c.id);
    };
    if (byId.has(groupId)) visit(groupId);
    return out;
  };

  const tierOfSubnet = (s: CanonicalGroup): SubnetTier => {
    if (s.kind === "aws.subnet.public") return "public";
    if (s.kind === "aws.subnet.isolated") return "data";
    if (DATA_LABEL.test(s.label)) return "data";
    const inside = descendantNodes(s.id);
    if (inside.length > 0 && inside.every((n) => DATA_NODE_KINDS.has(n.kind ?? "service")))
      return "data";
    return "app";
  };

  return {
    doc,
    group: (id) => byId.get(id),
    groupIndex: (id) => indexOf.get(id),
    parentOf: (id) => parent.get(id),
    containerOf,
    children: (groupId) => ({
      groups: childGroups.get(groupId) ?? [],
      nodes: childNodes.get(groupId) ?? [],
    }),
    ancestors,
    typedChain,
    nearestTyped: (groupId) => typedChain(groupId)[0],
    typedParent: (groupId) => {
      const p = parent.get(groupId);
      return p === undefined ? undefined : typedChain(p)[0];
    },
    nearestOfKind,
    availabilityZoneOf: (groupId) => nearestOfKind(groupId, ["aws.availability-zone"]),
    vpcOf: (groupId) => nearestOfKind(groupId, ["aws.vpc"]),
    regionOf: (groupId) => nearestOfKind(groupId, ["aws.region"]),
    subnetOf: (groupId) => nearestOfKind(groupId, SUBNET_KINDS),
    subnetTier: (groupId) => {
      const s = nearestOfKind(groupId, SUBNET_KINDS);
      return s ? tierOfSubnet(s) : undefined;
    },
    descendantNodes,
  };
}
