import {
  ADR_STATUSES,
  ASSISTANT_LIMITS,
  adrsToJson,
  adrsToMarkdown,
  canSetAdrStatus,
  sanitizeAdrs,
  setAdrStatus,
  type Adr,
} from "@archflow/architecture-intelligence";
import {
  aiButton,
  badge,
  button,
  el,
  elementChips,
  empty,
  field,
  humanize,
  list,
  note,
  select,
  textarea,
  type Ctx,
} from "./assistant-dom.ts";

/** Stage 4: architecture decision records (ADRs): generate, edit, change status, export. */

const lines = (s: string): string[] =>
  s
    .split("\n")
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, ASSISTANT_LIMITS.maxList)
    .map((x) => x.slice(0, ASSISTANT_LIMITS.maxText));

function patch(ctx: Ctx, id: string, change: Partial<Adr>): void {
  ctx.state.adrs = ctx.state.adrs.map((a) => (a.id === id ? { ...a, ...change } : a));
}

function adrItem(ctx: Ctx, adr: Adr): HTMLElement {
  const d = el("details", "an-item as-adr");
  d.dataset["id"] = adr.id;
  const sum = el("summary");
  sum.append(el("strong", undefined, `${adr.id} ${adr.title}`), " ", badge(adr.status));
  d.append(sum);
  const body = el("div", "as-adr-body");

  const title = el("input");
  title.type = "text";
  title.maxLength = ASSISTANT_LIMITS.maxShort;
  title.value = adr.title;
  title.addEventListener("change", () => {
    if (title.value.trim()) patch(ctx, adr.id, { title: title.value.trim() });
    else title.value = adr.title;
  });
  body.append(field("Title", title, `as-adr-title-${adr.id}`));

  const statusSel = select(
    `as-adr-status-${adr.id}`,
    ADR_STATUSES.map((x): [string, string] => [x, humanize(x)]),
    adr.status,
  );
  const others = ctx.state.adrs.filter((a) => a.id !== adr.id);
  const by = select(
    `as-adr-by-${adr.id}`,
    others.map((a): [string, string] => [a.id, `${a.id} ${a.title}`.slice(0, 60)]),
    adr.supersededBy ?? others[0]?.id ?? "",
  );
  by.hidden = adr.status !== "superseded" && statusSel.value !== "superseded";
  by.setAttribute("aria-label", "Superseded by");
  statusSel.addEventListener("change", () => {
    by.hidden = statusSel.value !== "superseded";
    const status = statusSel.value as Adr["status"];
    const replacement = status === "superseded" ? by.value || undefined : undefined;
    const ok = canSetAdrStatus(ctx.state.adrs, adr.id, status, replacement);
    if (!ok.ok) {
      ctx.status(`Status not changed: ${ok.reason}.`, "error");
      if (status === "superseded" && !replacement) return; // needs a replacement chosen first
      statusSel.value = adr.status;
      return;
    }
    ctx.state.adrs = setAdrStatus(ctx.state.adrs, adr.id, status, replacement);
    ctx.status(`${adr.id} is now ${humanize(status)}.`, "ok");
    ctx.render();
  });
  by.addEventListener("change", () => statusSel.dispatchEvent(new Event("change")));
  body.append(field("Status", statusSel, `as-adr-status-field-${adr.id}`), by);
  statusSel.id = `as-adr-status-${adr.id}`;

  for (const [label, key] of [
    ["Context", "context"],
    ["Problem", "problem"],
    ["Decision", "decision"],
  ] as const) {
    const t = textarea(`as-adr-${key}-${adr.id}`, adr[key], 3, ASSISTANT_LIMITS.maxText);
    t.addEventListener("change", () => patch(ctx, adr.id, { [key]: t.value }));
    body.append(field(label, t, `as-adr-${key}-field-${adr.id}`));
    t.id = `as-adr-${key}-${adr.id}`;
  }
  const cons = textarea(`as-adr-cons-${adr.id}`, adr.consequences.join("\n"), 3, 2000);
  cons.addEventListener("change", () => patch(ctx, adr.id, { consequences: lines(cons.value) }));
  body.append(field("Consequences (one per line)", cons, `as-adr-cons-field-${adr.id}`));
  cons.id = `as-adr-cons-${adr.id}`;

  if (adr.alternatives.length) {
    const alt = el("ul", "as-bullets small");
    for (const a of adr.alternatives)
      alt.append(
        el(
          "li",
          undefined,
          `${a.name}: + ${a.pros.join("; ") || "none stated"} / − ${a.cons.join("; ") || "none stated"}`,
        ),
      );
    body.append(note("Alternatives considered"), alt);
  }
  if (adr.assumptions.length) body.append(note("Assumptions"), list(adr.assumptions));
  if (adr.requirementIds.length)
    body.append(note(`Requirements: ${adr.requirementIds.join(", ")}`));
  if (adr.componentIds.length || adr.relationshipIds.length) {
    body.append(note("Linked to"), elementChips(ctx, adr.componentIds, adr.relationshipIds, 12));
  }
  d.append(body);
  return d;
}

export function renderDecisions(ctx: Ctx): HTMLElement[] {
  const s = ctx.state;
  const out: HTMLElement[] = [];
  out.push(
    note(
      "Architecture decision records capture why the architecture looks as it does. They are generated for the diagram that is in the editor now. Edit anything before you export.",
    ),
  );
  const topics = el("input");
  topics.type = "text";
  topics.maxLength = 300;
  topics.placeholder = "e.g. database choice, message broker (optional)";
  out.push(field("Topics (optional, comma separated)", topics, "as-adr-topics"));
  const gen = aiButton(
    s.adrs.length ? "Generate decisions again (calls the AI)" : "Generate decisions (calls the AI)",
    "as-adr-generate",
  );
  gen.addEventListener("click", () => void generateAdrs(ctx, topics.value));
  const acts = el("div", "pane-actions");
  acts.append(gen);
  out.push(acts);
  if (s.adrIssues.length) {
    const d = el("details", "an-item");
    d.append(el("summary", undefined, `${s.adrIssues.length} clean-up note(s)`), list(s.adrIssues));
    out.push(d);
  }
  if (!s.adrs.length) {
    out.push(empty("No decision records yet."));
    return out;
  }
  const items = el("div", "as-list");
  items.setAttribute("role", "list");
  items.setAttribute("aria-label", "Decision records");
  for (const a of s.adrs) {
    const w = el("div");
    w.setAttribute("role", "listitem");
    w.append(adrItem(ctx, a));
    items.append(w);
  }
  out.push(items);
  const md = button("Export ADRs (Markdown)", "", "as-adr-md");
  md.addEventListener("click", () =>
    ctx.host.download("decisions.md", adrsToMarkdown(s.adrs), "text/markdown"),
  );
  const js = button("Export ADRs (JSON)", "", "as-adr-json");
  js.addEventListener("click", () =>
    ctx.host.download("decisions.json", adrsToJson(s.adrs), "application/json"),
  );
  const row = el("div", "pane-actions");
  row.append(md, js);
  out.push(row);
  return out;
}

async function generateAdrs(ctx: Ctx, topicText: string): Promise<void> {
  const s = ctx.state;
  const doc = ctx.doc();
  const context = ctx.context();
  if (!doc || !context) {
    ctx.status("There is no diagram in the editor to write decisions for.", "error");
    return;
  }
  const topics = topicText
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 5)
    .map((t) => t.slice(0, 80));
  const r = await ctx.call(
    "decisions",
    { ...(s.spec ? { spec: s.spec } : {}), context, ...(topics.length ? { topics } : {}) },
    "Writing decision records",
  );
  if (!r) return;
  if (!r.ok) {
    ctx.status(r.message, "error");
    return;
  }
  const clean = sanitizeAdrs(r.reply, {
    requirementIds: s.spec?.requirements.map((x) => x.id) ?? [],
    componentIds: doc.diagram.nodes.map((n) => n.id),
    relationshipIds: doc.diagram.edges.map((e) => e.id),
  });
  if (!clean.adrs.length) {
    ctx.status(
      `No usable decision records came back${clean.issues.length ? `: ${clean.issues.slice(0, 2).join("; ")}` : ""}.`,
      "error",
    );
    return;
  }
  s.adrs = clean.adrs;
  s.adrIssues = clean.issues;
  ctx.status(
    `${clean.adrs.length} decision records ready (${[r.provider, r.model, r.version].filter(Boolean).join(" · ")}). They are proposals: edit them and set the status.`,
    "ok",
  );
  ctx.render();
}
