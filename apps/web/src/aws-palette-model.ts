import {
  AWS_CATEGORY_NAMES,
  AWS_GROUP_STYLES,
  listServicesByCategory,
  searchServices,
  type AwsCategory,
  type AwsServiceEntry,
} from "@archflow/aws-architecture";
import type { GroupKind } from "@archflow/canonical-model";
import type { PaletteItem } from "./aws-editor-model.ts";

/**
 * Pure model of the service palette: containers first, then every catalogue service grouped by
 * category; a search query replaces the grouping with the ranked matches. No DOM.
 */

/** Containers offered by the palette, outermost first. */
export const PALETTE_CONTAINERS: readonly GroupKind[] = [
  "aws.cloud",
  "aws.account",
  "aws.region",
  "aws.vpc",
  "aws.availability-zone",
  "aws.subnet.public",
  "aws.subnet.private",
  "aws.subnet.isolated",
  "aws.auto-scaling-group",
  "aws.security-group",
  "aws.network-acl",
  "aws.generic",
];

export interface PaletteEntry {
  /** Stable key for DOM ids and drag data. */
  key: string;
  item: PaletteItem;
  name: string;
  /** Secondary text: the full service name, or the container's role. */
  detail: string;
  /** Catalogue icon key source: a service id (`serviceIcon`) or a group icon key (`groupIcon`). */
  icon: { service: string } | { group: string | null };
}

export interface PaletteSection {
  id: string;
  title: string;
  entries: PaletteEntry[];
}

const serviceEntry = (s: AwsServiceEntry): PaletteEntry => ({
  key: `service:${s.id}`,
  item: { type: "service", serviceId: s.id },
  name: s.shortName,
  detail: s.name,
  icon: { service: s.id },
});

const containerEntry = (kind: GroupKind): PaletteEntry => ({
  key: `group:${kind}`,
  item: { type: "group", kind },
  name: AWS_GROUP_STYLES[kind].name,
  detail: "Container",
  icon: { group: AWS_GROUP_STYLES[kind].icon },
});

/** Most results listed for one search. */
export const MAX_SEARCH_RESULTS = 40;

/**
 * Palette sections for `query`. Empty query: "Containers" and one section per service category.
 * Non-empty: "Containers" matching by name, then one "Results" section ranked by relevance.
 * Sections without entries are omitted.
 */
export function paletteSections(query: string): PaletteSection[] {
  const q = query.trim().toLowerCase();
  const containers = PALETTE_CONTAINERS.filter(
    (k) => q === "" || AWS_GROUP_STYLES[k].name.toLowerCase().includes(q) || k.includes(q),
  ).map(containerEntry);
  const sections: PaletteSection[] = [];
  if (containers.length > 0)
    sections.push({ id: "containers", title: "Containers", entries: containers });
  if (q === "") {
    for (const g of listServicesByCategory())
      sections.push({
        id: `category:${g.category}`,
        title: g.name,
        entries: g.services.map(serviceEntry),
      });
  } else {
    const found = searchServices(q, MAX_SEARCH_RESULTS).map(serviceEntry);
    if (found.length > 0) sections.push({ id: "results", title: "Services", entries: found });
  }
  return sections;
}

/** Category title for a service (used in tooltips). */
export const categoryName = (category: AwsCategory): string => AWS_CATEGORY_NAMES[category];

/** Total number of entries across sections. */
export const entryCount = (sections: readonly PaletteSection[]): number =>
  sections.reduce((n, s) => n + s.entries.length, 0);
