import type { CanonicalDocument, Point, Rect, Story } from "@archflow/canonical-model";
import {
  drawnPath,
  storyAt,
  storyDuration,
  type Bounds,
  type StoryFrame,
} from "@archflow/renderer-adapter";

/**
 * What is painted on top of an engine frame: outlines, the chapter title and captions. Playback
 * and video export call the same functions with the target's own pixel size, never the screen's
 * pixel ratio, so a story looks the same in both.
 */

export type OverlayContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export interface Surface {
  width: number;
  height: number;
  /** World rectangle the painter fitted into the surface. */
  bounds: Bounds;
}

/** The painter's mapping: world bounds letterboxed into the surface, centred. */
function mapping({ width, height, bounds }: Surface): { k: number; ox: number; oy: number } {
  const [bx, by, bw, bh] = bounds;
  const k = Math.min(width / bw, height / bh);
  return { k, ox: (width - bw * k) / 2 - bx * k, oy: (height - bh * k) / 2 - by * k };
}

/** Amber outlines around components and along connectors, readable on light and dark themes. */
export function drawOutlines(
  ctx: OverlayContext,
  surface: Surface,
  rects: readonly Rect[],
  paths: readonly (readonly Point[])[],
  scale: number,
): void {
  if (rects.length === 0 && paths.length === 0) return;
  const { k, ox, oy } = mapping(surface);
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0); // the painter leaves its world transform set
  ctx.globalAlpha = 1;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  for (const pass of [
    { color: "rgba(255, 200, 61, 0.28)", width: 9 * scale },
    // dark under-stroke keeps the amber outline visible on light animation themes
    { color: "rgba(27, 20, 0, 0.9)", width: 5 * scale },
    { color: "#ffc83d", width: 2.5 * scale },
  ]) {
    ctx.strokeStyle = pass.color;
    ctx.lineWidth = pass.width;
    for (const r of rects) {
      const m = 6 * scale;
      ctx.beginPath();
      ctx.roundRect(
        r.x * k + ox - m,
        r.y * k + oy - m,
        r.w * k + 2 * m,
        r.h * k + 2 * m,
        10 * scale,
      );
      ctx.stroke();
    }
    for (const pts of paths) {
      ctx.beginPath();
      pts.forEach((p, i) =>
        i ? ctx.lineTo(p.x * k + ox, p.y * k + oy) : ctx.moveTo(p.x * k + ox, p.y * k + oy),
      );
      ctx.stroke();
    }
  }
  ctx.restore();
}

/**
 * Greedy word wrap. A word wider than the line is split; text beyond `maxLines` ends with an
 * ellipsis.
 */
export function wrapText(
  text: string,
  maxWidth: number,
  measure: (s: string) => number,
  maxLines = 4,
): string[] {
  const lines: string[] = [];
  let line = "";
  for (let word of text.split(/\s+/).filter(Boolean)) {
    const joined = line ? `${line} ${word}` : word;
    if (measure(joined) <= maxWidth) {
      line = joined;
      continue;
    }
    if (line) lines.push(line);
    while (measure(word) > maxWidth && word.length > 1) {
      let n = word.length - 1;
      while (n > 1 && measure(word.slice(0, n)) > maxWidth) n--;
      lines.push(word.slice(0, n));
      word = word.slice(n);
    }
    line = word;
  }
  if (line) lines.push(line);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  let last = kept[maxLines - 1]!;
  while (last && measure(`${last}…`) > maxWidth) last = last.slice(0, -1);
  kept[maxLines - 1] = `${last}…`;
  return kept;
}

const FONT = "system-ui, -apple-system, Segoe UI, Roboto, sans-serif";

/** Text size for a surface: follows the frame, so a 4K video reads like the preview. */
export const captionPx = (width: number, height: number): number =>
  Math.max(11, Math.round(Math.min(height * 0.03, width / 34)));

interface Box {
  lines: string[];
  w: number;
  h: number;
}

function measureBox(ctx: OverlayContext, text: string, px: number, maxEm: number): Box {
  ctx.font = `500 ${px}px ${FONT}`;
  const lines = wrapText(text, maxEm * px, (s) => ctx.measureText(s).width);
  const widest = Math.max(0, ...lines.map((l) => ctx.measureText(l).width));
  return { lines, w: widest + 1.4 * px, h: lines.length * 1.35 * px + 0.9 * px };
}

function paintBox(ctx: OverlayContext, box: Box, x: number, y: number, px: number): void {
  ctx.fillStyle = "rgba(8, 12, 22, 0.88)";
  ctx.strokeStyle = "rgba(255, 255, 255, 0.28)";
  ctx.lineWidth = Math.max(1, px / 16);
  ctx.beginPath();
  ctx.roundRect(x, y, box.w, box.h, px * 0.45);
  ctx.fill();
  ctx.stroke();
  ctx.font = `500 ${px}px ${FONT}`;
  ctx.fillStyle = "#f4f7ff";
  box.lines.forEach((l, i) => ctx.fillText(l, x + 0.7 * px, y + 0.45 * px + 1.35 * px * (i + 0.5)));
}

/** Highlights, chapter heading, captions and callouts of one story instant. */
export function paintStoryOverlay(
  ctx: OverlayContext,
  surface: Surface,
  doc: CanonicalDocument,
  frame: StoryFrame,
  chapters: number,
): void {
  const { width, height } = surface;
  const rects = doc.diagram.nodes.filter((n) => frame.highlight.nodes.includes(n.id));
  const paths = doc.diagram.edges
    .filter((e) => frame.highlight.edges.includes(e.id))
    .map((e) => drawnPath(doc, e).pts);
  const px = captionPx(width, height);
  drawOutlines(ctx, surface, rects, paths, px / 22);

  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  const margin = Math.round(px * 0.9);
  const heading = measureBox(
    ctx,
    `${frame.index + 1} / ${chapters}  ·  ${frame.chapter.title || "Untitled chapter"}`,
    px,
    28,
  );
  paintBox(ctx, heading, margin, margin, px);

  const { k, ox, oy } = mapping(surface);
  const clamp = (v: number, max: number): number => Math.max(margin, Math.min(v, max - margin));
  let top = margin + heading.h + px * 0.4;
  let bottom = height - margin;
  for (const c of frame.captions) {
    const node =
      c.nodeId === undefined ? undefined : doc.diagram.nodes.find((n) => n.id === c.nodeId);
    const box = measureBox(ctx, c.text, px, node ? 16 : 28);
    if (box.lines.length === 0) continue;
    if (node) {
      const above = node.y * k + oy - box.h - px * 0.6;
      const y = above >= margin ? above : (node.y + node.h) * k + oy + px * 0.6;
      paintBox(
        ctx,
        box,
        clamp((node.x + node.w / 2) * k + ox - box.w / 2, width - box.w),
        clamp(y, height - box.h),
        px,
      );
    } else if (c.position === "top") {
      paintBox(ctx, box, (width - box.w) / 2, top, px);
      top += box.h + px * 0.4;
    } else {
      bottom -= box.h;
      paintBox(ctx, box, (width - box.w) / 2, bottom, px);
      bottom -= px * 0.4;
    }
  }
  ctx.restore();
}

/** A story as a timeline over the animation, used by the player and the exporter alike. */
export interface Timeline {
  durationMs: number;
  /** Instant of the animation shown at timeline instant `t`. */
  scenarioTime(t: number): number;
  overlay(ctx: OverlayContext, surface: Surface, t: number): void;
}

export function storyTimeline(
  doc: CanonicalDocument,
  story: Story,
  scenarioDurationMs: number,
): Timeline {
  return {
    durationMs: storyDuration(story),
    scenarioTime: (t) => storyAt(story, t, scenarioDurationMs)?.scenarioMs ?? 0,
    overlay: (ctx, surface, t) => {
      const frame = storyAt(story, t, scenarioDurationMs);
      if (frame) paintStoryOverlay(ctx, surface, doc, frame, story.chapters.length);
    },
  };
}
