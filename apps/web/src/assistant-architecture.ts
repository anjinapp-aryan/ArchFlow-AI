import {
  ARCHITECTURE_STYLES,
  proposalToDocument,
  sanitizeAlternatives,
  sanitizeProposal,
  tradeoffMatrix,
  type AlternativeSet,
  type ArchitectureProposal,
} from "@archflow/architecture-intelligence";
import {
  aiButton,
  badge,
  button,
  el,
  empty,
  field,
  humanize,
  list,
  note,
  section,
  select,
  type Ctx,
} from "./assistant-dom.ts";
import { architectureBlocked } from "./assistant-state.ts";

/** Stages 2 and 3: generate an architecture, or compare alternatives, and open one in the editor. */

const styleName = (s: string): string => humanize(s).replace(/^./, (c) => c.toUpperCase());

/** "Next steps" for the diagram that is in the editor now. */
export function nextSteps(ctx: Ctx): HTMLElement {
  const row = el("div", "pane-actions as-next");
  const walk = button("Walk me through this in Story", "", "as-walk");
  walk.dataset["ai"] = "walk";
  walk.addEventListener("click", () => void ctx.walkthrough());
  const validate = button("Validate it", "", "as-go-validate");
  validate.addEventListener("click", () => ctx.host.openAnalyze("validate"));
  const sim = button("Simulate it", "", "as-go-simulate");
  sim.addEventListener("click", () => ctx.host.openTab("simulate"));
  row.append(walk, validate, sim);
  return row;
}

/** A full proposal: overview, rationale, components, flows, coverage and limitations. */
export function renderProposal(ctx: Ctx, p: ArchitectureProposal): HTMLElement {
  const root = el("div", "as-proposal");
  const head = el("div", "as-item-head");
  head.append(el("strong", undefined, p.name), badge(styleName(p.style)));
  root.append(head, el("p", "small", p.overview));
  root.append(section("Why this style", el("p", "small", p.styleRationale)));

  const comps = el("ul", "as-list");
  comps.setAttribute("aria-label", "Components");
  for (const c of p.components) {
    const li = el("li", "as-item");
    li.dataset["id"] = c.id;
    const h = el("div", "as-item-head");
    h.append(
      el("strong", undefined, c.label),
      badge(humanize(c.kind)),
      ...(c.technology ? [badge(c.technology)] : []),
    );
    li.append(h, el("p", "small", c.responsibility));
    if (c.requirementIds.length) li.append(note(`Serves ${c.requirementIds.join(", ")}`));
    if (c.rationale) li.append(note(`Why: ${c.rationale}`));
    comps.append(li);
  }
  root.append(section(`Components (${p.components.length})`, comps));

  if (p.flows.length) {
    const label = new Map(p.components.map((c) => [c.id, c.label]));
    const rel = new Map(p.relationships.map((r) => [r.id, r]));
    const fl = el("ul", "as-list");
    fl.setAttribute("aria-label", "Flows");
    for (const f of p.flows) {
      const li = el("li", "as-item");
      const h = el("div", "as-item-head");
      h.append(el("strong", undefined, f.name), badge(f.kind));
      li.append(h, el("p", "small", f.description));
      const steps = f.relationshipIds
        .map((id) => rel.get(id))
        .filter((r) => r !== undefined)
        .map((r) => `${label.get(r.from) ?? r.from} → ${label.get(r.to) ?? r.to}`);
      if (steps.length) li.append(list(steps, "as-bullets small"));
      fl.append(li);
    }
    root.append(section("Flows", fl));
  }

  if (p.coverage.length) {
    const tbl = el("table", "as-table");
    tbl.createCaption().textContent = "Requirement coverage";
    const hr = tbl.createTHead().insertRow();
    for (const h of ["Requirement", "Status", "Components"]) {
      const th = el("th", undefined, h);
      th.scope = "col";
      hr.append(th);
    }
    const body = tbl.createTBody();
    const label = new Map(p.components.map((c) => [c.id, c.label]));
    for (const c of p.coverage) {
      const tr = body.insertRow();
      tr.insertCell().textContent = c.requirementId;
      tr.insertCell().textContent = humanize(c.status);
      tr.insertCell().textContent = c.componentIds.map((i) => label.get(i) ?? i).join(", ") || "—";
    }
    root.append(section("Coverage", tbl));
  }
  for (const [title, items] of [
    ["Assumptions", p.assumptions],
    ["Limitations", p.limitations],
    ["Advantages", p.advantages],
    ["Disadvantages", p.disadvantages],
    ["Cost drivers (qualitative)", p.costDrivers],
  ] as const)
    if (items.length) root.append(section(title, list(items)));
  void ctx;
  return root;
}

async function openProposal(ctx: Ctx, p: ArchitectureProposal): Promise<void> {
  const r = proposalToDocument(p, { name: p.name });
  if (!r.ok) {
    ctx.status(`This architecture cannot be opened: ${r.errors.join("; ")}`, "error");
    return;
  }
  ctx.state.proposal = p;
  ctx.state.lastProposalSummary = `${p.name} (${styleName(p.style)}): ${p.overview}`.slice(0, 400);
  const ok = await ctx.open(r.document, `Open architecture “${p.name}”`);
  if (ok && r.warnings.length)
    ctx.status(
      `Opened “${p.name}” in the editor. Notes: ${r.warnings.slice(0, 3).join("; ")}. Undo restores the previous diagram.`,
      "ok",
    );
  ctx.render();
}

export function renderArchitecture(ctx: Ctx): HTMLElement[] {
  const s = ctx.state;
  const out: HTMLElement[] = [];
  const blocked = architectureBlocked(s.spec);
  out.push(
    note(
      "Generate an architecture that fits the requirements. It is shown here first; nothing changes in the editor until you click “Open in editor” (Undo brings the old diagram back).",
    ),
  );
  if (blocked) {
    out.push(empty(blocked));
    const back = button("Go to Requirements", "", "as-arch-back");
    back.addEventListener("click", () => ctx.go("requirements"));
    out.push(back);
    return out;
  }
  const styleSel = select(
    "as-arch-style",
    [
      ["", "Let the assistant choose"],
      ...ARCHITECTURE_STYLES.map((x): [string, string] => [x, styleName(x)]),
    ],
    "",
  );
  out.push(field("Preferred style (optional)", styleSel, "as-arch-style-field"));
  styleSel.id = "as-arch-style";
  const gen = aiButton(
    s.proposal ? "Generate again (calls the AI)" : "Generate architecture (calls the AI)",
    "as-arch-generate",
  );
  gen.addEventListener("click", () => void generateArchitecture(ctx, styleSel.value));
  const acts = el("div", "pane-actions");
  acts.append(gen);
  out.push(acts);
  const p = s.proposal;
  if (!p) {
    out.push(empty("No architecture generated yet."));
    return out;
  }
  if (s.proposalIssues.length) {
    const d = el("details", "an-item");
    d.append(
      el("summary", undefined, `${s.proposalIssues.length} clean-up note(s)`),
      list(s.proposalIssues),
    );
    out.push(d);
  }
  out.push(renderProposal(ctx, p));
  const open = button("Open in editor", "primary", "as-arch-open");
  open.addEventListener("click", () => void openProposal(ctx, p));
  const row = el("div", "pane-actions");
  row.append(open);
  const alt = button("Compare alternatives", "", "as-arch-alts");
  alt.addEventListener("click", () => ctx.go("alternatives"));
  row.append(alt);
  out.push(row, nextSteps(ctx));
  return out;
}

async function generateArchitecture(ctx: Ctx, style: string): Promise<void> {
  const s = ctx.state;
  if (!s.spec) return;
  const preferred = (ARCHITECTURE_STYLES as readonly string[]).includes(style)
    ? (style as (typeof ARCHITECTURE_STYLES)[number])
    : undefined;
  const r = await ctx.call(
    "architecture",
    { spec: s.spec, ...(preferred ? { preferredStyle: preferred } : {}) },
    "Generating the architecture",
  );
  if (!r) return;
  if (!r.ok) {
    ctx.status(r.message, "error");
    return;
  }
  const c = sanitizeProposal(r.reply, s.spec);
  if (!c.ok) {
    ctx.status(
      `The generated architecture was discarded: ${c.errors.slice(0, 3).join("; ")}`,
      "error",
    );
    return;
  }
  s.proposal = c.proposal;
  s.proposalIssues = c.issues;
  ctx.status(
    `Architecture ready (${[r.provider, r.model, r.version].filter(Boolean).join(" · ")}). Review it, then open it in the editor.`,
    "ok",
  );
  ctx.render();
}

// --- alternatives -------------------------------------------------------------------------------

function matrix(set: AlternativeSet): HTMLElement {
  const m = tradeoffMatrix(set);
  const tbl = el("table", "as-table");
  tbl.id = "as-matrix";
  tbl.createCaption().textContent = "Trade-offs (qualitative ratings, not measurements)";
  const hr = tbl.createTHead().insertRow();
  const corner = el("th", undefined, "Alternative");
  corner.scope = "col";
  hr.append(corner);
  for (const c of m.criteria) {
    const th = el("th", undefined, humanize(c));
    th.scope = "col";
    hr.append(th);
  }
  const body = tbl.createTBody();
  for (const row of m.rows) {
    const tr = body.insertRow();
    const th = el("th", undefined, row.name);
    th.scope = "row";
    tr.append(th);
    for (const c of m.criteria) {
      const cell = row.cells[c]!;
      const td = tr.insertCell();
      td.append(el("span", `as-rate ${cell.rating}`, cell.rating));
      if (cell.note) td.append(el("span", "as-cell-note small muted", cell.note));
    }
  }
  const wrap = el("div", "as-table-wrap");
  wrap.append(tbl);
  return wrap;
}

export function renderAlternatives(ctx: Ctx): HTMLElement[] {
  const s = ctx.state;
  const out: HTMLElement[] = [];
  const blocked = architectureBlocked(s.spec);
  out.push(
    note(
      "This asks the AI for several complete architectures at once and compares them. It costs more than a single architecture (one larger AI call).",
    ),
  );
  if (blocked) {
    out.push(empty(blocked));
    return out;
  }
  const count = select(
    "as-alt-count",
    [
      ["2", "2 alternatives"],
      ["3", "3 alternatives"],
    ],
    "3",
  );
  out.push(field("How many", count, "as-alt-count-field"));
  count.id = "as-alt-count";
  const gen = aiButton(
    s.alternatives
      ? "Generate alternatives again (higher cost)"
      : "Generate alternatives (higher cost, calls the AI)",
    "as-alt-generate",
  );
  gen.addEventListener("click", () => void generateAlternatives(ctx, count.value === "2" ? 2 : 3));
  const acts = el("div", "pane-actions");
  acts.append(gen);
  out.push(acts);
  const set = s.alternatives;
  if (!set) {
    out.push(empty("No alternatives yet."));
    return out;
  }
  if (s.alternativeIssues.length) {
    const d = el("details", "an-item");
    d.append(
      el("summary", undefined, `${s.alternativeIssues.length} clean-up note(s)`),
      list(s.alternativeIssues),
    );
    out.push(d);
  }
  const rec = set.recommendation;
  const recAlt = set.alternatives.find((a) => a.id === rec.alternativeId);
  const recBox = section(
    `Recommendation: ${recAlt?.name ?? rec.alternativeId}`,
    el("p", "small", rec.why),
    el("p", "small", `What you give up: ${rec.sacrifices}`),
  );
  recBox.id = "as-recommendation";
  if (rec.keyAssumptions.length) recBox.append(note("Key assumptions"), list(rec.keyAssumptions));
  if (rec.betterAlternativeWhen.length)
    recBox.append(note("Another option is better when"), list(rec.betterAlternativeWhen));
  out.push(recBox);
  out.push(section("Trade-off matrix", matrix(set)));

  const cards = el("div", "as-cards");
  for (const a of set.alternatives) {
    const card = el("article", "as-card");
    card.dataset["id"] = a.id;
    const selected = s.selectedAlternativeId === a.id;
    if (selected) card.classList.add("selected");
    const h = el("div", "as-item-head");
    h.append(el("strong", undefined, a.name), badge(styleName(a.style)));
    if (a.id === rec.alternativeId) h.append(badge("Recommended", "explicit"));
    if (selected) h.append(badge("Selected"));
    card.append(h, el("p", "small", a.overview));
    const d = el("details");
    d.append(el("summary", undefined, "Full details"), renderProposal(ctx, a));
    const pick = button(selected ? "Selected" : "Select", "", `as-alt-select-${a.id}`);
    pick.setAttribute("aria-pressed", String(selected));
    pick.addEventListener("click", () => {
      s.selectedAlternativeId = a.id;
      s.proposal = a;
      ctx.status(`Selected “${a.name}”. Open it in the editor when you are ready.`, "ok");
      ctx.render();
    });
    const open = button("Open this one in editor", "primary", `as-alt-open-${a.id}`);
    open.addEventListener("click", () => {
      s.selectedAlternativeId = a.id;
      void openProposal(ctx, a);
    });
    const row = el("div", "pane-actions");
    row.append(pick, open);
    card.append(d, row);
    cards.append(card);
  }
  out.push(cards);
  if (s.selectedAlternativeId) {
    const dec = button("Record decisions (ADRs)", "", "as-alt-adr");
    dec.addEventListener("click", () => ctx.go("decisions"));
    const row = el("div", "pane-actions");
    row.append(dec);
    out.push(row);
  }
  return out;
}

async function generateAlternatives(ctx: Ctx, count: 2 | 3): Promise<void> {
  const s = ctx.state;
  if (!s.spec) return;
  const r = await ctx.call("alternatives", { spec: s.spec, count }, "Generating alternatives");
  if (!r) return;
  if (!r.ok) {
    ctx.status(r.message, "error");
    return;
  }
  const c = sanitizeAlternatives(r.reply, s.spec);
  if (!c.ok) {
    ctx.status(`The alternatives were discarded: ${c.errors.slice(0, 3).join("; ")}`, "error");
    return;
  }
  s.alternatives = c.set;
  s.alternativeIssues = c.issues;
  s.selectedAlternativeId = undefined;
  ctx.status(
    `${c.set.alternatives.length} alternatives ready (${[r.provider, r.model, r.version].filter(Boolean).join(" · ")}). Compare them, select one, then open it.`,
    "ok",
  );
  ctx.render();
}
