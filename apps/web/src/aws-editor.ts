import {
  AWS_CATEGORY_NAMES,
  AWS_GROUP_STYLES,
  getService,
  listServicesByCategory,
} from "@archflow/aws-architecture";
import type { CanonicalDocument, GroupKind, Rect } from "@archflow/canonical-model";
import {
  elementRect,
  hitElement,
  innermostGroup,
  type ElementRef,
  type Point,
} from "./aws-editor-hit.ts";
import { EditorHistory } from "./aws-editor-history.ts";
import {
  addItem,
  architectureOf,
  autoLayout,
  checkConfigEntries,
  checkPlacement,
  connect,
  deleteElement,
  moveElement,
  moveToContainer,
  outline,
  prunePinned,
  setConfig,
  setPosition,
  starterDocument,
  subtreeIds,
  updateEdge,
  updateGroup,
  updateNode,
  type EditResult,
  type PaletteItem,
} from "./aws-editor-model.ts";
import { AwsPalette, PALETTE_DRAG_TYPE } from "./aws-palette.ts";
import { PALETTE_CONTAINERS } from "./aws-palette-model.ts";

/**
 * The AWS visual editor: palette, canvas interaction, inspector, outline, undo/redo.
 *
 * It edits a canonical document (`aws-editor-model.ts`, pure) and hands every result to the host,
 * which runs it through the normal pipeline (schema validation, AWS checks, layout when needed,
 * scenario synthesis, engine). A result the pipeline refuses is discarded, so the diagram on
 * screen is always a valid one. Editing never starts silently: the user first sees what will be
 * replaced and confirms; the source that existed before can be restored.
 *
 * Everything the user sees is set through `textContent` or form values; icons are drawn on
 * canvases; nothing is fetched.
 */

export interface CanvasMap {
  k: number;
  ox: number;
  oy: number;
}

export interface AwsEditorHost {
  readonly canvas: HTMLCanvasElement;
  /** The diagram on screen (generated scenario included), or undefined before the first one. */
  document(): CanonicalDocument | undefined;
  /** Current text of the diagram source (to notice edits made outside the editor). */
  sourceText(): string;
  /** Remember the present source so that it can be restored. */
  begin(): void;
  /** Put the remembered source back and animate it. */
  restoreOriginal(): Promise<boolean>;
  /** Make `doc` the diagram through the normal pipeline. */
  apply(
    doc: CanonicalDocument,
  ): Promise<{ ok: true; doc: CanonicalDocument } | { ok: false; message: string }>;
  /** Canvas CSS pixel to diagram point. */
  world(x: number, y: number): Point | undefined;
  /** Paint over every frame (playback only), or remove the layer. */
  layer(
    paint: ((ctx: CanvasRenderingContext2D, map: CanvasMap, dpr: number) => void) | undefined,
  ): void;
  redraw(): void;
  /** A reason the diagram must not change now (export running, simulation shown). */
  blocked(): string | undefined;
}

interface Snapshot {
  doc: CanonicalDocument;
  pinned: string[];
}

type Selection = { type: "node" | "group" | "edge"; id: string };

interface Ghost {
  rect: Rect;
  target: string | undefined;
  valid: boolean;
}

const $ = <T extends HTMLElement>(id: string): T => {
  const e = document.getElementById(id);
  if (!e) throw new Error(`missing #${id}`);
  return e as T;
};

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

/** Keys that nudge the selection, in diagram pixels (Shift = large step). */
export const NUDGE = { small: 8, large: 40 } as const;
const NUDGE_DELAY_MS = 400;
const DRAG_THRESHOLD = 4;
const HEADER_BAND = 40;

/** Offset of an arrow key, or undefined for any other key. */
export function nudgeOffset(key: string, shift: boolean): Point | undefined {
  const s = shift ? NUDGE.large : NUDGE.small;
  switch (key) {
    case "ArrowLeft":
      return { x: -s, y: 0 };
    case "ArrowRight":
      return { x: s, y: 0 };
    case "ArrowUp":
      return { x: 0, y: -s };
    case "ArrowDown":
      return { x: 0, y: s };
    default:
      return undefined;
  }
}

export class AwsEditor {
  private readonly host: AwsEditorHost;
  private readonly palette: AwsPalette;
  private history: EditorHistory<Snapshot> | undefined;
  private selection: Selection | undefined;
  private pinned = new Set<string>();
  private lastSource = "";
  private busy = false;
  private pendingStart: "current" | "new" | undefined;
  private dragItem: PaletteItem | undefined;
  private ghost: Ghost | undefined;
  private dropKey = "";
  private press:
    { ref: ElementRef; start: Point; rect: Rect; x: number; y: number; moved: boolean } | undefined;
  private suppressClick = false;
  private nudge: { dx: number; dy: number; timer: number } | undefined;
  private configRows: [string, string][] = [];

  constructor(host: AwsEditorHost) {
    this.host = host;
    this.palette = new AwsPalette(
      { search: $("aws-pal-search"), list: $("aws-pal-list") },
      {
        activate: (item) => void this.addFromPalette(item),
        drag: (item) => {
          this.dragItem = item;
          if (!item) this.clearGhost();
        },
        announce: (m) => this.say(m),
      },
    );
    this.wire();
    this.refresh();
  }

  /** Is an editing session open? */
  get active(): boolean {
    return this.history !== undefined;
  }

  private get doc(): CanonicalDocument {
    return this.history!.present.doc;
  }

  /** The Build panel is on screen (canvas interaction applies only then). */
  private get visible(): boolean {
    return this.active && !$("pane-build").hidden;
  }

  // ---- wiring ---------------------------------------------------------------------------------

  private wire(): void {
    $("aws-ed-start-current").addEventListener("click", () => this.askStart("current"));
    $("aws-ed-start-new").addEventListener("click", () => this.askStart("new"));
    $("aws-ed-confirm-ok").addEventListener("click", () => void this.confirmStart());
    $("aws-ed-confirm-cancel").addEventListener("click", () => this.cancelStart());
    $("aws-ed-undo").addEventListener("click", () => void this.undo());
    $("aws-ed-redo").addEventListener("click", () => void this.redo());
    $("aws-ed-tidy").addEventListener("click", () => void this.layout(true));
    $("aws-ed-relayout").addEventListener("click", () => void this.layout(false));
    $("aws-ed-done").addEventListener("click", () => this.finishSession());
    $("aws-ed-discard").addEventListener("click", () => void this.discardSession());
    $<HTMLSelectElement>("aws-ed-outline").addEventListener("change", (e) => {
      const v = (e.target as HTMLSelectElement).value;
      const [type, ...rest] = v.split(":");
      if (v !== "" && (type === "node" || type === "group" || type === "edge"))
        this.select({ type, id: rest.join(":") });
    });

    const c = this.host.canvas;
    c.addEventListener("pointerdown", (e) => this.onPointerDown(e), true);
    c.addEventListener("pointermove", (e) => this.onPointerMove(e), true);
    c.addEventListener("pointerup", (e) => this.onPointerUp(e), true);
    c.addEventListener("pointercancel", () => this.cancelPress());
    c.addEventListener("click", (e) => this.onClick(e), true);
    c.addEventListener("keydown", (e) => this.onCanvasKey(e), true);
    c.addEventListener("dragenter", (e) => this.onDrag(e), true);
    c.addEventListener("dragover", (e) => this.onDrag(e), true);
    c.addEventListener("dragleave", () => this.clearGhost());
    c.addEventListener("drop", (e) => void this.onDrop(e), true);
    document.addEventListener("keydown", (e) => this.onDocumentKey(e), true);
  }

  // ---- status ---------------------------------------------------------------------------------

  private say(message: string, error = false): void {
    const s = $("aws-ed-status");
    s.textContent = message;
    s.classList.toggle("error", error);
  }

  // ---- session ---------------------------------------------------------------------------------

  /** Step 1 of starting: show what will change and wait for the user's confirmation. */
  private askStart(mode: "current" | "new"): void {
    const blocked = this.host.blocked();
    if (blocked) return this.say(blocked, true);
    const cur = this.host.document();
    const text = $("aws-ed-confirm-text");
    const lines: string[] = [];
    if (mode === "current") {
      if (!cur)
        return this.say("There is no diagram to edit yet. Start a new AWS diagram instead.", true);
      const d = cur.diagram;
      const aws = d.nodes.filter((n) => n.service !== undefined).length;
      lines.push(
        `Edit "${d.name}": ${d.nodes.length} components, ${d.edges.length} connectors, ${d.groups.length} containers.`,
        "The Diagram source is replaced by ArchFlow JSON generated from this diagram. Its animation scenario is generated again after every change, so a hand-written scenario is not kept.",
      );
      if (aws === 0)
        lines.push(
          "It has no AWS services yet; components you add from the palette get AWS icons.",
        );
    } else {
      lines.push(
        cur
          ? `Start a new AWS diagram. This replaces the current diagram "${cur.diagram.name}" in the editor.`
          : "Start a new AWS diagram with an AWS Cloud, a Region, users and an S3 bucket.",
      );
    }
    lines.push("Stop editing with Discard changes brings the previous source back.");
    text.replaceChildren(...lines.map((l) => el("p", undefined, l)));
    this.pendingStart = mode;
    $("aws-ed-confirm").hidden = false;
    $("aws-ed-confirm-ok").focus();
    this.say("Confirm to start editing, or cancel.");
  }

  private cancelStart(): void {
    this.pendingStart = undefined;
    $("aws-ed-confirm").hidden = true;
    this.say("Nothing was changed.");
    $("aws-ed-start-current").focus();
  }

  private async confirmStart(): Promise<void> {
    const mode = this.pendingStart;
    if (!mode || this.busy) return;
    const blocked = this.host.blocked();
    if (blocked) return this.say(blocked, true);
    const base = mode === "new" ? starterDocument() : this.host.document();
    if (!base) return this.say("There is no diagram to edit.", true);
    this.busy = true;
    this.refresh();
    try {
      this.host.begin();
      const r = await this.host.apply(architectureOf(base));
      if (!r.ok) {
        await this.host.restoreOriginal();
        this.say(`Editing could not start: ${r.message}`, true);
        return;
      }
      const doc = architectureOf(r.doc);
      this.history = new EditorHistory<Snapshot>({ doc, pinned: [] }, "Start");
      this.pinned = new Set();
      this.selection = undefined;
      this.lastSource = this.host.sourceText();
      this.pendingStart = undefined;
      $("aws-ed-confirm").hidden = true;
      this.say(
        "Editing started. Drag a service from the palette onto the diagram, or select a container and press Enter on a service.",
      );
    } finally {
      this.busy = false;
      this.refresh();
    }
  }

  /** Leave the editor, keeping the diagram as it is. */
  private finishSession(): void {
    this.endSession("Editing finished. The diagram stays as you left it.");
  }

  private async discardSession(): Promise<void> {
    if (!this.active || this.busy) return;
    this.busy = true;
    try {
      const ok = await this.host.restoreOriginal();
      this.endSession(
        ok
          ? "Changes discarded. The previous source is back."
          : "The previous source could not be restored.",
        !ok,
      );
    } finally {
      this.busy = false;
      this.refresh();
    }
  }

  private endSession(message: string, error = false): void {
    if (this.nudge) window.clearTimeout(this.nudge.timer);
    this.nudge = undefined;
    this.history = undefined;
    this.selection = undefined;
    this.pinned = new Set();
    this.ghost = undefined;
    this.host.layer(undefined);
    this.host.redraw();
    this.say(message, error);
    this.refresh();
  }

  /** The source was changed by someone else since our last apply: the session no longer holds. */
  private stale(): boolean {
    if (!this.active) return false;
    if (this.host.sourceText() === this.lastSource) return false;
    this.endSession(
      "The diagram source was changed outside the editor, so editing ended. Start again from the current diagram.",
      true,
    );
    return true;
  }

  // ---- committing edits -----------------------------------------------------------------------

  /** Run an edit result through the pipeline and record it. Returns whether it was applied. */
  private async commit(label: string, r: EditResult, select?: Selection | null): Promise<boolean> {
    if (!this.active) {
      this.say("Start editing first (Edit current diagram or New AWS diagram).", true);
      return false;
    }
    if (this.stale()) return false;
    if (!r.ok) {
      this.say(r.message, true);
      return false;
    }
    if (this.busy) {
      this.say("Still applying the previous change. Try again in a moment.", true);
      return false;
    }
    const blocked = this.host.blocked();
    if (blocked) {
      this.say(blocked, true);
      return false;
    }
    this.busy = true;
    try {
      const applied = await this.host.apply(r.doc);
      if (!applied.ok) {
        this.say(`That change was not applied: ${applied.message}`, true);
        return false;
      }
      const doc = architectureOf(applied.doc);
      this.pinned = prunePinned(doc, this.pinned);
      this.history!.push(label, { doc, pinned: [...this.pinned] });
      this.lastSource = this.host.sourceText();
      if (select !== undefined) this.selection = select ?? undefined;
      this.say(`${label}.`);
      return true;
    } finally {
      this.busy = false;
      this.refresh();
    }
  }

  private pin(...ids: Iterable<string>[]): void {
    for (const set of ids) for (const id of set) this.pinned.add(id);
  }

  private async undo(): Promise<void> {
    const h = this.history;
    if (!h || !h.canUndo || this.busy || this.stale()) return;
    const label = h.undoLabel!;
    const snap = h.undo()!;
    await this.restore(snap, `Undid: ${label}`, () => h.redo());
  }

  private async redo(): Promise<void> {
    const h = this.history;
    if (!h || !h.canRedo || this.busy || this.stale()) return;
    const label = h.redoLabel!;
    const snap = h.redo()!;
    await this.restore(snap, `Redid: ${label}`, () => h.undo());
  }

  private async restore(snap: Snapshot, message: string, back: () => void): Promise<void> {
    const blocked = this.host.blocked();
    this.busy = true;
    try {
      const r = blocked
        ? { ok: false as const, message: blocked }
        : await this.host.apply(snap.doc);
      if (!r.ok) {
        back();
        this.say(`Could not restore that state: ${r.message}`, true);
        return;
      }
      this.pinned = new Set(snap.pinned);
      this.history!.replacePresent({ doc: architectureOf(r.doc), pinned: snap.pinned });
      this.lastSource = this.host.sourceText();
      this.say(message);
    } finally {
      this.busy = false;
      this.refresh();
    }
  }

  private async layout(keepManual: boolean): Promise<void> {
    if (!this.active) return;
    const pinned = keepManual ? this.pinned : new Set<string>();
    const ok = await this.commit(
      keepManual ? "Tidied up (manual positions kept)" : "Laid out everything again",
      autoLayout(this.doc, pinned),
    );
    if (ok && !keepManual) this.pinned = new Set();
    if (ok) this.history!.replacePresent({ doc: this.doc, pinned: [...this.pinned] });
  }

  // ---- adding ---------------------------------------------------------------------------------

  private containerOfSelection(): string | undefined {
    const s = this.selection;
    if (!s || !this.active) return undefined;
    if (s.type === "group") return s.id;
    if (s.type === "node") return this.doc.diagram.nodes.find((n) => n.id === s.id)?.groupId;
    return undefined;
  }

  private nameOf(item: PaletteItem): string {
    return item.type === "service"
      ? (getService(item.serviceId)?.shortName ?? item.serviceId)
      : AWS_GROUP_STYLES[item.kind].name;
  }

  private containerLabel(id: string | undefined): string {
    return id === undefined
      ? "the top level"
      : (this.doc.diagram.groups.find((g) => g.id === id)?.label ?? id);
  }

  /** Keyboard and click add: into the selected container, at its first free spot. */
  private async addFromPalette(item: PaletteItem): Promise<void> {
    if (!this.active)
      return this.say("Start editing first (Edit current diagram or New AWS diagram).", true);
    const parentId = this.containerOfSelection();
    await this.addAt(item, parentId, undefined);
  }

  private async addAt(
    item: PaletteItem,
    parentId: string | undefined,
    at: Point | undefined,
  ): Promise<void> {
    if (!this.active || this.stale()) return;
    const r = addItem(this.doc, item, { parentId, ...(at ? { at } : {}) });
    if (!r.ok) {
      this.say(`${this.nameOf(item)} was not added. ${r.message}`, true);
      return;
    }
    const type = item.type === "service" ? "node" : "group";
    const ok = await this.commit(
      `Added ${this.nameOf(item)} to ${this.containerLabel(parentId)}`,
      r,
      { type, id: r.id! },
    );
    if (ok) {
      this.pin([r.id!]);
      this.history!.replacePresent({ doc: this.doc, pinned: [...this.pinned] });
    }
  }

  // ---- canvas: palette drops ------------------------------------------------------------------

  private clearGhost(): void {
    if (!this.ghost && this.dropKey === "") return;
    this.ghost = undefined;
    this.dropKey = "";
    this.paint();
  }

  private isPaletteDrag(e: DragEvent): boolean {
    return !!e.dataTransfer?.types.includes(PALETTE_DRAG_TYPE);
  }

  private onDrag(e: DragEvent): void {
    if (!this.isPaletteDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    const item = this.dragItem;
    const p = this.host.world(e.offsetX, e.offsetY);
    if (!item || !p || !this.active) return;
    const target = innermostGroup(this.doc, p);
    const key = `${item.type}:${item.type === "service" ? item.serviceId : item.kind}|${target ?? ""}`;
    const size = item.type === "service" ? { w: 120, h: 96 } : { w: 160, h: 100 };
    const rect = { x: p.x - size.w / 2, y: p.y - size.h / 2, ...size };
    if (key !== this.dropKey) {
      this.dropKey = key;
      const verdict = checkPlacement(this.doc, item, target);
      this.ghost = { rect, target, valid: verdict.ok };
      this.say(
        verdict.ok
          ? `Drop to add ${this.nameOf(item)} to ${this.containerLabel(target)}.`
          : `${this.nameOf(item)} cannot go here. ${verdict.message}`,
        !verdict.ok,
      );
    } else if (this.ghost) this.ghost = { ...this.ghost, rect };
    this.paint();
  }

  private async onDrop(e: DragEvent): Promise<void> {
    if (!this.isPaletteDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const key = e.dataTransfer?.getData(PALETTE_DRAG_TYPE) ?? "";
    const item = this.dragItem ?? this.palette.itemOf(key);
    const p = this.host.world(e.offsetX, e.offsetY);
    this.dragItem = undefined;
    this.ghost = undefined;
    this.dropKey = "";
    this.paint();
    if (!item || !p) return;
    if (!this.active)
      return this.say("Start editing first (Edit current diagram or New AWS diagram).", true);
    await this.addAt(item, innermostGroup(this.doc, p), p);
  }

  // ---- canvas: selection, drag to move, keyboard -----------------------------------------------

  private onPointerDown(e: PointerEvent): void {
    if (!this.visible || e.button !== 0 || this.busy) return;
    const p = this.host.world(e.offsetX, e.offsetY);
    if (!p) return;
    const hit = hitElement(this.doc, p);
    if (!hit) return;
    const rect = elementRect(this.doc, hit);
    if (!rect) return;
    // a container is grabbed by its header band; its body stays free for panning the view
    if (hit.type === "group" && p.y > rect.y + HEADER_BAND) return;
    e.stopImmediatePropagation();
    this.select(hit);
    this.press = { ref: hit, start: p, rect, x: e.clientX, y: e.clientY, moved: false };
    this.host.canvas.setPointerCapture(e.pointerId);
    this.host.canvas.focus({ preventScroll: true });
  }

  private onPointerMove(e: PointerEvent): void {
    const pr = this.press;
    if (!pr) return;
    e.stopImmediatePropagation();
    if (!pr.moved && Math.hypot(e.clientX - pr.x, e.clientY - pr.y) < DRAG_THRESHOLD) return;
    pr.moved = true;
    const p = this.host.world(e.offsetX, e.offsetY);
    if (!p) return;
    const dx = p.x - pr.start.x;
    const dy = p.y - pr.start.y;
    const rect = { ...pr.rect, x: pr.rect.x + dx, y: pr.rect.y + dy };
    const exclude =
      pr.ref.type === "group" ? subtreeIds(this.doc, pr.ref.id) : new Set([pr.ref.id]);
    const target = innermostGroup(this.doc, p, exclude);
    const key = `move|${target ?? ""}`;
    if (key !== this.dropKey) {
      this.dropKey = key;
      const current = this.parentOfRef(pr.ref);
      const verdict =
        target === current ? { ok: true as const } : this.previewReparent(pr.ref, target);
      this.ghost = { rect, target, valid: verdict.ok };
      if (!verdict.ok) this.say(verdict.message, true);
      else this.say(`Release to move into ${this.containerLabel(target)}.`);
    } else if (this.ghost) this.ghost = { ...this.ghost, rect };
    this.paint();
  }

  private parentOfRef(ref: ElementRef): string | undefined {
    return ref.type === "node"
      ? this.doc.diagram.nodes.find((n) => n.id === ref.id)?.groupId
      : this.doc.diagram.groups.find((g) => g.id === ref.id)?.parentId;
  }

  private previewReparent(
    ref: ElementRef,
    target: string | undefined,
  ): { ok: true } | { ok: false; message: string } {
    const r = moveElement(this.doc, ref.id, 0, 0, { parentId: target });
    return r.ok ? { ok: true } : { ok: false, message: r.message };
  }

  private onPointerUp(e: PointerEvent): void {
    const pr = this.press;
    if (!pr) return;
    e.stopImmediatePropagation();
    this.press = undefined;
    const g = this.ghost;
    this.ghost = undefined;
    this.dropKey = "";
    if (this.host.canvas.hasPointerCapture(e.pointerId))
      this.host.canvas.releasePointerCapture(e.pointerId);
    if (!pr.moved || !g) {
      this.paint();
      return;
    }
    this.suppressClick = true;
    const dx = Math.round(g.rect.x - pr.rect.x);
    const dy = Math.round(g.rect.y - pr.rect.y);
    void this.moveBy(pr.ref, dx, dy, g.target).then(() => this.paint());
  }

  private cancelPress(): void {
    this.press = undefined;
    this.clearGhost();
  }

  private async moveBy(
    ref: ElementRef,
    dx: number,
    dy: number,
    target: string | undefined,
  ): Promise<void> {
    if (this.stale()) return;
    const current = this.parentOfRef(ref);
    const label = ref.type === "node" ? this.labelOfNode(ref.id) : this.labelOfGroup(ref.id);
    const r = moveElement(
      this.doc,
      ref.id,
      dx,
      dy,
      target === current ? undefined : { parentId: target },
    );
    const moved = ref.type === "group" ? subtreeIds(this.doc, ref.id) : new Set([ref.id]);
    const ok = await this.commit(
      target === current ? `Moved ${label}` : `Moved ${label} into ${this.containerLabel(target)}`,
      r,
    );
    if (ok) {
      this.pin(moved);
      this.history!.replacePresent({ doc: this.doc, pinned: [...this.pinned] });
    }
  }

  private labelOfNode(id: string): string {
    return this.doc.diagram.nodes.find((n) => n.id === id)?.label ?? id;
  }
  private labelOfGroup(id: string): string {
    return this.doc.diagram.groups.find((g) => g.id === id)?.label ?? id;
  }

  private onClick(e: MouseEvent): void {
    if (!this.visible) return;
    e.stopImmediatePropagation();
    if (this.suppressClick) {
      this.suppressClick = false;
      return;
    }
    const p = this.host.world(e.offsetX, e.offsetY);
    const hit = p ? hitElement(this.doc, p) : undefined;
    this.select(hit);
    this.host.canvas.focus({ preventScroll: true });
  }

  private onCanvasKey(e: KeyboardEvent): void {
    if (!this.visible || e.ctrlKey || e.metaKey || e.altKey) return;
    const sel = this.selection;
    if (e.key === "Escape" && sel) {
      e.preventDefault();
      e.stopPropagation();
      this.cancelNudge();
      this.select(undefined);
      return;
    }
    if (!sel) return;
    if ((e.key === "Delete" || e.key === "Backspace") && !this.busy) {
      e.preventDefault();
      e.stopPropagation();
      void this.remove(sel);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      document
        .querySelector<HTMLElement>("#aws-ed-inspector input, #aws-ed-inspector select")
        ?.focus();
      return;
    }
    const off = nudgeOffset(e.key, e.shiftKey);
    if (off && sel.type !== "edge") {
      e.preventDefault();
      e.stopPropagation();
      this.queueNudge(off);
    }
  }

  /** Arrow keys accumulate and are applied as one edit after a short pause. */
  private queueNudge(off: Point): void {
    const sel = this.selection;
    if (!sel || sel.type === "edge" || !this.active) return;
    const rect = elementRect(this.doc, sel as ElementRef);
    if (!rect) return;
    if (this.nudge) window.clearTimeout(this.nudge.timer);
    const dx = (this.nudge?.dx ?? 0) + off.x;
    const dy = (this.nudge?.dy ?? 0) + off.y;
    const ref = sel as ElementRef;
    const timer = window.setTimeout(() => {
      this.nudge = undefined;
      this.ghost = undefined;
      void this.moveBy(ref, dx, dy, this.parentOfRef(ref)).then(() => this.paint());
    }, NUDGE_DELAY_MS);
    this.nudge = { dx, dy, timer };
    this.ghost = {
      rect: { ...rect, x: rect.x + dx, y: rect.y + dy },
      target: this.parentOfRef(ref),
      valid: true,
    };
    this.say(`Moving by ${dx}, ${dy}. Stop pressing the arrow keys to apply.`);
    this.paint();
  }

  private cancelNudge(): void {
    if (!this.nudge) return;
    window.clearTimeout(this.nudge.timer);
    this.nudge = undefined;
    this.ghost = undefined;
    this.paint();
  }

  /** Ctrl+Z / Ctrl+Y (or Ctrl+Shift+Z) while the Build panel is on screen. */
  private onDocumentKey(e: KeyboardEvent): void {
    if (!this.visible || !(e.ctrlKey || e.metaKey) || e.altKey) return;
    if ((e.target as HTMLElement).closest("input, textarea, select, [contenteditable]")) return;
    const k = e.key.toLowerCase();
    const undo = k === "z" && !e.shiftKey;
    const redo = k === "y" || (k === "z" && e.shiftKey);
    if (!undo && !redo) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    void (undo ? this.undo() : this.redo());
  }

  private async remove(sel: Selection): Promise<void> {
    const label =
      sel.type === "node"
        ? this.labelOfNode(sel.id)
        : sel.type === "group"
          ? this.labelOfGroup(sel.id)
          : "connector";
    const ok = await this.commit(`Deleted ${label}`, deleteElement(this.doc, sel.id), null);
    if (ok) this.host.canvas.focus({ preventScroll: true });
  }

  // ---- selection ------------------------------------------------------------------------------

  private select(sel: Selection | ElementRef | undefined): void {
    this.selection = sel ? { type: sel.type, id: sel.id } : undefined;
    this.cancelNudge();
    this.refresh();
    if (this.selection) this.say(`Selected ${this.describe(this.selection)}.`);
  }

  private describe(sel: Selection): string {
    if (sel.type === "node") return this.labelOfNode(sel.id);
    if (sel.type === "group") return `${this.labelOfGroup(sel.id)} (container)`;
    const e = this.doc.diagram.edges.find((x) => x.id === sel.id);
    return e ? `connector ${this.labelOfNode(e.from)} to ${this.labelOfNode(e.to)}` : "connector";
  }

  // ---- canvas layer ---------------------------------------------------------------------------

  private paint(): void {
    if (!this.active) return;
    this.host.layer((ctx, map, dpr) => this.paintLayer(ctx, map, dpr));
    this.host.redraw();
  }

  private paintLayer(ctx: CanvasRenderingContext2D, map: CanvasMap, dpr: number): void {
    if (!this.active) return;
    const px = (r: Rect): Rect => ({
      x: r.x * map.k + map.ox,
      y: r.y * map.k + map.oy,
      w: r.w * map.k,
      h: r.h * map.k,
    });
    ctx.save();
    const sel = this.selection;
    if (sel && sel.type !== "edge") {
      const r = elementRect(this.doc, sel as ElementRef);
      if (r) {
        const b = px(r);
        ctx.setLineDash([6 * dpr, 4 * dpr]);
        ctx.lineWidth = 2 * dpr;
        ctx.strokeStyle = "#1d6fe0";
        ctx.strokeRect(b.x - 3 * dpr, b.y - 3 * dpr, b.w + 6 * dpr, b.h + 6 * dpr);
      }
    }
    const g = this.ghost;
    if (g) {
      if (g.target !== undefined) {
        const f = this.doc.diagram.groups.find((x) => x.id === g.target)?.frame;
        if (f) {
          const b = px(f);
          ctx.setLineDash([]);
          ctx.lineWidth = 3 * dpr;
          ctx.strokeStyle = g.valid ? "#1a9d4f" : "#d1242f";
          ctx.strokeRect(b.x, b.y, b.w, b.h);
        }
      }
      const b = px(g.rect);
      ctx.setLineDash([]);
      ctx.globalAlpha = 0.28;
      ctx.fillStyle = g.valid ? "#1a9d4f" : "#d1242f";
      ctx.fillRect(b.x, b.y, b.w, b.h);
      ctx.globalAlpha = 1;
      ctx.lineWidth = 2 * dpr;
      ctx.strokeStyle = g.valid ? "#1a9d4f" : "#d1242f";
      ctx.strokeRect(b.x, b.y, b.w, b.h);
    }
    ctx.restore();
  }

  // ---- rendering the panel --------------------------------------------------------------------

  /** Re-render toolbar, outline and inspector from the current state. */
  refresh(): void {
    const on = this.active;
    $("aws-ed-intro").hidden = on;
    $("aws-ed-session").hidden = !on;
    $<HTMLButtonElement>("aws-ed-start-current").disabled = this.busy;
    $<HTMLButtonElement>("aws-ed-start-new").disabled = this.busy;
    if (!on) {
      $("aws-ed-inspector").replaceChildren();
      return;
    }
    const h = this.history!;
    const undo = $<HTMLButtonElement>("aws-ed-undo");
    const redo = $<HTMLButtonElement>("aws-ed-redo");
    undo.disabled = !h.canUndo || this.busy;
    redo.disabled = !h.canRedo || this.busy;
    undo.title = h.undoLabel ? `Undo: ${h.undoLabel} (Ctrl+Z)` : "Nothing to undo";
    redo.title = h.redoLabel ? `Redo: ${h.redoLabel} (Ctrl+Y)` : "Nothing to redo";
    for (const id of ["aws-ed-tidy", "aws-ed-relayout", "aws-ed-done", "aws-ed-discard"])
      $<HTMLButtonElement>(id).disabled = this.busy;
    this.renderOutline();
    this.renderInspector();
    this.paint();
  }

  private renderOutline(): void {
    const sel = $<HTMLSelectElement>("aws-ed-outline");
    const entries = outline(this.doc);
    const opts = entries.map((o) => {
      const opt = el(
        "option",
        undefined,
        `${"  ".repeat(o.depth)}${o.type === "edge" ? "→ " : ""}${o.label}`,
      );
      opt.value = `${o.type}:${o.id}`;
      return opt;
    });
    sel.replaceChildren(...opts);
    sel.value = this.selection ? `${this.selection.type}:${this.selection.id}` : "";
  }

  private renderInspector(): void {
    const root = $("aws-ed-inspector");
    const focused = root.contains(document.activeElement) ? document.activeElement?.id : undefined;
    const sel = this.selection;
    const doc = this.doc;
    root.replaceChildren();
    if (!sel) {
      root.append(
        el(
          "p",
          "muted small",
          "Select a component or container on the diagram or in the list to edit it.",
        ),
      );
      return;
    }
    if (sel.type === "node") {
      const n = doc.diagram.nodes.find((x) => x.id === sel.id);
      if (n) this.nodeInspector(root, doc, n.id);
      else this.selection = undefined;
    } else if (sel.type === "group") {
      const g = doc.diagram.groups.find((x) => x.id === sel.id);
      if (g) this.groupInspector(root, doc, g.id);
      else this.selection = undefined;
    } else {
      const e = doc.diagram.edges.find((x) => x.id === sel.id);
      if (e) this.edgeInspector(root, doc, e.id);
      else this.selection = undefined;
    }
    if (!this.selection) return this.renderInspector();
    if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
  }

  private field(root: HTMLElement, id: string, label: string, control: HTMLElement): void {
    const wrap = el("label", "field");
    wrap.append(el("span", "field-label", label), control);
    control.id = id;
    root.append(wrap);
  }

  private text(
    id: string,
    value: string,
    max: number,
    apply: (v: string) => void,
  ): HTMLInputElement {
    const i = el("input");
    i.type = "text";
    i.value = value;
    i.maxLength = max;
    i.addEventListener("change", () => apply(i.value));
    i.id = id;
    return i;
  }

  private num(id: string, value: number, apply: (v: number) => void): HTMLInputElement {
    const i = el("input");
    i.type = "number";
    i.step = "1";
    i.value = String(Math.round(value));
    i.addEventListener("change", () => apply(Number(i.value)));
    i.id = id;
    return i;
  }

  private containerSelect(
    id: string,
    current: string | undefined,
    exclude: ReadonlySet<string>,
    apply: (v: string | undefined) => void,
  ): HTMLSelectElement {
    const s = el("select");
    s.id = id;
    const top = el("option", undefined, "Top level (no container)");
    top.value = "";
    s.append(top);
    for (const g of this.doc.diagram.groups) {
      if (exclude.has(g.id)) continue;
      const o = el(
        "option",
        undefined,
        `${g.label}${g.kind ? ` (${AWS_GROUP_STYLES[g.kind].name})` : ""}`,
      );
      o.value = g.id;
      s.append(o);
    }
    s.value = current ?? "";
    s.addEventListener("change", () => apply(s.value === "" ? undefined : s.value));
    return s;
  }

  private nodeInspector(root: HTMLElement, doc: CanonicalDocument, id: string): void {
    const n = doc.diagram.nodes.find((x) => x.id === id)!;
    root.append(el("h4", undefined, "Component"));
    const service = el("select");
    for (const cat of listServicesByCategory()) {
      const og = el("optgroup");
      og.label = AWS_CATEGORY_NAMES[cat.category];
      for (const s of cat.services) {
        const o = el(
          "option",
          undefined,
          s.shortName === s.name ? s.name : `${s.shortName} (${s.name})`,
        );
        o.value = s.id;
        og.append(o);
      }
      service.append(og);
    }
    if (n.service && !getService(n.service)) {
      const o = el("option", undefined, `${n.service} (unknown)`);
      o.value = n.service;
      service.prepend(o);
    }
    if (!n.service) {
      const o = el("option", undefined, "Generic component (no AWS service)");
      o.value = "";
      service.prepend(o);
    }
    service.value = n.service ?? "";
    service.addEventListener("change", () => {
      if (service.value === "") return;
      void this.commit("Changed service", updateNode(this.doc, id, { service: service.value }));
    });
    this.field(root, "aws-ed-f-service", "Service", service);
    this.field(
      root,
      "aws-ed-f-label",
      "Label",
      this.text(
        "aws-ed-f-label",
        n.label,
        200,
        (v) => void this.commit("Renamed component", updateNode(this.doc, id, { label: v })),
      ),
    );
    this.field(
      root,
      "aws-ed-f-subtitle",
      "Subtitle",
      this.text(
        "aws-ed-f-subtitle",
        n.subtitle ?? "",
        200,
        (v) => void this.commit("Changed subtitle", updateNode(this.doc, id, { subtitle: v })),
      ),
    );
    this.field(
      root,
      "aws-ed-f-container",
      "Container",
      this.containerSelect("aws-ed-f-container", n.groupId, new Set(), (v) => {
        void this.commit(
          `Moved ${n.label} into ${this.containerLabel(v)}`,
          moveToContainer(this.doc, id, v),
        ).then((ok) => {
          if (ok) this.pin([id]);
          else this.refresh();
        });
      }),
    );
    this.positionFields(root, id, n.x, n.y);
    this.configEditor(root, id, n.service, n.config);
    this.connections(root, doc, id);
    this.deleteButton(root, { type: "node", id });
  }

  private groupInspector(root: HTMLElement, doc: CanonicalDocument, id: string): void {
    const g = doc.diagram.groups.find((x) => x.id === id)!;
    root.append(el("h4", undefined, "Container"));
    const kind = el("select");
    const none = el("option", undefined, "Plain group");
    none.value = "";
    kind.append(none);
    for (const k of PALETTE_CONTAINERS) {
      const o = el("option", undefined, AWS_GROUP_STYLES[k].name);
      o.value = k;
      kind.append(o);
    }
    kind.value = g.kind ?? "";
    kind.addEventListener("change", () => {
      if (kind.value === "") return;
      void this.commit(
        "Changed container kind",
        updateGroup(this.doc, id, { kind: kind.value as GroupKind }),
      ).then((ok) => {
        if (!ok) this.refresh();
      });
    });
    this.field(root, "aws-ed-f-kind", "Kind", kind);
    this.field(
      root,
      "aws-ed-f-label",
      "Label",
      this.text(
        "aws-ed-f-label",
        g.label,
        200,
        (v) => void this.commit("Renamed container", updateGroup(this.doc, id, { label: v })),
      ),
    );
    this.field(
      root,
      "aws-ed-f-container",
      "Inside",
      this.containerSelect("aws-ed-f-container", g.parentId, subtreeIds(doc, id), (v) => {
        void this.commit(
          `Moved ${g.label} into ${this.containerLabel(v)}`,
          moveToContainer(this.doc, id, v),
        ).then((ok) => {
          if (ok) this.pin(subtreeIds(this.doc, id));
          else this.refresh();
        });
      }),
    );
    if (g.frame) this.positionFields(root, id, g.frame.x, g.frame.y);
    const inside = doc.diagram.nodes.filter((n) => n.groupId === id).length;
    root.append(
      el(
        "p",
        "muted small",
        `Contains ${inside} components. Deleting the container keeps them and moves them up one level.`,
      ),
    );
    this.deleteButton(root, { type: "group", id });
  }

  private edgeInspector(root: HTMLElement, doc: CanonicalDocument, id: string): void {
    const e = doc.diagram.edges.find((x) => x.id === id)!;
    root.append(el("h4", undefined, "Connector"));
    root.append(el("p", "muted small", `${this.labelOfNode(e.from)} to ${this.labelOfNode(e.to)}`));
    this.field(
      root,
      "aws-ed-f-label",
      "Label",
      this.text(
        "aws-ed-f-label",
        e.label ?? "",
        200,
        (v) => void this.commit("Changed connector label", updateEdge(this.doc, id, { label: v })),
      ),
    );
    const step = this.num("aws-ed-f-step", e.step ?? 0, (v) => {
      void this.commit(
        "Changed step",
        updateEdge(this.doc, id, { step: v === 0 || Number.isNaN(v) ? null : v }),
      ).then((ok) => {
        if (!ok) this.refresh();
      });
    });
    step.min = "0";
    step.max = "99";
    this.field(root, "aws-ed-f-step", "Step (0 = none)", step);
    this.deleteButton(root, { type: "edge", id });
  }

  private positionFields(root: HTMLElement, id: string, x: number, y: number): void {
    const row = el("div", "aws-ed-pos");
    const apply = (): void => {
      const nx = Number((document.getElementById("aws-ed-f-x") as HTMLInputElement).value);
      const ny = Number((document.getElementById("aws-ed-f-y") as HTMLInputElement).value);
      const g = this.doc.diagram.groups.some((q) => q.id === id)
        ? subtreeIds(this.doc, id)
        : new Set([id]);
      void this.commit("Moved element", setPosition(this.doc, id, nx, ny)).then((ok) => {
        if (ok) this.pin(g);
        else this.refresh();
      });
    };
    const fx = this.num("aws-ed-f-x", x, apply);
    const fy = this.num("aws-ed-f-y", y, apply);
    this.field(row, "aws-ed-f-x", "X", fx);
    this.field(row, "aws-ed-f-y", "Y", fy);
    root.append(row);
  }

  private configEditor(
    root: HTMLElement,
    id: string,
    service: string | undefined,
    config: Record<string, string> | undefined,
  ): void {
    const box = el("fieldset", "aws-ed-config");
    box.append(el("legend", undefined, "Settings"));
    const known = service ? (getService(service)?.configKeys ?? {}) : {};
    const list = el("datalist");
    list.id = "aws-ed-config-keys";
    for (const [k, d] of Object.entries(known)) {
      const o = el("option");
      o.value = k;
      o.label = d;
      list.append(o);
    }
    box.append(list);
    if (this.configRows.length === 0 || this.configFor !== id) {
      this.configRows = Object.entries(config ?? {});
      this.configFor = id;
    }
    const rows = el("div", "aws-ed-config-rows");
    this.configRows.forEach(([k, v], i) => {
      const row = el("div", "aws-ed-config-row");
      const ki = el("input");
      ki.type = "text";
      ki.value = k;
      ki.maxLength = 48;
      ki.setAttribute("list", "aws-ed-config-keys");
      ki.setAttribute("aria-label", `Setting ${i + 1} key`);
      ki.id = `aws-ed-cfg-k${i}`;
      const vi = el("input");
      vi.type = "text";
      vi.value = v;
      vi.maxLength = 120;
      vi.setAttribute("aria-label", `Setting ${i + 1} value`);
      vi.id = `aws-ed-cfg-v${i}`;
      ki.addEventListener("input", () => (this.configRows[i] = [ki.value, vi.value]));
      vi.addEventListener("input", () => (this.configRows[i] = [ki.value, vi.value]));
      const rm = el("button", undefined, "Remove");
      rm.type = "button";
      rm.setAttribute("aria-label", `Remove setting ${k || i + 1}`);
      rm.addEventListener("click", () => {
        this.configRows.splice(i, 1);
        this.renderInspector();
      });
      row.append(ki, vi, rm);
      rows.append(row);
    });
    box.append(rows);
    const msg = el("p", "aws-ed-config-msg small");
    msg.id = "aws-ed-config-msg";
    msg.setAttribute("role", "status");
    const actions = el("div", "pane-actions");
    const add = el("button", undefined, "Add setting");
    add.type = "button";
    add.addEventListener("click", () => {
      this.configRows.push(["", ""]);
      this.renderInspector();
      document.getElementById(`aws-ed-cfg-k${this.configRows.length - 1}`)?.focus();
    });
    const save = el("button", "primary", "Save settings");
    save.type = "button";
    save.id = "aws-ed-cfg-save";
    save.addEventListener("click", () => {
      const check = checkConfigEntries(this.configRows);
      msg.textContent = check.ok ? "" : check.errors.join(" ");
      msg.classList.toggle("error", !check.ok);
      if (!check.ok) return;
      void this.commit("Changed settings", setConfig(this.doc, id, this.configRows));
    });
    actions.append(add, save);
    box.append(actions, msg);
    root.append(box);
  }
  private configFor = "";

  private connections(root: HTMLElement, doc: CanonicalDocument, id: string): void {
    const box = el("fieldset", "aws-ed-connections");
    box.append(el("legend", undefined, "Connectors"));
    const mine = doc.diagram.edges.filter((e) => e.from === id || e.to === id);
    if (mine.length === 0) box.append(el("p", "muted small", "Not connected yet."));
    const ul = el("ul", "aws-ed-conn-list");
    for (const e of mine) {
      const li = el("li");
      const b = el(
        "button",
        "link",
        `${this.labelOfNode(e.from)} → ${this.labelOfNode(e.to)}${e.label ? ` (${e.label})` : ""}`,
      );
      b.type = "button";
      b.addEventListener("click", () => this.select({ type: "edge", id: e.id }));
      li.append(b);
      ul.append(li);
    }
    box.append(ul);
    const target = el("select");
    target.id = "aws-ed-connect-to";
    target.setAttribute("aria-label", "Connect to");
    for (const n of doc.diagram.nodes) {
      if (n.id === id) continue;
      const o = el("option", undefined, n.label);
      o.value = n.id;
      target.append(o);
    }
    const go = el("button", undefined, "Connect to");
    go.type = "button";
    go.addEventListener("click", () => {
      if (target.value) void this.commit("Added connector", connect(this.doc, id, target.value));
    });
    const row = el("div", "aws-ed-conn-add");
    row.append(go, target);
    box.append(row);
    root.append(box);
  }

  private deleteButton(root: HTMLElement, sel: Selection): void {
    const b = el("button", "danger", "Delete");
    b.type = "button";
    b.id = "aws-ed-delete";
    b.addEventListener("click", () => void this.remove(sel));
    root.append(b);
  }

  // ---- test and automation hooks (read only) --------------------------------------------------

  /** Current editor document, or undefined outside a session. */
  snapshot(): CanonicalDocument | undefined {
    return this.history?.present.doc;
  }
}

/** Create the editor on the page. Call once after the DOM exists. */
export function createAwsEditor(host: AwsEditorHost): AwsEditor {
  return new AwsEditor(host);
}
