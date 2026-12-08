import type { CanonicalDocument } from "@archflow/canonical-model";
import { checkContrast, type ThemeId } from "@archflow/renderer-adapter";
import { analyzeGeometry, type GeometryFinding } from "./geometry.ts";

/**
 * "Layout and readability" in the Diagnostics tab: geometry findings of the animated diagram and
 * contrast findings of the chosen theme, grouped by severity. Recomputed after every change; the
 * source diagnostics above it are unaffected.
 */

export type Finding = Pick<
  GeometryFinding,
  "id" | "code" | "severity" | "message" | "suggestion" | "nodes" | "edges" | "fix"
>;

export function qualityFindings(
  doc: CanonicalDocument,
  theme: ThemeId,
  measureTitle?: (label: string, fontPx: number) => number,
): Finding[] {
  const geometry = analyzeGeometry(doc, measureTitle ? { measureTitle } : {});
  return [...geometry, ...checkContrast(theme, doc)];
}

export interface QualityActions {
  show(f: Finding): void;
  fix(f: Finding): void;
  undo(): void;
}

const SEVERITIES = [
  ["error", "Errors"],
  ["warning", "Warnings"],
  ["info", "Suggestions"],
] as const;

const FIX_LABEL = {
  "move-into-view": "Move into view",
  separate: "Separate",
  align: "Align",
} as const;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export function renderQuality(
  findings: readonly Finding[],
  /** `locked`: why findings cannot be acted on now (then there are no fix or undo buttons). */
  state: { message: string; canUndo: boolean; locked?: string; stale?: boolean },
  actions: QualityActions,
): void {
  const get = (id: string): HTMLElement => document.getElementById(id)!;
  get("quality").hidden = false;
  const count = (s: Finding["severity"]): number => findings.filter((f) => f.severity === s).length;
  get("quality-count").textContent = findings.length
    ? `${count("error")} errors · ${count("warning")} warnings · ${count("info")} suggestions`
    : "No layout or readability problems found.";
  get("quality-message").textContent = state.locked || state.message;
  const undo = get("quality-undo") as HTMLButtonElement;
  undo.hidden = !state.canUndo || !!state.locked;
  undo.onclick = () => actions.undo();

  const button = (label: string, action: string, run: () => void): HTMLButtonElement => {
    const b = el("button", "link", label);
    b.type = "button";
    b.dataset["action"] = action;
    b.addEventListener("click", run);
    return b;
  };
  get("quality-list").replaceChildren(
    ...SEVERITIES.filter(([s]) => count(s) > 0).map(([severity, title]) => {
      const group = el("details", `quality-group ${severity}`);
      group.open = severity !== "info";
      group.append(el("summary", undefined, `${title} (${count(severity)})`));
      const list = el("ul");
      for (const f of findings.filter((x) => x.severity === severity)) {
        const li = el("li");
        li.dataset["code"] = f.code;
        li.append(el("p", "issue-body", f.message));
        if (f.suggestion) li.append(el("p", "muted small", f.suggestion));
        const acts = el("div", "issue-actions");
        if (!state.stale && (f.nodes.length || f.edges.length))
          acts.append(button("Show on diagram", "show", () => actions.show(f)));
        if (f.fix && !state.locked)
          acts.append(button(FIX_LABEL[f.fix], "fix", () => actions.fix(f)));
        li.append(acts, el("code", "muted small", f.code));
        list.append(li);
      }
      group.append(list);
      return group;
    }),
  );
}
