import {
  AWS_GROUP_STYLES,
  groupIcon,
  serviceIcon,
  type AwsIconAsset,
} from "@archflow/aws-architecture";
import type { PaletteItem } from "./aws-editor-model.ts";
import { entryCount, paletteSections, type PaletteEntry } from "./aws-palette-model.ts";
import { fitIcon, iconDataUrl, svgAspect } from "./aws-render.ts";

/**
 * DOM of the service palette: a search box and collapsible category sections. Every entry is a
 * real button (keyboard: Tab / Up / Down to move, Enter or Space to add) and is draggable onto
 * the canvas. Icons are the official vendored SVGs drawn UNMODIFIED on a small canvas per entry
 * (never inserted as DOM); names come from `textContent`. Section contents draw their icons the
 * first time the section is opened.
 */

/** Drag data type; the value is the entry key. */
export const PALETTE_DRAG_TYPE = "application/x-archflow-aws-palette";

export interface PaletteCallbacks {
  /** Click, Enter or Space on an entry: add it near the current selection. */
  activate(item: PaletteItem): void;
  /** A drag from the palette started (item) or ended (undefined). */
  drag(item: PaletteItem | undefined): void;
  /** Result count message for the live region. */
  announce(message: string): void;
}

export interface PaletteElements {
  search: HTMLInputElement;
  list: HTMLElement;
}

const ICON_PX = 28;
const decoded = new Map<string, Promise<HTMLImageElement | undefined>>();

export function decode(asset: AwsIconAsset): Promise<HTMLImageElement | undefined> {
  let p = decoded.get(asset.key);
  if (!p) {
    p = new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(undefined);
      img.src = iconDataUrl(asset);
    });
    decoded.set(asset.key, p);
  }
  return p;
}

function paintEntryIcon(canvas: HTMLCanvasElement, entry: PaletteEntry): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const dpr = Math.max(1, Math.round(globalThis.devicePixelRatio || 1));
  canvas.width = ICON_PX * dpr;
  canvas.height = ICON_PX * dpr;
  ctx.scale(dpr, dpr);
  const asset =
    "service" in entry.icon
      ? serviceIcon(entry.icon.service)
      : entry.icon.group !== null
        ? groupIcon(entry.icon.group)
        : undefined;
  if (asset) {
    void decode(asset).then((img) => {
      if (!img) return;
      const r = fitIcon({ x: 0, y: 0, w: ICON_PX, h: ICON_PX }, svgAspect(asset.svg));
      ctx.drawImage(img, r.x, r.y, r.w, r.h);
    });
    return;
  }
  // containers without an icon in the toolkit (Availability Zone, security group): their frame
  if (entry.item.type === "group") {
    const s = AWS_GROUP_STYLES[entry.item.kind];
    ctx.strokeStyle = s.stroke;
    ctx.lineWidth = 2;
    ctx.setLineDash(s.line === "dashed" ? [4, 3] : s.line === "dotted" ? [1, 3] : []);
    ctx.strokeRect(3, 5, ICON_PX - 6, ICON_PX - 10);
  }
}

export class AwsPalette {
  private readonly els: PaletteElements;
  private readonly cb: PaletteCallbacks;
  private readonly entries = new Map<string, PaletteEntry>();

  constructor(els: PaletteElements, cb: PaletteCallbacks) {
    this.els = els;
    this.cb = cb;
    els.search.addEventListener("input", () => this.render());
    els.list.addEventListener("keydown", (e) => this.keydown(e));
    this.render();
  }

  /** Item behind a drag payload (entry key). */
  itemOf(key: string): PaletteItem | undefined {
    return this.entries.get(key)?.item;
  }

  focusSearch(): void {
    this.els.search.focus();
  }

  render(): void {
    const sections = paletteSections(this.els.search.value);
    const searching = this.els.search.value.trim() !== "";
    this.entries.clear();
    const frag = document.createDocumentFragment();
    sections.forEach((s, i) => {
      const details = document.createElement("details");
      details.className = "aws-pal-section";
      details.open = searching || i < 2;
      const summary = document.createElement("summary");
      summary.textContent = `${s.title} (${s.entries.length})`;
      details.append(summary);
      const grid = document.createElement("div");
      grid.className = "aws-pal-grid";
      for (const entry of s.entries) {
        this.entries.set(entry.key, entry);
        grid.append(this.button(entry));
      }
      details.append(grid);
      const draw = (): void => {
        if (!details.open) return;
        for (const c of grid.querySelectorAll<HTMLCanvasElement>("canvas[data-key]")) {
          const entry = this.entries.get(c.dataset["key"] ?? "");
          if (entry && c.dataset["drawn"] !== "1") {
            c.dataset["drawn"] = "1";
            paintEntryIcon(c, entry);
          }
        }
      };
      details.addEventListener("toggle", draw);
      frag.append(details);
      queueMicrotask(draw);
    });
    if (sections.length === 0) {
      const p = document.createElement("p");
      p.className = "muted small";
      p.textContent = "No AWS service matches. Try a short name such as S3, ALB or Lambda.";
      frag.append(p);
    }
    this.els.list.replaceChildren(frag);
    if (searching) this.cb.announce(`${entryCount(sections)} matches`);
  }

  private button(entry: PaletteEntry): HTMLButtonElement {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "aws-pal-item";
    b.draggable = true;
    b.dataset["key"] = entry.key;
    b.title = `${entry.detail}. Drag onto the diagram, or press Enter to add it to the selected container.`;
    const icon = document.createElement("canvas");
    icon.className = "aws-pal-icon";
    icon.dataset["key"] = entry.key;
    icon.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.className = "aws-pal-name";
    name.textContent = entry.name;
    b.append(icon, name);
    b.setAttribute("aria-label", `Add ${entry.name}`);
    b.addEventListener("click", () => this.cb.activate(entry.item));
    b.addEventListener("dragstart", (e) => {
      if (!e.dataTransfer) return;
      e.dataTransfer.setData(PALETTE_DRAG_TYPE, entry.key);
      e.dataTransfer.setData("text/plain", entry.name);
      e.dataTransfer.effectAllowed = "copy";
      this.cb.drag(entry.item);
    });
    b.addEventListener("dragend", () => this.cb.drag(undefined));
    return b;
  }

  /** Up/Down move between entries (the sections stay in Tab order as well). */
  private keydown(e: KeyboardEvent): void {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const items = [...this.els.list.querySelectorAll<HTMLButtonElement>(".aws-pal-item")].filter(
      (b) => b.offsetParent !== null,
    );
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    const to = items[at + (e.key === "ArrowDown" ? 1 : -1)];
    if (!to) return;
    e.preventDefault();
    to.focus();
  }
}
