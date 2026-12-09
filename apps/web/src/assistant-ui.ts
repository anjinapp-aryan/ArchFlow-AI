import {
  buildAssistantContext,
  understandArchitecture,
  type AssistantContext,
  type AssistantInputs,
} from "@archflow/architecture-intelligence";
import type { CanonicalDocument } from "@archflow/canonical-model";
import { callAssistant, type AssistantResult, type WorkflowName } from "./assistant-client.ts";
import { renderArchitecture, renderAlternatives } from "./assistant-architecture.ts";
import { renderChanges } from "./assistant-changes.ts";
import { renderChat } from "./assistant-chat.ts";
import { renderDecisions } from "./assistant-decisions.ts";
import { type AssistantHost, type Ctx } from "./assistant-dom.ts";
import { renderRequirements } from "./assistant-requirements.ts";
import { renderReview } from "./assistant-review.ts";
import {
  STAGES,
  STAGE_LABEL,
  emptyState,
  exportAssistantJson,
  hasAnythingToExport,
  type AssistantState,
  type Stage,
} from "./assistant-state.ts";
import { requestExplanation, walkthroughToStory, type WalkthroughStep } from "./explain.ts";

export type { AssistantHost } from "./assistant-dom.ts";

/**
 * The Assistant tab (Phase 5): requirements -> architecture -> alternatives -> decisions ->
 * review -> changes -> chat, inside the normal workspace. It owns its DOM skeleton (index.html),
 * keeps its state in memory only, and never touches the diagram except through `AssistantHost`
 * (the editor's own pipeline, with one undo stack). Every label is inserted as text.
 */

const $ = <T extends HTMLElement>(id: string): T => {
  const e = document.getElementById(id);
  if (!e) throw new Error(`missing #${id}`);
  return e as T;
};

const RENDERERS: Record<Stage, (ctx: Ctx) => HTMLElement[]> = {
  requirements: renderRequirements,
  architecture: renderArchitecture,
  alternatives: renderAlternatives,
  decisions: renderDecisions,
  review: renderReview,
  changes: renderChanges,
  chat: renderChat,
};

export class AssistantUi {
  readonly state: AssistantState = emptyState();
  private stage: Stage = "requirements";
  private running: AbortController | undefined;
  private readonly ctx: Ctx;

  constructor(private readonly host: AssistantHost) {
    const tabs = $("as-tabs");
    STAGES.forEach((s, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.setAttribute("role", "tab");
      b.id = `as-tab-${s}`;
      b.setAttribute("aria-controls", `as-panel-${s}`);
      b.setAttribute("aria-selected", String(s === this.stage));
      b.tabIndex = s === this.stage ? 0 : -1;
      b.textContent = `${i + 1} ${STAGE_LABEL[s]}`;
      b.addEventListener("click", () => this.select(s));
      tabs.append(b);
    });
    tabs.addEventListener("keydown", (e) => {
      const i = STAGES.indexOf(this.stage);
      const j =
        e.key === "ArrowRight"
          ? (i + 1) % STAGES.length
          : e.key === "ArrowLeft"
            ? (i - 1 + STAGES.length) % STAGES.length
            : e.key === "Home"
              ? 0
              : e.key === "End"
                ? STAGES.length - 1
                : -1;
      if (j < 0) return;
      e.preventDefault();
      e.stopPropagation();
      this.select(STAGES[j]!, true);
    });
    $("as-cancel").addEventListener("click", () => this.running?.abort());
    $("as-undo").addEventListener("click", () => void this.undoLast());
    $("as-save").addEventListener("click", () => this.save());
    this.ctx = this.makeCtx();
    this.refreshBar();
    this.render();
  }

  // --- public API (main.ts) ------------------------------------------------------------------

  /** The diagram in the editor changed (animated, reloaded, undone). */
  documentChanged(): void {
    const doc = this.host.document();
    const s = this.state.selected;
    if (doc) {
      if (s.componentId && !doc.diagram.nodes.some((n) => n.id === s.componentId))
        delete s.componentId;
      if (s.relationshipId && !doc.diagram.edges.some((e) => e.id === s.relationshipId))
        delete s.relationshipId;
    }
    this.refreshBar();
    if (!this.running && !$("pane-assistant").hidden) this.render();
  }

  /** Show a stage (also used by the E2E tests). */
  select(stage: Stage, focus = false): void {
    this.stage = stage;
    for (const s of STAGES) {
      const on = s === stage;
      const tab = $(`as-tab-${s}`);
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
      $(`as-panel-${s}`).hidden = !on;
      if (on && focus) tab.focus();
    }
    this.render();
  }

  // --- internals -----------------------------------------------------------------------------

  private setStatus(text: string, level: "" | "ok" | "error" = ""): void {
    const p = $("as-status");
    p.textContent = text;
    p.className = `ai-status${level ? ` ${level}` : ""}`;
  }

  private refreshBar(): void {
    const undo = $<HTMLButtonElement>("as-undo");
    const label = this.host.undoLabel();
    undo.disabled = label === undefined || this.running !== undefined;
    undo.title = label ? `Undo: ${label}` : "Nothing to undo";
    $<HTMLButtonElement>("as-save").disabled = !hasAnythingToExport(this.state);
  }

  /** Undo the last assistant-applied or generated document (button and Ctrl+Z). */
  async undoLast(): Promise<void> {
    if (this.running) return;
    const r = await this.host.undo();
    this.setStatus(r.ok ? `Undone: ${r.label}.` : r.message, r.ok ? "ok" : "error");
    this.refreshBar();
    this.render();
  }

  private save(): void {
    const name = this.host.document()?.diagram.name ?? "architecture";
    const base =
      name
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 60) || "architecture";
    this.host.download(
      `${base}.assistant.json`,
      exportAssistantJson(this.state, name),
      "application/json",
    );
    this.setStatus("Saved a copy of the requirements, architecture, decisions and review.", "ok");
  }

  private setBusy(on: boolean): void {
    const panel = $(`as-panel-${this.stage}`);
    for (const b of document.querySelectorAll<HTMLButtonElement>("#pane-assistant [data-ai]"))
      b.disabled = on;
    $("as-cancel").hidden = !on;
    panel.toggleAttribute("aria-busy", on);
    this.refreshBar();
  }

  /** One AI request at a time: progress text, Cancel, and no overlapping state changes. */
  private async guarded<T>(
    what: string,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T | undefined> {
    if (this.running) return undefined;
    const ctl = new AbortController();
    this.running = ctl;
    this.setBusy(true);
    const t0 = performance.now();
    const text = (): string =>
      `${what}… ${Math.round((performance.now() - t0) / 1000)} s (sent to this site's server only)`;
    this.setStatus(text());
    const tick = setInterval(() => this.setStatus(text()), 1000);
    try {
      return await fn(ctl.signal);
    } finally {
      clearInterval(tick);
      this.running = undefined;
      this.setBusy(false);
    }
  }

  private render(): void {
    if (!this.ctx) return;
    const panel = $(`as-panel-${this.stage}`);
    const activeId = panel.contains(document.activeElement) ? document.activeElement?.id : "";
    panel.replaceChildren(...RENDERERS[this.stage](this.ctx));
    if (this.running)
      for (const b of panel.querySelectorAll<HTMLButtonElement>("[data-ai]")) b.disabled = true;
    if (activeId) document.getElementById(activeId)?.focus({ preventScroll: true });
    this.refreshBar();
  }

  private context(): AssistantContext | undefined {
    const doc = this.host.document();
    if (!doc) return undefined;
    const s = this.state;
    return buildAssistantContext(doc, {
      selected: s.selected,
      ...(s.spec ? { spec: s.spec } : {}),
      ...(s.adrs.length ? { adrs: s.adrs } : {}),
      ...(s.lastProposalSummary ? { lastProposalSummary: s.lastProposalSummary } : {}),
      includeFindings: true,
    });
  }

  /** Story chapters from the architecture's flows (no AI), else from an AI walkthrough. */
  private async walkthrough(): Promise<void> {
    const doc = this.host.document();
    if (!doc) return;
    const nodes = new Set(doc.diagram.nodes.map((n) => n.id));
    const edges = new Set(doc.diagram.edges.map((e) => e.id));
    const p = this.state.proposal;
    if (p?.flows.length) {
      const rel = new Map(p.relationships.map((r) => [r.id, r]));
      const steps: WalkthroughStep[] = p.flows
        .map((f) => {
          const rs = f.relationshipIds.map((id) => rel.get(id)).filter((r) => r !== undefined);
          return {
            title: f.name,
            text: f.description,
            nodeIds: [...new Set(rs.flatMap((r) => [r.from, r.to]))].filter((id) => nodes.has(id)),
            edgeIds: f.relationshipIds.filter((id) => edges.has(id)),
          };
        })
        .filter((st) => st.nodeIds.length || st.edgeIds.length);
      const story = steps.length ? walkthroughToStory(doc, steps) : undefined;
      if (story) {
        const ok = this.host.applyStory(story);
        this.setStatus(
          ok
            ? `Story with ${story.chapters.length} chapter${story.chapters.length === 1 ? "" : "s"} built from the architecture's flows (no AI call). Edit it in the Story tab.`
            : "The story cannot be applied now (a simulation or an export is running).",
          ok ? "ok" : "error",
        );
        return;
      }
    }
    const r = await this.guarded("Writing a walkthrough", (signal) =>
      requestExplanation(
        { mode: "walkthrough", doc, insight: understandArchitecture(doc) },
        (url, init) => fetch(url, { ...init, signal }),
      ),
    );
    if (!r) return;
    if (!r.ok) {
      this.setStatus(r.message, "error");
      return;
    }
    const story = r.explanation.walkthrough
      ? walkthroughToStory(doc, r.explanation.walkthrough)
      : undefined;
    if (!story) {
      this.setStatus("The AI walkthrough cannot be turned into a story for this diagram.", "error");
      return;
    }
    const ok = this.host.applyStory(story);
    this.setStatus(
      ok
        ? `Story with ${story.chapters.length} chapters created from an AI walkthrough. Edit it in the Story tab.`
        : "The story cannot be applied now (a simulation or an export is running).",
      ok ? "ok" : "error",
    );
  }

  private makeCtx(): Ctx {
    return {
      state: this.state,
      host: this.host,
      doc: () => this.host.document(),
      busy: () => this.running !== undefined,
      context: () => this.context(),
      status: (t, l) => this.setStatus(t, l),
      render: () => this.render(),
      go: (stage) => this.select(stage),
      show: (nodeIds, edgeIds, title) => {
        if (!this.host.highlight(nodeIds, edgeIds, title))
          this.setStatus("That element is not on the diagram now.", "error");
      },
      selectElement: (sel) => {
        this.state.selected = sel;
        this.render();
      },
      open: async (doc: CanonicalDocument, label: string) => {
        const r = await this.host.replaceDocument(doc, label);
        if (!r.ok) {
          this.setStatus(`${r.message} The editor was not changed.`, "error");
          return false;
        }
        this.setStatus(
          `${label}: done. The editor now shows it as ArchFlow JSON. Undo (Ctrl+Z or the Undo button) restores the previous diagram.`,
          "ok",
        );
        this.refreshBar();
        return true;
      },
      walkthrough: () => this.walkthrough(),
      focus: (id) => document.getElementById(id)?.focus(),
      call: <W extends WorkflowName>(
        workflow: W,
        input: AssistantInputs[W],
        what: string,
      ): Promise<AssistantResult<W> | undefined> =>
        this.guarded(what, (signal) => callAssistant(workflow, input, { signal })),
    };
  }
}
