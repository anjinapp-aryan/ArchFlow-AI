import {
  legendMetrics,
  LEGEND_COMPACT_THRESHOLD,
  LEGEND_SECTION_TITLES,
} from "@archflow/aws-architecture";
import type { AwsIconAsset, AwsLegendEntry, AwsLegendKind } from "@archflow/aws-architecture";
import { decode } from "./aws-palette.ts";
import {
  fitIcon,
  paintLegendSample,
  svgAspect,
  type AwsMode,
  type LegendView,
} from "./aws-render.ts";

/**
 * The Legend section of the Build tab: a list of the entries of the AWS legend (derived from the
 * diagram on screen, see `buildAwsLegend`), with options to show or hide the legend on the
 * diagram, make it compact and include it in exports. Each entry's sample (official icon,
 * container swatch or connector line) is drawn on a small canvas with the same painter as the
 * diagram's legend; names come from `textContent`. Nothing is stored: the options last until the
 * page is closed.
 */

export interface LegendState {
  show: boolean;
  /** "auto" until the user touches the compact option. */
  compact: boolean | "auto";
  includeInExport: boolean;
}

export interface LegendHost {
  /** Legend entries of the diagram on screen (empty for non-AWS diagrams). */
  entries(): readonly AwsLegendEntry[];
  /** The options changed: redraw the diagram. */
  changed(view: LegendView | undefined): void;
}

const byId = <T extends HTMLElement>(id: string): T => {
  const e = document.getElementById(id);
  if (!e) throw new Error(`Missing element #${id}`);
  return e as T;
};

const SECTION_ORDER: readonly AwsLegendKind[] = ["service", "boundary", "security", "connection"];

/** Is the sidebar drawn dark (explicit theme or the system setting)? */
function sidebarMode(): AwsMode {
  const t = document.documentElement.dataset["theme"];
  if (t === "dark") return "dark";
  if (t === "light") return "light";
  return globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export class AwsLegendPanel {
  readonly state: LegendState = { show: true, compact: "auto", includeInExport: true };
  private readonly show = byId<HTMLInputElement>("legend-show");
  private readonly compact = byId<HTMLInputElement>("legend-compact");
  private readonly exportBox = byId<HTMLInputElement>("legend-export");
  private readonly exportDialogBox = byId<HTMLInputElement>("export-legend");
  private readonly exportRow = byId<HTMLElement>("export-legend-row");
  private readonly box = byId<HTMLElement>("aws-legend");
  private readonly list = byId<HTMLElement>("legend-list");
  private readonly summary = byId<HTMLElement>("legend-summary");
  private entries: readonly AwsLegendEntry[] = [];

  constructor(private readonly host: LegendHost) {
    this.show.addEventListener("change", () => {
      this.state.show = this.show.checked;
      this.host.changed(this.view());
    });
    this.compact.addEventListener("change", () => {
      this.state.compact = this.compact.checked;
      this.host.changed(this.view());
    });
    const exportChange = (from: HTMLInputElement): void => {
      this.state.includeInExport = from.checked;
      this.exportBox.checked = this.exportDialogBox.checked = from.checked;
    };
    this.exportBox.addEventListener("change", () => exportChange(this.exportBox));
    this.exportDialogBox.addEventListener("change", () => exportChange(this.exportDialogBox));
    this.refresh();
  }

  /** What the diagram shows now (undefined = hidden). */
  view(): LegendView | undefined {
    return this.entries.length > 0 && this.state.show ? { compact: this.state.compact } : undefined;
  }

  /** What an image export includes (the legend is laid out even when hidden on screen). */
  exportView(): LegendView | undefined {
    return this.entries.length > 0 && this.state.includeInExport
      ? { compact: this.state.compact }
      : undefined;
  }

  /** The diagram changed: rebuild the list from the host's current legend. */
  refresh(): void {
    this.entries = this.host.entries();
    const has = this.entries.length > 0;
    this.box.hidden = !has;
    this.exportRow.hidden = !has;
    this.show.checked = this.state.show;
    this.exportBox.checked = this.exportDialogBox.checked = this.state.includeInExport;
    this.compact.checked =
      this.state.compact === "auto"
        ? this.entries.length > LEGEND_COMPACT_THRESHOLD
        : this.state.compact;
    this.host.changed(this.view());
    if (!has) {
      this.list.replaceChildren();
      this.summary.textContent = "";
      return;
    }
    const counts = SECTION_ORDER.map((k) => this.entries.filter((e) => e.kind === k).length) as [
      number,
      number,
      number,
      number,
    ];
    this.summary.textContent = `${this.entries.length} entries from this diagram: ${counts[0]} services, ${counts[1] + counts[2]} boundaries, ${counts[3]} connection styles.`;
    this.list.replaceChildren(...SECTION_ORDER.flatMap((k) => this.section(k)));
  }

  private section(kind: AwsLegendKind): HTMLElement[] {
    const items = this.entries.filter((e) => e.kind === kind);
    if (items.length === 0) return [];
    const details = document.createElement("details");
    details.className = "aws-legend-section";
    details.open = true;
    const summary = document.createElement("summary");
    summary.textContent = `${LEGEND_SECTION_TITLES[kind]} (${items.length})`;
    details.append(summary);
    const ul = document.createElement("ul");
    ul.className = "aws-legend-items";
    let cat: string | undefined;
    for (const e of items) {
      if (kind === "service" && e.categoryName !== cat) {
        cat = e.categoryName;
        const h = document.createElement("li");
        h.className = "aws-legend-cat";
        h.textContent = cat ?? "";
        ul.append(h);
      }
      ul.append(this.item(e));
    }
    details.append(ul);
    return [details];
  }

  private item(e: AwsLegendEntry): HTMLLIElement {
    const li = document.createElement("li");
    li.className = "aws-legend-item";
    li.dataset["legend"] = e.id;
    li.title = e.description;
    const canvas = document.createElement("canvas");
    canvas.className = "aws-legend-sample";
    canvas.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    label.className = "aws-legend-label";
    label.textContent = e.label;
    li.append(canvas, label);
    if (e.count > 1) {
      const n = document.createElement("span");
      n.className = "aws-legend-count muted small";
      n.textContent = `×${e.count}`;
      li.append(n);
    }
    this.paintSample(canvas, e);
    return li;
  }

  private paintSample(canvas: HTMLCanvasElement, e: AwsLegendEntry): void {
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const m = legendMetrics(false);
    const dpr = Math.max(1, Math.round(globalThis.devicePixelRatio || 1));
    const w = m.sampleW;
    const h = m.sample + 2;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    const mode = sidebarMode();
    const draw = (): void => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const sample =
        e.kind === "service"
          ? { x: (w - m.sample) / 2, y: 1, w: m.sample, h: m.sample }
          : { x: 0, y: 1, w, h: m.sample };
      const images = new Map<string, HTMLImageElement>();
      const pending: Promise<void>[] = [];
      const assets: AwsIconAsset[] = [];
      paintLegendSample(ctx, e, sample, mode, "#FFFFFF", (a) => {
        if (a) assets.push(a);
      });
      // decode first, then paint: icons are drawn only once their image exists
      for (const a of assets)
        pending.push(decode(a).then((img) => void (img && images.set(a.key, img))));
      void Promise.all(pending).then(() => {
        ctx.clearRect(0, 0, w, h);
        paintLegendSample(ctx, e, sample, mode, "#FFFFFF", (a, box) => {
          const img = a ? images.get(a.key) : undefined;
          if (!a || !img) return;
          const r = fitIcon(box, svgAspect(a.svg));
          ctx.drawImage(img, r.x, r.y, r.w, r.h);
        });
      });
    };
    draw();
  }
}
