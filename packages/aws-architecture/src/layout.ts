import type {
  CanonicalDocument,
  CanonicalEdge,
  CanonicalGroup,
  CanonicalNode,
  Frame,
  GroupKind,
  Point,
} from "@archflow/canonical-model";
import { AWS_GROUP_STYLES } from "./groups.ts";
import {
  createAwsHierarchy,
  isSubnetKind,
  SUBNET_TIER_ORDER,
  type AwsHierarchy,
} from "./hierarchy.ts";

/**
 * Deterministic AWS reference-style layout. See docs/architecture/AWS_MODEL.md for the full
 * description; in short:
 *
 * - Every group gets a frame and every node a position (integers). Children always lie strictly
 *   inside their parent's frame, below a header band that leaves room for the group icon (32 px)
 *   and label; nodes never overlap.
 * - A container with Availability Zone children lays the AZs out as equal columns; subnets are
 *   rows aligned across AZs (public, private app, private data: same tier = same y and height
 *   in every AZ). Other children of that container (load balancers spanning AZs, internet
 *   gateway) sit in horizontal bands above, between or below the tier rows, chosen from the rows
 *   they connect.
 * - Any other container uses flow columns: children are ranked by the longest path along the
 *   connectors (left to right), stacked in columns and ordered by barycentre. A container with a
 *   VPC keeps everything else in one column before or after the VPC.
 * - A container whose children are only nodes of one rank (replicas in an Auto Scaling group,
 *   services in a subnet) uses a grid.
 * - Connectors are routed orthogonally: straight, L or Z shapes with at most two waypoints,
 *   chosen to avoid crossing nodes, with the ends spread over the node side. The first and last
 *   waypoints are axis-aligned with the node side, so the renderer derives exact side ports.
 *
 * The result depends only on the document structure (not on existing positions), so running
 * the layout twice yields identical JSON. `options.keep` preserves manual geometry.
 */

/** Size of an AWS service tile: a 48 px icon on top and a two-line 12 px label beneath. */
export const AWS_TILE = { w: 120, h: 96 } as const;

/** Spacing constants of the AWS layout (diagram pixels). */
export const AWS_LAYOUT = {
  /** Distance of the diagram from the origin. */
  margin: 40,
  /** Inner padding of every group frame. */
  pad: 24,
  /** Header band of a labelled group: 32 px icon plus label, with breathing room. */
  header: 40,
  /** Horizontal gap between flow columns (room for connector labels). */
  colGap: 80,
  /** Vertical gap between items stacked in a column and between tier rows. */
  rowGap: 40,
  /** Gap between Availability Zone columns. */
  azGap: 40,
  /** Gap around a band of spanning items between tier rows. */
  bandGap: 32,
  /** Gap between grid cells. */
  cellGap: 40,
  /** Minimum length of the first and last connector segment (port gap + arrowhead). */
  minSegment: 20,
  /** Minimum inner size of an empty group. */
  emptyW: 120,
  emptyH: 48,
} as const;

export interface AwsLayoutOptions {
  /**
   * Ids of nodes, groups and edges whose current geometry is kept (manual overrides): a kept
   * node keeps x/y/w/h, a kept group keeps its frame (when it has one), a kept edge keeps its
   * routing and waypoints. Everything else is laid out as usual, translated with its nearest
   * container and moved to a free spot if it would overlap a kept node; finally every frame
   * grows (never shrinks) until it contains its children. Use it in the editor to lay out only
   * new elements: pass the ids of everything that existed before.
   */
  keep?: ReadonlySet<string>;
}

const { margin: MARGIN, pad: PAD, header: HEADER } = AWS_LAYOUT;

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Block {
  w: number;
  h: number;
  place(x: number, y: number, w: number, h: number): void;
}

interface Item extends Block {
  id: string;
  node: boolean;
  kind: GroupKind | undefined;
  rank: number;
  order: number;
  nodeIds: string[];
}

interface Graph {
  rank: Map<string, number>;
  succ: Map<string, string[]>;
  pred: Map<string, string[]>;
}

interface Ctx {
  h: AwsHierarchy;
  nodes: Map<string, CanonicalNode>;
  frames: Map<string, Frame>;
  g: Graph;
  /** Nodes alone in a flow column: their y may move within [top, bottom - h]. */
  free: { id: string; top: number; bottom: number }[];
  /** Node id -> id of the AZ-column container it is laid out in (flow runs top to bottom). */
  vertical: Map<string, string>;
}

const NO_RANK = 1_000_000;
const half = (n: number): number => Math.floor(n / 2);

/** Deepest container nesting `layoutAws` accepts (the canonical schema allows far fewer). */
export const MAX_LAYOUT_DEPTH = 256;

/** Stable codes of `AwsLayoutError`. */
export type AwsLayoutErrorCode = "aws.layout_unknown_group_kind" | "aws.layout_too_deep";

/** Thrown by `layoutAws` for a document it cannot lay out; carries a stable `code`. */
export class AwsLayoutError extends Error {
  readonly code: AwsLayoutErrorCode;
  constructor(code: AwsLayoutErrorCode, message: string) {
    super(message);
    this.name = "AwsLayoutError";
    this.code = code;
  }
}

/** Reject unknown group kinds and excessive nesting before any recursion starts. */
function checkLayoutInput(doc: CanonicalDocument): void {
  const groups = doc.diagram.groups ?? [];
  const parentOf = new Map<string, string | undefined>();
  for (const g of groups) {
    if (g.kind !== undefined && !Object.hasOwn(AWS_GROUP_STYLES, g.kind))
      throw new AwsLayoutError(
        "aws.layout_unknown_group_kind",
        `Container "${g.id}" has the unknown kind "${String(g.kind).slice(0, 40)}".`,
      );
    if (!parentOf.has(g.id)) parentOf.set(g.id, g.parentId);
  }
  for (const g of groups) {
    let depth = 1;
    let at = g.parentId;
    // iterative walk, bounded, so a very deep chain cannot overflow the stack (a cycle is left to the validator)
    while (at !== undefined && at !== g.id && depth <= MAX_LAYOUT_DEPTH) {
      depth++;
      at = parentOf.get(at);
    }
    if (depth > MAX_LAYOUT_DEPTH)
      throw new AwsLayoutError(
        "aws.layout_too_deep",
        `Containers are nested deeper than ${MAX_LAYOUT_DEPTH} levels.`,
      );
  }
}

/**
 * Lay out an AWS diagram. Pure: returns a new document; the input is not modified. Throws
 * `AwsLayoutError` (stable `code`) for an unknown container kind or absurd nesting.
 */
export function layoutAws(
  doc: CanonicalDocument,
  options: AwsLayoutOptions = {},
): CanonicalDocument {
  checkLayoutInput(doc);
  const out = structuredClone(doc);
  const original = doc;
  const h = createAwsHierarchy(out);
  const nodes = new Map<string, CanonicalNode>();
  for (const n of out.diagram.nodes) if (!nodes.has(n.id)) nodes.set(n.id, n);
  const ctx: Ctx = {
    h,
    nodes,
    frames: new Map(),
    g: graphOf(out),
    free: [],
    vertical: new Map(),
  };

  const root = arrange(ctx, undefined);
  root.place(MARGIN, MARGIN, root.w, root.h);
  alignFree(ctx);

  for (const g of out.diagram.groups ?? []) {
    const f = ctx.frames.get(g.id);
    if (f) g.frame = { ...f };
  }
  if (options.keep && options.keep.size > 0) applyKeep(out, original, h, options.keep);
  routeEdges(out, options.keep, ctx.vertical);
  return out;
}

// ---- graph: ranks along the connectors ---------------------------------------------------------

function graphOf(doc: CanonicalDocument): Graph {
  const ids = doc.diagram.nodes.map((n) => n.id);
  const known = new Set(ids);
  const out = new Map<string, string[]>();
  for (const e of doc.diagram.edges) {
    if (!known.has(e.from) || !known.has(e.to) || e.from === e.to) continue;
    if (e.interaction === "response" || e.interaction === "monitoring") continue;
    const [a, b] = e.direction === "backward" ? [e.to, e.from] : [e.from, e.to];
    const list = out.get(a) ?? [];
    if (!list.includes(b)) list.push(b);
    out.set(a, list);
  }
  // depth-first in document order; edges closing a cycle are ignored
  const state = new Map<string, 1 | 2>();
  const post: string[] = [];
  const kept = new Map<string, string[]>();
  const visit = (n: string): void => {
    state.set(n, 1);
    const next: string[] = [];
    for (const t of out.get(n) ?? []) {
      if (state.get(t) === 1) continue;
      next.push(t);
      if (state.get(t) === undefined) visit(t);
    }
    kept.set(n, next);
    state.set(n, 2);
    post.push(n);
  };
  for (const n of ids) if (state.get(n) === undefined) visit(n);
  const rank = new Map<string, number>(ids.map((n) => [n, 0]));
  const succ = new Map<string, string[]>();
  const pred = new Map<string, string[]>();
  for (const n of [...post].reverse()) {
    for (const t of kept.get(n) ?? []) {
      rank.set(t, Math.max(rank.get(t)!, rank.get(n)! + 1));
      succ.set(n, [...(succ.get(n) ?? []), t]);
      pred.set(t, [...(pred.get(t) ?? []), n]);
    }
  }
  // stable successor/predecessor order: document order of the nodes
  const order = new Map(ids.map((n, i) => [n, i]));
  const byDoc = (a: string, b: string): number => order.get(a)! - order.get(b)!;
  for (const l of succ.values()) l.sort(byDoc);
  for (const l of pred.values()) l.sort(byDoc);
  return { rank, succ, pred };
}

// ---- measuring and placing ---------------------------------------------------------------------

function nodeItem(ctx: Ctx, n: CanonicalNode, order: number): Item {
  if (n.service !== undefined) {
    n.w = AWS_TILE.w;
    n.h = AWS_TILE.h;
  } else {
    n.w = Math.max(20, Math.min(2000, Math.round(n.w)));
    n.h = Math.max(20, Math.min(2000, Math.round(n.h)));
  }
  return {
    id: n.id,
    node: true,
    kind: undefined,
    rank: ctx.g.rank.get(n.id) ?? 0,
    order,
    nodeIds: [n.id],
    w: n.w,
    h: n.h,
    place(x, y, w, h) {
      n.x = x + half(w - n.w);
      n.y = y + half(h - n.h);
    },
  };
}

const labelWidth = (label: string): number => Math.ceil(label.length * 7);
const hasHeader = (g: CanonicalGroup): boolean =>
  g.label.trim() !== "" || (g.kind !== undefined && AWS_GROUP_STYLES[g.kind].icon !== null);

function groupItem(ctx: Ctx, g: CanonicalGroup, order: number): Item {
  const inner = arrange(ctx, g.id);
  const top = hasHeader(g) ? HEADER : PAD;
  const icon = g.kind !== undefined && AWS_GROUP_STYLES[g.kind].icon !== null ? 40 : 0;
  const nodeIds = ctx.h.descendantNodes(g.id).map((n) => n.id);
  // a group's rank is that of its first connected node: unconnected nodes (a NAT gateway drawn
  // without connectors) have rank 0 and would pull the whole group to the left
  const connected = nodeIds.filter((id) => ctx.g.succ.has(id) || ctx.g.pred.has(id));
  return {
    id: g.id,
    node: false,
    kind: g.kind,
    rank: (connected.length > 0 ? connected : nodeIds).reduce(
      (m, id) => Math.min(m, ctx.g.rank.get(id) ?? NO_RANK),
      NO_RANK,
    ),
    order,
    nodeIds,
    w: Math.max(inner.w + 2 * PAD, labelWidth(g.label) + icon + 2 * PAD),
    h: top + inner.h + PAD,
    place(x, y, w, h) {
      ctx.frames.set(g.id, { x, y, w, h });
      inner.place(x + PAD, y + top, w - 2 * PAD, h - top - PAD);
    },
  };
}

function itemsOf(ctx: Ctx, containerId: string | undefined): Item[] {
  const { groups, nodes } = ctx.h.children(containerId);
  let order = 0;
  return [
    ...groups.map((g) => groupItem(ctx, g, order++)),
    ...nodes.map((n) => nodeItem(ctx, n, order++)),
  ];
}

function arrange(ctx: Ctx, containerId: string | undefined): Block {
  const items = itemsOf(ctx, containerId);
  if (items.length === 0)
    return { w: AWS_LAYOUT.emptyW, h: AWS_LAYOUT.emptyH, place: () => undefined };
  if (items.some((i) => i.kind === "aws.availability-zone")) return azColumns(ctx, items);
  if (items.every((i) => i.node) && new Set(items.map((i) => i.rank)).size === 1)
    return grid(items);
  return flowColumns(ctx, items);
}

/** Nodes of one rank on a grid (at most three per row up to nine nodes, then a square). */
function grid(items: Item[]): Block {
  const n = items.length;
  const cols = n <= 3 ? n : Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  const cw = Math.max(...items.map((i) => i.w));
  const ch = Math.max(...items.map((i) => i.h));
  const gap = AWS_LAYOUT.cellGap;
  const W = cols * cw + (cols - 1) * gap;
  const H = rows * ch + (rows - 1) * gap;
  return {
    w: W,
    h: H,
    place(x, y, w, h) {
      const ox = x + half(w - W);
      const oy = y + half(h - H);
      items.forEach((it, k) => {
        it.place(ox + (k % cols) * (cw + gap), oy + Math.floor(k / cols) * (ch + gap), cw, ch);
      });
    },
  };
}

/** Index from node id to the item (of `items`) that contains it. */
function itemOfNode(items: Item[]): Map<string, Item> {
  const m = new Map<string, Item>();
  for (const it of items) for (const id of it.nodeIds) m.set(id, it);
  return m;
}

/** Flow columns by rank, ordered by barycentre of their predecessors. */
function flowColumns(ctx: Ctx, items: Item[]): Block {
  const vpcs = items.filter((i) => i.kind === "aws.vpc");
  const vpcMin = Math.min(...vpcs.map((v) => v.rank));
  const key = (i: Item): number =>
    vpcs.length === 0 ? i.rank : i.kind === "aws.vpc" ? 0 : i.rank < vpcMin ? -1 : 1;
  const keys = [...new Set(items.map(key))].sort((a, b) => a - b);
  const cols: Item[][] = keys.map((k) =>
    items.filter((i) => key(i) === k).sort((a, b) => a.order - b.order),
  );
  const owner = itemOfNode(items);
  const colOf = new Map<Item, number>();
  cols.forEach((c, ci) => c.forEach((i) => colOf.set(i, ci)));
  const slot = new Map<Item, number>();
  cols.forEach((col, ci) => {
    const score = new Map<Item, number>();
    col.forEach((it, k) => {
      const preds = new Set<Item>();
      for (const id of it.nodeIds)
        for (const p of ctx.g.pred.get(id) ?? []) {
          const pi = owner.get(p);
          if (pi && pi !== it && colOf.get(pi)! < ci) preds.add(pi);
        }
      const s = [...preds].map((p) => slot.get(p)!);
      score.set(
        it,
        s.length > 0 ? s.reduce((a, b) => a + b, 0) / s.length : (k + 0.5) / col.length,
      );
    });
    col.sort((a, b) => score.get(a)! - score.get(b)! || a.order - b.order);
    col.forEach((it, k) => slot.set(it, (k + 0.5) / col.length));
  });

  const gap = AWS_LAYOUT.rowGap;
  const colW = cols.map((c) => Math.max(...c.map((i) => i.w)));
  const colH = cols.map((c) => c.reduce((s, i) => s + i.h, 0) + (c.length - 1) * gap);
  const W = colW.reduce((s, w) => s + w, 0) + (cols.length - 1) * AWS_LAYOUT.colGap;
  const H = Math.max(...colH);
  return {
    w: W,
    h: H,
    place(x, y, w, h) {
      let cx = x + half(w - W);
      cols.forEach((col, ci) => {
        // each item wants its centre level with its predecessors in earlier columns (already
        // placed); a column without such predecessors is centred
        const centred = y + half(h - colH[ci]!);
        const natural: number[] = [];
        col.reduce((cy, it) => (natural.push(cy), cy + it.h + gap), centred);
        const wanted = col.map((it, k) => {
          const cs: number[] = [];
          for (const id of it.nodeIds)
            for (const p of ctx.g.pred.get(id) ?? []) {
              const pi = owner.get(p);
              if (pi && pi !== it && colOf.get(pi)! < ci) {
                const n = ctx.nodes.get(p)!;
                cs.push(n.y + n.h / 2);
              }
            }
          return cs.length > 0 ? cs.reduce((a, b) => a + b, 0) / cs.length - it.h / 2 : natural[k]!;
        });
        const tops = pack(
          col.map((it) => it.h),
          wanted,
          gap,
          y,
          y + h,
        );
        col.forEach((it, k) => it.place(cx + half(colW[ci]! - it.w), tops[k]!, it.w, it.h));
        if (col.length === 1 && col[0]!.node)
          ctx.free.push({ id: col[0]!.id, top: y, bottom: y + h });
        cx += colW[ci]! + AWS_LAYOUT.colGap;
      });
    },
  };
}

/**
 * Tops for a stack of heights `hs` in order, as close as possible (least squares) to `wanted`,
 * at least `gap` apart and inside [top, bottom] (pool-adjacent-violators, then clamping).
 */
function pack(hs: number[], wanted: number[], gap: number, top: number, bottom: number): number[] {
  interface Run {
    first: number;
    last: number;
    /** Sum of (wanted - offset in run) and count, for the mean position. */
    sum: number;
    count: number;
    height: number;
  }
  const runs: Run[] = [];
  hs.forEach((hk, k) => {
    let run: Run = { first: k, last: k, sum: wanted[k]!, count: 1, height: hk };
    for (;;) {
      const prev = runs[runs.length - 1];
      if (!prev || prev.sum / prev.count + prev.height + gap <= run.sum / run.count) break;
      runs.pop();
      const shift = prev.height + gap;
      run = {
        first: prev.first,
        last: run.last,
        sum: prev.sum + run.sum - shift * run.count,
        count: prev.count + run.count,
        height: prev.height + gap + run.height,
      };
    }
    runs.push(run);
  });
  const tops: number[] = [];
  for (const r of runs) {
    let cy = Math.round(r.sum / r.count);
    for (let k = r.first; k <= r.last; k++) {
      tops.push(cy);
      cy += hs[k]! + gap;
    }
  }
  // clamp into the container, keeping the gaps (the stack always fits: its natural height is
  // at most the container's)
  for (let k = 0; k < tops.length; k++)
    tops[k] = Math.max(tops[k]!, k === 0 ? top : tops[k - 1]! + hs[k - 1]! + gap);
  for (let k = tops.length - 1; k >= 0; k--)
    tops[k] = Math.min(
      tops[k]!,
      k === tops.length - 1 ? bottom - hs[k]! : tops[k + 1]! - gap - hs[k]!,
    );
  return tops;
}

/** A row of items side by side, centred (used for bands). */
function band(items: Item[]): Block {
  const gap = AWS_LAYOUT.colGap;
  const W = items.reduce((s, i) => s + i.w, 0) + Math.max(0, items.length - 1) * gap;
  const H = items.length === 0 ? 0 : Math.max(...items.map((i) => i.h));
  return {
    w: W,
    h: H,
    place(x, y, w, h) {
      let cx = x + half(w - W);
      for (const it of items) {
        it.place(cx, y + half(h - it.h), it.w, it.h);
        cx += it.w + gap;
      }
    },
  };
}

/** Availability Zones as equal columns, subnet tiers as rows aligned across them. */
function azColumns(ctx: Ctx, items: Item[]): Block {
  const azs = items.filter((i) => i.kind === "aws.availability-zone");
  const others = items.filter((i) => i.kind !== "aws.availability-zone");

  // rows of every AZ, keyed by tier and position within the tier
  const rowsByAz = azs.map((az) => {
    const { groups, nodes } = ctx.h.children(az.id);
    const rows = new Map<number, Item>();
    const seen = new Map<number, number>();
    let order = 0;
    for (const g of groups) {
      const major = isSubnetKind(g.kind)
        ? SUBNET_TIER_ORDER.indexOf(ctx.h.subnetTier(g.id)!)
        : SUBNET_TIER_ORDER.length;
      const minor = seen.get(major) ?? 0;
      seen.set(major, minor + 1);
      rows.set(major * 1000 + minor, groupItem(ctx, g, order++));
    }
    if (nodes.length > 0) {
      const loose = nodes.map((n) => nodeItem(ctx, n, order++));
      const block = grid(loose);
      rows.set((SUBNET_TIER_ORDER.length + 1) * 1000, {
        ...block,
        id: `${az.id}~nodes`,
        node: false,
        kind: undefined,
        rank: 0,
        order,
        nodeIds: loose.map((l) => l.id),
      });
    }
    return rows;
  });
  const rowKeys = [...new Set(rowsByAz.flatMap((r) => [...r.keys()]))].sort((a, b) => a - b);
  const R = rowKeys.length;
  const azLabelW = Math.max(
    0,
    ...azs.map((a) => labelWidth(ctx.h.group(a.id)?.label ?? "") + 2 * PAD),
  );
  const innerW = Math.max(
    AWS_LAYOUT.emptyW,
    azLabelW - 2 * PAD,
    ...rowsByAz.flatMap((r) => [...r.values()].map((i) => i.w)),
  );
  const rowH = rowKeys.map((k) => Math.max(0, ...rowsByAz.map((r) => r.get(k)?.h ?? 0)));
  const rowOf = new Map<string, number>();
  rowsByAz.forEach((rows) =>
    rowKeys.forEach((k, r) => rows.get(k)?.nodeIds.forEach((id) => rowOf.set(id, r))),
  );

  // spanning items: band 0 above the rows, band R below, band b between rows b-1 and b
  const bands: Item[][] = Array.from({ length: R + 1 }, () => []);
  for (const o of others) {
    const own = new Set(o.nodeIds);
    const rowsOfNeighbours = (m: Map<string, string[]>): number[] =>
      o.nodeIds.flatMap((id) =>
        (m.get(id) ?? []).filter((t) => !own.has(t) && rowOf.has(t)).map((t) => rowOf.get(t)!),
      );
    const preds = rowsOfNeighbours(ctx.g.pred);
    const succs = rowsOfNeighbours(ctx.g.succ);
    const b = preds.length > 0 ? Math.max(...preds) + 1 : succs.length > 0 ? Math.min(...succs) : 0;
    bands[Math.max(0, Math.min(R, b))]!.push(o);
  }
  const blockId = azs.map((a) => a.id).join("|");
  for (const id of [...rowOf.keys(), ...others.flatMap((o) => o.nodeIds)])
    ctx.vertical.set(id, blockId);
  const bandBlocks = bands.map(band);
  const between = (b: number): number =>
    bands[b]!.length > 0 ? bandBlocks[b]!.h + 2 * AWS_LAYOUT.bandGap : AWS_LAYOUT.rowGap;

  const azW = innerW + 2 * PAD;
  const azH =
    R === 0
      ? HEADER + AWS_LAYOUT.emptyH + PAD
      : HEADER +
        rowH.reduce((s, v) => s + v, 0) +
        Array.from({ length: R - 1 }, (_, i) => between(i + 1)).reduce((s, v) => s + v, 0) +
        PAD;
  const blockW = azs.length * azW + (azs.length - 1) * AWS_LAYOUT.azGap;
  const top = bands[0]!.length > 0 ? bandBlocks[0]!.h + AWS_LAYOUT.bandGap : 0;
  const bottom = R > 0 && bands[R]!.length > 0 ? AWS_LAYOUT.bandGap + bandBlocks[R]!.h : 0;
  const W = Math.max(blockW, ...bandBlocks.map((b) => b.w));
  const H = top + azH + bottom;

  return {
    w: W,
    h: H,
    place(x, y, w, h) {
      const oy = y + half(h - H);
      const bx = x + half(w - blockW);
      if (top > 0) bandBlocks[0]!.place(x, oy, w, bandBlocks[0]!.h);
      const azTop = oy + top;
      azs.forEach((az, a) => {
        const ax = bx + a * (azW + AWS_LAYOUT.azGap);
        ctx.frames.set(az.id, { x: ax, y: azTop, w: azW, h: azH });
        let ry = azTop + HEADER;
        rowKeys.forEach((k, r) => {
          rowsByAz[a]!.get(k)?.place(ax + PAD, ry, innerW, rowH[r]!);
          ry += rowH[r]! + (r < R - 1 ? between(r + 1) : 0);
        });
      });
      // bands between rows straddle the AZ columns, centred on the block
      let ry = azTop + HEADER;
      for (let r = 0; r < R - 1; r++) {
        ry += rowH[r]!;
        const b = r + 1;
        if (bands[b]!.length > 0)
          bandBlocks[b]!.place(x, ry + AWS_LAYOUT.bandGap, w, bandBlocks[b]!.h);
        ry += between(b);
      }
      if (bottom > 0)
        bandBlocks[R]!.place(x, azTop + azH + AWS_LAYOUT.bandGap, w, bandBlocks[R]!.h);
    },
  };
}

/**
 * A node alone in its flow column moves vertically (inside its container) to line up with its
 * neighbours: first with the middle of its successors, else with the middle of its predecessors.
 */
function alignFree(ctx: Ctx): void {
  const free = new Map(ctx.free.map((f) => [f.id, f]));
  const centre = (id: string): number => {
    const n = ctx.nodes.get(id)!;
    return n.y + n.h / 2;
  };
  const align = (id: string, targets: string[]): void => {
    const f = free.get(id)!;
    const n = ctx.nodes.get(id)!;
    const cs = targets.map(centre);
    const want = Math.round((Math.min(...cs) + Math.max(...cs)) / 2 - n.h / 2);
    n.y = Math.max(f.top, Math.min(f.bottom - n.h, want));
  };
  const byRank = [...free.keys()].sort(
    (a, b) => (ctx.g.rank.get(b) ?? 0) - (ctx.g.rank.get(a) ?? 0),
  );
  for (const id of byRank) {
    const s = ctx.g.succ.get(id) ?? [];
    if (s.length > 0) align(id, s);
  }
  for (const id of [...byRank].reverse()) {
    const s = ctx.g.succ.get(id) ?? [];
    const p = ctx.g.pred.get(id) ?? [];
    if (s.length === 0 && p.length > 0) align(id, p);
  }
}

// ---- manual overrides --------------------------------------------------------------------------

function applyKeep(
  out: CanonicalDocument,
  original: CanonicalDocument,
  h: AwsHierarchy,
  keep: ReadonlySet<string>,
): void {
  const oldGroups = new Map((original.diagram.groups ?? []).map((g) => [g.id, g]));
  const oldNodes = new Map(original.diagram.nodes.map((n) => [n.id, n]));
  const groups = out.diagram.groups ?? [];
  const delta = new Map<string, { dx: number; dy: number }>();
  const deltaOf = (groupId: string | undefined): { dx: number; dy: number } =>
    (groupId !== undefined ? delta.get(groupId) : undefined) ?? { dx: 0, dy: 0 };

  // groups, parents first
  const depth = (id: string): number => h.ancestors(id).length;
  const ordered = [...groups].sort((a, b) => depth(a.id) - depth(b.id));
  for (const g of ordered) {
    const old = oldGroups.get(g.id)?.frame;
    const fresh = g.frame!;
    if (keep.has(g.id) && old) {
      g.frame = { ...old };
    } else {
      const d = deltaOf(h.parentOf(g.id));
      g.frame = { ...fresh, x: fresh.x + d.dx, y: fresh.y + d.dy };
    }
    delta.set(g.id, { dx: g.frame.x - fresh.x, dy: g.frame.y - fresh.y });
  }

  // nodes: kept ones first, then the rest moved with their container and off kept nodes
  const placed: Rect[] = [];
  const moving: CanonicalNode[] = [];
  for (const n of out.diagram.nodes) {
    const old = oldNodes.get(n.id);
    if (keep.has(n.id) && old) {
      Object.assign(n, { x: old.x, y: old.y, w: old.w, h: old.h });
      placed.push(n);
    } else moving.push(n);
  }
  const frameOf = new Map(groups.map((g) => [g.id, g.frame!]));
  for (const n of moving) {
    const c = h.containerOf(n);
    const d = deltaOf(c);
    n.x += d.dx;
    n.y += d.dy;
    if (placed.some((p) => overlaps(p, n))) {
      const f = c !== undefined ? frameOf.get(c) : undefined;
      const area = f
        ? { x: f.x + PAD, y: f.y + HEADER, w: f.w - 2 * PAD, h: f.h - HEADER - PAD }
        : undefined;
      const spot = freeSpot(n, area, placed);
      n.x = spot.x;
      n.y = spot.y;
    }
    placed.push(n);
  }

  // grow frames (deepest first) until they contain their children
  for (const g of [...ordered].reverse()) {
    const kids: Rect[] = [
      ...h.children(g.id).nodes,
      ...h.children(g.id).groups.map((c) => c.frame!),
    ];
    if (kids.length === 0) continue;
    const f = g.frame!;
    const top = hasHeader(g) ? HEADER : PAD;
    const x0 = Math.min(f.x, ...kids.map((k) => k.x - PAD));
    const y0 = Math.min(f.y, ...kids.map((k) => k.y - top));
    const x1 = Math.max(f.x + f.w, ...kids.map((k) => k.x + k.w + PAD));
    const y1 = Math.max(f.y + f.h, ...kids.map((k) => k.y + k.h + PAD));
    g.frame = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
}

const overlaps = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** First free position for `n` scanning `area` row by row, else just below everything in it. */
function freeSpot(n: Rect, area: Rect | undefined, placed: Rect[]): Point {
  const step = 8;
  const gap = 16;
  const blocked = (x: number, y: number): boolean =>
    placed.some((p) => overlaps({ x: x - gap, y: y - gap, w: n.w + 2 * gap, h: n.h + 2 * gap }, p));
  if (area) {
    for (let y = area.y; y + n.h <= area.y + area.h; y += step)
      for (let x = area.x; x + n.w <= area.x + area.w; x += step)
        if (!blocked(x, y)) return { x, y };
  }
  const inArea = area ? placed.filter((p) => overlaps(p, area)) : placed;
  const x = area ? area.x : MARGIN;
  const y = Math.max(area ? area.y : MARGIN, ...inArea.map((p) => p.y + p.h + AWS_LAYOUT.rowGap));
  return { x, y };
}

// ---- connector routing -------------------------------------------------------------------------

type Side = "top" | "right" | "bottom" | "left";
/**
 * H / V: straight or Z through a channel between the nodes; HV / VH: one bend (L); U: leave and
 * enter on the same side through a channel outside both nodes (detour around obstacles).
 */
type ShapeKind = "H" | "V" | "HV" | "VH" | "U";
interface Shape {
  kind: ShapeKind;
  from: Side;
  to: Side;
}
interface Segment {
  a: Point;
  b: Point;
}
/** What a route is checked against: nodes (never crossed), routed segments, group borders. */
interface RouteEnv {
  nodes: readonly Rect[];
  taken: readonly Segment[];
  frames: readonly Rect[];
}

const MIN = AWS_LAYOUT.minSegment;
/** Two parallel segments closer than this share a track; a channel this close to a border hugs it. */
const TRACK = 8;

const centreX = (r: Rect): number => r.x + r.w / 2;
const centreY = (r: Rect): number => r.y + r.h / 2;
const horizontalSide = (s: Side): boolean => s === "left" || s === "right";

/** Point on side `s` of `r` at integer offset `off` along it (undefined = centre). */
function sidePoint(r: Rect, s: Side, off?: number): Point {
  switch (s) {
    case "left":
      return { x: r.x, y: r.y + (off ?? half(r.h)) };
    case "right":
      return { x: r.x + r.w, y: r.y + (off ?? half(r.h)) };
    case "top":
      return { x: r.x + (off ?? half(r.w)), y: r.y };
    case "bottom":
      return { x: r.x + (off ?? half(r.w)), y: r.y + r.h };
  }
}

/** Does the axis-aligned segment p-q pass through the inside of `r`? */
const crosses = (p: Point, q: Point, r: Rect): boolean =>
  Math.max(p.x, q.x) > r.x &&
  Math.min(p.x, q.x) < r.x + r.w &&
  Math.max(p.y, q.y) > r.y &&
  Math.min(p.y, q.y) < r.y + r.h;

/** Do two axis-aligned segments run along the same track (parallel, close, overlapping)? */
function shareTrack(p: Segment, q: Segment): boolean {
  const ph = p.a.y === p.b.y;
  const qh = q.a.y === q.b.y;
  if (ph !== qh) return false;
  const [pc, qc, p0, p1, q0, q1] = ph
    ? [p.a.y, q.a.y, p.a.x, p.b.x, q.a.x, q.b.x]
    : [p.a.x, q.a.x, p.a.y, p.b.y, q.a.y, q.b.y];
  return (
    Math.abs(pc - qc) < TRACK &&
    Math.min(Math.max(p0, p1), Math.max(q0, q1)) > Math.max(Math.min(p0, p1), Math.min(q0, q1))
  );
}

/** Does a segment run along (within TRACK of) a border of a group frame? */
function hugsBorder(seg: Segment, f: Rect): boolean {
  const horizontal = seg.a.y === seg.b.y;
  const edges: Segment[] = horizontal
    ? [
        { a: { x: f.x, y: f.y }, b: { x: f.x + f.w, y: f.y } },
        { a: { x: f.x, y: f.y + f.h }, b: { x: f.x + f.w, y: f.y + f.h } },
      ]
    : [
        { a: { x: f.x, y: f.y }, b: { x: f.x, y: f.y + f.h } },
        { a: { x: f.x + f.w, y: f.y }, b: { x: f.x + f.w, y: f.y + f.h } },
      ];
  return edges.some((e) => shareTrack(seg, e));
}

/** Route quality: node crossings dominate, then shared tracks, then hugged borders. */
function routeScore(all: Point[], env: RouteEnv): { hits: number; soft: number } {
  let hits = 0;
  let soft = 0;
  for (let i = 1; i < all.length; i++) {
    const seg = { a: all[i - 1]!, b: all[i]! };
    for (const r of env.nodes) if (crosses(seg.a, seg.b, r)) hits++;
    for (const t of env.taken) if (shareTrack(seg, t)) soft += 10;
    for (const f of env.frames) if (hugsBorder(seg, f)) soft += 1;
  }
  return { hits, soft };
}

/** Shapes that fit between `a` and `b`, with a valid first and last segment. */
function shapesFor(a: Rect, b: Rect): Shape[] {
  const out: Shape[] = [];
  if (b.x - (a.x + a.w) >= 2 * MIN) out.push({ kind: "H", from: "right", to: "left" });
  if (a.x - (b.x + b.w) >= 2 * MIN) out.push({ kind: "H", from: "left", to: "right" });
  if (b.y - (a.y + a.h) >= 2 * MIN) out.push({ kind: "V", from: "bottom", to: "top" });
  if (a.y - (b.y + b.h) >= 2 * MIN) out.push({ kind: "V", from: "top", to: "bottom" });
  for (const from of ["right", "left"] as const)
    for (const to of ["top", "bottom"] as const) out.push({ kind: "HV", from, to });
  for (const from of ["bottom", "top"] as const)
    for (const to of ["left", "right"] as const) out.push({ kind: "VH", from, to });
  for (const side of ["top", "bottom", "left", "right"] as const)
    out.push({ kind: "U", from: side, to: side });
  return out;
}

/** Waypoints of `shape` from port `s` to port `t`, or undefined if the shape does not fit. */
function waypoints(
  shape: Shape,
  a: Rect,
  b: Rect,
  s: Point,
  t: Point,
  env: RouteEnv,
): Point[] | undefined {
  const onCentre = (p: Point, r: Rect, side: Side): boolean =>
    horizontalSide(side) ? Math.abs(p.y - centreY(r)) < 0.5 : Math.abs(p.x - centreX(r)) < 0.5;
  /** Best channel among the candidates (first wins ties). */
  const pick = (cands: number[], make: (c: number) => Point[]): Point[] => {
    let best: { pts: Point[]; score: number } | undefined;
    for (const c of cands) {
      const pts = make(c);
      const { hits, soft } = routeScore([s, ...pts, t], env);
      const score = hits * 1000 + soft;
      if (!best || score < best.score) best = { pts, score };
    }
    return best!.pts;
  };
  const between = (lo: number, hi: number): number[] =>
    [0.5, 0.375, 0.625, 0.25, 0.75].map((f) => Math.round(lo + (hi - lo) * f));
  switch (shape.kind) {
    case "H": {
      const lo = Math.min(s.x, t.x) + MIN;
      const hi = Math.max(s.x, t.x) - MIN;
      if (hi < lo) return undefined;
      if (s.y === t.y)
        return onCentre(s, a, shape.from) && onCentre(t, b, shape.to)
          ? []
          : [{ x: Math.round((lo + hi) / 2), y: s.y }];
      return pick(between(lo, hi), (c) => [
        { x: c, y: s.y },
        { x: c, y: t.y },
      ]);
    }
    case "V": {
      const lo = Math.min(s.y, t.y) + MIN;
      const hi = Math.max(s.y, t.y) - MIN;
      if (hi < lo) return undefined;
      if (s.x === t.x)
        return onCentre(s, a, shape.from) && onCentre(t, b, shape.to)
          ? []
          : [{ x: s.x, y: Math.round((lo + hi) / 2) }];
      return pick(between(lo, hi), (c) => [
        { x: s.x, y: c },
        { x: t.x, y: c },
      ]);
    }
    case "HV": {
      const okH = shape.from === "right" ? t.x >= s.x + MIN : t.x <= s.x - MIN;
      const okV = shape.to === "top" ? s.y <= t.y - MIN : s.y >= t.y + MIN;
      // the corner must be beside the source and above/below the target, never inside either
      const beside = shape.from === "right" ? t.x > a.x + a.w : t.x < a.x;
      const facing = shape.to === "top" ? s.y < b.y : s.y > b.y + b.h;
      return okH && okV && beside && facing ? [{ x: t.x, y: s.y }] : undefined;
    }
    case "VH": {
      const okV = shape.from === "bottom" ? t.y >= s.y + MIN : t.y <= s.y - MIN;
      const okH = shape.to === "left" ? s.x <= t.x - MIN : s.x >= t.x + MIN;
      const beside = shape.from === "bottom" ? t.y > a.y + a.h : t.y < a.y;
      const facing = shape.to === "left" ? s.x < b.x : s.x > b.x + b.w;
      return okV && okH && beside && facing ? [{ x: s.x, y: t.y }] : undefined;
    }
    case "U": {
      const out = shape.from === "top" || shape.from === "left" ? -1 : 1;
      const vertical = !horizontalSide(shape.from);
      if (vertical ? s.x === t.x : s.y === t.y) return undefined;
      const base = vertical
        ? out < 0
          ? Math.min(s.y, t.y)
          : Math.max(s.y, t.y)
        : out < 0
          ? Math.min(s.x, t.x)
          : Math.max(s.x, t.x);
      const make = (c: number): Point[] =>
        vertical
          ? [
              { x: s.x, y: c },
              { x: t.x, y: c },
            ]
          : [
              { x: c, y: s.y },
              { x: c, y: t.y },
            ];
      return pick(
        [1, 1.5, 2, 3, 4].map((k) => Math.round(base + out * (MIN + 4) * k)),
        make,
      );
    }
  }
}

/** Penalty per node crossing, per bend, for an end across the flow axis, for in/out on a side. */
const CROSS = 100_000;
const BEND = 30;
const OFF_AXIS = 60;
const MIXED_SIDE = 200;

function cost(pts: Point[], s: Point, t: Point, env: RouteEnv): number {
  const all = [s, ...pts, t];
  let len = 0;
  for (let i = 1; i < all.length; i++)
    len += Math.abs(all[i]!.x - all[i - 1]!.x) + Math.abs(all[i]!.y - all[i - 1]!.y);
  const { hits, soft } = routeScore(all, env);
  return hits * CROSS + len + pts.length * BEND + soft;
}

/**
 * Offsets of the connector ends on one node side: an end whose other node lies in front of the
 * side goes straight to it when it can, the others spread evenly; ends stay ordered by the
 * other node's position and at least `TRACK * 2` apart.
 */
function spreadEnds(len: number, ideal: (number | undefined)[]): number[] {
  const n = ideal.length;
  const even = ideal.map((_, i) => Math.round((len * (i + 1)) / (n + 1)));
  const gap = 2 * TRACK;
  const inset = Math.min(TRACK * 2, half(len));
  if ((n - 1) * gap > len - 2 * inset) return even;
  const pos = ideal.map((v, i) => v ?? even[i]!);
  for (let i = 0; i < n; i++) pos[i] = Math.max(pos[i]!, i === 0 ? inset : pos[i - 1]! + gap);
  for (let i = n - 1; i >= 0; i--)
    pos[i] = Math.min(pos[i]!, i === n - 1 ? len - inset : pos[i + 1]! - gap);
  return pos;
}

function routeEdges(
  doc: CanonicalDocument,
  keep: ReadonlySet<string> | undefined,
  vertical: ReadonlyMap<string, string>,
): void {
  const nodes = new Map<string, CanonicalNode>();
  for (const n of doc.diagram.nodes) if (!nodes.has(n.id)) nodes.set(n.id, n);
  // the end nodes count too: a segment that leaves a side outward only touches its border, while
  // a detour that doubles back through its own node is a crossing
  const frames = (doc.diagram.groups ?? []).flatMap((g) => (g.frame ? [g.frame] : []));
  const taken: Segment[] = [];
  const env: RouteEnv = { nodes: [...nodes.values()], taken, frames };
  const routable = doc.diagram.edges.filter((e) => {
    const a = nodes.get(e.from);
    const b = nodes.get(e.to);
    return !keep?.has(e.id) && a !== undefined && b !== undefined && a !== b;
  });

  // 1. pick a shape per connector (centred ports)
  const chosen = new Map<CanonicalEdge, Shape>();
  const used = new Map<string, "in" | "out">();
  for (const e of routable) {
    const a = nodes.get(e.from)!;
    const b = nodes.get(e.to)!;
    // flow axis: top to bottom inside an AZ block, else left to right, when a straight or Z
    // connector fits along it
    const vGap = Math.max(b.y - (a.y + a.h), a.y - (b.y + b.h));
    const hGap = Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w));
    const sameBlock = vertical.get(a.id) !== undefined && vertical.get(a.id) === vertical.get(b.id);
    const axis =
      sameBlock && vGap >= 2 * MIN
        ? "v"
        : hGap >= 2 * MIN
          ? "h"
          : vGap >= 2 * MIN
            ? "v"
            : undefined;
    const sidePenalty = (side: Side, node: string, dir: "in" | "out"): number => {
      const along = horizontalSide(side) ? "h" : "v";
      const other = used.get(`${node}\u0000${side}`);
      return (
        (axis !== undefined && along !== axis ? OFF_AXIS : 0) +
        (other !== undefined && other !== dir ? MIXED_SIDE : 0)
      );
    };
    let best: { shape: Shape; c: number } | undefined;
    for (const shape of shapesFor(a, b)) {
      const s = sidePoint(a, shape.from);
      const t = sidePoint(b, shape.to);
      const pts = waypoints(shape, a, b, s, t, env);
      if (!pts) continue;
      const c =
        cost(pts, s, t, env) +
        sidePenalty(shape.from, a.id, "out") +
        sidePenalty(shape.to, b.id, "in");
      if (!best || c < best.c) best = { shape, c };
    }
    if (best) {
      chosen.set(e, best.shape);
      used.set(`${a.id}\u0000${best.shape.from}`, "out");
      used.set(`${b.id}\u0000${best.shape.to}`, "in");
    }
  }

  // 2. place the connector ends on each node side
  const ends = new Map<string, { e: CanonicalEdge; end: "from" | "to"; other: number }[]>();
  for (const [e, shape] of chosen) {
    for (const end of ["from", "to"] as const) {
      const side = shape[end];
      const other = nodes.get(end === "from" ? e.to : e.from)!;
      const k = `${e[end]}\u0000${side}`;
      const list = ends.get(k) ?? [];
      list.push({ e, end, other: horizontalSide(side) ? centreY(other) : centreX(other) });
      ends.set(k, list);
    }
  }
  const offset = new Map<string, number>();
  const edgeIndex = new Map(doc.diagram.edges.map((e, i) => [e, i]));
  for (const [k, list] of ends) {
    const [id, side] = k.split("\u0000") as [string, Side];
    const n = nodes.get(id)!;
    const len = horizontalSide(side) ? n.h : n.w;
    const start = horizontalSide(side) ? n.y : n.x;
    list.sort((p, q) => p.other - q.other || edgeIndex.get(p.e)! - edgeIndex.get(q.e)!);
    const ideal = list.map((it) => {
      const v = Math.round(it.other - start);
      return v > 0 && v < len ? v : undefined;
    });
    spreadEnds(len, ideal).forEach((o, i) =>
      offset.set(`${edgeIndex.get(list[i]!.e)}:${list[i]!.end}`, o),
    );
  }

  // 3. final waypoints with those ends (centred ends if they break the shape); later connectors
  // avoid the tracks of earlier ones
  doc.diagram.edges.forEach((e, i) => {
    if (keep?.has(e.id)) return;
    e.routing = "orthogonal";
    delete e.fromAnchor;
    delete e.toAnchor;
    const shape = chosen.get(e);
    if (!shape) {
      delete e.waypoints;
      return;
    }
    const a = nodes.get(e.from)!;
    const b = nodes.get(e.to)!;
    let s = sidePoint(a, shape.from, offset.get(`${i}:from`));
    let t = sidePoint(b, shape.to, offset.get(`${i}:to`));
    let pts = waypoints(shape, a, b, s, t, env);
    if (!pts) {
      s = sidePoint(a, shape.from);
      t = sidePoint(b, shape.to);
      pts = waypoints(shape, a, b, s, t, env) ?? [];
    }
    const all = [s, ...pts, t];
    for (let k = 1; k < all.length; k++) taken.push({ a: all[k - 1]!, b: all[k]! });
    if (pts.length > 0) e.waypoints = pts;
    else delete e.waypoints;
  });
}
