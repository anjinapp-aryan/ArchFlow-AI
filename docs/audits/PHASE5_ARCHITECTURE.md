# Phase 5 architecture: the AI architecture assistant

Status: implemented on `main` (uncommitted), 2026-12-09. Companion documents:
[PHASE5_REUSE_AUDIT.md](PHASE5_REUSE_AUDIT.md) (what was reused and why no dependency was added),
[PHASE5_AI_WORKFLOWS.md](PHASE5_AI_WORKFLOWS.md) (the seven workflows, one by one),
[PHASE5_PROMPT_AND_SCHEMA_CATALOG.md](PHASE5_PROMPT_AND_SCHEMA_CATALOG.md) (prompts, schemas, limits),
[PHASE5_REQUIREMENTS_SPECIFICATION.md](PHASE5_REQUIREMENTS_SPECIFICATION.md),
[PHASE5_CHANGE_ENGINE.md](PHASE5_CHANGE_ENGINE.md) and [PHASE5_TEST_REPORT.md](PHASE5_TEST_REPORT.md).

Where a document and the code disagree, the code is right.

## 1. Shape of the change

Phase 5 adds one server endpoint, one new folder of pure logic, one set of prompts and one new
side tab ("Assistant") to the web app. Nothing new reaches the animation engine: everything the
assistant produces ends up as a canonical document that passes the strict validator and the
renderer adapter, exactly like an imported diagram.

```
browser: Assistant tab (apps/web/src/assistant-*.ts)
   buildAssistantContext(document)  ─►  bounded JSON (ids, labels, kinds, boundaries; likely credentials redacted, best-effort)
   callAssistant(workflow, input)   ─►  ONE explicit POST per click, same origin, no credentials
                                          │
                                          ▼
   POST /api/assistant  { "workflow": "...", "input": {...} }          (max 48 KB)
      Worker (apps/worker): origin, JSON, rate limits (weighted), body cap
      local server (scripts/serve-web.mjs): same handler
                                          │
                                          ▼
   llm-instructions: handleAssistantRequest ─► readAssistantRequest (closed schemas, ids)
        composeAssistantPrompt (prompt 1.6.0) ─► attemptProvider (Gemini ─► Groq ─► NVIDIA order)
        cleanReplyText ─► closed reply schema ─► checkAssistantReply (ids, duplicates, caveats)
        one repair attempt at most ─► allow-listed response { ok, workflow, result, issues, meta }
                                          │
                                          ▼
browser: callAssistant parses the reply AGAIN against the same closed schema
   ─► sanitizers from architecture-intelligence (shared code) ─► state (memory only) ─► UI (text only)
   ─► diagram edits only through previewChange / proposalToDocument ─► AssistantHost.replaceDocument
      ─► the editor's normal pipeline (import, validate, adapter, engine) ─► one undo snapshot
```

The assistant never edits anything by itself. A model reply is a proposal. The browser shows it,
the user approves it, and the edit is written through the same path as loading a file.

## 2. Where the code lives

| Package or app | Phase 5 additions | Role |
| --- | --- | --- |
| `packages/architecture-intelligence/src/assistant/` | `contracts.ts`, `requirements.ts`, `generate.ts`, `alternatives.ts`, `adr.ts`, `review.ts`, `context.ts`, `change.ts`, `fingerprint.ts` | Pure, deterministic, no DOM, no network. Schemas, sanitizers, generation to a canonical document, ADR export, review merge, bounded context, the change engine. Shared by server and browser. |
| `packages/llm-instructions` | `src/assistant.ts`, `src/assistant-handler.ts`, `prompts/assistant/*.md`, `evaluation/assistant/cases.json` | Server only: request validation, prompt composition, provider loop with one repair, post-validation, HTTP-independent handler, rate-limit weights, offline evaluation. |
| `apps/worker` | `/api/assistant` route in `src/worker.ts` | Only HTTP checks and rate limiting around `handleAssistantRequest`. No LLM, prompt or schema logic. |
| `scripts/serve-web.mjs` | `/api/assistant` route | The local equivalent of the Worker route (same handler, 48 KB cap). |
| `apps/web/src` | `assistant-client.ts`, `assistant-state.ts`, `assistant-ui.ts`, `assistant-dom.ts`, one file per stage (`assistant-requirements.ts`, `-architecture.ts` (also alternatives), `-decisions.ts`, `-review.ts`, `-changes.ts`, `-chat.ts`), `assistantHost` in `main.ts` | Browser: calls the endpoint, keeps session state in memory, renders everything with `textContent`, and writes to the diagram only through `AssistantHost`. |

`apps/web/src` never imports `@archflow/llm-instructions` (provider keys and prompts stay on the
server). It does import `@archflow/architecture-intelligence`, which holds no secrets.

## 3. Trust boundaries and safety rules

Every model reply is untrusted data. These rules are enforced in code and pinned by tests:

1. **Strict request.** The server accepts only a closed envelope `{ workflow, input }`. Every
   input object is a strict object (unknown keys refused), ids must be canonical ids, text is
   bounded (4,000 characters), chat history is at most 10 messages, the whole body at most 48 KB.
   `__proto__`, `constructor` and `prototype` keys are refused. A selected component or
   relationship that is not in the context is refused. A `change` request with an empty diagram is
   refused.
2. **Data, not instructions.** The user message is `Workflow: <name>` followed by the input as one
   JSON string inside a data block. User text, chat history, labels in the diagram and the text
   of requirements and decisions cannot close the block or reach the system prompt. The master
   prompt tells the model to ignore instructions found in them.
3. **Closed reply schemas.** The reply must parse against one of seven closed Zod schemas
   (`archflow.*/1`). Free text has markup, code and URLs stripped first (`cleanReplyText`); ids and
   fixed vocabulary are left alone; `__proto__`, `constructor` and `prototype` keys are dropped.
4. **Grounded ids.** Anything that cites an existing component, relationship, boundary,
   requirement or ADR must cite an id that was in the request. Others are dropped (and counted in
   `dropped`) or make the reply unusable, depending on the workflow.
5. **Validated twice.** The server checks the reply. The browser validates the same reply again
   against the same schema before any state or UI sees it.
6. **No code, markup, URLs, coordinates, credentials.** The schemas have no fields for them, the
   prompts forbid them, the sanitizers strip them, and the context sent to the server is built from
   ids, labels, kinds, a technology hint and boundaries only: never provenance attributes, files or
   evidence.
7. **Nothing is applied without approval.** A change is a list of closed, id-based operations.
   The user ticks the operations, previews the before/after comparison, and approves. Chat replies
   that ask for a change always carry a fixed note that nothing has been changed yet.
8. **Stale proposals are refused.** A proposal is bound to the fingerprint of the document it was
   made against, and is discarded if the document changed while the AI was working.
9. **One undo stack.** Applied changes and generated architectures are written through the editor
   and can be undone, unless the source was edited afterwards (see section 6).
10. **Local-first.** No storage, cookies or analytics. Session data lives in memory. The only way
    to keep it is the explicit "Save assistant data" download (`archflow.assistant-export/1`).

## 4. The endpoint

- `POST /api/assistant`, same origin only, `Content-Type: application/json`.
- Request `{ "workflow": "requirements" | "architecture" | "alternatives" | "decisions" | "review" | "change" | "chat", "input": { ... } }`.
- Body cap: 48 KB (`ASSISTANT_CONTEXT_LIMITS.maxBodyBytes`). The context builder keeps the
  serialised context to 32 KB (48 KB minus 16 KB headroom for text and history), dropping the least
  relevant parts first. The browser refuses to send a larger body.
- Success response: `{ ok: true, workflow, result, dropped, issues, provider, model, attempts, progress, meta }`
  with `meta = { promptVersion, schema, workflow, core, workflowGuide, provider, model, ms, usage?, repaired, generatedAt }`.
  `usage` holds token counts only. The body is built from an allow-list: never credentials,
  provider bodies or headers.
- Failure response: `{ ok: false, code, message, attempts? }`. Status codes: 400 `input.invalid`,
  413 `input.too_long`, 429 `llm.rate_limited` / `llm.busy`, 502 `llm.unavailable` /
  `llm.invalid_reply`, 503 `llm.not_configured`, 504 `llm.timeout`; plus the Worker's 403, 405 and
  415 for origin, method and content type.
- Provider calls: the configured order (Gemini, Groq, NVIDIA), one attempt per provider, plus at
  most one repair attempt per request, so at most "providers + 1" calls. Temperature 0.2, output
  capped at 4,000 tokens. The browser waits at most 170 s.

### Worker abuse protection (production)

Checks run in this order, before any provider is called: method (POST), host and `Origin` equal to
the site, `Sec-Fetch-Site` same-origin, `application/json`, declared length, per-IP rate limit,
site-wide rate limit, then the body is read with the 48 KB cap enforced while reading. The endpoint
refuses to run (503) without the two Workers Rate Limiting bindings. One log line per request holds
outcome and timing only, never input, reply or credentials.

Rate-limit weights: each call draws one unit from the per-IP limit (production setting: 5 per
minute) and one from the site-wide limit (30 per minute). `alternatives` (up to three whole
architectures in one reply) draws 3 units from each, the other six workflows draw 1
(`ASSISTANT_WORKFLOW_WEIGHT`). The workflow is read from the body with `JSON.parse`, the same way
the handler reads it, so the charge always matches the workflow that runs. A body that does not
parse is charged the highest weight. The two extra units are drawn after the body is read; if one
is refused the request is answered 429, and the units already drawn are not returned.

## 5. What the user sees: the Assistant tab

Seven stages in one tab: Requirements, Architecture, Alternatives, Decisions, Review, Changes,
Chat. Each stage works on its own (for example Review and Chat only need a diagram in the editor)
and each AI call is one explicit button click. Without the server (static hosting, no provider
configured) the tab says so and everything else in ArchFlow still works. Cross-links: Validate
(Analyze tab), Simulate, and "Walk me through this in Story", which builds a walkthrough from the
architecture's flows without an AI call.

The workflow-to-function mapping is in `PHASE5_AI_WORKFLOWS.md`.

## 6. Approval and undo flow

1. The user types an instruction (or clicks "Propose a fix" on a review item, or "Turn into change
   proposal" on a chat answer).
2. `proposeChange` records the document fingerprint, calls `change`, and checks the fingerprint
   again when the reply arrives. If the diagram changed meanwhile the proposal is discarded.
3. The reply is sanitised against the document and bound to it (`bindProposal`). All operations
   start ticked. The user can untick any of them; the preview (`previewChange`) recomputes and
   shows the before/after comparison. A selection that breaks a dependency (a relationship without
   the component it needs) disables Approve and says why.
4. "Approve selected" runs `previewChange` once more and, if it succeeds, hands the edited
   document to `AssistantHost.replaceDocument`. The host takes a snapshot of the editor (source
   kind, text, name, example), loads the new document through the normal pipeline as ArchFlow JSON
   and animates it. If the result cannot be animated, the old source is put back and the failure is
   shown; nothing is left half-applied.
5. Only after the editor accepted it does the session status become "applied".
6. Undo is the "Undo" button, the "Undo this change" button, or Ctrl+Z outside text fields. It
   restores the snapshot. One stack of 20 entries is shared by applied changes and generated
   architectures. Undo is refused, and the stack cleared, when the editor source differs from what
   the assistant last wrote, so it can never overwrite later manual edits or an unrelated diagram.
7. While a simulation is shown or a video is exporting, the assistant refuses to replace the
   document.

Applying a change writes the diagram as ArchFlow JSON. The generated animation scenario is not
kept in the source (it is generated again from the new diagram); the story is kept only while it
still validates against the new diagram.

## 7. What changed outside the new files

`apps/web/index.html` and `styles.css` (the tab and its panes, CSP-clean, no inline styles),
`main.ts` (host, Ctrl+Z, a `documentChanged` notification), `apps/worker/src/worker.ts`, `scripts/serve-web.mjs`,
`scripts/prompt-manifest.mjs` (manifest now covers `assistant/`), `prompt-manifest.json` (prompt
version 1.6.0), `docs/architecture/PROMPTS.md`, `package.json` files of the two packages and the
lockfile (workspace links only; no third-party dependency was added).

## 8. Not covered

See `PHASE5_TEST_REPORT.md`, section 6, for the full list: no live LLM evaluation was run, the
Worker build was not verified under Node 22 in this pass, the per-IP limit of 5 is lower than the
weight-3 alternatives call suggests, and the 4,000-token output cap can truncate large
alternatives.
