import {
  ASSISTANT_LIMITS,
  decideAssumption,
  requirementsToMarkdown,
  sanitizeRequirementsSpec,
  type Assumption,
  type Requirement,
  type RequirementsSpec,
} from "@archflow/architecture-intelligence";
import {
  badge,
  button,
  aiButton,
  el,
  empty,
  humanize,
  list,
  note,
  section,
  textarea,
  type Ctx,
} from "./assistant-dom.ts";
import { openGaps, proposedAssumptions } from "./assistant-state.ts";

/** Stage 1: free text -> structured requirements, assumptions and gaps the user can resolve. */

const PRIORITY: Record<Requirement["priority"], string> = {
  must: "Must",
  should: "Should",
  could: "Could",
};

function requirementItem(r: Requirement): HTMLElement {
  const li = el("li", "as-item");
  li.dataset["id"] = r.id;
  const head = el("div", "as-item-head");
  head.append(
    el("strong", undefined, r.id),
    badge(r.origin === "explicit" ? "Explicit" : "Inferred", r.origin),
    badge(PRIORITY[r.priority]),
    badge(humanize(r.category)),
    badge(`${r.confidence} confidence`),
  );
  li.append(head, el("p", "as-item-text", r.description));
  if (r.sourceText) {
    const q = el("blockquote", "as-source");
    q.append(
      el("span", "small muted", "Your text: "),
      document.createTextNode(`“${r.sourceText}”`),
    );
    li.append(q);
  } else if (r.origin === "inferred") {
    li.append(note("Inferred by the assistant: not stated in your text."));
  }
  if (r.dependsOn.length) li.append(note(`Depends on ${r.dependsOn.join(", ")}`));
  if (r.openQuestions.length) li.append(list(r.openQuestions, "as-bullets small"));
  return li;
}

function assumptionItem(ctx: Ctx, spec: RequirementsSpec, a: Assumption): HTMLElement {
  const li = el("li", "as-item");
  li.dataset["id"] = a.id;
  const head = el("div", "as-item-head");
  head.append(
    el("strong", undefined, a.id),
    badge(a.status === "proposed" ? "Proposed" : a.status[0]!.toUpperCase() + a.status.slice(1)),
  );
  const text = el("p", "as-item-text", a.text);
  if (a.status === "rejected") text.classList.add("as-struck");
  li.append(head, text);
  if (a.requirementIds.length) li.append(note(`Affects ${a.requirementIds.join(", ")}`));
  const decide = (status: "accepted" | "rejected" | "modified", t?: string): void => {
    ctx.state.spec = decideAssumption(spec, a.id, { status, ...(t ? { text: t } : {}) });
    ctx.render();
  };
  const acts = el("div", "pane-actions");
  const accept = button("Accept");
  accept.addEventListener("click", () => decide("accepted"));
  const reject = button("Reject");
  reject.addEventListener("click", () => decide("rejected"));
  const edit = button("Edit");
  edit.addEventListener("click", () => {
    const t = textarea(`as-asm-edit-${a.id}`, a.text, 3, ASSISTANT_LIMITS.maxText);
    t.setAttribute("aria-label", `Edit assumption ${a.id}`);
    const save = button("Save", "primary");
    save.addEventListener("click", () => {
      const v = t.value.trim();
      if (v) decide("modified", v);
    });
    const cancel = button("Cancel");
    cancel.addEventListener("click", () => ctx.render());
    const row = el("div", "pane-actions");
    row.append(save, cancel);
    acts.replaceWith(t, row);
    t.focus();
  });
  acts.append(accept, edit, reject);
  li.append(acts);
  return li;
}

export function renderRequirements(ctx: Ctx): HTMLElement[] {
  const s = ctx.state;
  const out: HTMLElement[] = [];
  out.push(
    note(
      "Describe the system in your own words: what it must do, how many users, availability, security, cost or team limits. “Extract requirements” sends this text to this site's AI service; nothing is sent until you click.",
    ),
  );
  const input = textarea("as-req-text", s.requirementsText, 7, ASSISTANT_LIMITS.maxPromptChars);
  input.placeholder =
    "e.g. An online shop for 50,000 daily users. Orders must never be lost. Payments go through an external provider. We are a small team and want low operating cost.";
  input.setAttribute("aria-label", "System description");
  input.addEventListener("input", () => (s.requirementsText = input.value));
  const extract = aiButton(
    s.spec ? "Extract again (calls the AI)" : "Extract requirements (calls the AI)",
    "as-req-extract",
  );
  extract.addEventListener("click", () => void extractRequirements(ctx));
  const acts = el("div", "pane-actions");
  acts.append(extract);
  out.push(input, acts);

  const spec = s.spec;
  if (!spec) {
    out.push(empty("No requirements yet. Enter a description above."));
    return out;
  }
  const explicit = spec.requirements.filter((r) => r.origin === "explicit").length;
  const head = section(
    spec.title,
    el("p", "small", spec.summary),
    note(
      `${spec.requirements.length} requirements (${explicit} explicit, ${spec.requirements.length - explicit} inferred), ${spec.assumptions.length} assumptions, ${spec.gaps.length} open questions.`,
    ),
  );
  if (s.specIssues.length) {
    const d = el("details", "an-item");
    d.append(
      el("summary", undefined, `${s.specIssues.length} clean-up note(s)`),
      list(s.specIssues),
    );
    head.append(d);
  }
  out.push(head);

  if (spec.conflicts.length) out.push(section("Possible conflicts", list(spec.conflicts)));

  const reqs = el("ul", "as-list");
  reqs.setAttribute("aria-label", "Requirements");
  reqs.append(...spec.requirements.map(requirementItem));
  out.push(section("Requirements", reqs));

  const asm = el("ul", "as-list");
  asm.setAttribute("aria-label", "Assumptions");
  asm.append(...spec.assumptions.map((a) => assumptionItem(ctx, spec, a)));
  const pending = proposedAssumptions(spec);
  out.push(
    section(
      "Assumptions",
      note(
        pending
          ? `${pending} not decided yet. The assistant made these to fill gaps; accept, edit or reject each one.`
          : "All assumptions are decided.",
      ),
      asm,
    ),
  );

  const gaps = openGaps(spec, s.resolvedGaps);
  if (spec.gaps.length) {
    const g = el("ul", "as-list");
    g.setAttribute("aria-label", "Open questions");
    for (const gap of gaps) {
      const li = el("li", "as-item");
      li.dataset["id"] = gap.id;
      li.append(el("p", "as-item-text", gap.question), note(gap.whyItMatters));
      const row = el("div", "pane-actions");
      const def = gap.defaultAssumptionId
        ? spec.assumptions.find((a) => a.id === gap.defaultAssumptionId)
        : undefined;
      if (def) {
        const use = button("Use default");
        use.title = def.text;
        use.addEventListener("click", () => {
          s.spec = decideAssumption(spec, def.id, { status: "accepted" });
          s.resolvedGaps = [...s.resolvedGaps, gap.id];
          ctx.render();
        });
        row.append(use);
      }
      const answer = button("Answer in the text");
      answer.addEventListener("click", () => {
        s.requirementsText =
          `${s.requirementsText.trimEnd()}\n\nQuestion: ${gap.question}\nAnswer: `.slice(
            0,
            ASSISTANT_LIMITS.maxPromptChars,
          );
        s.resolvedGaps = [...s.resolvedGaps, gap.id];
        ctx.render();
        ctx.focus("as-req-text");
      });
      row.append(answer);
      li.append(row);
      g.append(li);
    }
    out.push(
      section(
        "Open questions (optional)",
        note("Answering is optional. Without an answer the default assumption is used."),
        gaps.length ? g : empty("All questions dealt with."),
      ),
    );
  }

  const exp = button("Export requirements (Markdown)", "", "as-req-export");
  exp.addEventListener("click", () =>
    ctx.host.download("requirements.md", requirementsToMarkdown(spec), "text/markdown"),
  );
  const next = button("Continue to Architecture", "primary", "as-req-next");
  next.addEventListener("click", () => ctx.go("architecture"));
  const row = el("div", "pane-actions");
  row.append(exp, next);
  out.push(row);
  return out;
}

async function extractRequirements(ctx: Ctx): Promise<void> {
  const s = ctx.state;
  const text = s.requirementsText.trim();
  if (text.length < 20) {
    ctx.status("Describe the system in at least a sentence or two first.", "error");
    ctx.focus("as-req-text");
    return;
  }
  const r = await ctx.call(
    "requirements",
    { text, ...(s.spec ? { existing: s.spec } : {}) },
    "Extracting requirements",
  );
  if (!r) return;
  if (!r.ok) {
    ctx.status(r.message, "error");
    return;
  }
  const cleaned = sanitizeRequirementsSpec(r.reply, text);
  s.spec = cleaned.spec;
  s.specIssues = cleaned.issues;
  s.resolvedGaps = [];
  // a new specification makes older generated material stale
  s.proposal = undefined;
  s.alternatives = undefined;
  s.selectedAlternativeId = undefined;
  ctx.status(
    `Requirements ready (${[r.provider, r.model, r.version].filter(Boolean).join(" · ")}). Review them, decide the assumptions, then generate the architecture.`,
    "ok",
  );
  ctx.render();
}
