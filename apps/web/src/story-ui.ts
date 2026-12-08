import {
  validateCanonical,
  type Caption,
  type CameraKeyframe,
  type CanonicalDocument,
  type Chapter,
  type Story,
} from "@archflow/canonical-model";
import {
  chapterIndexAt,
  chapterStart,
  freeStoryId,
  moveChapter,
  outlineStory,
  reconcileStory,
  removeChapter,
  resizeChapter,
  storyDuration,
} from "@archflow/renderer-adapter";

/**
 * The Story tab: chapters of the loaded animation. It owns the story and builds its own DOM; the
 * application decides what the player shows through `StoryHost.show`. Every edit is checked by the
 * canonical validator before it is kept, and can be undone.
 */

export interface StoryHost {
  /** Show this story on the canvas (undefined: the plain animation), from `seek` when given. */
  show(story: Story | undefined, how: { seek?: number; play?: boolean }): void;
}

const UNDO_LIMIT = 30;

interface Kept {
  key: string;
  nodes: string[];
  story: Story | undefined;
  /** The document `story` refers to. */
  doc: CanonicalDocument | undefined;
  /** The story the source itself carried, to notice when the source brings a new one. */
  fromSource: string;
}

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { cls?: string; text?: string } = {},
  ...children: Node[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (props.cls) e.className = props.cls;
  if (props.text !== undefined) e.textContent = props.text;
  e.append(...children);
  return e;
}

const secs = (ms: number): string => String(Math.round(ms / 100) / 10);

export class StoryEditor {
  private doc: CanonicalDocument | undefined;
  private entry: Kept | undefined;
  private story: Story | undefined;
  /** Stories of the diagrams opened in this session, so switching examples loses nothing. */
  private readonly kept: Kept[] = [];
  /** Each step with the document it refers to: the diagram may have changed since. */
  private undoStack: { story: Story | undefined; doc: CanonicalDocument }[] = [];
  /** Stories of simulation views, never mixed with the authored ones. */
  private readonly scratch: Kept[] = [];
  private held:
    | {
        entry: Kept | undefined;
        doc: CanonicalDocument | undefined;
        story: Story | undefined;
        undoStack: StoryEditor["undoStack"];
        selected: number;
        active: boolean;
      }
    | undefined;
  private suspended = false;
  private selected = 0;
  private previewing: number | undefined;
  private active = false;
  private message = "";

  constructor(private readonly host: StoryHost) {
    $<HTMLInputElement>("story-mode").addEventListener("change", (e) =>
      this.setActive((e.target as HTMLInputElement).checked),
    );
    $<HTMLInputElement>("story-captions").addEventListener("change", (e) => {
      if (this.story)
        this.commit({ ...this.story, showCaptions: (e.target as HTMLInputElement).checked });
    });
    $("story-generate").addEventListener("click", () => this.generate());
    $("story-add").addEventListener("click", () => this.add());
    $("story-undo").addEventListener("click", () => this.undo());
    $("story-play").addEventListener("click", () => this.previewStory());
    $("story-prev").addEventListener("click", () => this.select(this.selected - 1));
    $("story-next").addEventListener("click", () => this.select(this.selected + 1));
  }

  /** The story as edited (for the JSON download), or undefined. */
  get value(): Story | undefined {
    return this.story;
  }

  /** The authored story, also while a simulation has set it aside. */
  get authored(): Story | undefined {
    return this.held ? this.held.story : this.story;
  }

  get isSuspended(): boolean {
    return this.suspended;
  }

  /** What the player should show now: one chapter while it is previewed, else the whole story. */
  get shown(): Story | undefined {
    if (this.suspended || !this.active || !this.story) return undefined;
    const solo = this.previewing === undefined ? undefined : this.story.chapters[this.previewing];
    return solo ? { ...this.story, chapters: [solo] } : this.story;
  }

  get isActive(): boolean {
    return this.shown !== undefined;
  }

  /** Mark the chapter the story timeline is in (called on every frame; writes only changes). */
  markPlaying(t: number): void {
    const shown = this.shown;
    const index = !shown ? -1 : (this.previewing ?? chapterIndexAt(shown, t));
    const rows = $("chapters").children;
    for (let i = 0; i < rows.length; i++) rows[i]!.classList.toggle("playing", i === index);
  }

  /** Back to the whole story (used before a video export). */
  endPreview(): void {
    if (this.previewing === undefined) return;
    this.previewing = undefined;
    this.host.show(this.shown, {});
  }

  /** Set the authored story aside while the player shows a simulation of the diagram. */
  hold(): void {
    if (this.held) return;
    const { entry, doc, story, undoStack, selected, active } = this;
    this.held = { entry, doc, story, undoStack, selected, active };
    this.entry = this.doc = this.story = undefined;
    this.undoStack = [];
    this.selected = 0;
    this.active = false;
    this.previewing = undefined;
  }

  /** Bring the authored story back exactly as it was set aside. */
  release(): void {
    this.suspended = false;
    if (!this.held) return this.render();
    Object.assign(this, this.held);
    this.held = undefined;
    this.previewing = undefined;
    this.message = "";
    this.render();
  }

  /** A live simulation owns the canvas: no story playback or editing until it ends. */
  suspend(on: boolean): void {
    this.suspended = on;
    if (on) {
      this.active = false;
      this.previewing = undefined;
    }
    this.render();
  }

  /**
   * A new animation was loaded. `source` is the story carried by its source document. A story
   * edited here stays with its diagram; references the diagram no longer has are removed.
   */
  setDocument(doc: CanonicalDocument, source: Story | undefined): void {
    if (this.entry) {
      this.entry.story = this.story;
      this.entry.doc = this.doc;
    }
    const kept = this.held ? this.scratch : this.kept;
    const key = JSON.stringify([doc.diagram.id, doc.diagram.name]);
    const nodes = doc.diagram.nodes.map((n) => n.id);
    // typed descriptions share an id and a default name: most components must match too
    let entry = kept.find(
      (k) =>
        k.key === key && k.nodes.filter((id) => nodes.includes(id)).length * 2 >= k.nodes.length,
    );
    if (!entry)
      kept.push((entry = { key, nodes, story: undefined, doc: undefined, fromSource: "" }));
    entry.nodes = nodes;
    const carried = source ? JSON.stringify(source) : "";
    const fresh = carried !== "" && entry.fromSource !== carried;
    let story = fresh ? source : entry.story;
    // a story from the source refers to this document; an edited one to the one before
    const previous = fresh ? undefined : entry.doc;
    // loading without a source story must not forget the one the source last carried
    if (carried) entry.fromSource = carried;
    if (entry !== this.entry) {
      this.undoStack = [];
      this.selected = 0;
      if (!story) this.active = false;
    }
    this.entry = entry;
    this.doc = doc;
    this.previewing = undefined;
    this.message = "";
    if (story) {
      const r = reconcileStory(story, doc, previous);
      story = r.story;
      if (r.dropped.length > 0)
        this.message = `Removed from the story, no longer in the diagram: ${r.dropped.join(", ")}.`;
    }
    this.story = story;
    this.selected = Math.min(this.selected, Math.max(0, (story?.chapters.length ?? 1) - 1));
    this.render();
  }

  /** Replace the document after a layout fix: same diagram, same story. */
  updateDocument(doc: CanonicalDocument): void {
    this.doc = doc;
  }

  private setActive(on: boolean): void {
    this.active = on && this.story !== undefined;
    this.previewing = undefined;
    this.host.show(this.shown, { seek: 0 });
    this.render();
  }

  /** Keep `next` if it is a valid story for this diagram. */
  private commit(next: Story | undefined, message = ""): boolean {
    if (!this.doc) return false;
    const story = next?.chapters.length ? next : undefined;
    if (story) {
      const r = validateCanonical({ ...this.doc, story });
      const bad = r.errors.find((e) => e.code.startsWith("story.") || e.path.startsWith("/story"));
      if (bad) {
        this.message = `Not changed: ${bad.message}.`;
        this.render();
        return false;
      }
    }
    this.undoStack.push({ story: this.story, doc: this.doc });
    if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
    this.story = story;
    if (!story) this.active = false;
    this.selected = Math.max(0, Math.min(this.selected, (story?.chapters.length ?? 1) - 1));
    this.previewing = undefined;
    this.message = message;
    this.host.show(this.shown, {});
    this.render();
    return true;
  }

  private undo(): void {
    const step = this.undoStack.pop();
    if (!step || !this.doc) return;
    const r = step.story && reconcileStory(step.story, this.doc, step.doc);
    this.story = r?.story;
    if (!this.story) this.active = false;
    this.previewing = undefined;
    this.selected = Math.max(0, Math.min(this.selected, (this.story?.chapters.length ?? 1) - 1));
    this.message = r?.dropped.length
      ? `Undone, without what is no longer in the diagram: ${r.dropped.join(", ")}.`
      : "Undone.";
    this.host.show(this.shown, {});
    this.render();
  }

  private generate(): void {
    if (!this.doc) return;
    this.selected = 0;
    this.commit(
      outlineStory(this.doc),
      this.story
        ? "Outline generated from the animation. Undo brings your chapters back."
        : "Outline generated from the animation. Edit any chapter.",
    );
  }

  private add(): void {
    if (!this.doc) return;
    const story = this.story ?? { chapters: [] };
    const n = story.chapters.length;
    const chapter: Chapter = {
      id: freeStoryId(story, "chapter"),
      title: `Chapter ${n + 1}`,
      fromMs: 0,
      durationMs: 4000,
    };
    this.selected = n;
    this.commit({ ...story, chapters: [...story.chapters, chapter] });
  }

  private select(index: number): void {
    if (!this.story || index < 0 || index >= this.story.chapters.length) return;
    this.selected = index;
    if (this.previewing !== undefined) this.previewing = undefined;
    if (this.active) this.host.show(this.shown, { seek: chapterStart(this.story, index) });
    this.render();
  }

  private previewChapter(): void {
    if (!this.story) return;
    this.active = true;
    this.previewing = this.selected;
    this.host.show(this.shown, { seek: 0, play: true });
    this.render();
  }

  private previewStory(): void {
    if (!this.story) return;
    this.active = true;
    this.previewing = undefined;
    this.host.show(this.shown, { seek: 0, play: true });
    this.render();
  }

  private patch(change: (c: Chapter) => Chapter): void {
    const story = this.story;
    if (!story) return;
    this.commit({
      ...story,
      chapters: story.chapters.map((c, i) => (i === this.selected ? change(c) : c)),
    });
  }

  // --- rendering --------------------------------------------------------------------------------

  private render(): void {
    // keep the keyboard on the control that was in use when the list is rebuilt
    const focusKey = (document.activeElement as HTMLElement | null)?.dataset?.["k"];
    const story = this.story;
    const ready = this.doc !== undefined;
    $<HTMLInputElement>("story-mode").checked = this.active;
    $<HTMLInputElement>("story-mode").disabled = !story;
    $<HTMLInputElement>("story-captions").checked = story?.showCaptions !== false;
    $<HTMLInputElement>("story-captions").disabled = !story;
    $<HTMLButtonElement>("story-generate").disabled = !ready;
    $<HTMLButtonElement>("story-add").disabled = !ready;
    $<HTMLButtonElement>("story-undo").disabled = this.undoStack.length === 0;
    $("story-empty").hidden = story !== undefined;
    $("story-body").hidden = !story;
    // everything but the message, which must stay readable
    for (const child of $("pane-story").children as HTMLCollectionOf<HTMLElement>)
      child.inert = this.suspended && !child.contains($("story-message"));
    $("story-message").textContent = this.suspended
      ? "Story mode is paused while a live simulation runs. Reset or go back to editing to use it."
      : this.message;
    if (!story) return;
    $("story-total").textContent =
      `${story.chapters.length} chapter${story.chapters.length === 1 ? "" : "s"} · ${secs(storyDuration(story))} s`;
    $<HTMLButtonElement>("story-prev").disabled = this.selected === 0;
    $<HTMLButtonElement>("story-next").disabled = this.selected >= story.chapters.length - 1;
    $("chapters").replaceChildren(...story.chapters.map((c, i) => this.chapterRow(c, i)));
    $("chapter-editor").replaceChildren(...this.editor(story.chapters[this.selected]!));
    if (focusKey)
      document.querySelector<HTMLElement>(`#pane-story [data-k="${focusKey}"]`)?.focus();
  }

  private button(label: string, key: string, run: () => void, title?: string): HTMLButtonElement {
    const b = el("button", { text: label });
    b.type = "button";
    b.dataset["k"] = key;
    if (title) {
      b.title = title;
      b.setAttribute("aria-label", title);
    }
    b.addEventListener("click", run);
    return b;
  }

  private chapterRow(c: Chapter, i: number): HTMLLIElement {
    const story = this.story!;
    const pick = this.button(`${i + 1}. ${c.title || "Untitled"}`, `pick-${c.id}`, () =>
      this.select(i),
    );
    pick.className = "chapter-pick";
    if (i === this.selected) pick.setAttribute("aria-current", "true");
    const move = (by: number): void => {
      if (this.selected === i) this.selected = i + by;
      this.commit(moveChapter(story, i, by));
    };
    const up = this.button("↑", `up-${c.id}`, () => move(-1), `Move chapter ${i + 1} up`);
    const down = this.button("↓", `down-${c.id}`, () => move(1), `Move chapter ${i + 1} down`);
    up.disabled = i === 0;
    down.disabled = i === story.chapters.length - 1;
    const del = this.button(
      "✕",
      `del-${c.id}`,
      () => this.commit(removeChapter(story, i), "Chapter deleted. Undo brings it back."),
      `Delete chapter ${i + 1}`,
    );
    return el(
      "li",
      {},
      pick,
      el("span", { cls: "muted small", text: `${secs(c.durationMs)} s` }),
      up,
      down,
      del,
    );
  }

  /** A labelled control; the change is applied after focus has moved on. */
  private field<E extends HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
    label: string,
    key: string,
    control: E,
    value: string,
    apply: (v: string) => void,
  ): HTMLLabelElement {
    control.value = value;
    control.dataset["k"] = key;
    control.addEventListener("change", () => setTimeout(() => apply(control.value), 0));
    return el("label", { cls: "field" }, el("span", { cls: "field-label", text: label }), control);
  }

  private text(max: number): HTMLInputElement {
    const i = el("input");
    i.type = "text";
    i.maxLength = max;
    return i;
  }

  private area(max: number, rows = 2): HTMLTextAreaElement {
    const a = el("textarea");
    a.maxLength = max;
    a.rows = rows;
    return a;
  }

  private seconds(
    label: string,
    key: string,
    ms: number | undefined,
    apply: (ms: number | undefined) => void,
  ): HTMLLabelElement {
    const i = el("input");
    i.type = "number";
    i.min = "0";
    i.step = "0.1";
    return this.field(label, key, i, ms === undefined ? "" : secs(ms), (v) => {
      const n = Number(v);
      apply(v.trim() === "" || !Number.isFinite(n) || n < 0 ? undefined : Math.round(n * 1000));
    });
  }

  private choice(options: [string, string][]): HTMLSelectElement {
    const s = el("select");
    s.append(...options.map(([value, label]) => new Option(label, value)));
    return s;
  }

  private checklist(
    title: string,
    key: string,
    items: [string, string][],
    chosen: readonly string[],
    apply: (ids: string[]) => void,
  ): HTMLDetailsElement {
    const d = el("details", { cls: "checklist" });
    d.id = `story-list-${key}`;
    d.open = document.querySelector<HTMLDetailsElement>(`#story-list-${key}`)?.open ?? false;
    d.append(el("summary", { text: `${title} (${chosen.length})` }));
    for (const [id, label] of items) {
      const box = el("input");
      box.type = "checkbox";
      box.checked = chosen.includes(id);
      box.dataset["k"] = `${key}-${id}`;
      box.addEventListener("change", () =>
        apply(box.checked ? [...chosen, id] : chosen.filter((x) => x !== id)),
      );
      d.append(el("label", { cls: "check" }, box, el("span", { text: label })));
    }
    return d;
  }

  private editor(c: Chapter): Node[] {
    const doc = this.doc!;
    const name = new Map(doc.diagram.nodes.map((n) => [n.id, n.label || n.id]));
    const nodes: [string, string][] = doc.diagram.nodes.map((n) => [n.id, name.get(n.id)!]);
    const edges: [string, string][] = doc.diagram.edges.map((e) => [
      e.id,
      `${name.get(e.from)} → ${name.get(e.to)}${e.label ? ` (${e.label})` : ""}`,
    ]);
    const optional = <K extends keyof Chapter>(key: K, value: Chapter[K] | undefined): void =>
      this.patch((x) => {
        const next = { ...x };
        const empty =
          value === undefined || value === "" || (Array.isArray(value) && !value.length);
        if (empty) delete next[key];
        else next[key] = value!;
        return next;
      });

    const preview = this.button("Preview chapter", "preview", () => this.previewChapter());
    preview.className = "primary";

    return [
      el("div", { cls: "pane-actions" }, preview),
      this.field("Title", "title", this.text(200), c.title, (v) =>
        this.patch((x) => ({ ...x, title: v })),
      ),
      this.field("Description", "description", this.area(2000), c.description ?? "", (v) =>
        optional("description", v),
      ),
      el(
        "div",
        { cls: "trio" },
        this.seconds("Plays from (s)", "from", c.fromMs, (v) =>
          this.patch((x) => ({ ...x, fromMs: v ?? 0 })),
        ),
        this.seconds("Holds at (s)", "to", c.toMs, (v) => optional("toMs", v)),
        this.seconds("Length (s)", "duration", c.durationMs, (v) =>
          this.patch((x) => resizeChapter(x, Math.max(100, v ?? x.durationMs))),
        ),
      ),
      this.checklist("Components", "nodes", nodes, c.nodes ?? [], (ids) => optional("nodes", ids)),
      this.checklist("Connectors", "edges", edges, c.edges ?? [], (ids) => optional("edges", ids)),
      el("h3", { text: "Captions" }),
      ...(c.captions ?? []).map((t, i) => this.captionRow(c, t, i, nodes)),
      this.button("Add caption", "add-caption", () => this.addCaption(c)),
      el("h3", { text: "Camera" }),
      ...this.cameraRows(c, nodes),
      el("h3", { text: "Highlights" }),
      el("p", {
        cls: "muted small",
        text: c.highlights?.length
          ? "Timed highlights replace the outline of the chapter's components."
          : "The chapter's components and connectors are outlined for the whole chapter.",
      }),
      ...(c.highlights ?? []).map((h, i) => {
        const set = (change: Partial<typeof h>): void =>
          this.patch((x) => ({
            ...x,
            highlights: x.highlights!.map((y, j) => (j === i ? { ...y, ...change } : y)),
          }));
        return el(
          "div",
          { cls: "story-item" },
          el("p", {
            cls: "small",
            text: [
              ...(h.nodes ?? []).map((id) => name.get(id)),
              ...(h.edges ?? []).map((id) => edges.find((e) => e[0] === id)?.[1]),
            ].join(", "),
          }),
          el(
            "div",
            { cls: "pair" },
            this.seconds("At (s)", `h-at-${i}`, h.atMs, (v) => set({ atMs: v ?? 0 })),
            this.seconds("For (s)", `h-for-${i}`, h.durationMs, (v) =>
              set({ durationMs: v ?? h.durationMs }),
            ),
          ),
          this.button("Remove highlight", `h-del-${i}`, () =>
            optional(
              "highlights",
              c.highlights!.filter((_, j) => j !== i),
            ),
          ),
        );
      }),
      this.button("Add timed highlight of the selection", "add-highlight", () => {
        if (!c.nodes?.length && !c.edges?.length) {
          this.message = "Choose components or connectors for the chapter first.";
          this.render();
          return;
        }
        optional("highlights", [
          ...(c.highlights ?? []),
          {
            atMs: 0,
            durationMs: c.durationMs,
            ...(c.nodes ? { nodes: c.nodes } : {}),
            ...(c.edges ? { edges: c.edges } : {}),
          },
        ]);
      }),
      this.field(
        "Speaker notes (never shown in the video)",
        "narration",
        this.area(2000),
        c.narration ?? "",
        (v) => optional("narration", v),
      ),
    ];
  }

  private addCaption(c: Chapter): void {
    // after the last bottom caption; the existing ones are shortened when the chapter is full
    const bottom = (c.captions ?? []).filter((t) => !t.nodeId && t.position !== "top");
    let atMs = Math.max(0, ...bottom.map((t) => t.atMs + t.durationMs));
    let captions = c.captions ?? [];
    const last = [...bottom].sort((a, b) => b.atMs - a.atMs)[0];
    if (last && atMs + 500 > c.durationMs) {
      const half = Math.floor(last.durationMs / 2);
      captions = captions.map((t) => (t.id === last.id ? { ...t, durationMs: half } : t));
      atMs = last.atMs + half;
    }
    // a caption lasts at least 0.1 s
    if ((last && last.durationMs < 200) || c.durationMs - atMs < 100) {
      this.message = "No room for another caption: make the chapter longer first.";
      this.render();
      return;
    }
    const caption: Caption = {
      id: freeStoryId(this.story!, "caption"),
      atMs,
      durationMs: c.durationMs - atMs,
      text: "New caption",
    };
    this.patch((x) => ({ ...x, captions: [...captions, caption] }));
  }

  private captionRow(c: Chapter, t: Caption, i: number, nodes: [string, string][]): HTMLElement {
    const set = (next: Caption): void =>
      this.patch((x) => ({ ...x, captions: x.captions!.map((y, j) => (j === i ? next : y)) }));
    const where = this.choice([
      ["bottom", "Bottom"],
      ["top", "Top"],
      ...nodes.map(([id, label]): [string, string] => [`@${id}`, `Beside ${label}`]),
    ]);
    return el(
      "div",
      { cls: "story-item" },
      this.field(`Caption ${i + 1}`, `c-text-${t.id}`, this.area(500), t.text, (v) =>
        set({ ...t, text: v }),
      ),
      el(
        "div",
        { cls: "pair" },
        this.seconds("At (s)", `c-at-${t.id}`, t.atMs, (v) => set({ ...t, atMs: v ?? 0 })),
        this.seconds("For (s)", `c-for-${t.id}`, t.durationMs, (v) =>
          set({ ...t, durationMs: v ?? t.durationMs }),
        ),
      ),
      this.field(
        "Position",
        `c-where-${t.id}`,
        where,
        t.nodeId ? `@${t.nodeId}` : (t.position ?? "bottom"),
        (v) => {
          const rest: Caption = { ...t };
          delete rest.nodeId;
          delete rest.position;
          set(
            v.startsWith("@")
              ? { ...rest, nodeId: v.slice(1) }
              : { ...rest, position: v as "top" | "bottom" },
          );
        },
      ),
      this.button("Remove caption", `c-del-${t.id}`, () =>
        this.patch((x) => {
          const captions = c.captions!.filter((_, j) => j !== i);
          const next = { ...x, captions };
          if (captions.length === 0) delete (next as Partial<Chapter>).captions;
          return next;
        }),
      ),
    );
  }

  private cameraRows(c: Chapter, nodes: [string, string][]): Node[] {
    const groups = this.doc!.diagram.groups;
    const options: [string, string][] = [
      ["", "Whole diagram"],
      ...nodes.map(([id, label]): [string, string] => [`n:${id}`, label]),
      ...groups.map((g): [string, string] => [`g:${g.id}`, `Group: ${g.label || g.id}`]),
    ];
    const keys = c.camera ?? [];
    const save = (next: CameraKeyframe[]): void =>
      this.patch((x) => {
        const out = { ...x, camera: next };
        if (next.length === 0) delete (out as Partial<Chapter>).camera;
        return out;
      });
    const target = (k: CameraKeyframe): string =>
      k.groupId !== undefined
        ? `g:${k.groupId}`
        : k.nodes?.length === 1
          ? `n:${k.nodes[0]}`
          : k.nodes?.length || k.edges?.length
            ? "keep"
            : "";
    return [
      el("p", {
        cls: "muted small",
        text: keys.length
          ? "From each keyframe the camera eases to its target."
          : "Without keyframes the camera frames the chapter's components and connectors.",
      }),
      ...keys.map((k, i) => {
        const value = target(k);
        const select = this.choice(
          value === "keep" ? [["keep", "Several elements"], ...options] : options,
        );
        return el(
          "div",
          { cls: "story-item" },
          el(
            "div",
            { cls: "pair" },
            this.seconds("At (s)", `k-at-${i}`, k.atMs, (v) =>
              save(keys.map((y, j) => (j === i ? { ...y, atMs: v ?? 0 } : y))),
            ),
            this.field("Frame", `k-focus-${i}`, select, value, (v) => {
              if (v === "keep") return;
              const next: CameraKeyframe = {
                atMs: k.atMs,
                ...(v.startsWith("n:") ? { nodes: [v.slice(2)] } : {}),
                ...(v.startsWith("g:") ? { groupId: v.slice(2) } : {}),
              };
              save(keys.map((y, j) => (j === i ? next : y)));
            }),
          ),
          this.button("Remove keyframe", `k-del-${i}`, () => save(keys.filter((_, j) => j !== i))),
        );
      }),
      this.button("Add camera keyframe", "add-key", () => {
        const atMs = keys.length
          ? Math.min(c.durationMs, Math.max(...keys.map((k) => k.atMs)) + 2000)
          : 0;
        save([
          ...keys,
          {
            atMs,
            ...(c.nodes ? { nodes: c.nodes } : {}),
            ...(c.edges ? { edges: c.edges } : {}),
          },
        ]);
      }),
    ];
  }
}
