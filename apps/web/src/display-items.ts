import type { DisplayList } from "@archflow/engine-host";

/**
 * Structured reading of the engine's flat display list (the same format `paintFrame` decodes,
 * upstream `src/Engine/FrameBuffer.hpp`). Used by the AWS overlay (to follow a service node's
 * opacity, transform and state colours) and by the SVG export. Pure: no DOM.
 */

/** Path command: [0, x, y] move, [1, x, y] line, [2, cx, cy, x, y] quad, [3, ...6] cubic, [4] close. */
export type PathCmd = number[];

export interface ItemStroke {
  color: number;
  width: number;
  round: boolean;
  offset: number;
  dash: number[];
}

export interface ItemTransform {
  ox: number;
  oy: number;
  rot: number;
  scale: number;
  tx: number;
  ty: number;
}

interface ItemBase {
  opacity: number;
  /** 0 none, 1 shadow, 2 glow. */
  effect: number;
  /** RGB integer or -1 for none. */
  fill: number;
  stroke: ItemStroke | null;
  transform: ItemTransform | null;
  clip: PathCmd[] | null;
}

export type DisplayItem =
  | (ItemBase & { tag: 1; x: number; y: number; w: number; h: number; r: number })
  | (ItemBase & { tag: 2; cx: number; cy: number; rx: number; ry: number })
  | (ItemBase & { tag: 3; path: PathCmd[] })
  | (ItemBase & { tag: 4; cx: number; cy: number; r: number; start: number; sweep: number })
  | (ItemBase & {
      tag: 5;
      x: number;
      y: number;
      text: string;
      size: number;
      bold: boolean;
      family: string;
      /** 0 left, 1 centre, 2 right. */
      align: number;
      /** 0 baseline, 1 middle. */
      valign: number;
      halo: { color: number; width: number } | null;
    });

const decoder = new TextDecoder();

/** Decode every item of a display list, in drawing order. */
export function decodeDisplayList(list: DisplayList): DisplayItem[] {
  const data = list.data;
  const out: DisplayItem[] = [];
  if (data.length < 2) return out;
  let pos = 2;
  const readPath = (): PathCmd[] => {
    const n = data[pos++]!;
    const cmds: PathCmd[] = [];
    for (let i = 0; i < n; i++) {
      const op = data[pos++]!;
      const len = op === 0 || op === 1 ? 2 : op === 2 ? 4 : op === 3 ? 6 : 0;
      const cmd = [op <= 3 ? op : 4];
      for (let j = 0; j < len; j++) cmd.push(data[pos++]!);
      cmds.push(cmd);
    }
    return cmds;
  };
  const readStroke = (): ItemStroke => {
    const s: ItemStroke = {
      color: data[pos++]!,
      width: data[pos++]!,
      round: data[pos++] !== 0,
      offset: data[pos++]!,
      dash: [],
    };
    const n = data[pos++]!;
    for (let i = 0; i < n; i++) s.dash.push(data[pos++]!);
    return s;
  };
  const readString = (): string => {
    const off = data[pos++]!;
    const len = data[pos++]!;
    return len > 0 ? decoder.decode(list.strings.subarray(off, off + len)) : "";
  };
  const count = data[1]!;
  for (let i = 0; i < count; i++) {
    const tag = data[pos++]!;
    const opacity = data[pos++]!;
    const effect = data[pos++]!;
    const flags = data[pos++]!;
    const fill = flags & 1 ? data[pos++]! : -1;
    const stroke = flags & 2 ? readStroke() : null;
    let transform: ItemTransform | null = null;
    if (flags & 4) {
      transform = {
        ox: data[pos]!,
        oy: data[pos + 1]!,
        rot: data[pos + 2]!,
        scale: data[pos + 3]!,
        tx: data[pos + 4]!,
        ty: data[pos + 5]!,
      };
      pos += 6;
    }
    const clip = flags & 8 ? readPath() : null;
    const base = { opacity, effect, fill, stroke, transform, clip };
    switch (tag) {
      case 1:
        out.push({
          ...base,
          tag: 1,
          x: data[pos]!,
          y: data[pos + 1]!,
          w: data[pos + 2]!,
          h: data[pos + 3]!,
          r: data[pos + 4]!,
        });
        pos += 5;
        break;
      case 2:
        out.push({
          ...base,
          tag: 2,
          cx: data[pos]!,
          cy: data[pos + 1]!,
          rx: data[pos + 2]!,
          ry: data[pos + 3]!,
        });
        pos += 4;
        break;
      case 3:
        out.push({ ...base, tag: 3, path: readPath() });
        break;
      case 4:
        out.push({
          ...base,
          tag: 4,
          cx: data[pos]!,
          cy: data[pos + 1]!,
          r: data[pos + 2]!,
          start: data[pos + 3]!,
          sweep: data[pos + 4]!,
        });
        pos += 5;
        break;
      case 5: {
        const x = data[pos++]!;
        const y = data[pos++]!;
        const text = readString();
        const size = data[pos++]!;
        const bold = data[pos++] !== 0;
        const family = readString();
        const align = data[pos++]!;
        const valign = data[pos++]!;
        const halo = data[pos++] !== 0 ? { color: data[pos++]!, width: data[pos++]! } : null;
        out.push({ ...base, tag: 5, x, y, text, size, bold, family, align, valign, halo });
        break;
      }
      default:
        throw new Error(`unknown display list item ${tag}`);
    }
  }
  return out;
}

/** What the engine drew for one node box this instant: its opacity, transform and colours. */
export interface NodeBodyLook {
  opacity: number;
  transform: ItemTransform | null;
  fill: number;
  ring: number;
}

/**
 * Engine boxes of the given nodes (rectangle + corner radius `radius`), keyed by node id. The
 * radius ArchFlow gives service nodes is unique, so other rectangles are never mistaken for them.
 */
export function nodeBodies(
  items: readonly DisplayItem[],
  rects: readonly { id: string; x: number; y: number; w: number; h: number }[],
  radius: number,
): Map<string, NodeBodyLook> {
  const near = (a: number, b: number): boolean => Math.abs(a - b) < 0.01;
  const out = new Map<string, NodeBodyLook>();
  const byCorner = new Map<string, { id: string; w: number; h: number }[]>();
  const key = (x: number, y: number): string => `${Math.round(x * 4)},${Math.round(y * 4)}`;
  for (const r of rects) {
    const k = key(r.x, r.y);
    byCorner.set(k, [...(byCorner.get(k) ?? []), r]);
  }
  for (const it of items) {
    if (it.tag !== 1 || !near(it.r, radius)) continue;
    const hit = byCorner
      .get(key(it.x, it.y))
      ?.find((r) => near(r.w, it.w) && near(r.h, it.h) && !out.has(r.id));
    if (hit)
      out.set(hit.id, {
        opacity: it.opacity,
        transform: it.transform,
        fill: it.fill,
        ring: it.stroke?.color ?? -1,
      });
  }
  return out;
}

export const rgbHex = (rgb: number): string => `#${(rgb & 0xffffff).toString(16).padStart(6, "0")}`;
