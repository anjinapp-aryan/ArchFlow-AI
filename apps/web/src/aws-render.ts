import {
  AWS_GROUP_STYLES,
  buildAwsLegend,
  getService,
  groupIcon,
  iconAsset,
  layoutLegend,
  legendMetrics,
  serviceIcon,
  type AwsGroupStyle,
  type AwsIconAsset,
  type AwsLegendEntry,
  type LegendLayout,
} from "@archflow/aws-architecture";
import type { CanonicalDocument, CanonicalNode, Rect } from "@archflow/canonical-model";
import type { DisplayList } from "@archflow/engine-host";
import {
  SERVICE_NODE_RADIUS,
  drawnPath,
  hasTypedContent,
  luminance,
  typedContainers,
  type Bounds,
  type ContainerFrame,
} from "@archflow/renderer-adapter";
import { decodeDisplayList, nodeBodies, rgbHex, type ItemTransform } from "./display-items.ts";
import { wrapText, type OverlayContext, type Surface } from "./overlay.ts";

/**
 * AWS architecture rendering on canvas (canonical minor 6: typed containers, `node.service`,
 * `edge.step`).
 *
 * - Containers (AWS Cloud, Region, VPC, Availability Zone, subnets, ...) are drawn UNDER the
 *   engine frame (`paintFrame`'s `underlay`), with the AWS toolkit's border colours, line styles
 *   and fills, the official group icon in the top-left corner and the label next to it.
 * - Service tiles (official icon centred at the top of the node rectangle, label below) and
 *   numbered step badges are drawn OVER the engine frame. The engine still draws connectors,
 *   packets, glow rings and notes; a service tile follows its engine box's opacity, transform and
 *   state, read back from the display list, so dimming, effects and failures keep working.
 *
 * Geometry (`layoutAwsScene`) is pure and deterministic, tested in Node. Icons are the vendored,
 * unmodified official SVGs, decoded once into images and drawn with their aspect ratio. Nothing
 * is inserted into the DOM and nothing is fetched.
 */

export type AwsMode = "light" | "dark";
/** "auto" follows the animation theme's background. */
export type AwsStyleChoice = "auto" | AwsMode;

/** Width of `text` at `px` (world units) in the tile font with this weight. */
export type TextMeasure = (text: string, px: number, weight: number) => number;

export const AWS_FONT =
  'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
export const SERVICE_ICON_PX = 48;
export const GROUP_ICON_PX = 32;
export const LABEL_PX = 12;
export const LABEL_LINE = 15;
const LABEL_GAP = 5;
const LABEL_WEIGHT = 400;
const SUBTITLE_PX = 10.5;
const GROUP_LABEL_PX = 12.5;
const GROUP_LABEL_WEIGHT = 400;
const GROUP_PAD = 10;
const BADGE_R = 10;
const BADGE_PX = 11.5;
const MIN_LABEL_W = 104;

export interface ContainerLayout extends ContainerFrame {
  style: AwsGroupStyle;
  icon: AwsIconAsset | undefined;
  /** Dark-background variant (the same asset when the package has none). */
  iconDark: AwsIconAsset | undefined;
  /** Label text as drawn (ellipsised to the frame) and its box. */
  text: string;
  labelBox: Rect;
}

export interface TileLayout {
  id: string;
  service: string;
  rect: Rect;
  iconBox: Rect;
  icon: AwsIconAsset | undefined;
  iconDark: AwsIconAsset | undefined;
  lines: string[];
  /** One box per label line (centred under the icon), then the subtitle's. */
  lineBoxes: Rect[];
  subtitle: string | undefined;
  /** Typed ancestor groups of the node, nearest first (for the surface colour). */
  groups: string[];
}

export interface BadgeLayout {
  edgeId: string;
  step: number;
  x: number;
  y: number;
  r: number;
}

export interface AwsLayout {
  containers: ContainerLayout[];
  tiles: TileLayout[];
  badges: BadgeLayout[];
  /** Everything ArchFlow draws for AWS (x, y, w, h), or undefined when nothing. */
  bounds: Bounds | undefined;
  /** Icon keys that do not resolve (the validator reports them as `aws.unknown_icon`). */
  missingIcons: string[];
}

const ellipsize = (text: string, maxW: number, w: (s: string) => number): string => {
  if (w(text) <= maxW) return text;
  let t = text;
  while (t.length > 1 && w(`${t}…`) > maxW) t = t.slice(0, -1);
  return `${t}…`;
};

/** The node's typed ancestors (through untyped groups), nearest first. */
function typedAncestors(doc: CanonicalDocument, node: CanonicalNode): string[] {
  const byId = new Map(doc.diagram.groups.map((g) => [g.id, g]));
  const out: string[] = [];
  const seen = new Set<string>();
  let id = node.groupId;
  while (id !== undefined && !seen.has(id)) {
    seen.add(id);
    const g = byId.get(id);
    if (!g) break;
    if (g.kind !== undefined) out.push(g.id);
    id = g.parentId;
  }
  return out;
}

/** Where a tile's label lines go: centred under the icon, wrapped to two lines. */
export function tileGeometry(
  node: { x: number; y: number; w: number; h: number; label: string; subtitle?: string },
  measure: TextMeasure,
): { iconBox: Rect; lines: string[]; lineBoxes: Rect[]; subtitle: string | undefined } {
  const s = Math.min(SERVICE_ICON_PX, node.w, node.h);
  const cx = node.x + node.w / 2;
  const iconBox = { x: cx - s / 2, y: node.y, w: s, h: s };
  const maxW = Math.max(node.w + 16, MIN_LABEL_W);
  const wl = (t: string): number => measure(t, LABEL_PX, LABEL_WEIGHT);
  const lines = wrapText(node.label, maxW, wl, 2);
  let top = iconBox.y + s + LABEL_GAP;
  const lineBoxes: Rect[] = lines.map((l) => {
    const w = wl(l);
    const box = { x: cx - w / 2, y: top, w, h: LABEL_LINE };
    top += LABEL_LINE;
    return box;
  });
  let subtitle: string | undefined;
  if (node.subtitle) {
    const ws = (t: string): number => measure(t, SUBTITLE_PX, 400);
    subtitle = ellipsize(node.subtitle, maxW, ws);
    const w = ws(subtitle);
    lineBoxes.push({ x: cx - w / 2, y: top, w, h: LABEL_LINE - 2 });
  }
  return { iconBox, lines, lineBoxes, subtitle };
}

/** Point at fraction `f` of a polyline's length. */
function along(pts: readonly { x: number; y: number }[], f: number): { x: number; y: number } {
  const seg = pts.slice(1).map((p, i) => Math.hypot(p.x - pts[i]!.x, p.y - pts[i]!.y));
  const total = seg.reduce((a, b) => a + b, 0);
  let d = total * f;
  for (let i = 0; i < seg.length; i++) {
    if (d <= seg[i]! || i === seg.length - 1) {
      const t = seg[i]! > 0 ? Math.min(1, d / seg[i]!) : 0;
      return {
        x: pts[i]!.x + (pts[i + 1]!.x - pts[i]!.x) * t,
        y: pts[i]!.y + (pts[i + 1]!.y - pts[i]!.y) * t,
      };
    }
    d -= seg[i]!;
  }
  return pts[0] ?? { x: 0, y: 0 };
}

/**
 * Step badge position. Without a label: on the connector at its midpoint. With a label (drawn by
 * the engine at `labelPos`, offset `labelOff` towards the screen's "up" side): beside a mostly
 * horizontal connector on the other side of the line, or before the label along a mostly
 * vertical one (whose label straddles the line), so badge and label never overlap.
 */
export function badgePoint(
  pts: readonly { x: number; y: number }[],
  label?: { pos: number; off: number },
): { x: number; y: number } {
  if (pts.length < 2) return pts[0] ?? { x: 0, y: 0 };
  const seg = pts.slice(1).map((p, i) => Math.hypot(p.x - pts[i]!.x, p.y - pts[i]!.y));
  const total = seg.reduce((a, b) => a + b, 0);
  if (!label || total <= 0) return along(pts, 0.5);
  const at = along(pts, label.pos);
  const a = along(pts, Math.max(0, label.pos - 3 / total));
  const b = along(pts, Math.min(1, label.pos + 3 / total));
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (Math.abs(dx) >= Math.abs(dy)) {
    // the engine's "up" normal has ny <= 0; the badge goes to the other side
    const side = label.off >= 0 ? 1 : -1;
    return { x: at.x, y: at.y + side * (BADGE_R + 4) };
  }
  const back = Math.max(0, label.pos - (LABEL_LINE / 2 + BADGE_R + 6) / total);
  return along(pts, back);
}

/** Pure layout of everything the AWS layers draw, in world coordinates. */
export function layoutAwsScene(doc: CanonicalDocument, measure: TextMeasure): AwsLayout {
  const missing = new Set<string>();
  const containers: ContainerLayout[] = typedContainers(doc).map((c) => {
    const style = AWS_GROUP_STYLES[c.kind];
    const icon = style.icon ? groupIcon(style.icon) : undefined;
    const iconDark = style.icon ? groupIcon(style.icon, { dark: true }) : undefined;
    if (style.icon && !icon) missing.add(style.icon);
    const wl = (t: string): number => measure(t, GROUP_LABEL_PX, GROUP_LABEL_WEIGHT);
    const { x, y, w } = c.frame;
    const left = style.icon ? x + GROUP_ICON_PX + 8 : x + GROUP_PAD;
    const room = Math.max(
      12,
      (style.labelAlign === "center" ? x + w - GROUP_PAD : x + w) - left - GROUP_PAD,
    );
    const text = ellipsize(c.label, room, wl);
    const tw = wl(text);
    const lx = style.labelAlign === "center" ? x + w / 2 - tw / 2 : left;
    return {
      ...c,
      style,
      icon,
      iconDark,
      text,
      labelBox: { x: lx, y: y + GROUP_ICON_PX / 2 - LABEL_LINE / 2, w: tw, h: LABEL_LINE },
    };
  });
  const tiles: TileLayout[] = doc.diagram.nodes
    .filter((n) => n.service !== undefined)
    .map((n) => {
      const icon = serviceIcon(n.service!);
      const iconDark = serviceIcon(n.service!, { dark: true });
      if (!icon) missing.add(getService(n.service!)?.icon ?? n.service!);
      const g = tileGeometry(n, measure);
      return {
        id: n.id,
        service: n.service!,
        rect: { x: n.x, y: n.y, w: n.w, h: n.h },
        icon,
        iconDark,
        ...g,
        groups: typedAncestors(doc, n),
      };
    });
  const badges: BadgeLayout[] = doc.diagram.edges
    .filter((e) => e.step !== undefined)
    .map((e) => {
      const labelled = e.label !== undefined && e.label !== "";
      const p = badgePoint(
        drawnPath(doc, e).pts,
        labelled ? { pos: e.labelPos ?? 0.5, off: e.labelOffset ?? 10 } : undefined,
      );
      return { edgeId: e.id, step: e.step!, x: p.x, y: p.y, r: BADGE_R };
    });
  const rects: Rect[] = [
    ...containers.map((c) => ({
      x: c.frame.x - 1,
      y: c.frame.y - 1,
      w: c.frame.w + 2,
      h: c.frame.h + 2,
    })),
    ...tiles.flatMap((t) => [t.rect, t.iconBox, ...t.lineBoxes]),
    ...badges.map((b) => ({ x: b.x - b.r, y: b.y - b.r, w: 2 * b.r, h: 2 * b.r })),
  ];
  let bounds: Bounds | undefined;
  if (rects.length > 0) {
    const x0 = Math.min(...rects.map((r) => r.x));
    const y0 = Math.min(...rects.map((r) => r.y));
    const x1 = Math.max(...rects.map((r) => r.x + r.w));
    const y1 = Math.max(...rects.map((r) => r.y + r.h));
    bounds = [x0, y0, x1 - x0, y1 - y0];
  }
  return { containers, tiles, badges, bounds, missingIcons: [...missing].sort() };
}

/** Union of two bounds, with `pad` around the second (ArchFlow's layers draw to their edge). */
export function unionBounds(a: Bounds, b: Bounds | undefined, pad = 16): Bounds {
  if (!b) return a;
  const x0 = Math.min(a[0], b[0] - pad);
  const y0 = Math.min(a[1], b[1] - pad);
  const x1 = Math.max(a[0] + a[2], b[0] + b[2] + pad);
  const y1 = Math.max(a[1] + a[3], b[1] + b[3] + pad);
  return [x0, y0, x1 - x0, y1 - y0];
}

// --- colours --------------------------------------------------------------------------------

export interface AwsPalette {
  mode: AwsMode;
  text: string;
  muted: string;
  badgeFill: string;
  badgeText: string;
}

export const AWS_PALETTES: Readonly<Record<AwsMode, AwsPalette>> = {
  light: {
    mode: "light",
    text: "#232F3E",
    muted: "#5F6B7A",
    badgeFill: "#232F3E",
    badgeText: "#FFFFFF",
  },
  dark: {
    mode: "dark",
    text: "#F2F6FF",
    muted: "#AAB7C8",
    badgeFill: "#FFFFFF",
    badgeText: "#232F3E",
  },
};

/** Light AWS look on light backgrounds, dark on dark ones (unless the user chose one). */
export function awsMode(background: string, choice: AwsStyleChoice = "auto"): AwsMode {
  if (choice !== "auto") return choice;
  return /^#[0-9a-fA-F]{6}$/.test(background) && luminance(background) > 0.4 ? "light" : "dark";
}

const groupColors = (
  s: AwsGroupStyle,
  mode: AwsMode,
): { stroke: string; fill: string | null; text: string } =>
  mode === "light"
    ? { stroke: s.stroke, fill: s.fill, text: s.text }
    : { stroke: s.strokeDark, fill: s.fillDark, text: s.textDark };

/** Colour under a tile: its nearest typed container with a fill, or the background. */
export function surfaceColor(
  layout: AwsLayout,
  tile: TileLayout,
  mode: AwsMode,
  background: string,
): string {
  const byId = new Map(layout.containers.map((c) => [c.id, c]));
  for (const id of tile.groups) {
    const c = byId.get(id);
    if (!c) continue;
    const f = groupColors(c.style, mode).fill;
    if (f) return f;
  }
  return background;
}

/** Colour under a container's label: its own fill, else the nearest filled ancestor's. */
export function containerSurface(
  layout: AwsLayout,
  c: ContainerLayout,
  mode: AwsMode,
  background: string,
): string {
  const byId = new Map(layout.containers.map((x) => [x.id, x]));
  const seen = new Set<string>();
  for (let cur: ContainerLayout | undefined = c; cur && !seen.has(cur.id);) {
    seen.add(cur.id);
    const f = groupColors(cur.style, mode).fill;
    if (f) return f;
    cur = cur.parent !== undefined ? byId.get(cur.parent) : undefined;
  }
  return background;
}

/**
 * Engine-box colour of every typed service node (the renderer adapter's `serviceSurface`): the
 * fill of its nearest filled typed container in this AWS look, else undefined (the background).
 * Pure; used by the pipeline.
 */
export function serviceSurfaces(
  doc: CanonicalDocument,
  choice: AwsStyleChoice = "auto",
): (nodeId: string, background: string) => string | undefined {
  const groups = new Map(doc.diagram.groups.map((g) => [g.id, g]));
  const nodes = new Map(doc.diagram.nodes.map((n) => [n.id, n]));
  return (nodeId, background) => {
    const node = nodes.get(nodeId);
    if (!node) return undefined;
    const mode = awsMode(background, choice);
    for (const id of typedAncestors(doc, node)) {
      const kind = groups.get(id)?.kind;
      if (!kind) continue;
      const f = groupColors(AWS_GROUP_STYLES[kind], mode).fill;
      if (f) return f;
    }
    return undefined;
  };
}

// --- icons ----------------------------------------------------------------------------------

/** Decoded icons, shared by every scene (each SVG is decoded once per page). */
const decoded = new Map<string, { image: HTMLImageElement; ready: Promise<void> }>();

/** `data:` URL of an icon's unmodified SVG text (allowed by the page's `img-src data:`). */
export const iconDataUrl = (asset: AwsIconAsset): string =>
  `data:image/svg+xml;charset=utf-8,${encodeURIComponent(asset.svg)}`;

/** Aspect ratio (w / h) from the SVG's viewBox (or width/height), 1 when unknown. */
export function svgAspect(svg: string): number {
  const vb = /viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/.exec(svg);
  if (vb && Number(vb[1]) > 0 && Number(vb[2]) > 0) return Number(vb[1]) / Number(vb[2]);
  const w = /\swidth\s*=\s*["']([\d.]+)/.exec(svg);
  const h = /\sheight\s*=\s*["']([\d.]+)/.exec(svg);
  if (w && h && Number(w[1]) > 0 && Number(h[1]) > 0) return Number(w[1]) / Number(h[1]);
  return 1;
}

/** Destination box of an icon fitted into `box`, aspect preserved, centred. */
export function fitIcon(box: Rect, aspect: number): Rect {
  const w = aspect >= 1 ? box.w : box.h * aspect;
  const h = aspect >= 1 ? box.w / aspect : box.h;
  const s = Math.min(1, box.w / w, box.h / h);
  return { x: box.x + (box.w - w * s) / 2, y: box.y + (box.h - h * s) / 2, w: w * s, h: h * s };
}

function decodeIcon(asset: AwsIconAsset): { image: HTMLImageElement; ready: Promise<void> } {
  let d = decoded.get(asset.key);
  if (!d) {
    const image = new Image();
    const ready = new Promise<void>((resolve) => {
      image.onload = () => resolve();
      // a broken icon is reported by the validator; drawing goes on without it
      image.onerror = () => resolve();
    });
    image.decoding = "async";
    image.src = iconDataUrl(asset);
    d = { image, ready: ready.then(() => image.decode?.().catch(() => undefined)) };
    decoded.set(asset.key, d);
  }
  return d;
}

// --- scene: layout + decoded icons, shared by playback, video and image export ----------------

export interface AwsScene {
  doc: CanonicalDocument;
  layout: AwsLayout;
  /** Resolves when every icon of the scene is decoded: await it before the first paint. */
  ready: Promise<void>;
  isReady(): boolean;
  /** Decoded icon per asset key (filled when ready). */
  images: ReadonlyMap<string, CanvasImageSource>;
  /** The legend of the diagram (derived from the document, never stored in it). */
  legend: readonly AwsLegendEntry[];
  /** Text measure the scene's layouts use. */
  measure: TextMeasure;
}

/** Build the scene of a document, or undefined when it has no typed services or containers. */
export function createAwsScene(doc: CanonicalDocument, measure: TextMeasure): AwsScene | undefined {
  if (!hasTypedContent(doc)) return undefined;
  const layout = layoutAwsScene(doc, measure);
  const assets = new Map<string, AwsIconAsset>();
  for (const a of [...layout.containers, ...layout.tiles].flatMap((x) => [x.icon, x.iconDark]))
    if (a) assets.set(a.key, a);
  const images = new Map<string, CanvasImageSource>();
  let done = false;
  const ready = Promise.all(
    [...assets.values()].map((a) => {
      const d = decodeIcon(a);
      return d.ready.then(() => {
        if (d.image.complete && d.image.naturalWidth > 0) images.set(a.key, d.image);
      });
    }),
  ).then(() => {
    done = true;
  });
  return {
    doc,
    layout,
    ready,
    isReady: () => done,
    images,
    legend: buildAwsLegend(doc),
    measure,
  };
}

// --- legend: placement and painting --------------------------------------------------------------

/** How the legend is shown; undefined where a view is optional means "no legend". */
export interface LegendView {
  /** `"auto"` = compact for large legends. */
  compact: boolean | "auto";
}

const legendCache = new WeakMap<AwsScene, Map<string, LegendLayout | undefined>>();

/**
 * Legend placed below everything the diagram draws (the engine's content and the AWS layers),
 * so it never overlaps it. Cached per scene, content bounds and compactness.
 */
export function legendLayoutFor(
  scene: AwsScene | undefined,
  engine: Bounds,
  view: LegendView | undefined,
): LegendLayout | undefined {
  if (!scene || !view || scene.legend.length === 0) return undefined;
  const base = unionBounds(engine, scene.layout.bounds);
  const key = `${base.join(",")}|${String(view.compact)}`;
  let cache = legendCache.get(scene);
  if (!cache) legendCache.set(scene, (cache = new Map()));
  if (!cache.has(key))
    cache.set(
      key,
      layoutLegend(scene.legend, base, { measure: scene.measure, compact: view.compact }),
    );
  return cache.get(key);
}

/** Connector colours the renderer uses for these conventions (connector-style.ts). */
const LEGEND_TONES: Readonly<Record<string, string>> = {
  monitoring: "#2dd4bf",
  response: "#94a3b8",
};

/** Icon asset of a legend entry for this look (dark variant when the package has one). */
export function legendIcon(entry: AwsLegendEntry, mode: AwsMode): AwsIconAsset | undefined {
  if (entry.iconKey === undefined) return undefined;
  return (
    (mode === "dark" ? iconAsset(`${entry.iconKey}.dark`) : undefined) ?? iconAsset(entry.iconKey)
  );
}

/** Legend panel in world coordinates (transform already set by the caller). */
export function paintLegend(
  ctx: OverlayContext,
  scene: AwsScene,
  legend: LegendLayout,
  mode: AwsMode,
  background: string,
): void {
  const pal = AWS_PALETTES[mode];
  const m = legendMetrics(legend.compact);
  const { rect } = legend;
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.setLineDash([]);
  ctx.fillStyle = background;
  ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
  ctx.strokeStyle = pal.muted;
  ctx.lineWidth = 1;
  ctx.strokeRect(rect.x, rect.y, rect.w, rect.h);
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillStyle = pal.text;
  ctx.font = `700 ${m.titlePx}px ${AWS_FONT}`;
  ctx.fillText(legend.title.text, legend.title.box.x, legend.title.box.y + legend.title.box.h / 2);
  for (const h of legend.headings) {
    ctx.font = `${h.level === 1 ? 700 : 600} ${h.level === 1 ? m.h1Px : m.h2Px}px ${AWS_FONT}`;
    ctx.fillStyle = h.level === 1 ? pal.text : pal.muted;
    ctx.fillText(h.text, h.box.x, h.box.y + h.box.h * (h.level === 1 ? 0.62 : 0.55));
  }
  ctx.font = `400 ${m.labelPx}px ${AWS_FONT}`;
  for (const it of legend.items) {
    const e = it.entry;
    paintLegendSample(ctx, e, it.sample, mode, background, (asset, box) =>
      drawIcon(ctx, scene, asset, box),
    );
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.font = `400 ${m.labelPx}px ${AWS_FONT}`;
    ctx.fillStyle = pal.text;
    ctx.fillText(it.text, it.labelBox.x, it.labelBox.y + it.labelBox.h / 2);
  }
  ctx.restore();
}

/**
 * Sample of one legend entry in `s`: the service icon, the container swatch (with its group
 * icon) or the connector line. `icon` draws a decoded icon (the legend panel and the diagram
 * share this painter, so they always look the same).
 */
export function paintLegendSample(
  ctx: OverlayContext,
  e: AwsLegendEntry,
  s: Rect,
  mode: AwsMode,
  background: string,
  icon: (asset: AwsIconAsset | undefined, box: Rect) => void,
): void {
  if (e.kind === "service") {
    icon(legendIcon(e, mode), s);
  } else if (e.kind === "connection") {
    paintConnectionSample(ctx, e, s, AWS_PALETTES[mode], background);
  } else if (e.swatch) {
    const dark = mode === "dark";
    const stroke = dark ? e.swatch.strokeDark : e.swatch.stroke;
    const fill = dark ? e.swatch.fillDark : e.swatch.fill;
    ctx.save();
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fillRect(s.x, s.y, s.w, s.h);
    }
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.25;
    ctx.setLineDash(dashFor(e.swatch.line));
    ctx.lineCap = e.swatch.line === "dotted" ? "round" : "butt";
    ctx.strokeRect(s.x, s.y, s.w, s.h);
    ctx.restore();
    icon(legendIcon(e, mode), { x: s.x + 2, y: s.y + 2, w: s.h - 4, h: s.h - 4 });
  }
}

function paintConnectionSample(
  ctx: OverlayContext,
  e: AwsLegendEntry,
  s: Rect,
  pal: AwsPalette,
  background: string,
): void {
  const cy = s.y + s.h / 2;
  if (e.connection === "step") {
    const r = Math.min(BADGE_R, s.h / 2);
    ctx.beginPath();
    ctx.arc(s.x + s.w / 2, cy, r, 0, 2 * Math.PI);
    ctx.fillStyle = pal.badgeFill;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = background;
    ctx.stroke();
    ctx.fillStyle = pal.badgeText;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `700 ${r * 1.1}px ${AWS_FONT}`;
    ctx.fillText("1", s.x + s.w / 2, cy + 0.5);
    return;
  }
  const color = LEGEND_TONES[e.connection ?? ""] ?? pal.text;
  const x1 = s.x + s.w - 7;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = e.connection === "monitoring" ? 1.5 : 2;
  ctx.setLineDash(dashFor(e.line ?? "solid"));
  ctx.lineCap = e.line === "dotted" ? "round" : "butt";
  ctx.beginPath();
  ctx.moveTo(s.x + 1, cy);
  ctx.lineTo(x1, cy);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.lineCap = "butt";
  if (e.arrow === true) {
    ctx.beginPath();
    ctx.moveTo(x1 + 7, cy);
    ctx.lineTo(x1, cy - 4);
    ctx.lineTo(x1, cy + 4);
    ctx.closePath();
    if (e.connection === "monitoring" || e.connection === "response") ctx.stroke();
    else ctx.fill();
  }
  if (e.connection === "traffic") {
    ctx.beginPath();
    ctx.arc(s.x + s.w * 0.4, cy, 3.5, 0, 2 * Math.PI);
    ctx.fillStyle = pal.badgeFill;
    ctx.fill();
  }
}

/** Text measure on a 2D context with the tile font. */
export function canvasMeasure(ctx: OverlayContext): TextMeasure {
  const cache = new Map<string, number>();
  return (text, px, weight) => {
    const key = `${weight}|${px}|${text}`;
    let w = cache.get(key);
    if (w === undefined) {
      ctx.font = `${weight} 100px ${AWS_FONT}`;
      w = (ctx.measureText(text).width * px) / 100;
      cache.set(key, w);
    }
    return w;
  };
}

// --- painting -------------------------------------------------------------------------------

const dashFor = (line: AwsGroupStyle["line"]): number[] =>
  line === "dashed" ? [6, 4] : line === "dotted" ? [0.5, 3.5] : [];

function drawIcon(
  ctx: OverlayContext,
  scene: AwsScene,
  asset: AwsIconAsset | undefined,
  box: Rect,
): void {
  const img = asset ? scene.images.get(asset.key) : undefined;
  if (!asset || !img) return;
  const r = fitIcon(box, svgAspect(asset.svg));
  ctx.drawImage(img, r.x, r.y, r.w, r.h);
}

/**
 * Containers, drawn by `paintFrame`'s underlay with the world transform already set. Outer
 * containers first; each has its fill, border, icon and label.
 */
export function paintContainers(
  ctx: OverlayContext,
  scene: AwsScene,
  mode: AwsMode,
  k: number,
): void {
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  for (const c of scene.layout.containers) {
    const { x, y, w, h } = c.frame;
    const col = groupColors(c.style, mode);
    if (col.fill) {
      ctx.fillStyle = col.fill;
      ctx.fillRect(x, y, w, h);
    }
    ctx.strokeStyle = col.stroke;
    ctx.lineWidth = Math.max(1.25, 1 / k);
    ctx.setLineDash(dashFor(c.style.line));
    ctx.lineCap = c.style.line === "dotted" ? "round" : "butt";
    ctx.lineJoin = "miter";
    ctx.strokeRect(x, y, w, h);
    ctx.setLineDash([]);
    const icon = mode === "dark" ? (c.iconDark ?? c.icon) : c.icon;
    if (icon) drawIcon(ctx, scene, icon, { x, y, w: GROUP_ICON_PX, h: GROUP_ICON_PX });
  }
  ctx.restore();
}

/**
 * Container labels, drawn over the engine frame (with a halo in the colour beneath) so a
 * connector crossing a label never hides it. World transform set by the caller.
 */
function paintContainerLabels(
  ctx: OverlayContext,
  layout: AwsLayout,
  mode: AwsMode,
  background: string,
): void {
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.font = `${GROUP_LABEL_WEIGHT} ${GROUP_LABEL_PX}px ${AWS_FONT}`;
  for (const c of layout.containers) {
    const y = c.labelBox.y + c.labelBox.h / 2;
    ctx.strokeStyle = containerSurface(layout, c, mode, background);
    ctx.lineWidth = 4;
    ctx.strokeText(c.text, c.labelBox.x, y);
    ctx.fillStyle = groupColors(c.style, mode).text;
    ctx.fillText(c.text, c.labelBox.x, y);
  }
}

/** State of a node at scenario instant `t`, as the engine resolves it (latest active step). */
export function nodeStateAt(
  doc: CanonicalDocument,
  nodeId: string,
  t: number,
): { state: string; label: string } | undefined {
  const s = doc.scenario;
  if (!s) return undefined;
  let chosen: { state: string; label?: string; t: number } | undefined;
  for (const e of s.events) {
    if (e.type !== "node_state" || e.nodeId !== nodeId) continue;
    const end = e.t + e.durationMs;
    const inside = e.t <= t && (t < end || (t >= s.durationMs && end >= s.durationMs));
    if (inside && (!chosen || e.t >= chosen.t))
      chosen = { state: e.state, t: e.t, ...(e.label !== undefined ? { label: e.label } : {}) };
  }
  if (!chosen || chosen.state === "ok") return undefined;
  const name =
    chosen.state === "down" ? "Down" : chosen.state[0]!.toUpperCase() + chosen.state.slice(1);
  return { state: chosen.state, label: chosen.label ?? name };
}

const STATE_FALLBACK: Record<string, string> = {
  active: "#3B82F6",
  busy: "#F59E0B",
  warn: "#FB923C",
  down: "#EF4444",
  success: "#22C55E",
  disabled: "#6B7280",
};

const applyTransform = (ctx: OverlayContext, t: ItemTransform | null): void => {
  if (!t) return;
  ctx.translate(t.ox + t.tx, t.oy + t.ty);
  ctx.rotate((t.rot * Math.PI) / 180);
  ctx.scale(t.scale, t.scale);
  ctx.translate(-t.ox, -t.oy);
};

export function roundRectPath(ctx: OverlayContext, r: Rect, rad: number): void {
  ctx.beginPath();
  ctx.roundRect(r.x, r.y, r.w, r.h, rad);
}

/**
 * Service tiles and step badges over a finished engine frame. `at` is the scenario instant the
 * frame shows (for node states). The engine box under each tile is covered with the colour it
 * sits on; the tile then takes the box's opacity and transform (dimming, effects).
 */
export function paintAwsOverlay(
  ctx: OverlayContext,
  surface: Surface,
  scene: AwsScene,
  list: DisplayList | undefined,
  at: number,
  mode: AwsMode,
  background: string,
  legend?: LegendLayout,
): void {
  const { layout } = scene;
  if (layout.tiles.length === 0 && layout.badges.length === 0 && !legend) return;
  const [bx, by, bw, bh] = surface.bounds;
  const k = Math.min(surface.width / bw, surface.height / bh);
  const ox = (surface.width - bw * k) / 2 - bx * k;
  const oy = (surface.height - bh * k) / 2 - by * k;
  const pal = AWS_PALETTES[mode];
  const bodies = list
    ? nodeBodies(
        decodeDisplayList(list),
        layout.tiles.map((t) => ({ id: t.id, ...t.rect })),
        SERVICE_NODE_RADIUS,
      )
    : new Map();
  ctx.save();
  ctx.setTransform(k, 0, 0, k, ox, oy);
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
  paintContainerLabels(ctx, layout, mode, background);
  for (const t of layout.tiles) {
    const body = bodies.get(t.id);
    // the engine box is invisible in the normal state (it has the colour beneath); in another
    // state it is tinted and ringed by the engine, and the tile is drawn on it
    const surface = surfaceColor(layout, t, mode, background);
    const tinted =
      body !== undefined && body.fill >= 0 && rgbHex(body.fill) !== surface.toLowerCase();
    const under = tinted ? rgbHex(body.fill) : surface;
    ctx.save();
    applyTransform(ctx, body?.transform ?? null);
    ctx.globalAlpha = Math.min(1, Math.max(0, body?.opacity ?? 1));
    drawIcon(ctx, scene, mode === "dark" ? (t.iconDark ?? t.icon) : t.icon, t.iconBox);
    const state = nodeStateAt(scene.doc, t.id, at);
    if (state) {
      const ring =
        body && body.ring >= 0 && rgbHex(body.ring) !== surface.toLowerCase()
          ? rgbHex(body.ring)
          : (STATE_FALLBACK[state.state] ?? "#EF4444");
      // state name as a pill on the icon's top-right corner
      ctx.font = `600 10px ${AWS_FONT}`;
      const tw = ctx.measureText(state.label).width;
      const pw = tw + 10;
      const px = t.iconBox.x + t.iconBox.w - pw / 2 + 6;
      const py = t.iconBox.y - 9;
      ctx.fillStyle = ring;
      roundRectPath(ctx, { x: px, y: py, w: pw, h: 15 }, 7.5);
      ctx.fill();
      ctx.fillStyle = luminance(ring) > 0.45 ? "#111827" : "#FFFFFF";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(state.label, px + pw / 2, py + 7.5);
    }
    // label (and subtitle) centred under the icon, with a halo in the colour beneath
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    t.lineBoxes.forEach((box, i) => {
      const sub = i >= t.lines.length;
      const text = sub ? t.subtitle! : t.lines[i]!;
      ctx.font = sub
        ? `400 ${SUBTITLE_PX}px ${AWS_FONT}`
        : `${LABEL_WEIGHT} ${LABEL_PX}px ${AWS_FONT}`;
      const cx = box.x + box.w / 2;
      const cy = box.y + box.h / 2;
      ctx.strokeStyle = under;
      ctx.lineWidth = 3;
      ctx.strokeText(text, cx, cy);
      ctx.fillStyle = tinted && luminance(under) < 0.2 ? "#F2F6FF" : sub ? pal.muted : pal.text;
      ctx.fillText(text, cx, cy);
    });
    ctx.restore();
  }
  // numbered step badges
  ctx.globalAlpha = 1;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `700 ${BADGE_PX}px ${AWS_FONT}`;
  for (const b of layout.badges) {
    ctx.beginPath();
    ctx.arc(b.x, b.y, b.r, 0, 2 * Math.PI);
    ctx.fillStyle = pal.badgeFill;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = background;
    ctx.stroke();
    ctx.fillStyle = pal.badgeText;
    ctx.fillText(String(b.step), b.x, b.y + 0.5);
  }
  if (legend) paintLegend(ctx, scene, legend, mode, background);
  ctx.restore();
}

/** `paintFrame` underlay for this scene (containers), or undefined when there is nothing to draw. */
export function awsUnderlay(
  scene: AwsScene | undefined,
  mode: AwsMode,
): ((ctx: OverlayContext, k: number) => void) | undefined {
  if (!scene || scene.layout.containers.length === 0) return undefined;
  return (ctx, k) => paintContainers(ctx, scene, mode, k);
}
