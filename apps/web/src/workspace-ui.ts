import type { CanonicalDocument } from "@archflow/canonical-model";
import type {
  ArtifactKind,
  AutosaveController,
  DocumentRecord,
  ProjectRecord,
  ProposalEntry,
  SaveOutcome,
  VersionRecord,
  VersionSource,
  Workspace,
  WorkspaceChange,
} from "@archflow/workspace";
import type { AssistantHost } from "./assistant-dom.ts";
import { emptyState, type AssistantState } from "./assistant-state.ts";
import {
  ASSISTANT_KINDS,
  assistantPayloads,
  markApplied,
  plain,
  preferencesFrom,
  proposalEntries,
  replaceState,
  simulationConfigText,
  simulationPayload,
  stateFromPayloads,
  syncProposals,
  versionArtifacts,
} from "./workspace-artifacts.ts";
import {
  $,
  button,
  downloadText,
  el,
  modal,
  returnFocusOnClose,
  showDialog,
  textField,
} from "./workspace-dialogs.ts";
import {
  DEFAULT_QUERY,
  DEGRADED_TEXT,
  blankDocument,
  bundleFileName,
  conflictPlan,
  deleteConfirmed,
  describeDiff,
  diffHeadline,
  docKey,
  judgeChange,
  persistText,
  previousOf,
  queryRows,
  relativeTime,
  rowsFor,
  saveIndicator,
  undoableRestore,
  versionRows,
  workspaceLabels,
  type DashboardQuery,
  type ProjectRow,
} from "./workspace-model.ts";

/**
 * Phase 6 project management in the web app: project dashboard, the association of the editor
 * with a project document, autosave with a save indicator, conflicts with other tabs, recovery,
 * version history (preview, compare, restore, undo restore) and the per-project assistant,
 * simulation and preference artifacts.
 *
 * Storage is `@archflow/workspace` (browser-local IndexedDB, memory fallback). The editor is only
 * ever changed through `WorkspaceHost`, i.e. the normal pipeline: a stored document is loaded as
 * ArchFlow JSON source and animated like any other source. Without an open project the editor
 * works exactly as before ("scratch"); nothing is stored.
 */

export interface WorkspaceHost {
  /**
   * The authored document as it would be saved (diagram, scenario, story, presentation), or
   * undefined when there is none or the canvas shows something else (simulation, preview).
   */
  authored(): CanonicalDocument | undefined;
  /** Load a document through the normal pipeline (as JSON source); true when it animated. */
  load(doc: CanonicalDocument): Promise<boolean>;
  /** Show a document on the canvas read-only, without touching the source or the document. */
  preview(doc: CanonicalDocument): Promise<boolean>;
  /** Leave the read-only preview (back to the edited document). */
  endPreview(): void;
  /** True while the canvas shows something other than the edited document. */
  showingOther(): boolean;
  /** Forget the session of the previous project: undo stacks, simulation, editor sessions. */
  resetSession(): void;
  /** The assistant's live state and a way to re-render it. */
  assistant(): { state: AssistantState; refresh(): void } | undefined;
  /** How the current source got into the editor (file name of an import). */
  sourceInfo(): { kind: string; fileName: string | undefined };
  /** Why the editor cannot be replaced now (export running...), or undefined. */
  blocked(): string | undefined;
}

interface OpenDoc {
  project: ProjectRecord;
  doc: DocumentRecord;
  documents: DocumentRecord[];
  /** `docKey` of the content last stored (or loaded). */
  savedKey: string;
  autosave: AutosaveController;
  readonly: boolean;
  /**
   * The pipeline refused the stored document, so the editor still shows something else (the
   * previous project's diagram). Nothing from the editor is written to this document until a
   * load succeeds (a restore, or reloading the stored content) or the user explicitly saves a
   * repaired diagram into it (`adoptEditor`, which keeps the stored content as a version first).
   */
  unloaded: boolean;
  /**
   * While `unloaded`: `diagramKey` of what the editor showed when the load failed (the previous
   * diagram). The editor counts as repaired only once its diagram (components, connectors,
   * groups) differs: restyling or a story edit of the previous diagram is not a repair.
   */
  shownKey: string;
  /** `docKey` of each artifact payload as stored. */
  artifactKeys: Map<string, string>;
  proposals: ProposalEntry[];
  importMeta: Record<string, unknown>;
}

type WorkspaceLib = typeof import("@archflow/workspace");

/** Key of a document's diagram only (components, connectors, groups), not its look or story. */
const diagramKey = (doc: CanonicalDocument): string => docKey(doc.diagram);

const ARTIFACT_DEBOUNCE_MS = 800;

export class WorkspaceUi {
  private ws: Workspace | undefined;
  private lib: WorkspaceLib | undefined;
  readonly ready: Promise<void>;
  private open: OpenDoc | undefined;
  /** Our own loads of stored content into the editor: not an edit. */
  private loading = false;
  private conflict = false;
  private previewing: { versionId: string; label: string } | undefined;
  private artifactTimer = 0;
  private listTimer = 0;
  private lastLive = "";
  private query: DashboardQuery = { ...DEFAULT_QUERY };
  private rows: ProjectRow[] = [];
  /** A snapshot/restore in progress: autosave waits for it (no false conflicts). */
  private op: Promise<unknown> | undefined;
  private versions: VersionRecord[] = [];
  /** Why the last save was refused (validation), shown with the error status. */
  private saveError = "";

  constructor(private readonly host: WorkspaceHost) {
    this.wire();
    this.ready = this.init();
    // Automation hook for the browser tests. `__ARCHFLOW_TEST_HOOKS__` is a build-time constant:
    // `false` in the production build (`npm run web:build`), so esbuild drops this whole block
    // and the build refuses a bundle that still names the hook. Only the test build
    // (`node apps/web/build.mjs --test-hooks --out <dir>`) sets it to `true`.
    if (typeof __ARCHFLOW_TEST_HOOKS__ === "boolean" && __ARCHFLOW_TEST_HOOKS__) {
      Object.defineProperty(globalThis, "__archflowWorkspace", {
        configurable: true,
        value: Object.freeze({
          info: () => this.info(),
          ready: () => this.ready.then(() => this.info()),
          /** Put assistant data in through the same adapter (and checks) as a project load. */
          seedAssistant: (payloads: Partial<Record<ArtifactKind, unknown>>): boolean => {
            const a = this.host.assistant();
            if (!a) return false;
            replaceState(a.state, stateFromPayloads(payloads, payloads["ai-proposal"]));
            a.refresh();
            this.queueArtifacts();
            return true;
          },
          assistantPayloads: () => {
            const a = this.host.assistant();
            return a ? assistantPayloads(a.state) : null;
          },
          /** Save the document and every changed artifact now. */
          flush: async () => {
            await this.ready;
            const o = this.open;
            if (o && !o.readonly && !this.conflict && !o.unloaded) await o.autosave.saveNow();
            await this.saveArtifacts();
            return this.info();
          },
          /** The open document as stored, and the editor's authored document. */
          stored: async () =>
            this.open && this.ws ? ((await this.ws.documents.get(this.open.doc.id)) ?? null) : null,
          editor: () => this.host.authored() ?? null,
          /** The open document's versions (newest first): summary and node ids. */
          versions: async () =>
            this.open && this.ws
              ? (await this.ws.versions.list(this.open.doc.id)).map((v) => ({
                  summary: v.summary,
                  nodes: v.canonical.diagram.nodes.map((n) => n.id),
                }))
              : [],
          /** The open document's recovery snapshot, if any. */
          recovery: async () =>
            this.open && this.ws ? ((await this.ws.recovery.read(this.open.doc.id)) ?? null) : null,
        }),
      });
    }
  }

  // --- public API (main.ts) ----------------------------------------------------------------

  /** The editor's authored document, but only while it is the open document's content. */
  private authoredFor(o: OpenDoc): CanonicalDocument | undefined {
    return o.unloaded ? undefined : this.host.authored();
  }

  /**
   * While the open document is `unloaded`: the editor's diagram once it is no longer the one
   * that was shown when the load failed, i.e. the user repaired the source (or brought in other
   * content) and it animated. Undefined otherwise. It is never saved without the user's approval.
   */
  private repairedFor(o: OpenDoc): CanonicalDocument | undefined {
    if (!o.unloaded || o.readonly || this.host.showingOther()) return undefined;
    const doc = this.host.authored();
    return doc && diagramKey(doc) !== o.shownKey ? doc : undefined;
  }

  /** The editor shows a new or changed authored document (animated, restyled, story edited). */
  documentChanged(): void {
    if (this.previewing && !this.host.showingOther()) this.closePreviewBar();
    const o = this.open;
    if (!o || this.loading || this.previewing || o.readonly) return;
    if (o.unloaded) {
      // not saved into the document; kept as a recovery snapshot so a closed page loses nothing
      const repaired = this.repairedFor(o);
      if (repaired && this.ws)
        void this.ws.recovery
          .write(o.doc.id, repaired, { baseRevision: o.doc.revision })
          .catch(() => undefined);
      this.updateIndicator();
      return;
    }
    const doc = this.host.authored();
    if (!doc) return;
    if (docKey(doc) !== o.savedKey) o.autosave.schedule();
    this.queueArtifacts();
  }

  /**
   * Wrap the assistant host so that an applied AI change (or an opened AI architecture) becomes
   * a version of the open document, linked to its proposal.
   */
  wrapAssistantHost(inner: AssistantHost): AssistantHost {
    return {
      ...inner,
      replaceDocument: async (doc, label) => {
        const r = await inner.replaceDocument(doc, label);
        if (r.ok) await this.aiApplied(label).catch(() => undefined);
        return r;
      },
    };
  }

  // --- setup -------------------------------------------------------------------------------

  private async init(): Promise<void> {
    try {
      // storage, versions and templates load as their own chunk, after the editor is up
      this.lib = await import("@archflow/workspace");
      this.ws = await this.lib.openWorkspace({
        onUnavailable: () => {
          this.say("Project storage became unavailable (another tab upgraded or deleted it).");
          this.updateIndicator();
        },
      });
    } catch {
      this.ws = undefined;
    }
    this.ws?.onChange((c) => this.onChange(c));
    this.renderStorageInfo();
    this.updateIndicator();
    $("ws-open").dataset["ready"] = "true";
  }

  private wire(): void {
    returnFocusOnClose($<HTMLDialogElement>("ws-dialog"), () => $("ws-open"));
    returnFocusOnClose($<HTMLDialogElement>("ws-history-dialog"), () => $("ws-status"));
    returnFocusOnClose($<HTMLDialogElement>("ws-modal"), () => $("ws-status"));
    $("ws-open").addEventListener("click", () => void this.openDashboard());
    $("ws-status").addEventListener("click", () => {
      if (this.conflict || this.open?.autosave.status() === "conflict") void this.resolveConflict();
      else void this.openDashboard();
    });
    $("ws-retry").addEventListener("click", () => void this.saveNow());
    $("ws-create").addEventListener("click", () => void this.createFromForm());
    $("ws-import").addEventListener("click", () => $<HTMLInputElement>("ws-import-file").click());
    $<HTMLInputElement>("ws-import-file").addEventListener("change", () => {
      const input = $<HTMLInputElement>("ws-import-file");
      const f = input.files?.[0];
      input.value = "";
      if (f) void this.importFile(f);
    });
    $<HTMLSelectElement>("ws-new-from").addEventListener("change", () => this.renderNewInfo());
    $("ws-search").addEventListener("input", () => {
      this.query.search = $<HTMLInputElement>("ws-search").value;
      clearTimeout(this.listTimer);
      this.listTimer = window.setTimeout(() => this.renderList(), 120);
    });
    for (const [id, key] of [
      ["ws-filter", "filter"],
      ["ws-workspace", "workspace"],
      ["ws-sort", "sort"],
    ] as const)
      $<HTMLSelectElement>(id).addEventListener("change", () => {
        (this.query as unknown as Record<string, string>)[key] = $<HTMLSelectElement>(id).value;
        this.renderList();
      });
    $("ws-history-save").addEventListener("click", () => void this.saveVersion());
    $("ws-history-undo").addEventListener("click", () => void this.undoRestore());
    $("ws-cmp-go").addEventListener("click", () => this.compareSelected());
    $("ws-preview-exit").addEventListener("click", () => this.exitPreview());
    $("ws-preview-restore").addEventListener("click", () => {
      const p = this.previewing;
      this.exitPreview();
      if (p) void this.restore(p.versionId);
    });

    // Ctrl+S: save (or, in scratch mode, save as a new project)
    document.addEventListener("keydown", (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== "s") return;
      e.preventDefault();
      if (e.shiftKey) void this.saveVersion();
      else void this.saveNow();
    });

    // assistant, simulation and playback preferences are saved when they change
    const watch = (id: string): void => {
      const node = document.getElementById(id);
      if (!node) return;
      new MutationObserver(() => this.queueArtifacts()).observe(node, {
        childList: true,
        subtree: true,
      });
      for (const ev of ["input", "change", "click"])
        node.addEventListener(ev, () => this.queueArtifacts());
    };
    watch("pane-assistant");
    watch("pane-simulate");
    for (const id of ["speed", "loop", "auto-camera"])
      document.getElementById(id)?.addEventListener("change", () => this.queueArtifacts());

    // a repair that was never saved into its document: the browser asks before the page goes
    // (the repair is also kept as a recovery snapshot, offered when the document is opened again)
    addEventListener("beforeunload", (e) => {
      const o = this.open;
      if (o && this.repairedFor(o)) e.preventDefault();
    });

    // best effort: write what is pending when the page goes away (recovery covers the rest)
    addEventListener("pagehide", () => {
      const o = this.open;
      if (!o || o.readonly) return;
      if (o.autosave.status() === "dirty") void o.autosave.saveNow();
      void this.saveArtifacts();
    });
  }

  // --- status ------------------------------------------------------------------------------

  private say(text: string): void {
    if (text === this.lastLive) $("ws-live").textContent = "";
    this.lastLive = text;
    $("ws-live").textContent = text;
  }

  private updateIndicator(): void {
    const o = this.open;
    const status = !o
      ? "scratch"
      : o.readonly
        ? "readonly"
        : this.conflict
          ? "conflict"
          : o.autosave.status();
    const ind = saveIndicator(
      status,
      o?.autosave.lastFailure() ?? null,
      this.ws?.degraded ?? false,
    );
    if (ind.state === "error" && this.saveError) ind.text = `Not saved: ${this.saveError}`;
    if (o?.unloaded && !o.readonly && !this.conflict) {
      ind.retry = false;
      if (this.repairedFor(o)) {
        ind.state = "dirty";
        ind.text =
          "Unsaved repair: the stored document could not be animated; press Ctrl+S to save the editor's diagram into it (the stored content is kept as a version)";
      } else {
        ind.state = "error";
        ind.text =
          "Not saved: this document could not be animated, so the editor is not saved to it (repair the source and animate it, then Ctrl+S)";
      }
    }
    const b = $("ws-status");
    b.dataset["state"] = ind.state;
    const short: Record<string, string> = {
      scratch: "Scratch",
      readonly: "Read only",
      idle: "Saved",
      dirty: "Unsaved",
      saving: "Saving…",
      saved: "Saved",
      error: "Not saved",
      conflict: "Conflict",
    };
    $("ws-status-text").textContent = short[ind.state] ?? ind.text;
    const where = o ? `${o.project.name} › ${o.doc.name}: ` : "";
    b.title = `${where}${ind.text}${ind.state === "conflict" ? " (click to resolve)" : " (click for projects)"}`;
    b.setAttribute("aria-label", `Save status: ${where}${ind.text}`);
    $("ws-retry").hidden = !ind.retry;
    if (ind.state !== "saving" && ind.state !== "dirty") this.say(`${where}${ind.text}`);
    if ($<HTMLDialogElement>("ws-dialog").open) this.renderCurrent();
  }

  private renderStorageInfo(): void {
    const ws = this.ws;
    const banner = $("ws-degraded");
    banner.hidden = !!ws && !ws.degraded;
    banner.textContent = ws ? DEGRADED_TEXT : "Project storage could not be opened.";
    $("ws-persist").textContent = ws
      ? persistText(ws.persisted, ws.degraded)
      : "Project storage is not available.";
  }

  private message(id: string, text: string, level: "" | "ok" | "error" = ""): void {
    const p = $(id);
    p.textContent = text;
    p.className = `ws-msg${level ? ` ${level}` : ""}`;
  }

  private errorText(e: unknown): string {
    if (this.lib?.isWorkspaceError(e, "quota"))
      return "Storage is full. Export projects you want to keep and delete others.";
    if (this.lib?.isWorkspaceError(e, "conflict"))
      return "It was changed in another tab meanwhile; nothing was overwritten. Try again.";
    if (e instanceof Error) return e.message;
    return "Unexpected error.";
  }

  // --- saving ------------------------------------------------------------------------------

  /** Explicit save (button, Ctrl+S). In scratch mode: save the diagram as a new project. */
  async saveNow(): Promise<SaveOutcome | undefined> {
    await this.ready;
    const o = this.open;
    if (!o) {
      await this.saveScratchAsProject();
      return undefined;
    }
    if (o.readonly) {
      this.say("This project is archived and read only. Unarchive it to edit.");
      return undefined;
    }
    if (this.conflict) {
      await this.resolveConflict();
      return undefined;
    }
    if (o.unloaded && !(await this.adoptEditor(o))) return undefined;
    const r = await o.autosave.saveNow();
    await this.saveArtifacts();
    return r;
  }

  /**
   * The stored document could not be animated, so the editor shows other content. A repaired
   * diagram (the editor no longer shows what it showed when the load failed) is saved into the
   * document only when the user approves, and only after the stored content was kept as a
   * version. The previous project's diagram is never saved into it (F1).
   * `approved`: the user already chose to save (for example "Save and leave").
   */
  private async adoptEditor(o: OpenDoc, approved = false): Promise<boolean> {
    if (this.conflict) {
      this.say("Resolve the conflict with the other tab first.");
      return false;
    }
    const doc = this.repairedFor(o);
    if (!doc) {
      this.say(
        this.host.showingOther()
          ? "Nothing saved: go back to editing first."
          : `Nothing saved: “${o.doc.name}” could not be animated and the editor still shows the diagram from before. Repair the source and animate it first, or restore a version.`,
      );
      return false;
    }
    if (!approved) {
      const choice = await modal({
        title: "Save the repaired diagram into this document?",
        body: [
          `“${o.doc.name}” could not be animated when it was opened. The editor now shows a diagram that animates and differs from the one it showed then.`,
          "Check that it is the content you want in this document: it may come from a repaired source, but also from another file, an example or an assistant change.",
          "Saving replaces the stored content with what the editor shows now. The stored content is kept as a version first, so it can be restored.",
        ],
        actions: [
          { value: "cancel", label: "Cancel" },
          { value: "save", label: "Save into this document", kind: "primary" },
        ],
      });
      if (choice !== "save" || this.open !== o) return false;
    }
    // the editor may have changed while the dialog was open: save what it shows now, if repaired
    if (!this.repairedFor(o)) return false;
    const ws = this.ws!;
    let stale = false;
    try {
      await this.exclusive(async () => {
        // the stored content must still be what this tab loaded, or another tab changed it
        const fresh = await ws.documents.get(o.doc.id);
        if (!fresh || fresh.revision !== o.doc.revision) {
          stale = true;
          return;
        }
        const s = await ws.versions.snapshot({
          projectId: o.project.id,
          documentId: o.doc.id,
          canonical: fresh.canonical,
          summary: "Before replacing content that could not be animated",
          source: "import",
          // this content must stay in the history as it is
          coalesce: false,
        });
        o.doc = { ...o.doc, revision: s.documentRevision, currentVersionId: s.version.id };
      });
    } catch (e) {
      if (this.lib!.isWorkspaceError(e, "conflict")) this.conflict = true;
      this.say(`Not saved: ${this.errorText(e)}`);
      this.updateIndicator();
      return false;
    }
    if (stale) {
      this.conflict = true;
      this.updateIndicator();
      this.say(
        "Not saved: this document was changed in another tab. Choose which version to keep (Save status button).",
      );
      return false;
    }
    if (this.open !== o) return false;
    o.unloaded = false;
    o.shownKey = "";
    o.savedKey = docKey(o.doc.canonical);
    o.autosave.schedule();
    this.updateIndicator();
    return true;
  }

  private async save(): Promise<SaveOutcome> {
    if (this.op) await this.op.catch(() => undefined);
    const o = this.open;
    const ws = this.ws;
    if (!o || !ws || o.readonly) return { ok: true };
    if (this.conflict) return { ok: false, reason: "conflict" };
    const doc = this.host.showingOther() ? undefined : this.authoredFor(o);
    if (!doc) return { ok: true };
    const key = docKey(doc);
    if (key === o.savedKey) return { ok: true };
    try {
      const rec = await ws.documents.save(o.doc.id, { canonical: doc }, o.doc.revision);
      if (this.open !== o) return { ok: true };
      o.doc = rec;
      o.savedKey = key;
      this.saveError = "";
      void ws.recovery.clear(rec.id).catch(() => undefined);
      return { ok: true };
    } catch (e) {
      const out = this.lib!.outcomeFromError(e);
      // a refused document (validation, forbidden keys) is not a storage failure: say why
      this.saveError =
        this.lib!.isWorkspaceError(e, "invalid") && e instanceof Error ? e.message : "";
      if (!out.ok && out.reason === "conflict") this.conflict = true;
      return out;
    }
  }

  private async writeRecovery(): Promise<void> {
    const o = this.open;
    const doc = o && this.authoredFor(o);
    if (!o || !this.ws || !doc || o.readonly) return;
    await this.ws.recovery.write(o.doc.id, doc, { baseRevision: o.doc.revision });
  }

  /** Run a storage operation that moves the document revision; autosave waits for it. */
  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const p = fn();
    this.op = p;
    try {
      return await p;
    } finally {
      if (this.op === p) this.op = undefined;
    }
  }

  /** Save pending edits first; false (with a message) when that failed. */
  private async flush(statusId?: string): Promise<boolean> {
    const o = this.open;
    if (!o || o.readonly) return true;
    const r = await o.autosave.saveNow();
    if (!r.ok) {
      if (statusId)
        this.message(
          statusId,
          r.reason === "conflict"
            ? "Resolve the conflict with the other tab first."
            : "Your latest changes could not be saved; try again.",
          "error",
        );
      return false;
    }
    return true;
  }

  // --- cross-tab changes ---------------------------------------------------------------------

  private onChange(c: WorkspaceChange): void {
    const o = this.open;
    if (c.origin === "remote" && $<HTMLDialogElement>("ws-dialog").open) {
      clearTimeout(this.listTimer);
      this.listTimer = window.setTimeout(() => void this.loadRows(), 300);
    }
    if (!o) return;
    const verdict = judgeChange(c, {
      documentId: o.doc.id,
      projectId: o.project.id,
      revision: o.doc.revision,
    });
    if (verdict === "conflict" && !this.conflict) {
      this.conflict = true;
      this.updateIndicator();
      this.say(
        "This document was changed in another tab. Choose which version to keep (Save status button).",
      );
    } else if (verdict === "deleted") {
      void this.detach(
        "The open project or document was deleted in another tab. The diagram stays in the editor as scratch.",
      );
    }
  }

  private async detach(why: string): Promise<void> {
    const o = this.open;
    if (!o) return;
    o.autosave.dispose();
    this.open = undefined;
    this.conflict = false;
    this.updateIndicator();
    this.say(why);
  }

  /** "Keep mine as new version" or "Reload theirs"; never an automatic overwrite. */
  async resolveConflict(): Promise<void> {
    const o = this.open;
    const ws = this.ws;
    if (!o || !ws) return;
    const theirs = await ws.documents.get(o.doc.id).catch(() => undefined);
    if (!theirs) return this.detach("The document no longer exists in storage.");
    // a refused document has no content of this tab's own, except a repair
    const mineless = o.unloaded && !this.repairedFor(o);
    const choice = await modal({
      title: "Changed in another tab",
      body: [
        `“${o.doc.name}” was saved in another tab or window (${relativeTime(theirs.updatedAt, Date.now())}) after this tab loaded it. Nothing has been overwritten.`,
        ...(mineless
          ? []
          : [
              o.unloaded
                ? "Keep mine: the other tab's content is kept as a version, then this tab's repaired diagram is saved on top as a new version."
                : "Keep mine: the other tab's content is kept as a version, then this tab's content is saved on top as a new version.",
            ]),
        "Reload theirs: this tab shows the stored content; this tab's unsaved changes are discarded.",
      ],
      actions: [
        { value: "cancel", label: "Decide later" },
        {
          value: "reload-theirs",
          label: "Reload theirs",
          ...(mineless ? { kind: "primary" } : {}),
        },
        ...(mineless
          ? []
          : [{ value: "keep-mine", label: "Keep mine as new version", kind: "primary" } as const]),
      ],
    });
    if (choice !== "keep-mine" && choice !== "reload-theirs") return;
    if (this.open !== o) return;
    // "Keep mine" for a refused document means its repair, checked again after the dialog
    const repair = o.unloaded ? this.repairedFor(o) : undefined;
    if (choice === "keep-mine" && o.unloaded && !repair) return;
    try {
      await this.exclusive(async () => {
        const fresh = await ws.documents.get(o.doc.id);
        if (!fresh) throw new Error("The document no longer exists.");
        for (const step of conflictPlan(choice)) {
          if (step === "snapshot-theirs") {
            const s = await ws.versions.snapshot({
              projectId: o.project.id,
              documentId: fresh.id,
              canonical: fresh.canonical,
              summary: "Version saved in another tab (kept when resolving a conflict)",
              // a different source than the next snapshot, so the two never coalesce
              source: "import",
              // the other tab's content stays in the history as it is (never merged into a
              // recent version, for example "Initial version (imported)")
              coalesce: false,
            });
            o.doc = { ...fresh, revision: s.documentRevision, currentVersionId: s.version.id };
          } else if (step === "save-mine") {
            const mine = repair ?? this.authoredFor(o) ?? fresh.canonical;
            o.doc = await ws.documents.save(o.doc.id, { canonical: mine }, o.doc.revision);
            o.savedKey = docKey(mine);
            if (repair) {
              o.unloaded = false;
              o.shownKey = "";
            }
          } else if (step === "snapshot-mine") {
            const s = await ws.versions.snapshot({
              projectId: o.project.id,
              documentId: o.doc.id,
              canonical: o.doc.canonical,
              summary: "Kept this tab's changes (conflict resolved)",
              source: "manual-edit",
              artifacts: this.versionArtifacts(),
            });
            o.doc = { ...o.doc, revision: s.documentRevision, currentVersionId: s.version.id };
          } else {
            this.loading = true;
            try {
              o.unloaded = !(await this.host.load(fresh.canonical));
              o.shownKey = o.unloaded ? diagramKey(this.host.authored() ?? fresh.canonical) : "";
            } finally {
              this.loading = false;
            }
            o.doc = fresh;
            o.savedKey = docKey(this.authoredFor(o) ?? fresh.canonical);
          }
        }
      });
      this.conflict = false;
      await o.autosave.saveNow(); // clears the conflict status (nothing left to write)
      void ws.recovery.clear(o.doc.id).catch(() => undefined);
      this.say(
        choice === "keep-mine"
          ? "Conflict resolved: both versions are in the history; yours is current."
          : "Conflict resolved: showing the stored version.",
      );
    } catch (e) {
      this.say(`The conflict could not be resolved: ${this.errorText(e)}`);
    }
    this.updateIndicator();
  }

  // --- opening, switching, closing ------------------------------------------------------------

  /** Save what is pending and forget the open project; false when the user kept it open. */
  private async leaveCurrent(): Promise<boolean> {
    const o = this.open;
    if (!o) return true;
    clearTimeout(this.artifactTimer);
    await this.saveArtifacts().catch(() => undefined);
    if (!this.conflict && !(await this.settleRepair(o, "leave"))) return false;
    const st = this.conflict ? "conflict" : o.autosave.status();
    if (!o.readonly && st !== "saved" && st !== "idle") {
      const r = st === "conflict" ? undefined : await o.autosave.saveNow();
      if (!r?.ok) {
        const go = await modal({
          title: "Unsaved changes",
          body: [
            st === "conflict"
              ? "This tab's changes conflict with another tab and are not saved."
              : "Your latest changes could not be saved.",
            "Leave the project anyway and discard them?",
          ],
          actions: [
            { value: "cancel", label: "Stay" },
            { value: "discard", label: "Discard and leave", kind: "danger" },
          ],
        });
        if (go !== "discard") return false;
      }
    }
    if (this.previewing) this.exitPreview();
    o.autosave.dispose();
    this.open = undefined;
    this.conflict = false;
    return true;
  }

  /**
   * Before something replaces the editor (leaving the project, a restore): an unsaved repair of a
   * refused document is saved (approved, stored content kept as a version first) or discarded
   * only by the user's choice. True when the caller may go on.
   */
  private async settleRepair(o: OpenDoc, what: "leave" | "restore"): Promise<boolean> {
    if (!this.repairedFor(o)) return true;
    const go = await modal({
      title: "Repair not saved",
      body: [
        `The repaired diagram was never saved into “${o.doc.name}”, because the stored document could not be animated when it was opened.`,
        what === "leave"
          ? "Save it into the document (the stored content is kept as a version first), or leave and discard it."
          : "The restore replaces it in the editor. Save it into the document first (the stored content is kept as a version, and the restore then keeps the repair as a version too), or discard it.",
      ],
      actions: [
        { value: "cancel", label: what === "leave" ? "Stay" : "Cancel" },
        {
          value: "discard",
          label: what === "leave" ? "Discard and leave" : "Discard repair and restore",
          kind: "danger",
        },
        {
          value: "save",
          label: what === "leave" ? "Save and leave" : "Save repair, then restore",
          kind: "primary",
        },
      ],
    });
    if (this.open !== o) return false;
    if (go === "save") return this.adoptEditor(o, true);
    if (go === "discard") {
      await this.ws?.recovery.clear(o.doc.id).catch(() => undefined);
      return true;
    }
    return false;
  }

  /** Close the project: the diagram stays in the editor as unsaved scratch. */
  async closeProject(): Promise<void> {
    if (!(await this.leaveCurrent())) return;
    this.resetSession();
    this.updateIndicator();
    this.say("Project closed. The editor is in scratch mode: nothing is saved.");
  }

  /** The editor's session state and the assistant's work of the previous project are cleared. */
  private resetSession(): void {
    this.host.resetSession();
    const a = this.host.assistant();
    if (a) {
      replaceState(a.state, emptyState());
      a.refresh();
    }
  }

  /**
   * Open a project document (default: the most recently updated one) through the normal
   * pipeline, restoring its assistant, simulation and preference artifacts.
   */
  async openDocument(projectId: string, documentId?: string): Promise<boolean> {
    await this.ready;
    const ws = this.ws;
    if (!ws) return false;
    const blocked = this.host.blocked();
    if (blocked) {
      this.say(blocked);
      return false;
    }
    if (!(await this.leaveCurrent())) return false;
    let project = await ws.projects.get(projectId);
    if (!project) return false;
    let documents = await ws.documents.list(projectId);
    let doc = documents.find((d) => d.id === documentId) ?? documents[0];
    const readonly = project.status !== "active";
    if (!doc) {
      if (readonly) {
        this.say("This archived project has no documents.");
        return false;
      }
      doc = await this.createDocument(project, blankDocument(project.name), "manual-edit");
      documents = [doc];
    }
    this.resetSession();
    const payloads = await this.loadArtifacts(projectId, doc.id);
    this.loading = true;
    let ok: boolean;
    try {
      ok = await this.host.load(doc.canonical);
    } finally {
      this.loading = false;
    }
    const o: OpenDoc = {
      project,
      doc,
      documents,
      savedKey: docKey((ok ? this.host.authored() : undefined) ?? doc.canonical),
      readonly,
      unloaded: !ok,
      shownKey: ok ? "" : diagramKey(this.host.authored() ?? doc.canonical),
      artifactKeys: new Map(),
      proposals: proposalEntries(payloads["ai-proposal"]),
      importMeta:
        payloads["import-metadata"] && typeof payloads["import-metadata"] === "object"
          ? (payloads["import-metadata"] as Record<string, unknown>)
          : {},
      autosave: this.lib!.createAutosave({
        save: () => this.save(),
        recovery: () => this.writeRecovery(),
      }),
    };
    o.autosave.onStatus(() => this.updateIndicator());
    this.open = o;
    this.conflict = false;
    this.restoreArtifacts(o, payloads);
    if (!readonly) {
      project = await ws.projects.touchOpened(projectId).catch(() => project!);
      o.project = project;
    }
    this.updateIndicator();
    this.say(
      `Opened ${project.name} › ${doc.name}${readonly ? " (archived: read only)" : ""}${ok ? "" : ". It could not be animated (see Diagnostics); the editor does not show it, so nothing is saved to it. Repair the source and animate it, then save (Ctrl+S), or restore a version"}.`,
    );
    if (!readonly) await this.offerRecovery(o);
    return true;
  }

  private async offerRecovery(o: OpenDoc): Promise<void> {
    const ws = this.ws!;
    const snap = await ws.recovery.read(o.doc.id).catch(() => undefined);
    if (!snap || !this.lib!.shouldOfferRecovery(snap, o.doc)) return;
    const choice = await modal({
      title: "Unsaved changes found",
      body: [
        `Changes to “${o.doc.name}” from ${relativeTime(snap.savedAt, Date.now())} were not saved (the page closed before saving). They are newer than the stored document.`,
        "Restore them into the editor, or discard them. Nothing is applied unless you choose.",
      ],
      actions: [
        { value: "discard", label: "Discard" },
        { value: "restore", label: "Restore unsaved changes", kind: "primary" },
      ],
    });
    if (this.open !== o) return;
    if (choice === "restore") {
      this.loading = true;
      let ok: boolean;
      try {
        ok = await this.host.load(snap.canonical);
      } finally {
        this.loading = false;
      }
      if (!ok) {
        this.say("The unsaved changes could not be animated; see Diagnostics. Nothing was saved.");
        return;
      }
      if (o.unloaded) {
        // the stored document cannot be animated: the restored diagram is a pending repair, saved
        // only by an explicit save that keeps the stored content as a version first
        this.updateIndicator();
        this.say(
          this.repairedFor(o)
            ? "Unsaved changes restored into the editor. The stored document could not be animated: press Ctrl+S to save them into it (the stored content is kept as a version)."
            : "The restored changes match the diagram shown before; nothing to save.",
        );
        return;
      }
      // the recovered content is this document's own: the editor now shows the document
      o.unloaded = false;
      o.shownKey = "";
      o.autosave.schedule();
      this.updateIndicator();
      this.say("Unsaved changes restored; they will be saved.");
    } else if (choice === "discard") {
      await ws.recovery.clear(o.doc.id).catch(() => undefined);
    }
  }

  private async createDocument(
    project: ProjectRecord,
    canonical: unknown,
    source: VersionSource,
    name?: string,
  ): Promise<DocumentRecord> {
    const ws = this.ws!;
    const docName =
      name ??
      ((canonical as { diagram?: { name?: string } }).diagram?.name?.trim() || project.name);
    const d = await ws.documents.create(project.id, {
      name: docName.slice(0, 120),
      canonical,
    });
    await ws.versions.snapshot({
      projectId: project.id,
      documentId: d.id,
      canonical: d.canonical,
      summary: source === "import" ? "Initial version (imported)" : "Initial version",
      source,
    });
    return (await ws.documents.get(d.id)) ?? d;
  }

  // --- artifacts ------------------------------------------------------------------------------

  private async loadArtifacts(
    projectId: string,
    documentId: string,
  ): Promise<Partial<Record<ArtifactKind, unknown>>> {
    const out: Partial<Record<ArtifactKind, unknown>> = {};
    try {
      for (const a of await this.ws!.artifacts.list(projectId)) {
        if (a.documentId === documentId || (a.documentId === null && a.kind === "preferences"))
          out[a.kind] = a.payload;
      }
    } catch {
      /* artifacts are optional: the project still opens */
    }
    return out;
  }

  private restoreArtifacts(o: OpenDoc, payloads: Partial<Record<ArtifactKind, unknown>>): void {
    const a = this.host.assistant();
    if (a) {
      replaceState(a.state, stateFromPayloads(payloads, payloads["ai-proposal"]));
      a.refresh();
    }
    const sim = simulationConfigText(payloads.simulation);
    if (sim) {
      const box = document.getElementById("sim-json") as HTMLTextAreaElement | null;
      if (box) {
        box.value = sim;
        document.getElementById("sim-json-apply")?.click();
      }
    }
    const prefs = preferencesFrom(payloads.preferences);
    if (prefs) {
      const speed = document.getElementById("speed") as HTMLSelectElement | null;
      if (speed && [...speed.options].some((x) => x.value === prefs.speed)) {
        speed.value = prefs.speed;
        speed.dispatchEvent(new Event("change"));
      }
      for (const [id, on] of [
        ["loop", prefs.loop],
        ["auto-camera", prefs.autoCamera],
      ] as const) {
        const box = document.getElementById(id) as HTMLInputElement | null;
        if (box && box.checked !== on) {
          box.checked = on;
          box.dispatchEvent(new Event("change"));
        }
      }
    }
    // the baseline: what is stored now (a write happens only after a real change)
    for (const [kind, payload] of Object.entries(this.currentPayloads(o)))
      o.artifactKeys.set(kind, docKey(payload));
  }

  private currentPayloads(o: OpenDoc): Partial<Record<ArtifactKind, Record<string, unknown>>> {
    const out: Partial<Record<ArtifactKind, Record<string, unknown>>> = {};
    const a = this.host.assistant();
    if (a) {
      const p = assistantPayloads(a.state);
      for (const k of ASSISTANT_KINDS) out[k] = p[k];
      const now = new Date();
      const synced = syncProposals(o.proposals, a.state.change, {
        nowIso: now.toISOString(),
        nowMs: now.getTime(),
        baseVersionId: o.doc.currentVersionId,
      });
      o.proposals = synced.entries;
      out["ai-proposal"] = plain({ entries: synced.entries });
    }
    const json = (document.getElementById("sim-json") as HTMLTextAreaElement | null)?.value ?? "";
    const scenario =
      (document.getElementById("sim-scenario") as HTMLSelectElement | null)?.value ?? "";
    const summary = document.getElementById("sim-metrics")?.textContent ?? "";
    const sim = simulationPayload(json, scenario, summary);
    if (sim) out.simulation = sim;
    out.preferences = {
      speed: (document.getElementById("speed") as HTMLSelectElement | null)?.value ?? "1",
      loop: (document.getElementById("loop") as HTMLInputElement | null)?.checked ?? false,
      autoCamera:
        (document.getElementById("auto-camera") as HTMLInputElement | null)?.checked ?? true,
    };
    const src = this.host.sourceInfo();
    if (src.fileName && src.kind !== "json") {
      const last = o.importMeta["lastImport"] as { fileName?: string; format?: string } | undefined;
      if (last?.fileName !== src.fileName || last?.format !== src.kind)
        o.importMeta = {
          ...o.importMeta,
          lastImport: { fileName: src.fileName.slice(0, 200), format: src.kind, at: now() },
        };
    }
    if (Object.keys(o.importMeta).length) out["import-metadata"] = plain(o.importMeta);
    return out;
  }

  private queueArtifacts(): void {
    if (!this.open || this.open.readonly || this.loading) return;
    clearTimeout(this.artifactTimer);
    this.artifactTimer = window.setTimeout(() => void this.saveArtifacts(), ARTIFACT_DEBOUNCE_MS);
  }

  /** Write the artifacts whose content changed since they were stored. */
  async saveArtifacts(): Promise<void> {
    clearTimeout(this.artifactTimer);
    const o = this.open;
    const ws = this.ws;
    if (!o || !ws || o.readonly || this.loading) return;
    for (const [kind, payload] of Object.entries(this.currentPayloads(o)) as Array<
      [ArtifactKind, Record<string, unknown>]
    >) {
      const key = docKey(payload);
      if (o.artifactKeys.get(kind) === key) continue;
      if (kind === "import-metadata") {
        // restores add their own entries to this record: merge, never drop them
        const stored = await ws.artifacts.get(o.project.id, o.doc.id, kind).catch(() => undefined);
        if (stored && typeof stored.payload === "object" && stored.payload !== null)
          o.importMeta = { ...(stored.payload as Record<string, unknown>), ...o.importMeta };
      }
      try {
        await ws.artifacts.put({
          projectId: o.project.id,
          documentId: kind === "preferences" ? null : o.doc.id,
          kind,
          payload: kind === "import-metadata" ? plain(o.importMeta) : payload,
        });
        if (this.open === o) o.artifactKeys.set(kind, key);
      } catch (e) {
        if (this.open === o) this.say(`Assistant data was not saved: ${this.errorText(e)}`);
      }
    }
  }

  private versionArtifacts(): { requirements?: unknown; adrs?: unknown } | undefined {
    const a = this.host.assistant();
    if (!a) return undefined;
    const v = versionArtifacts(a.state);
    return Object.keys(v).length ? v : undefined;
  }

  /** An AI change was applied (or an AI architecture opened): record it as a version. */
  private async aiApplied(label: string): Promise<void> {
    const o = this.open;
    const ws = this.ws;
    if (!o || !ws || o.readonly) return;
    if (o.unloaded) {
      // nothing is stored yet: the AI result is a pending repair, saved only by an approved save
      this.say(
        `${label} is shown in the editor but not saved: the stored document could not be animated. Press Ctrl+S to save it into the document.`,
      );
      this.updateIndicator();
      return;
    }
    if (!(await this.flush())) return;
    const a = this.host.assistant();
    const isChange = label.startsWith("Assistant change") && a?.state.change !== undefined;
    const now = new Date();
    let entryId: string | undefined;
    if (isChange && a) {
      const synced = syncProposals(o.proposals, a.state.change, {
        nowIso: now.toISOString(),
        nowMs: now.getTime(),
        baseVersionId: o.doc.currentVersionId,
      });
      o.proposals = synced.entries;
      entryId = synced.current?.id;
    }
    await this.exclusive(async () => {
      const s = await ws.versions.snapshot({
        projectId: o.project.id,
        documentId: o.doc.id,
        canonical: this.authoredFor(o) ?? o.doc.canonical,
        summary: label,
        source: isChange ? "ai-proposal" : "ai-generate",
        author: "AI assistant (approved by you)",
        ...(entryId ? { aiProposalId: entryId } : {}),
        ...(this.versionArtifacts() ? { artifacts: this.versionArtifacts()! } : {}),
      });
      if (this.open !== o) return;
      o.doc = { ...o.doc, revision: s.documentRevision, currentVersionId: s.version.id };
      if (entryId) {
        o.proposals = markApplied(o.proposals, entryId, s.version.id, now.toISOString());
        const payload = plain({ entries: o.proposals });
        await ws.artifacts.put({
          projectId: o.project.id,
          documentId: o.doc.id,
          kind: "ai-proposal",
          payload,
        });
        o.artifactKeys.set("ai-proposal", docKey(payload));
      }
    });
    this.say(`Saved as a version: ${label}.`);
  }

  // --- dashboard ------------------------------------------------------------------------------

  async openDashboard(): Promise<void> {
    const d = $<HTMLDialogElement>("ws-dialog");
    this.renderCurrent();
    $("ws-list-status").textContent = "Loading projects…";
    showDialog(d, $("ws-new-name"));
    await this.ready;
    this.fillNewForm();
    this.renderStorageInfo();
    await this.loadRows();
  }

  private fillNewForm(): void {
    const from = $<HTMLSelectElement>("ws-new-from");
    if (!from.options.length) {
      from.append(
        new Option("The diagram in the editor", "current"),
        new Option("Blank (one component)", "blank"),
      );
      const g = document.createElement("optgroup");
      g.label = "Templates";
      for (const t of this.lib?.TEMPLATES ?? []) g.append(new Option(t.title, `template:${t.id}`));
      from.append(g);
    }
    if (!this.host.authored() && from.value === "current") from.value = "blank";
    const name = $<HTMLInputElement>("ws-new-name");
    if (!name.value) name.value = this.host.authored()?.diagram.name?.trim().slice(0, 120) ?? "";
    this.renderNewInfo();
  }

  private renderNewInfo(): void {
    const v = $<HTMLSelectElement>("ws-new-from").value;
    const t = (this.lib?.TEMPLATES ?? []).find((x) => `template:${x.id}` === v);
    $("ws-new-info").textContent = t
      ? `${t.description} (${t.architectureType === "aws" ? "AWS" : "canonical"} architecture)`
      : v === "current"
        ? "Saves the diagram shown now, with its story and theme. The assistant's work in scratch mode moves into the project."
        : "Starts with a single component to edit.";
  }

  private renderCurrent(): void {
    const box = $("ws-current-body");
    const o = this.open;
    if (!o) {
      box.replaceChildren(
        el(
          "p",
          "muted small",
          "Scratch mode: the editor is not linked to a project and nothing is saved. Create a project below (it can start from the diagram in the editor) or open one.",
        ),
      );
      return;
    }
    const ind = saveIndicator(
      o.readonly ? "readonly" : this.conflict ? "conflict" : o.autosave.status(),
      o.autosave.lastFailure(),
      this.ws?.degraded ?? false,
    );
    const head = el("p", "ws-current-name");
    head.append(
      el("strong", undefined, o.project.name),
      document.createTextNode(` › ${o.doc.name}`),
    );
    const status = el(
      "p",
      `ws-msg ${ind.state === "error" || ind.state === "conflict" ? "error" : ""}`,
      ind.text,
    );
    status.id = "ws-current-status";
    const nodes: Node[] = [head, status];
    if (o.documents.length > 1) {
      const sel = el("select");
      sel.id = "ws-doc";
      sel.setAttribute("aria-label", "Document of this project");
      for (const d of o.documents) sel.append(new Option(d.name, d.id));
      sel.value = o.doc.id;
      sel.addEventListener("change", () => void this.openDocument(o.project.id, sel.value));
      const lab = el("label", "field");
      lab.append(el("span", "field-label", "Document"), sel);
      nodes.push(lab);
    }
    const row = el("div", "ws-row");
    row.append(
      button("Save now", () => void this.saveNow(), {
        id: "ws-save",
        title: "Save (Ctrl+S)",
        disabled: o.readonly,
      }),
      button("Save version…", () => void this.saveVersion(), {
        id: "ws-save-version",
        title: "Record a named version (Ctrl+Shift+S)",
        disabled: o.readonly,
      }),
      button("Version history", () => void this.openHistory(), { id: "ws-open-history" }),
      ...(ind.retry
        ? [button("Retry saving", () => void this.saveNow(), { id: "ws-retry-2" })]
        : []),
      ...(ind.state === "conflict"
        ? [button("Resolve conflict…", () => void this.resolveConflict(), { id: "ws-resolve" })]
        : []),
      button("Close project", () => void this.closeProject(), { id: "ws-close-project" }),
    );
    nodes.push(row);
    box.replaceChildren(...nodes);
  }

  private async loadRows(): Promise<void> {
    const ws = this.ws;
    const status = $("ws-list-status");
    if (!ws) {
      status.textContent = "Project storage is not available in this browser.";
      return;
    }
    status.textContent = "Loading projects…";
    $("ws-list").setAttribute("aria-busy", "true");
    try {
      const projects = await ws.projects.list({ status: "all" });
      const docs = (await Promise.all(projects.map((p) => ws.documents.list(p.id)))).flat();
      this.rows = rowsFor(projects, docs);
      const recent = await ws.projects.recent({ limit: 4 });
      this.renderRecent(recent);
    } catch (e) {
      status.textContent = `Projects could not be loaded: ${this.errorText(e)}`;
      return;
    } finally {
      $("ws-list").removeAttribute("aria-busy");
    }
    const wsSel = $<HTMLSelectElement>("ws-workspace");
    const keep = wsSel.value;
    wsSel.replaceChildren(
      new Option("All workspaces", ""),
      ...workspaceLabels(this.rows).map((w) => new Option(w, w)),
    );
    wsSel.value = [...wsSel.options].some((x) => x.value === keep) ? keep : "";
    this.query.workspace = wsSel.value;
    this.renderList();
  }

  private renderRecent(recent: ProjectRecord[]): void {
    const box = $("ws-recent");
    if (!recent.length) {
      box.replaceChildren();
      return;
    }
    box.replaceChildren(
      el("span", "field-label", "Recent"),
      ...recent.map((p) =>
        button(p.name, () => void this.openFromDashboard(p.id), {
          cls: "ws-chip",
          label: `Open recent project ${p.name}`,
        }),
      ),
    );
  }

  private renderList(): void {
    const list = $("ws-list");
    const shown = queryRows(this.rows, this.query);
    const status = $("ws-list-status");
    if (!this.rows.length)
      status.textContent =
        "No projects yet. Create one above (from the diagram in the editor, a blank start or a template) or import a project file.";
    else if (!shown.length) status.textContent = "No projects match the search and filters.";
    else
      status.textContent = `${shown.length} project${shown.length === 1 ? "" : "s"} shown of ${this.rows.length}.`;
    const now = Date.now();
    list.replaceChildren(...shown.map((r) => this.renderRow(r, now)));
  }

  private renderRow({ project: p, architecture }: ProjectRow, now: number): HTMLLIElement {
    const li = el("li", `ws-item${p.status === "archived" ? " archived" : ""}`);
    li.dataset["id"] = p.id;
    const isOpen = this.open?.project.id === p.id;
    const head = el("div", "ws-item-head");
    const star = button(p.favorite ? "★" : "☆", () => void this.mutate(p, "favorite"), {
      cls: "ws-star",
      label: `${p.favorite ? "Remove" : "Add"} ${p.name} ${p.favorite ? "from" : "to"} favorites`,
      title: p.favorite ? "Favorite (click to remove)" : "Mark as favorite",
    });
    star.setAttribute("aria-pressed", String(p.favorite));
    const name = el("span", "ws-item-name", p.name);
    head.append(star, name);
    const badges = el("span", "ws-badges");
    badges.append(el("span", "badge", architecture), el("span", "badge", p.workspace));
    if (p.status === "archived") badges.append(el("span", "badge warn", "Archived"));
    if (isOpen) badges.append(el("span", "badge ok", "Open"));
    head.append(badges);
    const meta = el(
      "p",
      "muted small",
      `Updated ${relativeTime(p.updatedAt, now)} · opened ${relativeTime(p.lastOpenedAt, now)} · ${p.documentCount} document${p.documentCount === 1 ? "" : "s"}`,
    );
    li.append(head);
    if (p.description) li.append(el("p", "ws-item-desc", p.description));
    li.append(meta);
    const acts = el("div", "ws-row");
    acts.append(
      button(isOpen ? "Reopen" : "Open", () => void this.openFromDashboard(p.id), {
        cls: "primary",
        label: `Open ${p.name}${p.status === "archived" ? " (read only)" : ""}`,
      }),
      button("Edit details…", () => void this.editDetails(p), {
        label: `Edit name, description and workspace of ${p.name}`,
        disabled: p.status !== "active",
      }),
      button("Duplicate", () => void this.mutate(p, "duplicate"), {
        label: `Duplicate ${p.name}`,
      }),
      button("Export", () => void this.exportProject(p), { label: `Export ${p.name} as a file` }),
      p.status === "active"
        ? button("Archive", () => void this.mutate(p, "archive"), { label: `Archive ${p.name}` })
        : button("Unarchive", () => void this.mutate(p, "unarchive"), {
            label: `Unarchive ${p.name}`,
          }),
      ...(p.status === "archived"
        ? [
            button("Delete…", () => void this.deleteProject(p), {
              cls: "danger",
              label: `Delete ${p.name} permanently`,
            }),
          ]
        : []),
    );
    li.append(acts);
    return li;
  }

  private async openFromDashboard(projectId: string): Promise<void> {
    const ok = await this.openDocument(projectId);
    if (ok) $<HTMLDialogElement>("ws-dialog").close();
    else this.message("ws-new-msg", "The project could not be opened.", "error");
  }

  private async mutate(
    p: ProjectRecord,
    action: "favorite" | "archive" | "unarchive" | "duplicate",
  ): Promise<void> {
    const ws = this.ws;
    if (!ws) return;
    try {
      if (action === "favorite") await ws.projects.setFavorite(p.id, !p.favorite);
      else if (action === "archive") {
        if (this.open?.project.id === p.id) await this.flush();
        // saving bumps the project's "updated" time (and revision): only the status changes here
        await ws.projects.archive(p.id);
        if (this.open?.project.id === p.id) this.setReadonly(true);
      } else if (action === "unarchive") {
        await ws.projects.unarchive(p.id);
        if (this.open?.project.id === p.id) this.setReadonly(false);
      } else {
        const copy = await ws.projects.duplicate(p.id);
        this.message(
          "ws-new-msg",
          `Duplicated as “${copy.name}” (documents and assistant data; the copy starts without version history).`,
          "ok",
        );
      }
    } catch (e) {
      this.message("ws-new-msg", this.errorText(e), "error");
    }
    await this.loadRows();
  }

  private setReadonly(on: boolean): void {
    const o = this.open;
    if (!o) return;
    o.readonly = on;
    void this.ws?.projects.get(o.project.id).then((p) => {
      if (p && this.open === o) o.project = p;
    });
    this.updateIndicator();
  }

  private async editDetails(p: ProjectRecord): Promise<void> {
    const name = textField("Name", p.name, { max: 120 });
    const desc = textField("Description", p.description, { max: 500 });
    const label = textField("Workspace", p.workspace, { max: 60 });
    const choice = await modal({
      title: "Edit project details",
      body: [name.field, desc.field, label.field],
      actions: [
        { value: "cancel", label: "Cancel" },
        {
          value: "save",
          label: "Save details",
          kind: "primary",
          enable: () => name.input.value.trim() !== "" && label.input.value.trim() !== "",
        },
      ],
    });
    if (choice !== "save" || !this.ws) return;
    try {
      // a newer revision that only moved timestamps (autosave) is not a conflict; a newer
      // name, description or label from another tab is (nothing is overwritten then)
      const fresh = await this.ws.projects.get(p.id);
      if (!fresh) throw new Error("The project no longer exists.");
      if (
        fresh.name !== p.name ||
        fresh.description !== p.description ||
        fresh.workspace !== p.workspace
      )
        throw new Error("The details were changed in another tab meanwhile; nothing was saved.");
      const next = await this.ws.projects.update(
        p.id,
        {
          name: name.input.value,
          description: desc.input.value,
          workspace: label.input.value,
        },
        fresh.revision,
      );
      if (this.open?.project.id === p.id) this.open.project = next;
      this.message("ws-new-msg", `Saved the details of “${next.name}”.`, "ok");
      this.updateIndicator();
    } catch (e) {
      this.message("ws-new-msg", this.errorText(e), "error");
    }
    await this.loadRows();
  }

  private async deleteProject(p: ProjectRecord): Promise<void> {
    const typed = textField(`Type “${p.name}” to confirm`, "", { max: 120 });
    const choice = await modal({
      title: "Delete project permanently",
      body: [
        `“${p.name}” and all its documents, versions and assistant data will be deleted from this browser. This cannot be undone. Export it first to keep a copy.`,
        typed.field,
      ],
      actions: [
        { value: "cancel", label: "Cancel" },
        {
          value: "delete",
          label: "Delete permanently",
          kind: "danger",
          enable: () => deleteConfirmed(typed.input.value, p.name),
        },
      ],
      check: () =>
        deleteConfirmed(typed.input.value, p.name) ? undefined : "The name does not match.",
    });
    if (choice !== "delete" || !this.ws) return;
    try {
      if (this.open?.project.id === p.id) {
        if (!(await this.leaveCurrent())) return;
        this.resetSession();
        this.updateIndicator();
      }
      await this.ws.projects.remove(p.id, p.revision);
      this.message("ws-new-msg", `Deleted “${p.name}”.`, "ok");
    } catch (e) {
      this.message("ws-new-msg", this.errorText(e), "error");
    }
    await this.loadRows();
  }

  private async exportProject(p: ProjectRecord): Promise<void> {
    const ws = this.ws;
    if (!ws) return;
    try {
      if (this.open?.project.id === p.id) {
        await this.flush();
        await this.saveArtifacts();
      }
      const bundle = await ws.exportProject(p.id);
      downloadText(bundleFileName(p.name), this.lib!.bundleToJson(bundle), "application/json");
      this.message(
        "ws-new-msg",
        `Exported “${p.name}” (${bundle.documents.length} documents, ${bundle.versions.length} versions). The file stays on this device.`,
        "ok",
      );
    } catch (e) {
      this.message("ws-new-msg", `Export failed: ${this.errorText(e)}`, "error");
    }
  }

  private async importFile(file: File): Promise<void> {
    const ws = this.ws;
    if (!ws) return;
    const max = this.lib!.BUNDLE_LIMITS.maxBytes;
    if (file.size > max) {
      this.message("ws-new-msg", `The file is larger than ${max / 1048576} MB.`, "error");
      return;
    }
    let text: string;
    let preview: Awaited<ReturnType<Workspace["previewImport"]>>;
    try {
      text = await file.text();
      preview = await ws.previewImport(text);
    } catch (e) {
      this.message("ws-new-msg", `The file could not be read: ${this.errorText(e)}`, "error");
      return;
    }
    const facts = el("ul", "ws-facts");
    const fact = (t: string): void => void facts.append(el("li", undefined, t));
    if (preview.projectName) fact(`Project: ${preview.projectName}`);
    fact(
      `${preview.documentCount} documents, ${preview.versionCount} versions, ${preview.artifactCount} assistant/simulation records`,
    );
    if (preview.projectExists)
      fact("A project with the same id already exists here. Existing data always wins.");
    if (preview.conflicts.length)
      fact(
        `${preview.conflicts.length} record id(s) already exist here and would not be imported as such.`,
      );
    const errs = preview.errors.slice(0, 6).map((e) => el("li", "error", e));
    const body: Array<Node | string> = [`File: ${file.name}`, facts];
    if (errs.length) {
      const ul = el("ul", "ws-facts");
      ul.append(...errs);
      body.push("The file cannot be imported:", ul);
    } else
      body.push(
        "Import as copy: a new project with new ids, named “… (imported)”. Merge: only documents that do not exist here yet are added. Nothing existing is overwritten.",
      );
    const choice = await modal({
      title: "Import project",
      body,
      actions: [
        { value: "cancel", label: "Cancel" },
        {
          value: "merge",
          label: `Merge documents (${preview.mergeableDocumentCount})`,
          enable: () => preview.ok && preview.mergeableDocumentCount > 0,
        },
        { value: "copy", label: "Import as copy", kind: "primary", enable: () => preview.ok },
      ],
    });
    if (choice !== "copy" && choice !== "merge") return;
    try {
      const p = await ws.importProject(text, choice);
      this.message("ws-new-msg", `Imported “${p.name}”.`, "ok");
    } catch (e) {
      this.message("ws-new-msg", `Import failed: ${this.errorText(e)}`, "error");
    }
    await this.loadRows();
  }

  private async createFromForm(): Promise<void> {
    await this.ready;
    const ws = this.ws;
    if (!ws) return;
    const name = $<HTMLInputElement>("ws-new-name").value.trim();
    if (!name) {
      this.message("ws-new-msg", "Give the project a name.", "error");
      $("ws-new-name").focus();
      return;
    }
    const from = $<HTMLSelectElement>("ws-new-from").value;
    const btn = $<HTMLButtonElement>("ws-create");
    btn.disabled = true;
    try {
      const p = await this.createProject(name, from, {
        description: $<HTMLInputElement>("ws-new-desc").value,
        workspace: $<HTMLInputElement>("ws-new-workspace").value.trim() || "Personal",
      });
      if (p) {
        $<HTMLInputElement>("ws-new-name").value = "";
        $<HTMLInputElement>("ws-new-desc").value = "";
        $<HTMLDialogElement>("ws-dialog").close();
      }
    } catch (e) {
      this.message("ws-new-msg", this.errorText(e), "error");
    } finally {
      btn.disabled = false;
    }
  }

  /**
   * Create a project and open its first document. `from`: "current" (the editor's diagram;
   * from scratch mode the assistant's work moves along), "blank" or "template:<id>".
   */
  async createProject(
    name: string,
    from: string,
    extra: { description?: string; workspace?: string } = {},
  ): Promise<ProjectRecord | undefined> {
    await this.ready;
    const ws = this.ws;
    if (!ws) return undefined;
    const current = from === "current" ? this.host.authored() : undefined;
    if (from === "current" && !current) {
      this.message("ws-new-msg", "There is no valid diagram in the editor to save.", "error");
      return undefined;
    }
    const carry = from === "current" && !this.open ? this.host.assistant()?.state : undefined;
    const carried = carry ? assistantPayloads(carry) : undefined;
    const imported = this.host.sourceInfo().fileName !== undefined;
    const p = await ws.projects.create({
      name,
      description: extra.description ?? "",
      workspace: extra.workspace ?? "Personal",
    });
    let doc: DocumentRecord;
    if (current) doc = await this.createDocument(p, current, imported ? "import" : "manual-edit");
    else if (from.startsWith("template:"))
      doc = await this.lib!.createFromTemplate(ws, p.id, from.slice("template:".length));
    else doc = await this.createDocument(p, blankDocument(name), "manual-edit", name);
    if (carried) {
      for (const k of ASSISTANT_KINDS)
        await ws.artifacts
          .put({ projectId: p.id, documentId: doc.id, kind: k, payload: carried[k] })
          .catch(() => undefined);
    }
    await this.openDocument(p.id, doc.id);
    return p;
  }

  private async saveScratchAsProject(): Promise<void> {
    if (!this.host.authored()) {
      this.say("Animate a diagram first; then Ctrl+S saves it as a project.");
      return;
    }
    const name = textField(
      "Project name",
      this.host.authored()?.diagram.name?.trim().slice(0, 120) || "My architecture",
      { max: 120 },
    );
    const choice = await modal({
      title: "Save as a new project",
      body: [
        "The editor is in scratch mode. Save the diagram (with its story, theme and the assistant's work) as a project on this device?",
        name.field,
      ],
      actions: [
        { value: "cancel", label: "Cancel" },
        {
          value: "save",
          label: "Save project",
          kind: "primary",
          enable: () => name.input.value.trim() !== "",
        },
      ],
    });
    if (choice !== "save") return;
    try {
      await this.createProject(name.input.value.trim(), "current");
    } catch (e) {
      this.say(`Not saved: ${this.errorText(e)}`);
    }
  }

  // --- version history -------------------------------------------------------------------------

  async openHistory(): Promise<void> {
    const o = this.open;
    if (!o || !this.ws) {
      this.say("Open a project to see its version history.");
      return;
    }
    if ($<HTMLDialogElement>("ws-dialog").open) $<HTMLDialogElement>("ws-dialog").close();
    showDialog($<HTMLDialogElement>("ws-history-dialog"), $("ws-history-save"));
    await this.renderHistory();
  }

  private async renderHistory(): Promise<void> {
    const o = this.open;
    const ws = this.ws;
    if (!o || !ws) return;
    $("ws-history-doc").textContent =
      `${o.project.name} › ${o.doc.name}${o.readonly ? " (archived: read only)" : ""}`;
    $<HTMLButtonElement>("ws-history-save").disabled = o.readonly;
    const list = $("ws-versions");
    list.setAttribute("aria-busy", "true");
    try {
      this.versions = await ws.versions.list(o.doc.id);
    } catch (e) {
      this.message("ws-history-status", this.errorText(e), "error");
      return;
    } finally {
      list.removeAttribute("aria-busy");
    }
    const rows = versionRows(this.versions, o.doc.currentVersionId);
    const n = this.versions.length;
    const undo = undoableRestore(this.versions);
    $("ws-history-undo").hidden = !undo || o.readonly;
    // compare pickers: every version plus the editor's current document
    const a = $<HTMLSelectElement>("ws-cmp-a");
    const b = $<HTMLSelectElement>("ws-cmp-b");
    const opts = (): HTMLOptionElement[] => [
      new Option("Current document (editor)", "current"),
      ...rows.map((r, i) => new Option(`#${n - i} · ${r.time} · ${r.summary}`.slice(0, 90), r.id)),
    ];
    a.replaceChildren(...opts());
    b.replaceChildren(...opts());
    a.value = rows[0]?.id ?? "current";
    b.value = "current";
    if (!rows.length) {
      list.replaceChildren(
        el("li", "muted small", "No versions yet. Save a version to start the history."),
      );
      return;
    }
    list.replaceChildren(
      ...rows.map((r, i) => {
        const li = el("li", `ws-version${r.current ? " current" : ""}`);
        li.dataset["id"] = r.id;
        const head = el("div", "ws-item-head");
        head.append(el("span", "ws-vnum", `#${n - i}`), el("span", "ws-item-name", r.summary));
        const badges = el("span", "ws-badges");
        badges.append(el("span", "badge", r.source));
        if (r.current) badges.append(el("span", "badge ok", "Current"));
        if (r.parent === "parent pruned") badges.append(el("span", "badge warn", "Parent pruned"));
        head.append(badges);
        const meta = el(
          "p",
          "muted small",
          `${r.time} · ${r.author}${r.parent && r.parent !== "parent pruned" ? ` · ${r.parent}` : ""}`,
        );
        const acts = el("div", "ws-row");
        const prev = previousOf(this.versions, r.id);
        acts.append(
          button("Preview", () => void this.preview(r.id, `#${n - i} ${r.summary}`), {
            label: `Preview version ${n - i} read only`,
          }),
          button("Compare with previous", () => prev && this.compare(prev.id, r.id), {
            label: `Compare version ${n - i} with the previous version`,
            disabled: !prev,
          }),
          button("Restore…", () => void this.restore(r.id), {
            label: `Restore version ${n - i}`,
            disabled: o.readonly,
          }),
        );
        li.append(head, meta, acts);
        return li;
      }),
    );
  }

  private pseudoCurrent(): VersionRecord | undefined {
    const o = this.open;
    if (!o) return undefined;
    const canonical = this.authoredFor(o) ?? o.doc.canonical;
    const artifacts = this.versionArtifacts();
    return {
      schemaVersion: 1,
      revision: 1,
      id: "current",
      projectId: o.project.id,
      documentId: o.doc.id,
      createdAt: new Date().toISOString(),
      summary: "Current document",
      source: "manual-edit",
      parentVersionId: o.doc.currentVersionId,
      contentHash: "",
      canonical,
      ...(artifacts ? { artifacts } : {}),
    };
  }

  private compareSelected(): void {
    this.compare($<HTMLSelectElement>("ws-cmp-a").value, $<HTMLSelectElement>("ws-cmp-b").value);
  }

  private compare(aId: string, bId: string): void {
    const ws = this.ws;
    if (!ws) return;
    const find = (id: string): VersionRecord | undefined =>
      id === "current" ? this.pseudoCurrent() : this.versions.find((v) => v.id === id);
    const a = find(aId);
    const b = find(bId);
    const box = $("ws-cmp-result");
    if (!a || !b) {
      box.replaceChildren(el("p", "muted small", "Choose two versions to compare."));
      return;
    }
    $<HTMLSelectElement>("ws-cmp-a").value = aId;
    $<HTMLSelectElement>("ws-cmp-b").value = bId;
    const diff = ws.versions.compare(a, b);
    const label = (v: VersionRecord): string =>
      v.id === "current" ? "the current document" : `“${v.summary}”`;
    const nodes: Node[] = [
      el("p", "ws-cmp-head", `From ${label(a)} to ${label(b)}: ${diffHeadline(diff)}`),
    ];
    for (const s of describeDiff(diff, [a.canonical, b.canonical])) {
      const sec = el("section", "ws-cmp-sec");
      const ul = el("ul");
      ul.append(...s.lines.slice(0, 60).map((l) => el("li", undefined, l)));
      if (s.lines.length > 60) ul.append(el("li", "muted", `… and ${s.lines.length - 60} more`));
      sec.append(el("h4", undefined, s.title), ul);
      nodes.push(sec);
    }
    box.replaceChildren(...nodes);
  }

  async saveVersion(): Promise<void> {
    await this.ready;
    const o = this.open;
    const ws = this.ws;
    if (!o || !ws) {
      await this.saveScratchAsProject();
      return;
    }
    if (o.readonly) return;
    const summary = textField("What changed?", "", { max: 200 });
    const choice = await modal({
      title: "Save version",
      body: [
        "A version is a named point in the history you can compare with and restore.",
        ...(this.repairedFor(o)
          ? [
              "The repaired diagram in the editor is not saved yet, so this version holds the stored content. Save the repair first (Ctrl+S) to keep it.",
            ]
          : []),
        summary.field,
      ],
      actions: [
        { value: "cancel", label: "Cancel" },
        { value: "save", label: "Save version", kind: "primary" },
      ],
    });
    if (choice !== "save" || this.open !== o) return;
    const statusId = "ws-history-status";
    if (!(await this.flush(statusId))) return;
    try {
      const s = await this.exclusive(() =>
        ws.versions.snapshot({
          projectId: o.project.id,
          documentId: o.doc.id,
          canonical: this.authoredFor(o) ?? o.doc.canonical,
          summary: summary.input.value.trim() || "Saved version",
          source: "manual-edit",
          ...(this.versionArtifacts() ? { artifacts: this.versionArtifacts()! } : {}),
        }),
      );
      o.doc = { ...o.doc, revision: s.documentRevision, currentVersionId: s.version.id };
      const text =
        s.outcome === "duplicate"
          ? "Nothing changed since the last version."
          : s.outcome === "coalesced"
            ? "Version updated (the last manual version was less than a minute old)."
            : "Version saved.";
      this.message(statusId, text, "ok");
      this.say(text);
    } catch (e) {
      this.message(statusId, this.errorText(e), "error");
    }
    if ($<HTMLDialogElement>("ws-history-dialog").open) await this.renderHistory();
  }

  private async restore(versionId: string): Promise<void> {
    const o = this.open;
    const ws = this.ws;
    if (!o || !ws || o.readonly) return;
    const v = this.versions.find((x) => x.id === versionId) ?? (await this.ownVersion(versionId));
    if (!v) return;
    const choice = await modal({
      title: "Restore version",
      body: [
        `Restore “${v.summary}” (${relativeTime(v.createdAt, Date.now())})?`,
        "The current content is saved as a version first, so nothing is lost, and the restore can be undone.",
      ],
      actions: [
        { value: "cancel", label: "Cancel" },
        { value: "restore", label: "Restore", kind: "primary" },
      ],
    });
    if (choice !== "restore" || this.open !== o) return;
    await this.applyRestore((rev) => ws.versions.restore(o.doc.id, versionId, rev), "Restored.");
  }

  private async undoRestore(): Promise<void> {
    const o = this.open;
    const ws = this.ws;
    const u = undoableRestore(this.versions);
    if (!o || !ws || !u || o.readonly) return;
    await this.applyRestore(
      (rev) => ws.versions.undoRestore(o.doc.id, u, rev),
      "Restore undone: the content from before the restore is back.",
    );
  }

  private async applyRestore(
    run: (revision: number) => Promise<unknown>,
    done: string,
  ): Promise<void> {
    const o = this.open;
    const ws = this.ws;
    if (!o || !ws) return;
    const statusId = "ws-history-status";
    const blocked = this.host.blocked();
    if (blocked) return this.message(statusId, blocked, "error");
    if (this.previewing) this.exitPreview();
    if (!(await this.settleRepair(o, "restore"))) return;
    if (!(await this.flush(statusId))) return;
    try {
      await this.exclusive(async () => {
        await run(o.doc.revision);
        const doc = await ws.documents.get(o.doc.id);
        if (!doc) throw new Error("The document no longer exists.");
        this.loading = true;
        try {
          o.unloaded = !(await this.host.load(doc.canonical));
          o.shownKey = o.unloaded ? diagramKey(this.host.authored() ?? doc.canonical) : "";
        } finally {
          this.loading = false;
        }
        o.doc = doc;
        o.savedKey = docKey(this.authoredFor(o) ?? doc.canonical);
      });
      this.message(statusId, done, "ok");
      this.say(done);
    } catch (e) {
      this.message(statusId, this.errorText(e), "error");
    }
    this.updateIndicator();
    if ($<HTMLDialogElement>("ws-history-dialog").open) await this.renderHistory();
  }

  /** A version of the open document only: an id from elsewhere reads as absent. */
  private async ownVersion(versionId: string): Promise<VersionRecord | undefined> {
    const o = this.open;
    if (!o || !this.ws) return undefined;
    return this.ws.versions.get(versionId, { documentId: o.doc.id, projectId: o.project.id });
  }

  private async preview(versionId: string, label: string): Promise<void> {
    const ws = this.ws;
    const statusId = "ws-history-status";
    const blocked =
      this.host.blocked() ??
      (this.host.showingOther() ? "A simulation is shown. Go back to editing first." : undefined);
    if (!ws || blocked) {
      if (blocked) this.message(statusId, blocked, "error");
      return;
    }
    const v = this.versions.find((x) => x.id === versionId) ?? (await this.ownVersion(versionId));
    if (!v) return;
    // pending edits are saved before the canvas shows something else
    if (!(await this.flush(statusId))) return;
    if (!(await this.host.preview(v.canonical))) {
      this.message(statusId, "This version cannot be shown.", "error");
      return;
    }
    this.previewing = { versionId, label };
    $<HTMLDialogElement>("ws-history-dialog").close();
    $("ws-preview-text").textContent =
      `Previewing version ${label} (read only). The document is unchanged.`;
    $("ws-preview").hidden = false;
    $("ws-preview-exit").focus();
    this.say(`Previewing version ${label}, read only.`);
  }

  private closePreviewBar(): void {
    this.previewing = undefined;
    $("ws-preview").hidden = true;
  }

  private exitPreview(): void {
    if (!this.previewing) return;
    this.host.endPreview();
    this.closePreviewBar();
    this.say("Back to the current document.");
    $("ws-status").focus();
  }

  // --- automation (browser tests) ----------------------------------------------------------------

  /** Read-only facts for tests and diagnostics; no storage access beyond what the UI does. */
  info(): {
    ready: boolean;
    degraded: boolean;
    persisted: boolean | null;
    projectId: string | null;
    documentId: string | null;
    revision: number | null;
    status: string;
    conflict: boolean;
  } {
    const o = this.open;
    return {
      ready: this.ws !== undefined,
      degraded: this.ws?.degraded ?? true,
      persisted: this.ws?.persisted ?? null,
      projectId: o?.project.id ?? null,
      documentId: o?.doc.id ?? null,
      revision: o?.doc.revision ?? null,
      status: $("ws-status").dataset["state"] ?? "",
      conflict: this.conflict,
    };
  }
}

const now = (): string => new Date().toISOString();
