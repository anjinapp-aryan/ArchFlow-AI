import {
  GROUP_KINDS,
  edgeInteraction,
  type CanonicalDocument,
  type CanonicalEdge,
  type GroupKind,
} from "@archflow/canonical-model";
import { AWS_CATEGORY_NAMES, AWS_CATEGORY_ORDER, getService } from "./catalog.ts";
import { AWS_GROUP_STYLES } from "./groups.ts";
import { iconAsset, serviceIcon } from "./icons.ts";
import type { AwsCategory, AwsIssue } from "./types.ts";

/**
 * Automatic AWS architecture legend: a derived, read-only view of what a diagram actually uses.
 * It is never part of the editable canonical document; it is rebuilt from the document whenever
 * the document changes, so it can neither go stale nor list something the diagram does not use.
 *
 * Content, in this order:
 * 1. `service`: one entry per distinct catalogue service used by a node (official icon, name,
 *    category), sorted by category, then name.
 * 2. `boundary`: one entry per container kind present (Cloud, Account, Region, Availability Zone,
 *    VPC, Auto Scaling group, generic group), with the container's style as a swatch.
 * 3. `security`: the trust boundaries that are present: public, private and isolated subnet,
 *    security group and network ACL. They are listed here and not again under `boundary`.
 * 4. `connection`: connector conventions present: primary request path, secondary (asynchronous
 *    or optional), response, monitoring, dead-letter path, numbered steps and animated traffic.
 *
 * `buildAwsLegend` is pure and deterministic (no DOM, clock or randomness). `layoutLegend` places
 * the legend as pure geometry outside the architecture's bounds, in as many columns as needed.
 */

export type AwsLegendKind = "service" | "boundary" | "connection" | "security";

/** Connector conventions a legend can explain. */
export type AwsConnectionClass =
  "primary" | "secondary" | "response" | "monitoring" | "dlq" | "step" | "traffic";

export type AwsLegendLine = "solid" | "dashed" | "dotted";

/** Container style to draw as a swatch (the same values the diagram's containers use). */
export interface AwsLegendSwatch {
  readonly stroke: string;
  readonly strokeDark: string;
  readonly fill: string | null;
  readonly fillDark: string | null;
  readonly line: AwsLegendLine;
}

export interface AwsLegendEntry {
  readonly kind: AwsLegendKind;
  /** Stable, unique id: `service:aws.ec2`, `boundary:aws.vpc`, `security:aws.security-group`, `connection:primary`. */
  readonly id: string;
  /** Display name. */
  readonly label: string;
  /** One line explaining what the entry stands for. */
  readonly description: string;
  /** Number of diagram elements the entry stands for (nodes, containers or connectors). */
  readonly count: number;
  /** Services only. */
  readonly category?: AwsCategory;
  readonly categoryName?: string;
  readonly serviceId?: string;
  /** Containers only (`boundary` and `security`). */
  readonly groupKind?: GroupKind;
  /** Key of the official icon (service icon or group icon), when the entry has one. */
  readonly iconKey?: string;
  /** True when the entry should have an icon but the vendored release has none (reported, never replaced by a box). */
  readonly iconMissing?: boolean;
  readonly swatch?: AwsLegendSwatch;
  /** Connections only. */
  readonly connection?: AwsConnectionClass;
  readonly line?: AwsLegendLine;
  readonly arrow?: boolean;
}

/** Stable warning codes of the legend. */
export const AWS_LEGEND_CODES = ["aws.legend_missing_icon", "aws.legend_unknown_service"] as const;

const KIND_ORDER: readonly AwsLegendKind[] = ["service", "boundary", "security", "connection"];

/** Container kinds listed as trust boundaries instead of plain boundaries. */
const TRUST: Readonly<Partial<Record<GroupKind, string>>> = {
  "aws.subnet.public": "Trust boundary: internet-facing, has a route to an internet gateway",
  "aws.subnet.private": "Trust boundary: no inbound internet access, outbound through NAT",
  "aws.subnet.isolated": "Trust boundary: no internet route, for the data tier",
  "aws.security-group": "Trust boundary: stateful firewall around the resources inside",
  "aws.network-acl": "Trust boundary: stateless filter at the subnet edge",
};

const BOUNDARY_TEXT: Readonly<Record<GroupKind, string>> = {
  "aws.cloud": "The AWS Cloud",
  "aws.account": "An AWS account",
  "aws.region": "An AWS Region",
  "aws.availability-zone": "An Availability Zone",
  "aws.vpc": "A virtual private cloud",
  "aws.subnet.public": "",
  "aws.subnet.private": "",
  "aws.subnet.isolated": "",
  "aws.security-group": "",
  "aws.network-acl": "",
  "aws.auto-scaling-group": "A group of instances that scales with load",
  "aws.generic": "A grouping of resources",
};

const CONNECTION_TEXT: Readonly<
  Record<
    AwsConnectionClass,
    { label: string; description: string; line: AwsLegendLine; arrow: boolean }
  >
> = {
  primary: {
    label: "Primary request path",
    description: "Solid line: the main synchronous request flow",
    line: "solid",
    arrow: true,
  },
  secondary: {
    label: "Secondary or optional path",
    description: "Dotted or dashed line: asynchronous, event-driven or optional flow",
    line: "dotted",
    arrow: true,
  },
  response: {
    label: "Response",
    description: "Dashed grey line with an open arrowhead: the return path of a request",
    line: "dashed",
    arrow: true,
  },
  monitoring: {
    label: "Monitoring and logging",
    description: "Thin dashed teal line: metrics, logs and health checks",
    line: "dashed",
    arrow: true,
  },
  dlq: {
    label: "Dead-letter path",
    description: "Connector to a dead-letter queue: messages that could not be processed",
    line: "dotted",
    arrow: true,
  },
  step: {
    label: "Numbered step",
    description: "A number on a connector gives the order of the request flow",
    line: "solid",
    arrow: false,
  },
  traffic: {
    label: "Animated traffic",
    description: "Packets travel along the connectors in the animation",
    line: "solid",
    arrow: true,
  },
};

const CONNECTION_ORDER: readonly AwsConnectionClass[] = [
  "primary",
  "secondary",
  "response",
  "monitoring",
  "dlq",
  "step",
  "traffic",
];

const DLQ = /dlq|dead[\s_-]?letter/i;

/**
 * Convention of one connector. A dead-letter connector (label, target id or target label names a
 * DLQ) wins over its interaction; otherwise the effective interaction decides.
 */
export function connectionClassOf(
  doc: CanonicalDocument,
  edge: Pick<CanonicalEdge, "interaction" | "stroke" | "label" | "to">,
): Exclude<AwsConnectionClass, "step" | "traffic"> {
  const to = doc.diagram.nodes.find((n) => n.id === edge.to);
  if (DLQ.test(edge.label ?? "") || (to !== undefined && DLQ.test(`${to.id} ${to.label}`)))
    return "dlq";
  const i = edgeInteraction(edge);
  return i === "monitoring"
    ? "monitoring"
    : i === "response"
      ? "response"
      : i === "async_message"
        ? "secondary"
        : "primary";
}

/** How the renderer draws a connector: explicit interactions have a fixed look, others keep their stroke. */
function drawnLine(e: Pick<CanonicalEdge, "interaction" | "stroke">): AwsLegendLine {
  switch (e.interaction) {
    case "sync_request":
      return "solid";
    case "async_message":
      return "dotted";
    case "monitoring":
    case "response":
      return "dashed";
    default:
      return e.stroke;
  }
}

const byLabel = (a: AwsLegendEntry, b: AwsLegendEntry): number =>
  a.label < b.label ? -1 : a.label > b.label ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/** The legend of a document: empty when it has no AWS services or containers. */
export function buildAwsLegend(doc: CanonicalDocument): readonly AwsLegendEntry[] {
  const services = new Map<string, number>();
  for (const n of doc.diagram.nodes)
    if (n.service !== undefined && getService(n.service))
      services.set(n.service, (services.get(n.service) ?? 0) + 1);
  const kinds = new Map<GroupKind, number>();
  for (const g of doc.diagram.groups)
    if (g.kind !== undefined) kinds.set(g.kind, (kinds.get(g.kind) ?? 0) + 1);
  if (services.size === 0 && kinds.size === 0) return [];

  const entries: AwsLegendEntry[] = [];
  for (const [id, count] of services) {
    const s = getService(id)!;
    const asset = serviceIcon(id);
    entries.push({
      kind: "service",
      id: `service:${id}`,
      label: s.name,
      description: `${AWS_CATEGORY_NAMES[s.category]}: ${s.name}`,
      count,
      category: s.category,
      categoryName: AWS_CATEGORY_NAMES[s.category],
      serviceId: id,
      ...(asset ? { iconKey: asset.key } : { iconMissing: true }),
    });
  }
  for (const [kind, count] of kinds) {
    const st = AWS_GROUP_STYLES[kind];
    const trust = TRUST[kind];
    const icon = st.icon === null ? undefined : iconAsset(st.icon);
    entries.push({
      kind: trust !== undefined ? "security" : "boundary",
      id: `${trust !== undefined ? "security" : "boundary"}:${kind}`,
      label: st.name,
      description: trust ?? BOUNDARY_TEXT[kind],
      count,
      groupKind: kind,
      swatch: {
        stroke: st.stroke,
        strokeDark: st.strokeDark,
        fill: st.fill,
        fillDark: st.fillDark,
        line: st.line,
      },
      ...(icon ? { iconKey: icon.key } : st.icon !== null ? { iconMissing: true } : {}),
    });
  }

  const counts = new Map<AwsConnectionClass, number>();
  const lines = new Map<AwsConnectionClass, Map<AwsLegendLine, number>>();
  for (const e of doc.diagram.edges) {
    const c = connectionClassOf(doc, e);
    counts.set(c, (counts.get(c) ?? 0) + 1);
    const byLine = lines.get(c) ?? new Map<AwsLegendLine, number>();
    const l = drawnLine(e);
    byLine.set(l, (byLine.get(l) ?? 0) + 1);
    lines.set(c, byLine);
    if (e.step !== undefined) counts.set("step", (counts.get("step") ?? 0) + 1);
  }
  const packets = (doc.scenario?.events ?? []).filter((e) => e.type === "packet").length;
  if (packets > 0 && doc.diagram.edges.length > 0) counts.set("traffic", packets);
  for (const c of CONNECTION_ORDER) {
    const count = counts.get(c);
    if (count === undefined) continue;
    const t = CONNECTION_TEXT[c];
    // the sample uses the line the connectors are really drawn with (the most frequent one)
    const used = lines.get(c);
    const line: AwsLegendLine =
      used === undefined
        ? t.line
        : (["solid", "dashed", "dotted"] as const).reduce((best, l) =>
            (used.get(l) ?? 0) > (used.get(best) ?? 0) ? l : best,
          );
    entries.push({
      kind: "connection",
      id: `connection:${c}`,
      label: t.label,
      description: t.description,
      count,
      connection: c,
      line,
      arrow: t.arrow,
    });
  }

  const catIndex = (c: AwsCategory | undefined): number =>
    c === undefined ? 99 : AWS_CATEGORY_ORDER.indexOf(c);
  const groupIndex = (g: GroupKind | undefined): number =>
    g === undefined ? 99 : GROUP_KINDS.indexOf(g);
  const connIndex = (c: AwsConnectionClass | undefined): number =>
    c === undefined ? 99 : CONNECTION_ORDER.indexOf(c);
  return entries.sort(
    (a, b) =>
      KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
      catIndex(a.category) - catIndex(b.category) ||
      groupIndex(a.groupKind) - groupIndex(b.groupKind) ||
      connIndex(a.connection) - connIndex(b.connection) ||
      byLabel(a, b),
  );
}

/** Warnings about what the legend could not show faithfully (never a generic placeholder). */
export function legendIssues(doc: CanonicalDocument): AwsIssue[] {
  const out: AwsIssue[] = [];
  const seen = new Set<string>();
  doc.diagram.nodes.forEach((n, i) => {
    if (n.service === undefined || seen.has(n.service)) return;
    seen.add(n.service);
    const s = getService(n.service);
    if (!s) {
      out.push({
        code: "aws.legend_unknown_service",
        path: `diagram.nodes[${i}].service`,
        message: `service "${n.service}" is not in the catalogue and is left out of the legend`,
      });
    } else if (!serviceIcon(n.service)) {
      out.push({
        code: "aws.legend_missing_icon",
        path: `diagram.nodes[${i}].service`,
        message: `the icon "${s.icon}" of ${s.name} is not in the vendored release; the legend shows the name only`,
      });
    }
  });
  return out;
}

/** Entries of one kind, in legend order. */
export const legendEntriesOf = (
  entries: readonly AwsLegendEntry[],
  kind: AwsLegendKind,
): AwsLegendEntry[] => entries.filter((e) => e.kind === kind);

// --- layout -------------------------------------------------------------------------------------

export interface LegendRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Width of `text` in px at the given size and weight. */
export type LegendMeasure = (text: string, px: number, weight: number) => number;

export interface LegendLayoutOptions {
  measure: LegendMeasure;
  /** Fixed column count (1..8). Default: as many as fit the diagram's width and `maxHeight`. */
  columns?: number;
  /** `true`/`false`, or "auto" (default): compact when there are many entries. */
  compact?: boolean | "auto";
  /** Preferred maximum height of the legend panel; more columns are used to stay below it. */
  maxHeight?: number;
  /** Space between the diagram and the legend. Default 28. */
  gap?: number;
}

export interface LegendHeadingLayout {
  text: string;
  /** 1 = section ("Services"), 2 = category inside the services section. */
  level: 1 | 2;
  box: LegendRect;
}

export interface LegendItemLayout {
  entry: AwsLegendEntry;
  /** Whole row. */
  rect: LegendRect;
  /** Icon, swatch or line sample. */
  sample: LegendRect;
  /** Text as drawn (ellipsised to the column) and its box. */
  text: string;
  labelBox: LegendRect;
}

export interface LegendLayout {
  /** The legend panel. */
  rect: LegendRect;
  title: { text: string; box: LegendRect };
  headings: LegendHeadingLayout[];
  items: LegendItemLayout[];
  columns: number;
  compact: boolean;
  /** `rect` as [x, y, w, h]. */
  bounds: [number, number, number, number];
}

interface Metrics {
  pad: number;
  rowH: number;
  sample: number;
  sampleW: number;
  labelPx: number;
  h1: number;
  h2: number;
  h1Px: number;
  h2Px: number;
  titleH: number;
  titlePx: number;
  colGap: number;
  minCol: number;
  maxCol: number;
}

const NORMAL: Metrics = {
  pad: 14,
  rowH: 30,
  sample: 24,
  sampleW: 40,
  labelPx: 12,
  h1: 26,
  h2: 20,
  h1Px: 12.5,
  h2Px: 11,
  titleH: 28,
  titlePx: 14,
  colGap: 22,
  minCol: 190,
  maxCol: 280,
};
const COMPACT: Metrics = {
  pad: 10,
  rowH: 22,
  sample: 16,
  sampleW: 30,
  labelPx: 10.5,
  h1: 20,
  h2: 16,
  h1Px: 11,
  h2Px: 10,
  titleH: 22,
  titlePx: 12,
  colGap: 16,
  minCol: 150,
  maxCol: 220,
};

export const LEGEND_TITLE = "Legend";
export const LEGEND_SECTION_TITLES: Readonly<Record<AwsLegendKind, string>> = {
  service: "Services",
  boundary: "Boundaries",
  security: "Trust and security boundaries",
  connection: "Connections",
};
/** Entries above which the legend is compact by default. */
export const LEGEND_COMPACT_THRESHOLD = 36;
const MAX_COLUMNS = 8;

interface Row {
  kind: "h1" | "h2" | "item";
  text: string;
  entry?: AwsLegendEntry;
  h: number;
}

const clip = (text: string, maxW: number, w: (s: string) => number): string => {
  if (w(text) <= maxW) return text;
  let t = text;
  while (t.length > 1 && w(`${t}…`) > maxW) t = t.slice(0, -1);
  return `${t}…`;
};

/**
 * Place the legend below the architecture (`frame` = [x, y, w, h]), never overlapping it. Pure
 * geometry. Entries flow down balanced columns (a heading stays with the first row after it);
 * the column count follows the frame's width and `maxHeight`, so a large legend gets wide
 * rather than tall. Returns undefined for an empty legend.
 */
export function layoutLegend(
  legend: readonly AwsLegendEntry[],
  frame: readonly [number, number, number, number],
  options: LegendLayoutOptions,
): LegendLayout | undefined {
  if (legend.length === 0) return undefined;
  const compact =
    options.compact === undefined || options.compact === "auto"
      ? legend.length > LEGEND_COMPACT_THRESHOLD
      : options.compact;
  const m = compact ? COMPACT : NORMAL;
  const w = options.measure;
  const [fx, fy, fw, fh] = frame;

  const rows: Row[] = [];
  for (const kind of KIND_ORDER) {
    const group = legend.filter((e) => e.kind === kind);
    if (group.length === 0) continue;
    rows.push({ kind: "h1", text: LEGEND_SECTION_TITLES[kind], h: m.h1 });
    let cat: string | undefined;
    for (const e of group) {
      if (kind === "service" && e.categoryName !== undefined && e.categoryName !== cat) {
        cat = e.categoryName;
        rows.push({ kind: "h2", text: cat, h: m.h2 });
      }
      rows.push({ kind: "item", text: e.label, entry: e, h: m.rowH });
    }
  }

  const textW = (s: string): number => w(s, m.labelPx, 400);
  const itemW = Math.max(
    ...rows.filter((r) => r.kind === "item").map((r) => m.sampleW + 8 + textW(r.text)),
  );
  const colW = Math.min(m.maxCol, Math.max(m.minCol, Math.ceil(itemW)));

  // blocks: a heading travels with the row after it
  const blocks: Row[][] = [];
  let pending: Row[] = [];
  for (const r of rows) {
    pending.push(r);
    if (r.kind === "item") {
      blocks.push(pending);
      pending = [];
    }
  }
  const blockH = (b: Row[]): number => b.reduce((s, r) => s + r.h, 0);
  const total = blocks.reduce((s, b) => s + blockH(b), 0);

  const fit = (n: number): Row[][][] => {
    for (let limit = Math.ceil(total / n); ; limit += 4) {
      const cols: Row[][][] = [[]];
      let used = 0;
      for (const b of blocks) {
        const h = blockH(b);
        if (used + h > limit && cols[cols.length - 1]!.length > 0) {
          cols.push([]);
          used = 0;
        }
        cols[cols.length - 1]!.push(b);
        used += h;
      }
      if (cols.length <= n) return cols;
    }
  };
  const heightOf = (cols: Row[][][]): number =>
    Math.max(...cols.map((c) => c.reduce((s, b) => s + blockH(b), 0)));

  const panelW = (n: number): number => 2 * m.pad + n * colW + (n - 1) * m.colGap;
  let columns: number;
  if (options.columns !== undefined) {
    columns = Math.min(MAX_COLUMNS, Math.max(1, Math.floor(options.columns)));
  } else {
    const byWidth = Math.max(1, Math.floor((fw - 2 * m.pad + m.colGap) / (colW + m.colGap)));
    const byContent = Math.max(1, Math.ceil(total / (5 * m.rowH)));
    columns = Math.min(byWidth, byContent, 6);
    if (options.maxHeight !== undefined) {
      const room = options.maxHeight - 2 * m.pad - m.titleH;
      while (columns < MAX_COLUMNS && heightOf(fit(columns)) > room) columns++;
    }
  }
  const cols = fit(columns);
  const n = cols.length;
  const width = panelW(n);
  const height = 2 * m.pad + m.titleH + heightOf(cols);
  const x = fw > width ? fx + (fw - width) / 2 : fx;
  const y = fy + fh + (options.gap ?? 28);

  const headings: LegendHeadingLayout[] = [];
  const items: LegendItemLayout[] = [];
  cols.forEach((col, ci) => {
    const cx = x + m.pad + ci * (colW + m.colGap);
    let cy = y + m.pad + m.titleH;
    for (const b of col)
      for (const r of b) {
        if (r.kind !== "item") {
          headings.push({
            text: r.text,
            level: r.kind === "h1" ? 1 : 2,
            box: { x: cx, y: cy, w: colW, h: r.h },
          });
        } else {
          const e = r.entry!;
          const labelW = colW - m.sampleW - 8;
          // a long official name loses its trailing parenthesis ("... (Amazon SNS)") before it is cut
          const text = clip(
            textW(r.text) <= labelW ? r.text : r.text.replace(/\s*\([^)]*\)\s*$/, ""),
            labelW,
            textW,
          );
          items.push({
            entry: e,
            rect: { x: cx, y: cy, w: colW, h: r.h },
            sample: {
              x: cx + (e.kind === "service" ? (m.sampleW - m.sample) / 2 : 0),
              y: cy + (r.h - m.sample) / 2,
              w: e.kind === "service" ? m.sample : m.sampleW,
              h: m.sample,
            },
            text,
            labelBox: { x: cx + m.sampleW + 8, y: cy, w: labelW, h: r.h },
          });
        }
        cy += r.h;
      }
  });
  const rect = { x, y, w: width, h: height };
  return {
    rect,
    title: {
      text: LEGEND_TITLE,
      box: { x: x + m.pad, y: y + m.pad, w: width - 2 * m.pad, h: m.titleH },
    },
    headings,
    items,
    columns: n,
    compact,
    bounds: [x, y, width, height],
  };
}

/** Typography of the laid-out legend, for painters. */
export const legendMetrics = (compact: boolean): Readonly<Metrics> => (compact ? COMPACT : NORMAL);
