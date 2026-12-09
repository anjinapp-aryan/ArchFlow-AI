import type { AssistantContext, AssistantInputs } from "@archflow/architecture-intelligence";
import type { CanonicalDocument, Story } from "@archflow/canonical-model";
import type { AssistantResult, WorkflowName } from "./assistant-client.ts";
import type { AssistantState, Stage } from "./assistant-state.ts";

/** Small DOM helpers for the assistant. Every model-provided string is set as text, never as HTML. */

export const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

export const button = (text: string, cls = "", id?: string): HTMLButtonElement => {
  const b = el("button", cls || undefined, text);
  b.type = "button";
  if (id) b.id = id;
  return b;
};

/** A button that sends data to the AI service: disabled while another request runs. */
export const aiButton = (text: string, id: string, primary = true): HTMLButtonElement => {
  const b = button(text, primary ? "primary" : "", id);
  b.dataset["ai"] = "1";
  return b;
};

export const link = (text: string): HTMLButtonElement => button(text, "link");

export const badge = (text: string, cls = ""): HTMLSpanElement =>
  el("span", `badge ${cls}`.trim(), text);

export const humanize = (s: string): string => s.replace(/_/g, " ");

export function field(label: string, control: HTMLElement, id: string): HTMLLabelElement {
  const l = el("label", "field");
  control.id = id;
  l.append(el("span", "field-label", label), control);
  return l;
}

export function textarea(
  id: string,
  value: string,
  rows: number,
  max: number,
): HTMLTextAreaElement {
  const t = el("textarea", "as-text");
  t.id = id;
  t.rows = rows;
  t.maxLength = max;
  t.value = value;
  t.spellcheck = true;
  return t;
}

export function select(
  id: string,
  options: readonly [value: string, label: string][],
  value: string,
): HTMLSelectElement {
  const s = el("select");
  s.id = id;
  for (const [v, l] of options) s.append(new Option(l, v));
  s.value = value;
  return s;
}

export function section(title: string, ...children: (Node | string)[]): HTMLElement {
  const s = el("section", "as-section");
  s.append(el("h3", "an-h", title), ...children);
  return s;
}

export function list(items: readonly string[], cls = "as-bullets"): HTMLUListElement {
  const ul = el("ul", cls);
  for (const t of items) ul.append(el("li", undefined, t));
  return ul;
}

export function note(text: string, cls = "muted small"): HTMLParagraphElement {
  return el("p", cls, text);
}

export function empty(text: string): HTMLParagraphElement {
  return el("p", "as-empty muted small", text);
}

/** What stages need from the controller. */
export interface AssistantHost {
  /** The document shown (the edited diagram, also while a simulation is shown). */
  document(): CanonicalDocument | undefined;
  /** Load `doc` through the editor's normal pipeline; pushes one undo snapshot. */
  replaceDocument(
    doc: CanonicalDocument,
    label: string,
  ): Promise<{ ok: true } | { ok: false; message: string }>;
  /** Undo the last assistant-applied or generated document. */
  undo(): Promise<{ ok: true; label: string } | { ok: false; message: string }>;
  undoLabel(): string | undefined;
  highlight(nodeIds: string[], edgeIds: string[], title: string): boolean;
  clearHighlight(): void;
  applyStory(story: Story): boolean;
  openTab(tab: "diagram" | "scenario" | "story" | "simulate" | "diagnostics"): void;
  openAnalyze(section: "understand" | "validate" | "compare" | "explain"): void;
  download(name: string, text: string, type: string): void;
}

export interface Ctx {
  state: AssistantState;
  host: AssistantHost;
  doc(): CanonicalDocument | undefined;
  busy(): boolean;
  call<W extends WorkflowName>(
    workflow: W,
    input: AssistantInputs[W],
    what: string,
  ): Promise<AssistantResult<W> | undefined>;
  /** The bounded, secret-free context of the shown document. */
  context(): AssistantContext | undefined;
  status(text: string, level?: "" | "ok" | "error"): void;
  /** Re-render the current stage. */
  render(): void;
  go(stage: Stage): void;
  /** Highlight elements on the canvas (ids from the document). */
  show(nodeIds: string[], edgeIds: string[], title: string): void;
  /** Make a component or connection the chat's context. */
  selectElement(sel: { componentId?: string; relationshipId?: string }): void;
  /** Load a document into the editor (history, status, undo) and say so. */
  open(doc: CanonicalDocument, label: string): Promise<boolean>;
  walkthrough(): Promise<void>;
  focus(id: string): void;
}

/** Component and connection chips: click to locate them on the canvas. */
export function elementChips(
  ctx: Ctx,
  nodeIds: readonly string[],
  edgeIds: readonly string[] = [],
  limit = 8,
): HTMLElement {
  const doc = ctx.doc();
  const row = el("span", "as-chips");
  if (!doc) return row;
  const nodes = new Map(doc.diagram.nodes.map((n) => [n.id, n.label]));
  const edges = new Map(doc.diagram.edges.map((e) => [e.id, e]));
  let shown = 0;
  for (const id of nodeIds) {
    const label = nodes.get(id);
    if (label === undefined || shown >= limit) continue;
    const b = link(label);
    b.classList.add("as-chip");
    b.title = "Locate on the diagram";
    b.dataset["node"] = id;
    b.addEventListener("click", () => ctx.show([id], [], label));
    row.append(b);
    shown++;
  }
  for (const id of edgeIds) {
    const e = edges.get(id);
    if (!e || shown >= limit) continue;
    const name = `${nodes.get(e.from) ?? e.from} → ${nodes.get(e.to) ?? e.to}`;
    const b = link(name);
    b.classList.add("as-chip");
    b.title = "Locate on the diagram";
    b.dataset["edge"] = id;
    b.addEventListener("click", () => ctx.show([], [id], name));
    row.append(b);
    shown++;
  }
  return row;
}
