/**
 * Reads the engine's display list (the format `engine-host/src/painter.ts` paints) into plain
 * items, so tests can assert on geometry: where a packet is at an instant, where a text is drawn.
 *
 * Layout: data[1] = item count, items from data[2]. Each item: tag, opacity, effect, flags,
 * [fill if flags & 1], [stroke if flags & 2], [transform (6) if flags & 4], [clip path if
 * flags & 8], then the tag's geometry: 1 rounded rect (x, y, w, h, r), 2 ellipse (cx, cy, rx,
 * ry), 3 path, 4 arc (cx, cy, r, start, sweep), 5 text (x, y, string, size, bold, family, align,
 * valign, halo).
 */
export interface DisplayItem {
  tag: 1 | 2 | 3 | 4 | 5;
  opacity: number;
  fill?: number;
  stroke?: { color: number; width: number; dash: number[] };
  /** Translation of the item's transform (0 when it has none). */
  tx: number;
  ty: number;
  /** Bounding box of the item's geometry (before its transform). */
  box: { x: number; y: number; w: number; h: number };
  /** Text items only. */
  text?: string;
}

const decoder = new TextDecoder();

export function displayListItems(data: Float64Array, strings: Uint8Array): DisplayItem[] {
  let pos = 2;
  const next = (): number => data[pos++]!;
  const readString = (): string => {
    const off = next();
    const len = next();
    return len > 0 ? decoder.decode(strings.subarray(off, off + len)) : "";
  };
  const readPath = (): { x: number; y: number }[] => {
    const pts: { x: number; y: number }[] = [];
    const n = next();
    for (let i = 0; i < n; i++) {
      const op = next();
      const k = op === 0 || op === 1 ? 2 : op === 2 ? 4 : op === 3 ? 6 : 0;
      for (let j = 0; j < k; j += 2) pts.push({ x: data[pos + j]!, y: data[pos + j + 1]! });
      pos += k;
    }
    return pts;
  };
  const bbox = (pts: { x: number; y: number }[]): DisplayItem["box"] => {
    if (pts.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
  };
  const out: DisplayItem[] = [];
  const count = data[1]!;
  for (let i = 0; i < count; i++) {
    const tag = next() as DisplayItem["tag"];
    const opacity = next();
    next(); // effect
    const flags = next();
    const item: DisplayItem = { tag, opacity, tx: 0, ty: 0, box: { x: 0, y: 0, w: 0, h: 0 } };
    if (flags & 1) item.fill = next();
    if (flags & 2) {
      const color = next();
      const width = next();
      next(); // round
      next(); // dash offset
      const n = next();
      const dash: number[] = [];
      for (let j = 0; j < n; j++) dash.push(next());
      item.stroke = { color, width, dash };
    }
    if (flags & 4) {
      pos += 4; // origin x, origin y, rotation, scale
      item.tx = next();
      item.ty = next();
    }
    if (flags & 8) readPath();
    switch (tag) {
      case 1:
        item.box = { x: data[pos]!, y: data[pos + 1]!, w: data[pos + 2]!, h: data[pos + 3]! };
        pos += 5;
        break;
      case 2: {
        const rx = Math.abs(data[pos + 2]!);
        const ry = Math.abs(data[pos + 3]!);
        item.box = { x: data[pos]! - rx, y: data[pos + 1]! - ry, w: 2 * rx, h: 2 * ry };
        pos += 4;
        break;
      }
      case 3:
        item.box = bbox(readPath());
        break;
      case 4: {
        const r = Math.abs(data[pos + 2]!);
        item.box = { x: data[pos]! - r, y: data[pos + 1]! - r, w: 2 * r, h: 2 * r };
        pos += 5;
        break;
      }
      case 5: {
        const x = next();
        const y = next();
        item.text = readString();
        next(); // size
        next(); // bold
        readString(); // family
        next(); // align
        next(); // valign
        if (next() !== 0) pos += 2; // halo colour, width
        item.box = { x, y, w: 0, h: 0 };
        break;
      }
      default:
        throw new Error(`unknown display list item ${String(tag)} at ${pos}`);
    }
    out.push(item);
  }
  return out;
}

/** Centre of an item's geometry, with its transform's translation applied. */
export function itemCentre(it: DisplayItem): { x: number; y: number } {
  return { x: it.box.x + it.box.w / 2 + it.tx, y: it.box.y + it.box.h / 2 + it.ty };
}
