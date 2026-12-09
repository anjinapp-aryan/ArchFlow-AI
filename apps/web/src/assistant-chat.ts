import { ASSISTANT_LIMITS, sanitizeChatReply } from "@archflow/architecture-intelligence";
import {
  aiButton,
  badge,
  button,
  el,
  elementChips,
  empty,
  field,
  note,
  select,
  textarea,
  type Ctx,
} from "./assistant-dom.ts";
import { chatHistoryForRequest, pushChat } from "./assistant-state.ts";

/** Stage 7: questions about the architecture, with the selected component as context. */

const BASIS: Record<string, string> = {
  source: "From the diagram",
  inferred: "Inferred",
  general: "General knowledge",
};

export function renderChat(ctx: Ctx): HTMLElement[] {
  const s = ctx.state;
  const doc = ctx.doc();
  const out: HTMLElement[] = [];
  out.push(
    note(
      "Ask about the diagram that is in the editor. The question, the recent conversation and a summary of the architecture (no secrets) are sent to this site's AI service when you click Ask. Answers never change the diagram.",
    ),
  );
  if (!doc) {
    out.push(empty("There is no diagram in the editor."));
    return out;
  }
  // selection: the component or connection the question is about
  const comps = select(
    "as-chat-comp",
    [["", "none"], ...doc.diagram.nodes.map((n): [string, string] => [n.id, n.label])],
    s.selected.componentId && doc.diagram.nodes.some((n) => n.id === s.selected.componentId)
      ? s.selected.componentId
      : "",
  );
  const label = new Map(doc.diagram.nodes.map((n) => [n.id, n.label]));
  const rels = select(
    "as-chat-rel",
    [
      ["", "none"],
      ...doc.diagram.edges.map((e): [string, string] => [
        e.id,
        `${label.get(e.from) ?? e.from} → ${label.get(e.to) ?? e.to}`,
      ]),
    ],
    s.selected.relationshipId && doc.diagram.edges.some((e) => e.id === s.selected.relationshipId)
      ? s.selected.relationshipId
      : "",
  );
  const sync = (): void => {
    s.selected = {
      ...(comps.value ? { componentId: comps.value } : {}),
      ...(rels.value ? { relationshipId: rels.value } : {}),
    };
    ctx.render();
  };
  comps.addEventListener("change", sync);
  rels.addEventListener("change", sync);
  const pair = el("div", "pair");
  pair.append(
    field("About component", comps, "as-chat-comp-field"),
    field("About connection", rels, "as-chat-rel-field"),
  );
  comps.id = "as-chat-comp";
  rels.id = "as-chat-rel";
  out.push(pair);
  if (s.selected.componentId || s.selected.relationshipId) {
    const row = el("div", "as-line");
    row.append(
      el("span", "small muted", "Context:"),
      elementChips(
        ctx,
        s.selected.componentId ? [s.selected.componentId] : [],
        s.selected.relationshipId ? [s.selected.relationshipId] : [],
      ),
    );
    out.push(row);
  }

  const log = el("ol", "as-chat");
  log.id = "as-chat-log";
  log.setAttribute("aria-label", "Conversation");
  log.setAttribute("aria-live", "polite");
  if (!s.chat.length) log.append(el("li", "as-empty muted small", "No messages yet."));
  s.chat.forEach((t, i) => {
    const li = el("li", `as-turn ${t.role}`);
    li.append(
      el("strong", "small", t.role === "user" ? "You" : "Assistant"),
      el("p", undefined, t.text),
    );
    const r = t.reply;
    if (t.role === "assistant" && r) {
      const meta = el("div", "as-line");
      meta.append(badge(BASIS[r.basis] ?? r.basis, r.basis === "source" ? "explicit" : "inferred"));
      if (r.componentIds.length || r.relationshipIds.length)
        meta.append(elementChips(ctx, r.componentIds, r.relationshipIds, 10));
      for (const id of r.requirementIds) meta.append(badge(id));
      for (const id of r.adrIds) {
        const b = button(id, "link as-chip");
        b.addEventListener("click", () => ctx.go("decisions"));
        meta.append(b);
      }
      li.append(meta);
      if (r.wantsChange) {
        const ask = el("div", "as-offer");
        ask.append(
          el(
            "p",
            "small",
            "This sounds like a change request. Nothing has been applied: the diagram changes only if you approve a change proposal.",
          ),
        );
        const turn = button("Turn into change proposal", "", `as-chat-to-change-${i}`);
        turn.addEventListener("click", () => {
          const question =
            s.chat
              .slice(0, i)
              .reverse()
              .find((x) => x.role === "user")?.text ?? "";
          s.instruction = question.slice(0, ASSISTANT_LIMITS.maxPromptChars);
          ctx.go("changes");
          ctx.status(
            "The question is copied into the change instruction. Click “Propose changes” when ready.",
          );
          ctx.focus("as-chg-text");
        });
        ask.append(turn);
        li.append(ask);
      }
      if (i === s.chat.length - 1 && r.followUps.length) {
        const f = el("div", "as-line");
        for (const q of r.followUps) {
          const b = button(q, "link");
          b.addEventListener("click", () => {
            const t = document.getElementById("as-chat-input") as HTMLTextAreaElement | null;
            if (t) {
              t.value = q;
              s.chatDraft = q;
              t.focus();
            }
          });
          f.append(b);
        }
        li.append(f);
      }
    }
    log.append(li);
  });
  out.push(log);

  const input = textarea("as-chat-input", s.chatDraft, 3, ASSISTANT_LIMITS.maxPromptChars);
  input.setAttribute("aria-label", "Your question");
  input.placeholder = "e.g. Why is there a queue between the API and the workers?";
  input.addEventListener("input", () => (s.chatDraft = input.value));
  const send = aiButton("Ask (calls the AI)", "as-chat-send");
  const submit = (): void => void ask(ctx, input);
  send.addEventListener("click", submit);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (!send.disabled) submit();
    }
  });
  const clear = button("Clear conversation", "", "as-chat-clear");
  clear.disabled = !s.chat.length;
  clear.addEventListener("click", () => {
    s.chat = [];
    ctx.render();
  });
  const row = el("div", "pane-actions");
  row.append(send, clear);
  out.push(input, row);
  return out;
}

async function ask(ctx: Ctx, input: HTMLTextAreaElement): Promise<void> {
  const s = ctx.state;
  const question = input.value.trim();
  const context = ctx.context();
  if (!context) return;
  if (question.length < 2) {
    ctx.status("Type a question first.", "error");
    input.focus();
    return;
  }
  const history = chatHistoryForRequest(s.chat);
  const r = await ctx.call("chat", { question, history, context }, "Thinking");
  if (!r) return;
  if (!r.ok) {
    ctx.status(r.message, "error");
    return;
  }
  const clean = sanitizeChatReply(r.reply, context);
  s.chatDraft = "";
  s.chat = pushChat(pushChat(s.chat, { role: "user", text: question }), {
    role: "assistant",
    text: clean.reply.answer,
    reply: clean.reply,
  });
  ctx.status(
    `Answer ready (${[r.provider, r.model].filter(Boolean).join(" · ")})${clean.dropped ? `; ${clean.dropped} reference(s) to unknown elements were removed` : ""}.`,
    "ok",
  );
  ctx.render();
  ctx.focus("as-chat-input");
}
