import { buildReviewList, type Recommendation } from "@archflow/architecture-intelligence";
import {
  aiButton,
  badge,
  button,
  el,
  elementChips,
  empty,
  humanize,
  list,
  note,
  type Ctx,
} from "./assistant-dom.ts";
import {
  ORIGIN_LABEL,
  filterRecommendations,
  fixInstruction,
  type Severity,
} from "./assistant-state.ts";

/** Stage 5: Phase 4 deterministic findings plus optional AI observations, merged and labelled. */

const SEVERITY_LABEL: Record<Severity, string> = {
  error: "Error",
  warning: "Warning",
  info: "Note",
};

function item(ctx: Ctx, r: Recommendation): HTMLElement {
  const li = el("li", `as-item ${r.severity}`);
  li.dataset["id"] = r.id;
  li.dataset["origin"] = r.origin;
  const head = el("div", "as-item-head");
  head.append(
    badge(ORIGIN_LABEL[r.origin], r.origin === "deterministic_rule" ? "explicit" : "inferred"),
    badge(SEVERITY_LABEL[r.severity]),
    badge(humanize(r.category)),
    badge(`${r.confidence} confidence`),
  );
  li.append(head, el("strong", "as-item-title", r.title), el("p", "small", r.explanation));
  if (r.evidence.length) {
    const d = el("details", "small");
    d.append(el("summary", undefined, "Evidence"), list(r.evidence));
    li.append(d);
  }
  if (r.suggestedChange) li.append(note(`Suggested change: ${r.suggestedChange}`));
  if (r.expectedBenefit) li.append(note(`Benefit: ${r.expectedBenefit}`));
  if (r.drawbacks) li.append(note(`Drawbacks: ${r.drawbacks}`));
  if (r.componentIds.length || r.relationshipIds.length)
    li.append(elementChips(ctx, r.componentIds, r.relationshipIds, 6));
  const fix = button("Propose a fix");
  fix.addEventListener("click", () => {
    ctx.state.instruction = fixInstruction(r);
    ctx.go("changes");
    ctx.status(
      "The finding is copied into the instruction. Edit it if you like, then click “Propose changes”.",
    );
    ctx.focus("as-chg-text");
  });
  const acts = el("div", "pane-actions");
  acts.append(fix);
  li.append(acts);
  return li;
}

export function renderReview(ctx: Ctx): HTMLElement[] {
  const s = ctx.state;
  const out: HTMLElement[] = [];
  const doc = ctx.doc();
  out.push(
    note(
      "Rule findings come from ArchFlow's deterministic checks and need no AI. “Ask AI to review” adds observations from the AI service (marked AI or Inferred); they are opinions, not facts about the diagram.",
    ),
  );
  if (!doc) {
    out.push(empty("There is no diagram in the editor."));
    return out;
  }
  const ask = aiButton(
    s.aiReview ? "Ask AI to review again" : "Ask AI to review (calls the AI)",
    "as-review-ai",
    false,
  );
  ask.addEventListener("click", () => void askAi(ctx));
  const val = button("Open the Validate tab", "", "as-review-validate");
  val.addEventListener("click", () => ctx.host.openAnalyze("validate"));
  const acts = el("div", "pane-actions");
  acts.append(ask, val);
  out.push(acts);

  const all = buildReviewList(doc, s.aiReview);
  s.recommendations = all;
  const filters = el("div", "an-toggles");
  filters.setAttribute("role", "group");
  filters.setAttribute("aria-label", "Severity");
  for (const sev of ["error", "warning", "info"] as const) {
    const l = el("label", "an-toggle");
    const cb = el("input");
    cb.type = "checkbox";
    cb.checked = s.severities.includes(sev);
    cb.dataset["severity"] = sev;
    cb.addEventListener("change", () => {
      s.severities = cb.checked
        ? [...s.severities.filter((x) => x !== sev), sev]
        : s.severities.filter((x) => x !== sev);
      ctx.render();
    });
    l.append(cb, ` ${SEVERITY_LABEL[sev]} (${all.filter((r) => r.severity === sev).length})`);
    filters.append(l);
  }
  out.push(filters);
  const shown = filterRecommendations(all, s.severities);
  const rules = all.filter((r) => r.origin === "deterministic_rule").length;
  out.push(
    el(
      "p",
      "small",
      `${shown.length} of ${all.length} shown: ${rules} rule finding${rules === 1 ? "" : "s"}, ${all.length - rules} from the AI.`,
    ),
  );
  out.at(-1)!.setAttribute("role", "status");
  if (!shown.length) {
    out.push(empty(all.length ? "Nothing matches the severity filter." : "No findings."));
    return out;
  }
  const ul = el("ul", "as-list");
  ul.setAttribute("aria-label", "Review findings");
  ul.append(...shown.map((r) => item(ctx, r)));
  out.push(ul);
  return out;
}

async function askAi(ctx: Ctx): Promise<void> {
  const context = ctx.context();
  if (!context) return;
  const r = await ctx.call("review", { context }, "Reviewing the architecture");
  if (!r) return;
  if (!r.ok) {
    ctx.status(r.message, "error");
    return;
  }
  ctx.state.aiReview = r.reply;
  ctx.status(
    `AI review merged (${[r.provider, r.model, r.version].filter(Boolean).join(" · ")}). Observations citing unknown elements were dropped.`,
    "ok",
  );
  ctx.render();
}
