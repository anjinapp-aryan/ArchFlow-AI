import {
  paintFrame,
  REF_PX,
  type BrowserText,
  type DisplayList,
  type EngineHost,
} from "@archflow/engine-host";
import {
  SERVICE_NODE_RADIUS,
  luminance,
  type Bounds,
  type EndingSummary,
  type LabelBoost,
} from "@archflow/renderer-adapter";
import { legendMetrics, type AwsIconAsset, type AwsLegendEntry } from "@archflow/aws-architecture";
import {
  AWS_FONT,
  AWS_PALETTES,
  GROUP_ICON_PX,
  awsMode,
  awsUnderlay,
  containerSurface,
  fitIcon,
  legendIcon,
  legendLayoutFor,
  nodeStateAt,
  paintAwsOverlay,
  surfaceColor,
  svgAspect,
  type AwsLayout,
  type AwsMode,
  type AwsScene,
  type AwsStyleChoice,
  type LegendView,
} from "./aws-render.ts";
import type { LegendLayout } from "@archflow/aws-architecture";
import type { Rect } from "@archflow/canonical-model";
import { browserDeflate, buildPdf, pdfPageSize, rgbaToRgb, type Deflate } from "./export-pdf.ts";
import {
  decodeDisplayList,
  nodeBodies,
  rgbHex,
  type DisplayItem,
  type ItemStroke,
  type ItemTransform,
  type PathCmd,
} from "./display-items.ts";
import { AWS_NOTICE_TEXT } from "./aws-attribution.ts";
import { contentBounds, heldNotes, labelScaler } from "./framing.ts";

/**
 * Still-image export of the current frame: PNG (rendered exactly like playback on an
 * OffscreenCanvas) and SVG (a serialisation of the engine's display list plus ArchFlow's AWS
 * containers, official icons embedded as `data:` images, and step badges). Both return a Blob
 * for download; nothing is inserted into the page and nothing is fetched. The SVG contains no
 * script, no event handler and no external reference.
 */

/** Text metrics the SVG serialiser needs (`BrowserText` provides them). */
export interface SvgText {
  measure(text: string, bold: boolean, family: string): number;
  xHeight(css: string): number;
  fontCss(bold: boolean, family: string): string;
}

export interface ImageExportRequest {
  engine: EngineHost;
  text: BrowserText;
  /** Scenario instant to draw (ms). */
  at: number;
  /** Pixels per diagram unit (PNG) / size factor of the SVG's width and height. Default 2. */
  scale?: number;
  hiddenMarkers?: ReadonlySet<string>;
  summary?: EndingSummary;
  labels?: readonly LabelBoost[];
  aws?: AwsScene;
  awsStyle?: AwsStyleChoice;
  /** Include the AWS legend below the diagram (undefined = no legend). */
  legend?: LegendView;
}

/** Margin (diagram units) around the content of an exported image. */
export const IMAGE_MARGIN = 24;
/** Largest side of an exported PNG (browsers refuse larger canvases). */
export const MAX_PNG_SIDE = 8192;

/** Bounds and pixel size of an image export. */
export function imageGeometry(
  content: Bounds,
  scale: number,
): { bounds: Bounds; width: number; height: number; scale: number } {
  const bounds: Bounds = [
    content[0] - IMAGE_MARGIN,
    content[1] - IMAGE_MARGIN,
    content[2] + 2 * IMAGE_MARGIN,
    content[3] + 2 * IMAGE_MARGIN,
  ];
  const s = Math.max(0.1, Math.min(scale, MAX_PNG_SIDE / bounds[2], MAX_PNG_SIDE / bounds[3]));
  return {
    bounds,
    width: Math.max(1, Math.round(bounds[2] * s)),
    height: Math.max(1, Math.round(bounds[3] * s)),
    scale: s,
  };
}

/** The frame at `req.at` rendered on an offscreen canvas (shared by PNG and PDF). */
async function renderStill(
  req: ImageExportRequest,
  maxPixels?: number,
): Promise<{ canvas: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D; scale: number }> {
  const info = req.engine.loaded;
  if (!info) throw new Error("Nothing to export: no animation is loaded.");
  await req.aws?.ready;
  const content = contentBounds(info.bounds, req.aws, req.legend);
  let g = imageGeometry(content, req.scale ?? 2);
  if (maxPixels !== undefined && g.width * g.height > maxPixels)
    g = imageGeometry(content, g.scale * Math.sqrt(maxPixels / (g.width * g.height)));
  const canvas = new OffscreenCanvas(g.width, g.height);
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("Canvas 2D is not available for export.");
  const background = info.background || "#0a111f";
  const mode = awsMode(background, req.awsStyle);
  const underlay = awsUnderlay(req.aws, mode);
  const list = req.engine.frame(req.at);
  const labelScale = labelScaler(req.labels ?? []);
  paintFrame(
    ctx,
    list,
    {
      width: g.width,
      height: g.height,
      bounds: g.bounds,
      background,
      ...(req.hiddenMarkers ? { hiddenMarkers: req.hiddenMarkers } : {}),
      heldNotes: heldNotes(req.summary, req.at),
      ...(labelScale ? { labelScale } : {}),
      ...(underlay ? { underlay } : {}),
    },
    req.text,
  );
  const surface = { width: g.width, height: g.height, bounds: g.bounds };
  if (req.aws)
    paintAwsOverlay(
      ctx,
      surface,
      req.aws,
      list,
      req.at,
      mode,
      background,
      legendLayoutFor(req.aws, info.bounds, req.legend),
    );
  return { canvas, ctx, scale: g.scale };
}

/** PNG of the frame at `req.at`, the whole diagram at `req.scale` pixels per unit. */
export async function exportPng(req: ImageExportRequest): Promise<Blob> {
  const { canvas } = await renderStill(req);
  return canvas.convertToBlob({ type: "image/png" });
}

/** Largest raster of a PDF export (pixels): 12 megapixels is 36 MB of RGB before compression. */
export const PDF_MAX_PIXELS = 12_000_000;

/**
 * PDF of the frame at `req.at`: one page, sized like the diagram (and legend) in points, showing
 * the same raster as the PNG export (at most `PDF_MAX_PIXELS`). It is a raster PDF, not vector.
 */
export async function exportPdf(
  req: ImageExportRequest,
  options: { title?: string; deflate?: Deflate } = {},
): Promise<Blob> {
  const { canvas, ctx, scale } = await renderStill(req, PDF_MAX_PIXELS);
  const px = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const page = pdfPageSize(canvas.width, canvas.height, scale);
  const bytes = await buildPdf(
    { width: canvas.width, height: canvas.height, rgb: rgbaToRgb(px.data) },
    {
      pageWidth: page.width,
      pageHeight: page.height,
      deflate: options.deflate ?? browserDeflate,
      ...(options.title !== undefined ? { title: options.title } : {}),
      ...(req.aws ? { subject: AWS_NOTICE_TEXT } : {}),
    },
  );
  return new Blob([bytes as BlobPart], { type: "application/pdf" });
}

/** SVG of the frame at `req.at` (whole diagram). */
export async function exportSvg(req: ImageExportRequest): Promise<Blob> {
  const info = req.engine.loaded;
  if (!info) throw new Error("Nothing to export: no animation is loaded.");
  await req.aws?.ready;
  const g = imageGeometry(contentBounds(info.bounds, req.aws, req.legend), req.scale ?? 1);
  const legend = legendLayoutFor(req.aws, info.bounds, req.legend);
  const svg = renderSvg(req.engine.frame(req.at), {
    bounds: g.bounds,
    width: g.width,
    height: g.height,
    background: info.background || "#0a111f",
    text: req.text,
    at: req.at,
    ...(req.hiddenMarkers ? { hiddenMarkers: req.hiddenMarkers } : {}),
    heldNotes: heldNotes(req.summary, req.at),
    ...(req.aws ? { aws: req.aws } : {}),
    ...(req.awsStyle ? { awsStyle: req.awsStyle } : {}),
    ...(legend ? { legend } : {}),
  });
  return new Blob([svg], { type: "image/svg+xml" });
}

// --- SVG serialisation (pure) ----------------------------------------------------------------

export interface SvgOptions {
  bounds: Bounds;
  width: number;
  height: number;
  background: string;
  text: SvgText;
  /** Scenario instant (node states of AWS tiles). */
  at: number;
  hiddenMarkers?: ReadonlySet<string>;
  heldNotes?: readonly { x: number; y: number }[];
  aws?: Pick<AwsScene, "doc" | "layout">;
  awsStyle?: AwsStyleChoice;
  /** Legend placed outside the diagram (see `legendLayoutFor`). */
  legend?: LegendLayout;
}

const FONT_STACK =
  'system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", "Helvetica Neue", Arial, sans-serif';

/** Escape text for XML content and attribute values. */
export const xml = (s: string): string =>
  s.replace(/[<>&"']/g, (c) =>
    c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === "&" ? "&amp;" : c === '"' ? "&quot;" : "&apos;",
  );

/** Numbers: short, deterministic, never exponent notation. */
const n = (v: number): string => {
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? "0" : String(r);
};

const rgba = (rgb: number, alpha: number): string => {
  const hex = rgbHex(rgb);
  return alpha >= 1 ? hex : `rgba(${(rgb >> 16) & 255},${(rgb >> 8) & 255},${rgb & 255},${alpha})`;
};

/** Base64 of a string's UTF-8 bytes (browser and Node). */
export function base64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const pathD = (cmds: readonly PathCmd[]): string =>
  cmds
    .map((c) =>
      c[0] === 0
        ? `M${n(c[1]!)} ${n(c[2]!)}`
        : c[0] === 1
          ? `L${n(c[1]!)} ${n(c[2]!)}`
          : c[0] === 2
            ? `Q${n(c[1]!)} ${n(c[2]!)} ${n(c[3]!)} ${n(c[4]!)}`
            : c[0] === 3
              ? `C${n(c[1]!)} ${n(c[2]!)} ${n(c[3]!)} ${n(c[4]!)} ${n(c[5]!)} ${n(c[6]!)}`
              : "Z",
    )
    .join("");

/** Rounded rectangle path exactly as the painter draws it (radius clamped to half a side). */
function roundedRectD(x: number, y: number, w: number, h: number, r: number): string {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  if (r <= 0) return `M${n(x)} ${n(y)}H${n(x + w)}V${n(y + h)}H${n(x)}Z`;
  return (
    `M${n(x + r)} ${n(y)}H${n(x + w - r)}A${n(r)} ${n(r)} 0 0 1 ${n(x + w)} ${n(y + r)}` +
    `V${n(y + h - r)}A${n(r)} ${n(r)} 0 0 1 ${n(x + w - r)} ${n(y + h)}` +
    `H${n(x + r)}A${n(r)} ${n(r)} 0 0 1 ${n(x)} ${n(y + h - r)}` +
    `V${n(y + r)}A${n(r)} ${n(r)} 0 0 1 ${n(x + r)} ${n(y)}Z`
  );
}

function ellipseD(cx: number, cy: number, rx: number, ry: number): string {
  return (
    `M${n(cx - rx)} ${n(cy)}A${n(rx)} ${n(ry)} 0 1 0 ${n(cx + rx)} ${n(cy)}` +
    `A${n(rx)} ${n(ry)} 0 1 0 ${n(cx - rx)} ${n(cy)}Z`
  );
}

function arcD(cx: number, cy: number, r: number, startDeg: number, sweepDeg: number): string {
  const pt = (deg: number): string => {
    const a = (deg * Math.PI) / 180;
    return `${n(cx + r * Math.cos(a))} ${n(cy + r * Math.sin(a))}`;
  };
  // canvas y points down: a positive sweep is clockwise on screen, SVG sweep-flag 1
  const flag = sweepDeg >= 0 ? 1 : 0;
  if (Math.abs(sweepDeg) >= 359.999) {
    const half = startDeg + sweepDeg / 2;
    return `M${pt(startDeg)}A${n(r)} ${n(r)} 0 1 ${flag} ${pt(half)}A${n(r)} ${n(r)} 0 1 ${flag} ${pt(startDeg + sweepDeg)}`;
  }
  const large = Math.abs(sweepDeg) > 180 ? 1 : 0;
  return `M${pt(startDeg)}A${n(r)} ${n(r)} 0 ${large} ${flag} ${pt(startDeg + sweepDeg)}`;
}

const transformAttr = (t: ItemTransform | null): string =>
  t
    ? ` transform="translate(${n(t.ox + t.tx)} ${n(t.oy + t.ty)}) rotate(${n(t.rot)}) scale(${n(t.scale)}) translate(${n(-t.ox)} ${n(-t.oy)})"`
    : "";

/** Stroke attributes with the painter's Qt pen semantics (width 0 = one device pixel). */
function strokeAttrs(s: ItemStroke, alpha: number, extra: number, deviceScale: number): string {
  const base = s.width;
  const w = base + extra;
  let a = ` fill="none" stroke="${rgba(s.color, alpha)}" stroke-width="${n(w > 0 ? w : 1 / deviceScale)}" stroke-linecap="${s.round ? "round" : "butt"}" stroke-linejoin="round"`;
  if (s.dash.length && base > 0) {
    const f = w / base;
    a += ` stroke-dasharray="${s.dash.map((d) => n(Math.max(0.01 * base, d) * f)).join(" ")}" stroke-dashoffset="${n(s.offset * f)}"`;
  }
  return a;
}

/** One painted shape (`d`) with the painter's shadow / glow passes, fill and stroke. */
function paintShape(d: string, it: DisplayItem, fill: number, deviceScale: number): string {
  let out = "";
  if (it.effect === 1) {
    out += `<g transform="translate(0 3)">`;
    for (const w of [7, 4, 1.5])
      out += `<path d="${d}" fill="none" stroke="rgba(0,0,0,0.063)" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;
    if (fill >= 0) out += `<path d="${d}" fill="rgba(0,0,0,0.157)" fill-rule="evenodd"/>`;
    out += `</g>`;
  } else if (it.effect === 2) {
    if (it.stroke) {
      out += `<path d="${d}"${strokeAttrs(it.stroke, 0.12, 8, deviceScale)}/>`;
      out += `<path d="${d}"${strokeAttrs(it.stroke, 0.22, 4, deviceScale)}/>`;
    } else if (fill >= 0) {
      for (const w of [8, 4])
        out += `<path d="${d}" fill="none" stroke="${rgba(fill, 0.18)}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;
    }
  }
  if (fill >= 0) out += `<path d="${d}" fill="${rgba(fill, 1)}" fill-rule="evenodd"/>`;
  if (it.stroke) out += `<path d="${d}"${strokeAttrs(it.stroke, 1, 0, deviceScale)}/>`;
  return out;
}

const markerKey = (x: number, y: number): string => `${Math.round(x * 4)},${Math.round(y * 4)}`;

/** Engine display list as SVG elements (world coordinates), mirroring `paintFrame`. */
export function displayListSvg(
  list: DisplayList,
  opts: Pick<SvgOptions, "text" | "hiddenMarkers" | "heldNotes"> & { deviceScale: number },
  defs: string[],
): string {
  const items = decodeDisplayList(list);
  const near = (a: number, b: number): boolean => Math.abs(a - b) < 0.01;
  const held = opts.heldNotes ?? [];
  const isHeld = (it: DisplayItem): boolean =>
    held.some(
      (h) =>
        (it.tag === 1 && near(it.x, h.x) && near(it.y, h.y) && near(it.h, 30)) ||
        (it.tag === 5 && near(it.x, h.x + 14) && near(it.y, h.y + 19)),
    );
  let out = "";
  for (const it of items) {
    let body = "";
    switch (it.tag) {
      case 1:
        body = paintShape(
          roundedRectD(it.x, it.y, it.w, it.h, it.r),
          it,
          it.fill,
          opts.deviceScale,
        );
        break;
      case 2:
        if (
          opts.hiddenMarkers &&
          opts.hiddenMarkers.size > 0 &&
          it.rx === 4 &&
          it.ry === 4 &&
          opts.hiddenMarkers.has(markerKey(it.cx, it.cy))
        )
          continue;
        body = paintShape(
          ellipseD(it.cx, it.cy, Math.abs(it.rx), Math.abs(it.ry)),
          it,
          it.fill,
          opts.deviceScale,
        );
        break;
      case 3:
        body = paintShape(pathD(it.path), it, it.fill, opts.deviceScale);
        break;
      case 4:
        body = paintShape(
          arcD(it.cx, it.cy, Math.abs(it.r), it.start, it.sweep),
          it,
          -1,
          opts.deviceScale,
        );
        break;
      case 5: {
        if (!it.text || it.size <= 0) continue;
        const css = opts.text.fontCss(it.bold, it.family);
        const k = it.size / REF_PX;
        const w = opts.text.measure(it.text, it.bold, it.family) * k;
        let x = it.x;
        let y = it.y;
        if (it.align === 1) x -= w / 2;
        else if (it.align === 2) x -= w;
        if (it.valign === 1) y += (opts.text.xHeight(css) * k) / 2;
        const family = it.family
          ? `${xml(`"${it.family.replace(/["\\]/g, "")}"`)}, ${xml(FONT_STACK)}`
          : xml(FONT_STACK);
        const halo = it.halo
          ? ` stroke="${rgba(it.halo.color, 1)}" stroke-width="${n(it.halo.width)}" stroke-linejoin="round" stroke-linecap="round" paint-order="stroke"`
          : "";
        body = `<text x="${n(x)}" y="${n(y)}" font-family="${family}" font-size="${n(it.size)}"${it.bold ? ' font-weight="bold"' : ""} fill="${rgba(it.fill >= 0 ? it.fill : 0xffffff, 1)}"${halo} xml:space="preserve">${xml(it.text)}</text>`;
        break;
      }
    }
    const alpha = isHeld(it) ? 1 : Math.min(1, Math.max(0, it.opacity));
    let clip = "";
    if (it.clip) {
      const id = `c${defs.length}`;
      defs.push(`<clipPath id="${id}"><path d="${pathD(it.clip)}"/></clipPath>`);
      clip = ` clip-path="url(#${id})"`;
    }
    const attrs = `${transformAttr(it.transform)}${clip}${alpha < 1 ? ` opacity="${n(alpha)}"` : ""}`;
    out += attrs ? `<g${attrs}>${body}</g>` : body;
  }
  return out;
}

const imageEl = (
  asset: AwsIconAsset,
  box: { x: number; y: number; w: number; h: number },
): string => {
  const r = fitIcon(box, svgAspect(asset.svg));
  return `<image x="${n(r.x)}" y="${n(r.y)}" width="${n(r.w)}" height="${n(r.h)}" preserveAspectRatio="xMidYMid meet" href="data:image/svg+xml;base64,${base64Utf8(asset.svg)}"/>`;
};

const dashArray = (line: "solid" | "dashed" | "dotted"): string =>
  line === "dashed"
    ? ' stroke-dasharray="6 4"'
    : line === "dotted"
      ? ' stroke-dasharray="0.5 3.5" stroke-linecap="round"'
      : "";

/** AWS containers as SVG (outer first). */
export function containersSvg(layout: AwsLayout, mode: AwsMode): string {
  let out = "";
  for (const c of layout.containers) {
    const s = c.style;
    const stroke = mode === "light" ? s.stroke : s.strokeDark;
    const fill = mode === "light" ? s.fill : s.fillDark;
    const { x, y, w, h } = c.frame;
    const icon = mode === "dark" ? (c.iconDark ?? c.icon) : c.icon;
    out += `<g data-aws-group="${xml(c.kind)}" data-group="${xml(c.id)}">`;
    out += `<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" fill="${fill ?? "none"}" stroke="${stroke}" stroke-width="1.25"${dashArray(s.line)}/>`;
    if (icon) out += imageEl(icon, { x, y, w: GROUP_ICON_PX, h: GROUP_ICON_PX });
    out += `</g>`;
  }
  return out;
}

/** A colour that is safe to write into an attribute: exactly #rrggbb, otherwise the fallback. */
export function safeHexColor(value: string, fallback: string): string {
  return /^#[0-9a-fA-F]{6}$/.test(value) ? value : fallback;
}

/** AWS service tiles and step badges as SVG (over the engine frame). */
export function tilesSvg(
  scene: Pick<AwsScene, "doc" | "layout">,
  list: DisplayList,
  at: number,
  mode: AwsMode,
  backgroundColor: string,
): string {
  const background = safeHexColor(backgroundColor, mode === "dark" ? "#16191F" : "#FFFFFF");
  const { layout } = scene;
  const pal = AWS_PALETTES[mode];
  const bodies = nodeBodies(
    decodeDisplayList(list),
    layout.tiles.map((t) => ({ id: t.id, ...t.rect })),
    SERVICE_NODE_RADIUS,
  );
  let out = "";
  // container labels over the connectors, with a halo in the colour beneath
  for (const c of layout.containers) {
    const text = mode === "light" ? c.style.text : c.style.textDark;
    const halo = containerSurface(layout, c, mode, background);
    out += `<text data-group-label="${xml(c.id)}" x="${n(c.labelBox.x)}" y="${n(c.labelBox.y + c.labelBox.h / 2)}" dominant-baseline="central" font-family="${xml(AWS_FONT)}" font-size="12.5" fill="${text}" stroke="${halo}" stroke-width="4" stroke-linejoin="round" paint-order="stroke" xml:space="preserve">${xml(c.text)}</text>`;
  }
  for (const t of layout.tiles) {
    const body = bodies.get(t.id);
    const surface = surfaceColor(layout, t, mode, background);
    const tinted =
      body !== undefined && body.fill >= 0 && rgbHex(body.fill) !== surface.toLowerCase();
    const under = tinted ? rgbHex(body.fill) : surface;
    const tr = transformAttr(body?.transform ?? null);
    const alpha = Math.min(1, Math.max(0, body?.opacity ?? 1));
    out += `<g data-aws-service="${xml(t.service)}" data-node="${xml(t.id)}"${tr}>`;
    out += `<g${alpha < 1 ? ` opacity="${n(alpha)}"` : ""}>`;
    const icon = mode === "dark" ? (t.iconDark ?? t.icon) : t.icon;
    if (icon) out += imageEl(icon, t.iconBox);
    const state = nodeStateAt(scene.doc, t.id, at);
    if (state) {
      const ring =
        body && body.ring >= 0 && rgbHex(body.ring) !== surface.toLowerCase()
          ? rgbHex(body.ring)
          : "#EF4444";
      const b = t.iconBox;
      const pw = state.label.length * 6 + 10;
      const px = b.x + b.w - pw / 2 + 6;
      out += `<rect x="${n(px)}" y="${n(b.y - 9)}" width="${n(pw)}" height="15" rx="7.5" fill="${ring}"/>`;
      out += `<text x="${n(px + pw / 2)}" y="${n(b.y - 1.5)}" text-anchor="middle" dominant-baseline="central" font-family="${xml(AWS_FONT)}" font-size="10" font-weight="600" fill="#FFFFFF">${xml(state.label)}</text>`;
    }
    const textColor = (sub: boolean): string =>
      tinted && luminance(under) < 0.2 ? "#F2F6FF" : sub ? pal.muted : pal.text;
    t.lineBoxes.forEach((box, i) => {
      const sub = i >= t.lines.length;
      out += `<text x="${n(box.x + box.w / 2)}" y="${n(box.y + box.h / 2)}" text-anchor="middle" dominant-baseline="central" font-family="${xml(AWS_FONT)}" font-size="${sub ? "10.5" : "12"}" fill="${textColor(sub)}" stroke="${under}" stroke-width="3" stroke-linejoin="round" paint-order="stroke" xml:space="preserve">${xml(sub ? t.subtitle! : t.lines[i]!)}</text>`;
    });
    out += `</g></g>`;
  }
  for (const b of layout.badges) {
    out += `<g data-step="${b.step}"><circle cx="${n(b.x)}" cy="${n(b.y)}" r="${n(b.r)}" fill="${pal.badgeFill}" stroke="${background}" stroke-width="1.5"/>`;
    out += `<text x="${n(b.x)}" y="${n(b.y + 0.5)}" text-anchor="middle" dominant-baseline="central" font-family="${xml(AWS_FONT)}" font-size="11.5" font-weight="bold" fill="${pal.badgeText}">${b.step}</text></g>`;
  }
  return out;
}

const SVG_TONES: Readonly<Record<string, string>> = { monitoring: "#2dd4bf", response: "#94a3b8" };

function legendSample(e: AwsLegendEntry, s: Rect, mode: AwsMode, background: string): string {
  const pal = AWS_PALETTES[mode];
  const cy = s.y + s.h / 2;
  if (e.kind === "service") {
    const icon = legendIcon(e, mode);
    return icon ? imageEl(icon, s) : "";
  }
  if (e.kind === "connection") {
    if (e.connection === "step")
      return (
        `<circle cx="${n(s.x + s.w / 2)}" cy="${n(cy)}" r="${n(Math.min(10, s.h / 2))}" fill="${pal.badgeFill}" stroke="${background}" stroke-width="1.5"/>` +
        `<text x="${n(s.x + s.w / 2)}" y="${n(cy + 0.5)}" text-anchor="middle" dominant-baseline="central" font-family="${xml(AWS_FONT)}" font-size="${n(Math.min(10, s.h / 2) * 1.1)}" font-weight="bold" fill="${pal.badgeText}">1</text>`
      );
    const color = SVG_TONES[e.connection ?? ""] ?? pal.text;
    const x1 = s.x + s.w - 7;
    const open = e.connection === "monitoring" || e.connection === "response";
    let out = `<line x1="${n(s.x + 1)}" y1="${n(cy)}" x2="${n(x1)}" y2="${n(cy)}" stroke="${color}" stroke-width="${e.connection === "monitoring" ? 1.5 : 2}"${dashArray(e.line ?? "solid")}/>`;
    if (e.arrow === true)
      out += `<path d="M${n(x1 + 7)} ${n(cy)}L${n(x1)} ${n(cy - 4)}L${n(x1)} ${n(cy + 4)}Z" fill="${open ? "none" : color}" stroke="${color}" stroke-width="1.5" stroke-linejoin="round"/>`;
    if (e.connection === "traffic")
      out += `<circle cx="${n(s.x + s.w * 0.4)}" cy="${n(cy)}" r="3.5" fill="${pal.badgeFill}"/>`;
    return out;
  }
  if (!e.swatch) return "";
  const dark = mode === "dark";
  const fill = dark ? e.swatch.fillDark : e.swatch.fill;
  const stroke = dark ? e.swatch.strokeDark : e.swatch.stroke;
  const icon = legendIcon(e, mode);
  return (
    `<rect x="${n(s.x)}" y="${n(s.y)}" width="${n(s.w)}" height="${n(s.h)}" fill="${fill ?? "none"}" stroke="${stroke}" stroke-width="1.25"${dashArray(e.swatch.line)}/>` +
    (icon ? imageEl(icon, { x: s.x + 2, y: s.y + 2, w: s.h - 4, h: s.h - 4 }) : "")
  );
}

/** The AWS legend as SVG elements: panel, title, headings and one group per entry. */
export function legendSvg(legend: LegendLayout, mode: AwsMode, backgroundColor: string): string {
  const background = safeHexColor(backgroundColor, mode === "dark" ? "#16191F" : "#FFFFFF");
  const pal = AWS_PALETTES[mode];
  const m = legendMetrics(legend.compact);
  const { rect } = legend;
  const font = `font-family="${xml(AWS_FONT)}"`;
  let out = `<rect x="${n(rect.x)}" y="${n(rect.y)}" width="${n(rect.w)}" height="${n(rect.h)}" fill="${background}" stroke="${pal.muted}" stroke-width="1"/>`;
  out += `<text x="${n(legend.title.box.x)}" y="${n(legend.title.box.y + legend.title.box.h / 2)}" dominant-baseline="central" ${font} font-size="${m.titlePx}" font-weight="bold" fill="${pal.text}">${xml(legend.title.text)}</text>`;
  for (const h of legend.headings)
    out += `<text x="${n(h.box.x)}" y="${n(h.box.y + h.box.h * (h.level === 1 ? 0.62 : 0.55))}" dominant-baseline="central" ${font} font-size="${h.level === 1 ? m.h1Px : m.h2Px}" font-weight="${h.level === 1 ? "bold" : "600"}" fill="${h.level === 1 ? pal.text : pal.muted}">${xml(h.text)}</text>`;
  for (const it of legend.items) {
    const e = it.entry;
    out += `<g data-legend="${xml(e.id)}">${legendSample(e, it.sample, mode, background)}`;
    out += `<text x="${n(it.labelBox.x)}" y="${n(it.labelBox.y + it.labelBox.h / 2)}" dominant-baseline="central" ${font} font-size="${m.labelPx}" fill="${pal.text}" xml:space="preserve">${xml(it.text)}</text></g>`;
  }
  return out;
}

/** A complete standalone SVG document of one frame. */
export function renderSvg(list: DisplayList, o: SvgOptions): string {
  const [bx, by, bw, bh] = o.bounds;
  const deviceScale = Math.min(o.width / bw, o.height / bh);
  const mode = awsMode(o.background, o.awsStyle);
  const defs: string[] = [];
  const engine = displayListSvg(
    list,
    {
      text: o.text,
      deviceScale,
      ...(o.hiddenMarkers ? { hiddenMarkers: o.hiddenMarkers } : {}),
      ...(o.heldNotes ? { heldNotes: o.heldNotes } : {}),
    },
    defs,
  );
  const containers = o.aws ? containersSvg(o.aws.layout, mode) : "";
  const tiles = o.aws ? tilesSvg(o.aws, list, o.at, mode, o.background) : "";
  const legend = o.aws && o.legend ? legendSvg(o.legend, mode, o.background) : "";
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" width="${o.width}" height="${o.height}" viewBox="${n(bx)} ${n(by)} ${n(bw)} ${n(bh)}">` +
    (o.aws ? `<metadata data-aws-notice="true">${xml(AWS_NOTICE_TEXT)}</metadata>` : "") +
    (defs.length ? `<defs>${defs.join("")}</defs>` : "") +
    `<rect x="${n(bx)}" y="${n(by)}" width="${n(bw)}" height="${n(bh)}" fill="${xml(o.background)}"/>` +
    (containers ? `<g id="aws-containers">${containers}</g>` : "") +
    `<g id="engine">${engine}</g>` +
    (tiles ? `<g id="aws-services">${tiles}</g>` : "") +
    (legend ? `<g id="aws-legend">${legend}</g>` : "") +
    `</svg>\n`
  );
}
