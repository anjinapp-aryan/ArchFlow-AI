import {
  ASSISTANT_LIMITS,
  bindProposal,
  documentFingerprint,
  previewChange,
  sanitizeChangeProposal,
  type ChangeOperation,
  type ChangeResult,
} from "@archflow/architecture-intelligence";
import { changeOnCanvas } from "./analyze-model.ts";
import {
  aiButton,
  badge,
  button,
  el,
  empty,
  humanize,
  list,
  note,
  section,
  textarea,
  type Ctx,
} from "./assistant-dom.ts";
import { newChangeSession, toggleApproved } from "./assistant-state.ts";
import { nextSteps } from "./assistant-architecture.ts";

/**
 * Stage 6: natural-language change proposals. The AI only proposes; each operation can be ticked
 * or not; the diagram changes only after Approve, through the editor (so Undo works), and the
 * word "applied" appears only after the editor confirmed it.
 */

const OP_WORD: Record<ChangeOperation["op"], string> = {
  add_node: "Add component",
  update_node: "Change component",
  remove_node: "Remove component",
  add_edge: "Add connection",
  update_edge: "Change connection",
  remove_edge: "Remove connection",
  add_group: "Add boundary",
};

/** One line describing an operation, from the validated operation itself. */
export function describeOp(op: ChangeOperation): string {
  switch (op.op) {
    case "add_node":
      return `${OP_WORD[op.op]} “${op.node.label}” (${humanize(op.node.kind)})`;
    case "update_node":
      return `${OP_WORD[op.op]} ${op.id}${op.set.label ? ` → “${op.set.label}”` : ""}`;
    case "add_edge":
      return `${OP_WORD[op.op]} ${op.edge.from} → ${op.edge.to}${op.edge.label ? ` (${op.edge.label})` : ""}`;
    case "add_group":
      return `${OP_WORD[op.op]} “${op.group.label}”`;
    case "update_edge":
    case "remove_edge":
    case "remove_node":
      return `${OP_WORD[op.op]} ${op.id}`;
  }
}

function previewBlock(ctx: Ctx, preview: ChangeResult): HTMLElement {
  const box = el("div", "as-preview");
  box.id = "as-chg-preview";
  if (!preview.ok) {
    const stale = preview.code === "change.stale";
    const p = el("p", `small ${stale ? "as-stale" : "as-warn"}`, preview.message);
    p.setAttribute("role", "status");
    box.append(p);
    return box;
  }
  const sm = preview.comparison.summary;
  box.append(
    el(
      "p",
      "small",
      `If you approve: ${sm.added} added, ${sm.removed} removed, ${sm.modified + sm.renamed} changed.`,
    ),
  );
  if (preview.warnings.length) box.append(list(preview.warnings, "as-bullets small as-warn"));
  const ul = el("ul", "an-changes");
  ul.setAttribute("aria-label", "Comparison with the current diagram");
  for (const c of preview.comparison.changes.slice(0, 12)) {
    const li = el("li", "as-change");
    li.append(badge(c.kind, `chg ${c.kind}`), " ", el("span", "small", c.label));
    const on = changeOnCanvas(c, "before");
    if (!on.missing) {
      const show = button("Show", "link");
      show.addEventListener("click", () => ctx.show(on.nodeIds, on.edgeIds, c.label));
      li.append(" ", show);
    }
    ul.append(li);
  }
  box.append(ul);
  return box;
}

function opItem(
  ctx: Ctx,
  op: ChangeOperation,
  checked: boolean,
  info: { summary: string; applied: boolean } | undefined,
): HTMLElement {
  const li = el("li", "as-item");
  li.dataset["op"] = op.opId;
  const label = el("label", "as-op");
  const cb = el("input");
  cb.type = "checkbox";
  cb.checked = checked;
  cb.dataset["op"] = op.opId;
  cb.addEventListener("change", () => {
    const c = ctx.state.change;
    if (!c) return;
    c.approved = toggleApproved(c.approved, op.opId);
    ctx.render();
  });
  label.append(cb, " ", el("strong", undefined, describeOp(op)));
  li.append(label);
  if (info && !info.applied && checked)
    li.append(note(`Will not be applied: ${info.summary}`, "small as-warn"));
  li.append(el("p", "small", op.reason));
  if (op.benefit) li.append(note(`Benefit: ${op.benefit}`));
  if (op.risk) li.append(note(`Risk: ${op.risk}`, "small as-warn"));
  const refs = [...op.requirementIds, ...op.adrIds];
  if (refs.length) li.append(note(`Linked to ${refs.join(", ")}`));
  return li;
}

export function renderChanges(ctx: Ctx): HTMLElement[] {
  const s = ctx.state;
  const out: HTMLElement[] = [];
  out.push(
    note(
      "Describe a change in plain words. The assistant proposes operations; nothing changes in the diagram until you approve them. Approved changes go through the editor, so Undo restores the previous diagram.",
    ),
  );
  const input = textarea("as-chg-text", s.instruction, 4, ASSISTANT_LIMITS.maxPromptChars);
  input.placeholder = "e.g. Add a cache in front of the product database.";
  input.setAttribute("aria-label", "Change instruction");
  input.addEventListener("input", () => (s.instruction = input.value));
  const go = aiButton("Propose changes (calls the AI)", "as-chg-propose");
  go.addEventListener("click", () => void proposeChange(ctx, s.instruction));
  const acts = el("div", "pane-actions");
  acts.append(go);
  out.push(input, acts);

  const doc = ctx.doc();
  const session = s.change;
  if (!session) {
    out.push(empty("No change proposed yet."));
    return out;
  }
  const p = session.proposal;
  if (session.status === "applied") {
    const done = section(
      "Applied",
      el("p", "small", p.summary),
      note(
        "The diagram in the editor now includes the approved operations. Undo restores the previous diagram.",
      ),
    );
    done.id = "as-chg-applied";
    const undo = button("Undo this change", "", "as-chg-undo");
    undo.addEventListener("click", () =>
      ctx.host
        .undo()
        .then((r) => ctx.status(r.ok ? `Undone: ${r.label}.` : r.message, r.ok ? "ok" : "error"))
        .then(() => ctx.render()),
    );
    const row = el("div", "pane-actions");
    row.append(undo);
    out.push(done, row, nextSteps(ctx));
    return out;
  }
  if (session.status === "rejected") {
    out.push(empty("The proposal was rejected. Nothing was changed."));
    return out;
  }
  const head = section(`Proposal: ${p.summary || "(no summary)"}`);
  if (session.issues.length) {
    const d = el("details", "an-item");
    d.append(
      el("summary", undefined, `${session.issues.length} clean-up note(s)`),
      list(session.issues),
    );
    head.append(d);
  }
  if (p.expectedBenefits.length) head.append(note("Expected benefits"), list(p.expectedBenefits));
  if (p.risks.length) head.append(note("Risks"), list(p.risks, "as-bullets as-warn"));
  out.push(head);

  if (p.clarification) {
    const q = section("A question first", el("p", "small", p.clarification));
    q.id = "as-chg-question";
    const a = textarea("as-chg-answer", "", 2, 500);
    a.setAttribute("aria-label", "Your answer");
    const send = aiButton("Send answer (calls the AI)", "as-chg-answer-send");
    send.addEventListener("click", () => {
      const answer = a.value.trim();
      if (!answer) return;
      const next = `${s.instruction.trim()}\nQuestion: ${p.clarification}\nAnswer: ${answer}`.slice(
        0,
        ASSISTANT_LIMITS.maxPromptChars,
      );
      s.instruction = next;
      void proposeChange(ctx, next);
    });
    q.append(a, send);
    out.push(q);
  }
  if (!p.operations.length) {
    if (!p.clarification) out.push(empty("The assistant proposed no operations."));
    return out;
  }
  const preview: ChangeResult | undefined = doc
    ? previewChange(doc, p, session.approved)
    : undefined;
  const infoById = new Map(preview?.ok ? preview.ops.map((o) => [o.opId, o]) : []);
  const ops = el("ul", "as-list");
  ops.setAttribute("aria-label", "Operations");
  for (const op of p.operations)
    ops.append(opItem(ctx, op, session.approved.includes(op.opId), infoById.get(op.opId)));
  out.push(
    section(`Operations (${session.approved.length} of ${p.operations.length} selected)`, ops),
  );
  if (preview) out.push(previewBlock(ctx, preview));

  const approve = button(
    `Approve selected (${session.approved.length})`,
    "primary",
    "as-chg-approve",
  );
  approve.disabled = !preview?.ok;
  approve.addEventListener("click", () => void approveChange(ctx));
  const reject = button("Reject all", "", "as-chg-reject");
  reject.addEventListener("click", () => {
    session.status = "rejected";
    ctx.status("Proposal rejected. Nothing was changed.");
    ctx.render();
  });
  const row = el("div", "pane-actions");
  row.append(approve, reject);
  out.push(row);
  return out;
}

export async function proposeChange(ctx: Ctx, instruction: string): Promise<void> {
  const s = ctx.state;
  const doc = ctx.doc();
  const context = ctx.context();
  const text = instruction.trim();
  if (!doc || !context) {
    ctx.status("There is no diagram in the editor to change.", "error");
    return;
  }
  if (text.length < 5) {
    ctx.status("Describe the change you want first.", "error");
    ctx.focus("as-chg-text");
    return;
  }
  // the proposal is bound to the document the model saw, never to a later one
  const sentFingerprint = documentFingerprint(doc);
  const r = await ctx.call("change", { instruction: text, context }, "Preparing a change proposal");
  if (!r) return;
  if (!r.ok) {
    ctx.status(r.message, "error");
    return;
  }
  const now = ctx.doc();
  if (!now) return;
  if (documentFingerprint(now) !== sentFingerprint) {
    ctx.status(
      "The diagram changed while the AI was working, so the proposal was discarded. Ask again.",
      "error",
    );
    return;
  }
  const clean = sanitizeChangeProposal(r.reply, doc);
  const bound = bindProposal(clean.proposal, doc);
  s.change = newChangeSession(bound, clean.issues);
  s.lastProposalSummary = bound.summary.slice(0, 400);
  ctx.go("changes");
  ctx.status(
    bound.clarification
      ? "The assistant needs one answer before it can propose changes."
      : bound.operations.length
        ? `Proposal ready (${[r.provider, r.model, r.version].filter(Boolean).join(" · ")}). Nothing is applied yet: review the operations, then approve.`
        : "The assistant proposed no changes.",
    bound.operations.length || bound.clarification ? "ok" : "",
  );
  ctx.render();
}

async function approveChange(ctx: Ctx): Promise<void> {
  const s = ctx.state;
  const session = s.change;
  const doc = ctx.doc();
  if (!session || !doc) return;
  const r = previewChange(doc, session.proposal, session.approved);
  if (!r.ok) {
    ctx.status(r.message, "error");
    ctx.render();
    return;
  }
  const n = r.ops.filter((o) => o.applied).length;
  const ok = await ctx.open(
    r.after,
    `Assistant change: ${session.proposal.summary || "edit"}`.slice(0, 120),
  );
  if (!ok) {
    ctx.render();
    return;
  }
  session.status = "applied";
  ctx.status(
    `Applied ${n} operation${n === 1 ? "" : "s"} in the editor. Undo (Ctrl+Z or the Undo button) restores the previous diagram.`,
    "ok",
  );
  ctx.render();
}
