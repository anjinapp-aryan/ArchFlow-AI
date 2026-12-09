import type { CanonicalDocument, Story } from "@archflow/canonical-model";
import {
  compareArchitectures,
  understandArchitecture,
  validateArchitecture,
  type ArchitectureInsight,
  type Change,
  type ChangeCategory,
  type ChangeKind,
  type Comparison,
  type Evidence,
  type Finding,
  type FindingCategory,
  type Severity,
  type ValidationReport,
} from "@archflow/architecture-intelligence";
import {
  CATEGORY_NAME,
  CHANGE_CATEGORY_NAME,
  CHANGE_WORD,
  CONFIDENCE_WORD,
  EXPLAIN_MODE_LABEL,
  PAGE,
  ROLE_NAME,
  SEVERITY_WORD,
  categoryCounts,
  changeOnCanvas,
  elementLabel,
  evidenceWhere,
  explainBlocked,
  explainFocus,
  filterChanges,
  filterFindings,
  page,
  plural,
  reviewLine,
  splitRefs,
  stepIndex,
  type CanvasSide,
} from "./analyze-model.ts";
import {
  EXPLAIN_MODES,
  requestExplanation,
  walkthroughToStory,
  type Explanation,
  type ExplainMode,
} from "./explain.ts";

/**
 * The Analyze tab (Phase 4): Understand, Validate, Compare and Explain with AI for the animated
 * architecture. It owns its DOM (static skeleton in index.html); the application decides what
 * the canvas shows through `AnalyzeHost`. Analysis runs after the animation is on screen
 * (idle callbacks), never mutates a document, and every label is inserted as text.
 */

export interface AnalyzeHost {
  /** The document to analyse (the edited diagram, also while a simulation is shown). */
  document(): CanonicalDocument | undefined;
  /** Highlight elements on the canvas and frame them; false when they cannot be shown now. */
  highlight(nodeIds: string[], edgeIds: string[], title: string): boolean;
  clearHighlight(): void;
  /** Import other files (any supported format) without loading them into the player. */
  prepareFiles(
    files: File[],
  ): Promise<
    { ok: true; document: CanonicalDocument; name: string } | { ok: false; message: string }
  >;
  /** Make `story` the story of the current diagram and play it; false when it cannot. */
  applyStory(story: Story): boolean;
  /** Show the Analyze tab. */
  open(): void;
}

type Section = "understand" | "validate" | "compare" | "explain";
const SECTIONS: Section[] = ["understand", "validate", "compare", "explain"];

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
const SVG = "http://www.w3.org/2000/svg";
function icon(name: string): SVGSVGElement {
  const s = document.createElementNS(SVG, "svg");
  s.setAttribute("class", "i");
  s.setAttribute("aria-hidden", "true");
  const u = document.createElementNS(SVG, "use");
  u.setAttribute("href", `#i-${name}`);
  s.append(u);
  return s;
}
const button = (text: string, cls = "link"): HTMLButtonElement => {
  const b = el("button", cls, text);
  b.type = "button";
  return b;
};
const badge = (text: string, cls = ""): HTMLSpanElement => el("span", `badge ${cls}`.trim(), text);
const idle = (f: () => void): void => {
  if (typeof requestIdleCallback === "function") requestIdleCallback(f, { timeout: 400 });
  else setTimeout(f, 0);
};

export class AnalyzeUi {
  private doc: CanonicalDocument | undefined;
  private insight: ArchitectureInsight | undefined;
  private report: ValidationReport | undefined;
  private generation = 0;
  private section: Section = "understand";
  private selectedNode: string | undefined;
  private shown = { components: PAGE, relationships: PAGE, findings: PAGE, changes: PAGE };
  private severities: Severity[] = ["error", "warning", "info"];
  // compare
  private other: { document: CanonicalDocument; name: string } | undefined;
  private swapped = false;
  private comparison: Comparison | undefined;
  private changeIndex = -1;
  // explain
  private explaining: AbortController | undefined;
  private explanation: Explanation | undefined;

  constructor(private readonly host: AnalyzeHost) {
    const list = $("an-tabs");
    for (const s of SECTIONS) $(`an-tab-${s}`).addEventListener("click", () => this.select(s));
    list.addEventListener("keydown", (e) => {
      const i = SECTIONS.indexOf(this.section);
      const j =
        e.key === "ArrowRight"
          ? (i + 1) % SECTIONS.length
          : e.key === "ArrowLeft"
            ? (i - 1 + SECTIONS.length) % SECTIONS.length
            : e.key === "Home"
              ? 0
              : e.key === "End"
                ? SECTIONS.length - 1
                : -1;
      if (j < 0) return;
      e.preventDefault();
      e.stopPropagation();
      this.select(SECTIONS[j]!, true);
    });
    $("an-validate-run").addEventListener("click", () => this.validate(true));
    $("an-category").addEventListener("change", () => {
      this.shown.findings = PAGE;
      this.renderFindings();
    });
    $<HTMLInputElement>("an-compare-file").addEventListener("change", (e) => {
      const input = e.target as HTMLInputElement;
      const files = [...(input.files ?? [])];
      input.value = "";
      if (files.length) void this.loadOther(files);
    });
    $("an-swap").addEventListener("click", () => {
      this.swapped = !this.swapped;
      this.compare();
    });
    $("an-compare-clear").addEventListener("click", () => {
      this.other = undefined;
      this.comparison = undefined;
      this.host.clearHighlight();
      this.setCompareStatus("Comparison cleared.");
      this.renderCompare();
    });
    for (const id of ["an-change-kind", "an-change-category"])
      $(id).addEventListener("change", () => {
        this.changeIndex = -1;
        this.shown.changes = PAGE;
        this.renderChanges();
      });
    $("an-prev").addEventListener("click", () => this.stepChange(-1));
    $("an-next").addEventListener("click", () => this.stepChange(1));
    $("an-changes").addEventListener("keydown", (e) => {
      const dir = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
      if (!dir) return;
      e.preventDefault();
      e.stopPropagation();
      this.stepChange(dir, true);
    });
    const mode = $<HTMLSelectElement>("an-mode");
    mode.replaceChildren(...EXPLAIN_MODES.map((m) => new Option(EXPLAIN_MODE_LABEL[m], m)));
    mode.addEventListener("change", () => this.fillFocus());
    $("an-explain-run").addEventListener("click", () => void this.explain());
    $("an-explain-cancel").addEventListener("click", () => this.explaining?.abort());
    $("diag-review-open").addEventListener("click", () => {
      this.host.open();
      this.select("validate", true);
    });
    this.renderAll();
  }

  /** Current analysis results (for tests and the explain request). */
  get state(): {
    insight: ArchitectureInsight | undefined;
    report: ValidationReport | undefined;
    comparison: Comparison | undefined;
  } {
    return { insight: this.insight, report: this.report, comparison: this.comparison };
  }

  /** Show a section (keyboard: arrows move between the section tabs). */
  select(s: Section, focus = false): void {
    this.section = s;
    for (const x of SECTIONS) {
      const tab = $<HTMLButtonElement>(`an-tab-${x}`);
      const on = x === s;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
      $(`an-${x}`).hidden = !on;
      if (on && focus) tab.focus();
    }
  }

  /**
   * A new document is animated: analyse it after the canvas has painted (idle time, in steps),
   * so a large architecture never delays the first frame.
   */
  documentChanged(): void {
    const doc = this.host.document();
    if (doc === this.doc) return;
    const gen = ++this.generation;
    const sameDiagram = this.doc?.diagram.id === doc?.diagram.id;
    this.doc = doc;
    this.insight = undefined;
    this.report = undefined;
    if (!sameDiagram) {
      this.selectedNode = undefined;
      this.explanation = undefined;
    }
    this.shown = { components: PAGE, relationships: PAGE, findings: PAGE, changes: PAGE };
    this.setStatus(doc ? "Analysing the architecture…" : "");
    this.renderAll();
    if (!doc) return;
    idle(() => {
      if (gen !== this.generation) return;
      this.insight = understandArchitecture(doc);
      this.renderUnderstand();
      this.fillFocus();
      idle(() => {
        if (gen !== this.generation) return;
        this.validate(false);
        idle(() => {
          if (gen !== this.generation) return;
          if (this.other) this.compare();
          const s = this.insight!.summary;
          this.setStatus(
            `${plural(s.components, "component")}, ${plural(s.relationships, "relationship")} analysed.`,
          );
        });
      });
    });
  }

  // --- rendering: shared ---------------------------------------------------------------------

  private setStatus(text: string): void {
    $("an-status").textContent = text;
  }

  private renderAll(): void {
    this.renderUnderstand();
    this.renderValidate();
    this.renderCompare();
    this.fillFocus();
    this.renderExplanation();
  }

  private show(nodeIds: string[], edgeIds: string[], title: string): void {
    if (!nodeIds.length && !edgeIds.length) return;
    if (!this.host.highlight(nodeIds, edgeIds, title))
      this.setStatus("This cannot be shown on the canvas right now.");
  }

  /** A button naming a component or connector that highlights it. */
  private refButton(id: string): HTMLButtonElement {
    const doc = this.doc!;
    const b = button(elementLabel(doc, id));
    b.classList.add("an-ref");
    b.addEventListener("click", () => {
      const r = splitRefs(doc, [id]);
      this.show(r.nodeIds, r.edgeIds, elementLabel(doc, id));
    });
    return b;
  }

  private more(rest: number, onMore: () => void): HTMLElement[] {
    if (rest <= 0) return [];
    const b = button(`Show ${Math.min(rest, PAGE)} more (${rest} not shown)`, "");
    b.classList.add("an-more");
    b.addEventListener("click", onMore);
    return [b];
  }

  private evidenceList(items: readonly Evidence[]): HTMLUListElement {
    const ul = el("ul", "an-evidence");
    for (const e of items.slice(0, 20)) {
      const li = el("li");
      li.append(el("span", undefined, e.text));
      const where = evidenceWhere(e);
      if (where) li.append(" ", el("code", "an-where", where));
      if (e.inferred) li.append(" ", badge("Inferred", "inferred"));
      ul.append(li);
    }
    if (items.length > 20) ul.append(el("li", "muted", `… and ${items.length - 20} more`));
    return ul;
  }

  // --- Understand ----------------------------------------------------------------------------

  private renderUnderstand(): void {
    const box = $("an-understand-body");
    const doc = this.doc;
    const ins = this.insight;
    if (!doc || !ins) {
      box.replaceChildren(
        el("p", "muted small", doc ? "Analysing…" : "Animate a diagram to analyse it."),
      );
      return;
    }
    const s = ins.summary;
    const stats = el("dl", "an-stats");
    const stat = (k: string, v: string | number) =>
      stats.append(el("dt", undefined, k), el("dd", undefined, String(v)));
    stat("Components", s.components);
    stat(
      "Relationships",
      `${s.relationships} (${s.explicitRelationships} explicit, ${s.inferredRelationships} inferred)`,
    );
    stat("Data stores", s.dataStores);
    stat("Queues", s.queues);
    stat("Caches", s.caches);
    stat("External", s.externals);
    stat("Boundaries", s.boundaries);
    if (s.formats.length) stat("Source", s.formats.join(", "));
    const parts: HTMLElement[] = [stats];
    if (ins.entryPoints.length) {
      const p = el("p", "small an-line");
      p.append(
        el("span", "muted", "Entry points: "),
        ...ins.entryPoints.map((id) => this.refButton(id)),
      );
      parts.push(p);
    }
    parts.push(this.dependencyPanel());
    parts.push(
      ...this.componentTable(),
      ...this.relationshipList(),
      ...this.boundaryList(),
      ...this.patternList(),
    );
    box.replaceChildren(...parts);
  }

  private dependencyPanel(): HTMLElement {
    const box = el("div", "an-deps");
    box.id = "an-deps";
    box.setAttribute("aria-live", "polite");
    const doc = this.doc!;
    const id = this.selectedNode;
    const dep = id ? this.insight!.dependencies.find((d) => d.nodeId === id) : undefined;
    if (!id) {
      box.append(
        el(
          "p",
          "muted small",
          "Choose a component below to see what it depends on and what depends on it.",
        ),
      );
      return box;
    }
    box.append(el("h4", undefined, `Dependencies of ${elementLabel(doc, id)}`));
    const row = (label: string, ids: readonly string[]) => {
      const p = el("p", "small an-line");
      p.append(el("span", "muted", `${label}: `));
      if (ids.length) p.append(...ids.map((x) => this.refButton(x)));
      else p.append(el("span", undefined, "none"));
      box.append(p);
    };
    row("Depends on", dep?.dependsOn ?? []);
    row("Used by", dep?.dependents ?? []);
    if (dep)
      box.append(
        el(
          "p",
          "muted small",
          `${plural(dep.transitive, "component")} downstream, longest chain ${dep.depth}.`,
        ),
      );
    return box;
  }

  private componentTable(): HTMLElement[] {
    const ins = this.insight!;
    const h = el("h3", "an-h", `Components (${ins.components.length})`);
    const table = el("table", "sim-table an-table");
    const head = el("tr");
    for (const t of ["Component and type", "Role", "Boundary", "In / out"]) {
      const th = el("th", t === "In / out" ? "num" : undefined, t);
      th.scope = "col";
      if (t === "In / out") th.title = "Incoming and outgoing relationships";
      head.append(th);
    }
    const thead = el("thead");
    thead.append(head);
    const body = el("tbody");
    const { items, rest } = page(ins.components, this.shown.components);
    for (const c of items) {
      const tr = el("tr");
      if (c.id === this.selectedNode) tr.className = "selected";
      const pick = button(c.label);
      pick.dataset["node"] = c.id;
      pick.setAttribute("aria-pressed", String(c.id === this.selectedNode));
      pick.addEventListener("click", () => {
        this.selectedNode = c.id;
        this.renderUnderstand();
        this.show([c.id], [], c.label);
        document
          .querySelector<HTMLButtonElement>(`#an-understand-body [data-node="${CSS.escape(c.id)}"]`)
          ?.focus();
      });
      const name = el("td");
      name.append(pick, el("span", "an-type", c.type ?? c.kind));
      const role = el("td", undefined, ROLE_NAME[c.role]);
      if (c.roleBasis === "name") role.append(" ", badge("Inferred", "inferred"));
      tr.append(
        name,
        role,
        el("td", undefined, c.boundary ?? "—"),
        el("td", "num", `${c.inbound} / ${c.outbound}`),
      );
      body.append(tr);
    }
    table.append(thead, body);
    const wrap = el("div", "an-scroll");
    wrap.append(table);
    return [
      h,
      wrap,
      ...this.more(rest, () => {
        this.shown.components += PAGE;
        this.renderUnderstand();
      }),
    ];
  }

  private relationshipList(): HTMLElement[] {
    const ins = this.insight!;
    const doc = this.doc!;
    const out: HTMLElement[] = [el("h3", "an-h", `Relationships (${ins.relationships.length})`)];
    if (!ins.relationships.length) return [...out, el("p", "muted small", "No relationships.")];
    const ul = el("ul", "an-list");
    const { items, rest } = page(ins.relationships, this.shown.relationships);
    for (const r of items) {
      const li = el("li");
      const b = this.refButton(r.id);
      b.textContent = `${elementLabel(doc, r.from)} → ${elementLabel(doc, r.to)}`;
      li.append(b);
      if (r.protocol)
        li.append(
          " ",
          badge(r.protocolBasis === "inferred" ? `${r.protocol} (inferred)` : r.protocol, "proto"),
        );
      li.append(
        " ",
        badge(r.explicit ? "Explicit" : "Inferred", r.explicit ? "explicit" : "inferred"),
      );
      if (r.interaction === "async_message") li.append(" ", badge("Async"));
      if (r.interaction === "monitoring") li.append(" ", badge("Monitoring"));
      li.title = r.evidence.text;
      ul.append(li);
    }
    out.push(ul);
    return [
      ...out,
      ...this.more(rest, () => {
        this.shown.relationships += PAGE;
        this.renderUnderstand();
      }),
    ];
  }

  private boundaryList(): HTMLElement[] {
    const ins = this.insight!;
    const out: HTMLElement[] = [el("h3", "an-h", `Boundaries (${ins.boundaries.length})`)];
    if (!ins.boundaries.length)
      return [...out, el("p", "muted small", "No boundaries (groups, networks, namespaces).")];
    const ul = el("ul", "an-list");
    for (const b of ins.boundaries.slice(0, 200)) {
      const li = el("li");
      const pick = button(b.label);
      pick.addEventListener("click", () => this.show(b.nodeIds, [], b.label));
      li.append(
        pick,
        " ",
        el("span", "muted small", `${b.kind} · ${plural(b.nodeIds.length, "component")}`),
      );
      if (b.security) li.append(" ", badge("Security boundary", "security"));
      ul.append(li);
    }
    out.push(ul);
    return out;
  }

  private patternList(): HTMLElement[] {
    const ins = this.insight!;
    const out: HTMLElement[] = [el("h3", "an-h", `Patterns (${ins.patterns.length})`)];
    if (!ins.patterns.length) return [...out, el("p", "muted small", "No known pattern detected.")];
    for (const p of ins.patterns) {
      const d = el("details", "an-item");
      const s = el("summary");
      s.append(
        el("span", "an-item-title", p.name),
        " ",
        badge(CONFIDENCE_WORD[p.confidence], `conf ${p.confidence}`),
      );
      d.append(
        s,
        el("p", "small", p.explanation),
        el("p", "small muted", "Evidence"),
        this.evidenceList(p.evidence),
      );
      if (p.nodeIds.length) {
        const b = button("Show on diagram");
        b.addEventListener("click", () => this.show(p.nodeIds, [], p.name));
        d.append(b);
      }
      out.push(d);
    }
    return out;
  }

  // --- Validate ------------------------------------------------------------------------------

  private validate(announce: boolean): void {
    if (!this.doc) return;
    this.report = validateArchitecture(this.doc);
    this.renderValidate();
    if (announce)
      $("an-findings-count").textContent =
        `Review run again: ${$("an-findings-count").textContent ?? ""}`;
  }

  private renderValidate(): void {
    const r = this.report;
    $("an-disclaimer").textContent =
      r?.disclaimer ??
      "Design review aid: findings come from what the diagram and its source state. This is not a complete security audit.";
    $<HTMLButtonElement>("an-validate-run").disabled = !this.doc;
    const sev = $("an-severity");
    const findings = r?.findings ?? [];
    sev.replaceChildren(
      ...(["error", "warning", "info"] as Severity[]).map((s) => {
        const b = button("", "an-toggle");
        b.classList.add(s);
        b.dataset["severity"] = s;
        const n = findings.filter((f) => f.severity === s).length;
        b.append(
          icon(s === "info" ? "info" : s),
          el("span", undefined, `${SEVERITY_WORD[s]} ${n}`),
        );
        b.setAttribute("aria-pressed", String(this.severities.includes(s)));
        b.title = `Show or hide ${SEVERITY_WORD[s].toLowerCase()} findings`;
        b.addEventListener("click", () => {
          this.severities = this.severities.includes(s)
            ? this.severities.filter((x) => x !== s)
            : [...this.severities, s];
          this.shown.findings = PAGE;
          this.renderValidate();
        });
        return b;
      }),
    );
    const cat = $<HTMLSelectElement>("an-category");
    const was = cat.value;
    cat.replaceChildren(
      new Option(`All categories (${findings.length})`, ""),
      ...categoryCounts(findings).map(([c, n]) => new Option(`${CATEGORY_NAME[c]} (${n})`, c)),
    );
    cat.value = [...cat.options].some((o) => o.value === was) ? was : "";
    this.renderFindings();
    // the one line in the Diagnostics tab: architecture advice stays out of the source messages
    const line = reviewLine(findings);
    $("diag-review").hidden = !line;
    $("diag-review-text").textContent = line;
  }

  private renderFindings(): void {
    const r = this.report;
    const list = $("an-findings");
    const count = $("an-findings-count");
    if (!r) {
      list.replaceChildren();
      count.textContent = this.doc ? "Reviewing…" : "Animate a diagram to review it.";
      return;
    }
    const category = $<HTMLSelectElement>("an-category").value as FindingCategory | "";
    const shown = filterFindings(r.findings, { severities: this.severities, category });
    count.textContent = r.findings.length
      ? `${plural(r.findings.length, "finding")} · ${shown.length} shown · ${plural(r.rulesRun.length, "rule")} checked`
      : `No findings · ${plural(r.rulesRun.length, "rule")} checked`;
    const { items, rest } = page(shown, this.shown.findings);
    list.replaceChildren(...items.map((f) => this.findingItem(f)));
    for (const b of this.more(rest, () => {
      this.shown.findings += PAGE;
      this.renderFindings();
    })) {
      const li = el("li", "an-more-row");
      li.append(b);
      list.append(li);
    }
  }

  private findingItem(f: Finding): HTMLLIElement {
    const doc = this.doc!;
    const li = el("li", f.severity);
    li.dataset["finding"] = f.id;
    li.append(icon(f.severity === "info" ? "info" : f.severity));
    const d = el("details");
    const s = el("summary");
    s.append(
      el("span", "sev", SEVERITY_WORD[f.severity]),
      " ",
      el("span", "issue-title", f.title),
      " ",
      badge(CATEGORY_NAME[f.category]),
    );
    // findings of one rule share a title: name what each one is about
    const about = [...f.nodeIds, ...f.edgeIds].map((id) => elementLabel(doc, id));
    if (about.length)
      s.append(
        el(
          "span",
          "an-about",
          about.length > 2
            ? `${about.slice(0, 2).join(", ")} +${about.length - 2}`
            : about.join(", "),
        ),
      );
    d.append(s);
    d.addEventListener("toggle", () => {
      if (d.open) this.show(f.nodeIds, f.edgeIds, f.title);
    });
    d.append(el("p", "issue-body", f.explanation));
    const affected = [...f.nodeIds, ...f.edgeIds];
    if (affected.length) {
      const p = el("p", "small an-line");
      p.append(
        el("span", "muted", "Affects: "),
        ...affected.slice(0, 12).map((id) => this.refButton(id)),
      );
      if (affected.length > 12) p.append(el("span", "muted", ` +${affected.length - 12}`));
      d.append(p);
    }
    if (f.evidence.length)
      d.append(el("p", "small muted", "Evidence"), this.evidenceList(f.evidence));
    const fix = el("p", "small");
    fix.append(el("strong", undefined, "How to fix: "), document.createTextNode(f.remediation));
    d.append(fix, el("p", "small muted", `${CONFIDENCE_WORD[f.confidence]} · rule ${f.ruleId}`));
    if (affected.length) {
      const b = button("Show on diagram");
      b.dataset["action"] = "show";
      b.addEventListener("click", () => this.show(f.nodeIds, f.edgeIds, f.title));
      d.append(b);
    }
    void doc;
    li.append(d);
    return li;
  }

  // --- Compare -------------------------------------------------------------------------------

  private setCompareStatus(text: string, error = false): void {
    const p = $("an-compare-status");
    p.textContent = text;
    p.className = `ai-status${error ? " error" : ""}`;
  }

  private async loadOther(files: File[]): Promise<void> {
    this.setCompareStatus("Reading the other version…");
    const r = await this.host.prepareFiles(files);
    if (!r.ok) {
      this.setCompareStatus(r.message, true);
      return;
    }
    this.other = { document: r.document, name: r.name };
    this.swapped = false;
    this.changeIndex = -1;
    this.compare();
  }

  private compare(): void {
    const cur = this.doc;
    if (!cur || !this.other) {
      this.renderCompare();
      return;
    }
    const [before, after] = this.swapped ? [cur, this.other.document] : [this.other.document, cur];
    this.comparison = compareArchitectures(before, after);
    this.changeIndex = -1;
    this.shown.changes = PAGE;
    const n = this.comparison.changes.length;
    this.setCompareStatus(
      `${this.swapped ? "This diagram is BEFORE" : "This diagram is AFTER"}; ${this.other.name} is ${this.swapped ? "AFTER" : "BEFORE"}. ${plural(n, "change")}.`,
    );
    this.renderCompare();
  }

  private get canvasSide(): CanvasSide {
    return this.swapped ? "before" : "after";
  }

  private renderCompare(): void {
    const has = this.comparison !== undefined && this.other !== undefined;
    $<HTMLButtonElement>("an-swap").disabled = !has;
    $("an-compare-clear").hidden = !has;
    $("an-compare-body").hidden = !has;
    if (!has) return;
    const c = this.comparison!;
    const chips = $("an-chips");
    const sm = c.summary;
    chips.replaceChildren(
      ...(["added", "removed", "modified", "renamed"] as ChangeKind[]).map((k) =>
        badge(`${CHANGE_WORD[k]} ${sm[k]}`, `chg ${k}`),
      ),
      badge(`Unchanged ${sm.unchanged}`),
      ...(sm.ambiguous ? [badge(`Uncertain matches ${sm.ambiguous}`, "inferred")] : []),
    );
    const kinds = $<HTMLSelectElement>("an-change-kind");
    const kWas = kinds.value;
    kinds.replaceChildren(
      new Option("All changes", ""),
      ...(["added", "removed", "modified", "renamed"] as ChangeKind[]).map(
        (k) => new Option(`${CHANGE_WORD[k]} (${sm[k]})`, k),
      ),
    );
    kinds.value = kWas;
    const cats = $<HTMLSelectElement>("an-change-category");
    const cWas = cats.value;
    const present = (Object.keys(CHANGE_CATEGORY_NAME) as ChangeCategory[]).filter((k) =>
      c.changes.some((x) => x.category === k),
    );
    cats.replaceChildren(
      new Option("All categories", ""),
      ...present.map((k) => new Option(CHANGE_CATEGORY_NAME[k], k)),
    );
    cats.value = present.includes(cWas as ChangeCategory) ? cWas : "";
    this.renderChanges();
  }

  private filteredChanges(): Change[] {
    if (!this.comparison) return [];
    return filterChanges(this.comparison.changes, {
      kind: $<HTMLSelectElement>("an-change-kind").value as ChangeKind | "",
      category: $<HTMLSelectElement>("an-change-category").value as ChangeCategory | "",
    });
  }

  private renderChanges(focus = false): void {
    const list = $("an-changes");
    const changes = this.filteredChanges();
    if (this.changeIndex >= changes.length) this.changeIndex = -1;
    if (this.changeIndex >= this.shown.changes) this.shown.changes = this.changeIndex + 1;
    const { items, rest } = page(changes, this.shown.changes);
    list.replaceChildren(
      ...items.map((ch, i) => {
        const li = el("li", `an-change ${ch.kind}`);
        const b = button("", "an-change-pick");
        b.dataset["change"] = ch.id;
        b.tabIndex = i === Math.max(0, this.changeIndex) ? 0 : -1;
        if (i === this.changeIndex) b.setAttribute("aria-current", "true");
        b.append(
          badge(CHANGE_WORD[ch.kind], `chg ${ch.kind}`),
          " ",
          el("span", "an-item-title", ch.label),
          " ",
          el("span", "muted small", ch.target),
        );
        b.addEventListener("click", () => {
          this.changeIndex = i;
          this.renderChanges(true);
        });
        li.append(b);
        if (ch.details.length) {
          const dl = el("dl", "an-fields");
          for (const f of ch.details.slice(0, 12))
            dl.append(
              el("dt", undefined, f.field),
              el("dd", undefined, `${f.before ?? "—"} → ${f.after ?? "—"}`),
            );
          li.append(dl);
        }
        if (ch.ambiguous)
          li.append(el("p", "small muted", "Matched with uncertainty: check this change."));
        if (i === this.changeIndex) {
          const where = changeOnCanvas(ch, this.canvasSide);
          if (where.missing)
            li.append(
              el(
                "p",
                "small an-missing",
                "Not in this version: nothing to highlight on the canvas.",
              ),
            );
        }
        return li;
      }),
    );
    for (const b of this.more(rest, () => {
      this.shown.changes += PAGE;
      this.renderChanges();
    })) {
      const li = el("li", "an-more-row");
      li.append(b);
      list.append(li);
    }
    $("an-pos").textContent = changes.length
      ? this.changeIndex >= 0
        ? `Change ${this.changeIndex + 1} of ${changes.length}`
        : `${plural(changes.length, "change")}`
      : "No changes match the filters.";
    $<HTMLButtonElement>("an-prev").disabled = !changes.length;
    $<HTMLButtonElement>("an-next").disabled = !changes.length;
    const ch = changes[this.changeIndex];
    if (ch) {
      const where = changeOnCanvas(ch, this.canvasSide);
      if (where.missing) this.host.clearHighlight();
      else this.show(where.nodeIds, where.edgeIds, `${CHANGE_WORD[ch.kind]}: ${ch.label}`);
      if (focus) list.querySelector<HTMLButtonElement>('[aria-current="true"]')?.focus();
    }
  }

  private stepChange(dir: 1 | -1, focus = true): void {
    const n = this.filteredChanges().length;
    this.changeIndex = stepIndex(this.changeIndex, n, dir);
    this.renderChanges(focus);
  }

  // --- Explain with AI ------------------------------------------------------------------------

  private fillFocus(): void {
    const mode = $<HTMLSelectElement>("an-mode").value as ExplainMode;
    const sel = $<HTMLSelectElement>("an-focus");
    const want = explainFocus(mode);
    const doc = this.doc;
    const was = sel.value;
    sel.disabled = want === "none" || !doc;
    const items =
      !doc || want === "none"
        ? []
        : want === "node"
          ? doc.diagram.nodes.map((n) => new Option(n.label, n.id))
          : doc.diagram.edges.map((e) => new Option(elementLabel(doc, e.id), e.id));
    sel.replaceChildren(
      new Option(want === "none" ? "Not needed for this choice" : "Choose…", ""),
      ...items.slice(0, 2000),
    );
    sel.value = items.some((o) => o.value === was) ? was : "";
    $<HTMLButtonElement>("an-explain-run").disabled = !doc || this.explaining !== undefined;
  }

  private setExplainStatus(text: string, level: "" | "ok" | "error" = ""): void {
    const p = $("an-explain-status");
    p.textContent = text;
    p.className = `ai-status${level ? ` ${level}` : ""}`;
  }

  private async explain(): Promise<void> {
    const doc = this.doc;
    if (!doc || this.explaining) return;
    const mode = $<HTMLSelectElement>("an-mode").value as ExplainMode;
    const focusId = $<HTMLSelectElement>("an-focus").value || undefined;
    const blocked = explainBlocked(mode, {
      ...(focusId ? { focusId } : {}),
      hasComparison: this.comparison !== undefined,
    });
    if (blocked) {
      this.setExplainStatus(blocked, "error");
      return;
    }
    const ctl = new AbortController();
    this.explaining = ctl;
    const run = $<HTMLButtonElement>("an-explain-run");
    run.disabled = true;
    run.setAttribute("aria-busy", "true");
    $("an-explain-cancel").hidden = false;
    const t0 = performance.now();
    const tickText = () =>
      `Explaining… ${Math.round((performance.now() - t0) / 1000)} s (sent to this site's server only)`;
    this.setExplainStatus(tickText());
    const tick = setInterval(() => this.setExplainStatus(tickText()), 1000);
    // Cancel aborts the request; the client keeps its own time limit as well
    const guarded: typeof fetch = (url, init) =>
      fetch(url, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, ctl.signal]) : ctl.signal,
      });
    try {
      const r = await requestExplanation(
        {
          mode,
          ...(focusId ? { focusId } : {}),
          doc,
          ...(this.insight ? { insight: this.insight } : {}),
          ...(this.report ? { findings: this.report.findings } : {}),
          ...(mode === "changes" && this.comparison && this.other
            ? {
                comparison: this.comparison,
                before: this.swapped ? doc : this.other.document,
              }
            : {}),
        },
        guarded,
      );
      if (this.doc !== doc) return; // another diagram was loaded meanwhile
      if (ctl.signal.aborted) {
        this.setExplainStatus("Explanation cancelled.");
        return;
      }
      if (!r.ok) {
        this.setExplainStatus(r.message, "error");
        return;
      }
      this.explanation = r.explanation;
      const e = r.explanation;
      const via = [e.provider, e.model, e.version].filter(Boolean).join(" · ");
      this.setExplainStatus(
        `Explanation ready (${via})${e.dropped ? `; ${plural(e.dropped, "point")} removed because they named elements that do not exist` : ""}${e.truncated ? "; the architecture was summarised to fit the size limit" : ""}.`,
        "ok",
      );
      this.renderExplanation();
    } catch (err) {
      this.setExplainStatus(
        ctl.signal.aborted
          ? "Explanation cancelled."
          : `The explanation failed: ${(err as Error).message}`,
        ctl.signal.aborted ? "" : "error",
      );
    } finally {
      clearInterval(tick);
      this.explaining = undefined;
      run.removeAttribute("aria-busy");
      run.disabled = !this.doc;
      $("an-explain-cancel").hidden = true;
    }
  }

  private renderExplanation(): void {
    const box = $("an-explanation");
    const e = this.explanation;
    const doc = this.doc;
    if (!e || !doc) {
      box.replaceChildren();
      return;
    }
    const parts: HTMLElement[] = [el("h3", "an-h", e.title), el("p", "small", e.summary)];
    for (const s of e.sections) {
      parts.push(el("h4", undefined, s.heading));
      const ul = el("ul", "an-points");
      for (const p of s.points) {
        const li = el("li");
        li.dataset["basis"] = p.basis;
        li.append(
          badge(
            p.basis === "source" ? "Source" : "Inferred",
            p.basis === "source" ? "explicit" : "inferred",
          ),
          " ",
          el("span", undefined, p.text),
        );
        const refs = p.refs.filter(
          (r) => splitRefs(doc, [r]).nodeIds.length + splitRefs(doc, [r]).edgeIds.length,
        );
        if (refs.length) {
          const span = el("span", "an-line small");
          span.append(...refs.slice(0, 8).map((r) => this.refButton(r)));
          li.append(" ", span);
        }
        ul.append(li);
      }
      parts.push(ul);
    }
    if (e.walkthrough?.length) {
      parts.push(el("h4", undefined, "Walkthrough"));
      const ol = el("ol", "an-points");
      for (const st of e.walkthrough) {
        const li = el("li");
        const b = button(st.title);
        b.addEventListener("click", () => this.show(st.nodeIds, st.edgeIds, st.title));
        li.append(b, el("p", "small", st.text));
        ol.append(li);
      }
      const use = button("Use as Story", "primary");
      use.id = "an-use-story";
      use.addEventListener("click", () => {
        const story = walkthroughToStory(doc, e.walkthrough!);
        if (!story) {
          this.setExplainStatus(
            "This walkthrough cannot be turned into a story for this diagram.",
            "error",
          );
          return;
        }
        this.setExplainStatus(
          this.host.applyStory(story)
            ? `Story with ${plural(story.chapters.length, "chapter")} created from the walkthrough. Edit it in the Story tab.`
            : "The story cannot be applied now (a simulation or an export is running).",
          "ok",
        );
      });
      const acts = el("div", "pane-actions");
      acts.append(use);
      parts.push(ol, acts);
    }
    box.replaceChildren(...parts);
  }
}
