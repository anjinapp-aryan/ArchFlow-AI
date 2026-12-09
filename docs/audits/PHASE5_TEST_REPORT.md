# Phase 5 test report

Date: 2026-12-09. Machine: Windows 11, Node 24, headless Chrome available for the browser project.
Branch `main`, HEAD `9f90af6`, all Phase 5 work uncommitted.

## 1. Full CI

`npm run ci` (typecheck, eslint, prettier check, all vitest projects, licence check) was run by the
lead **before the final QA fixes** (section 4): **exit 0**.

| Check | Result |
| --- | --- |
| Tests | 119 files passed, 1 skipped (120); **1,807 tests passed, 1 skipped** (1,808). The skipped file is the manual live LLM evaluation (`eval-live.test.ts`), skipped unless `ARCHFLOW_LIVE_EVAL=1`. |
| Licences | OK, 5 exceptions (unchanged; none added) |
| Typecheck, lint, prettier | clean in that run |

Last reported baseline before Phase 5 (`PHASE4_TEST_REPORT.md`): 1,634 tests passed, 1 skipped.

This report's author did **not** re-run `npm run ci`, the builds or the browser project after the QA
fixes. The focused run in section 2 covers the unit tests that exercise the fixes. A fresh full CI
run before commit is recommended (section 6).

## 2. Focused run (this pass)

Command: `npx vitest run --project unit <the assistant test files> --reporter=verbose`, run after
the QA fixes were in the working tree. Result: **13 files passed, 164 tests passed, 0 failed,
0 skipped** (about 0.6 s). `node scripts/prompt-manifest.mjs --check`: "prompt manifest up to date
(prompt 1.6.0)".

| Area | File | Tests |
| --- | --- | --- |
| Requirements: sanitiser, decisions on assumptions, Markdown | `architecture-intelligence/test/assistant-requirements.test.ts` | 11 |
| Architecture generation: sanitiser, coverage recomputation, proposal to document | `.../assistant-generate.test.ts` | 19 |
| Alternatives and trade-off matrix | `.../assistant-alternatives.test.ts` | 7 |
| ADRs: sanitiser, status rules, Markdown and JSON export | `.../assistant-adr.test.ts` | 9 |
| Review merge (rules plus AI) | `.../assistant-review.test.ts` | 6 |
| Bounded context builder | `.../assistant-context.test.ts` | 8 |
| Change engine and fingerprint | `.../assistant-change.test.ts` | 20 |
| Server: request validation, prompt, workflows, repair, failover, no secret leaks | `llm-instructions/test/assistant.test.ts` | 33 |
| Offline evaluation (recorded good replies pass, rule-breaking replies flagged) | `llm-instructions/test/assistant-eval.test.ts` | 15 |
| Worker `/api/assistant`: origin, JSON, 48 KB cap, weights, fail-closed, handler errors | `apps/worker/test/assistant.test.ts` | 5 |
| Browser client: error mapping, body building, response validation, `__proto__` keys | `apps/web/test/assistant-client.test.ts` | 22 |
| Session state: history, export, approvals, filters | `apps/web/test/assistant-state.test.ts` | 7 |
| QA regression: rate-limit weight cannot be dodged | `apps/web/test/assistant-qa.test.ts` | 2 |
| **Total** | 13 files | **164** |

Counts are top-level test cases from the vitest verbose reporter.

## 3. Browser test (headless Chrome)

`apps/web/test/assistant.browser.test.ts` has 11 tests against the production build with the real
CSP and a mocked `/api/assistant` (no provider is ever called):

1. The tab opens with an honest empty state and no AI call yet.
2. Requirements: extract, resolve an assumption, export Markdown.
3. Architecture: generate, show coverage, open in the editor through the normal pipeline.
4. Alternatives: cost note, cards, trade-off matrix, recommendation, select.
5. Decisions: generate, edit, change status, export.
6. Chat: evidence chips, unknown ids dropped, change offers are explicit.
7. Review: rule findings and AI observations merged with origin badges.
8. Changes: proposal, partial approval, applied only after the editor did it, undo.
9. Links to Validate, Simulate and the Story walkthrough (built from the flows, no AI).
10. Ctrl+Z outside text fields undoes the last assistant document; "Save assistant data" exports.
11. Same-origin traffic only, bounded request bodies, no console errors.

These 11 are part of the 1,807 passing tests of the pre-QA-fix CI run. They were **not** re-run in
this pass (they need `npm run build`/`web:build` and Chrome, which were out of scope here).

## 4. Defects found by QA and fixed by the lead

Each has a regression test in the files above unless noted.

1. **Rate-limit weight bypass through duplicate JSON keys.** The Worker read the workflow name
   with a text scan, the handler with `JSON.parse` (last duplicate key wins), so a body such as
   `{"workflow":"chat","workflow":"alternatives",...}` was charged one unit and ran as the
   three-unit workflow. `peekAssistantWorkflow` now uses `JSON.parse` like the handler (an escaped
   key name also counts), and an unparsable body is charged the highest weight. Tests:
   `assistant-qa.test.ts` (2), the "peeks the workflow" test in `assistant.test.ts`, and the weight
   test in `apps/worker/test/assistant.test.ts`.
2. **Proposal bound to the wrong document.** A change proposal was bound to whatever document was
   in the editor when the AI replied, not the one the model saw. It is now bound to the sent
   document and discarded when the fingerprint changed during the call
   (`assistant-changes.ts`, `proposeChange`). The fingerprint behaviour is unit tested; there is no
   dedicated test for the race itself.
3. **Undo restoring an unrelated diagram.** Undo now refuses, and clears the stack, when the editor
   source differs from the text the assistant last wrote (`main.ts`, `assistantHost.undo`). The
   normal undo flow is in the browser test; the refusal branch has no dedicated test.
4. **Client body cap 64 KB versus server 48 KB.** The browser now uses the server's 48 KB limit
   (`ASSISTANT_MAX_BODY_BYTES`) and refuses to send more. Test: "refuses a body over the size cap" in `assistant-client.test.ts` (an 80 KB body; it does not pin the exact 48 KB boundary).
5. **`__proto__` keys in model replies.** Dropped by `cleanReplyText` on the server (and
   `__proto__`/`constructor`/`prototype` keys in a request are refused). The browser client parses
   replies against the closed schema. The request-side refusal is tested in `assistant.test.ts`;
   no dedicated test was found for the reply-side drop (the offline evaluation scorer calls
   `cleanReplyText` only to detect markup).

## 5. Safety properties and where they are tested

| Property | Test |
| --- | --- |
| Strict request: unknown workflow, extra keys, forbidden keys, bounds, empty diagram, selection not in context | `assistant.test.ts` (request validation) |
| User text stays inside one escaped data block | `assistant.test.ts` (prompt) |
| Unknown ids dropped (review, change, chat, ADR) | `assistant.test.ts` (workflows), `assistant-adr.test.ts`, `assistant-review.test.ts` |
| Markup, URLs and code stripped from chat replies | `assistant.test.ts` (chat workflow) |
| A change request in chat always says it is not applied yet | `assistant.test.ts` |
| One repair at most, then next provider, at most providers + 1 calls | `assistant.test.ts` (failures, repair and failover) |
| No key leaks in error messages | `assistant.test.ts` |
| Worker: POST, same origin, JSON, 48 KB, fail closed without rate-limit bindings, alternatives costs 3 units | `apps/worker/test/assistant.test.ts` |
| Change engine pure, stale detection, dependency check, partial approval, animation repair | `assistant-change.test.ts` |
| Context carries no provenance attributes and respects the byte budget | `assistant-context.test.ts` |
| Exported Markdown cannot carry HTML or headings from model text | `assistant-adr.test.ts`, `assistant-requirements.test.ts` |
| No test calls a paid API | all provider calls are mocked; the manual live evaluation is skipped by default |

## 6. Known limitations and what was not verified

- **No live LLM evaluation was run** for the assistant prompts. It makes real, paid API calls and
  needs the owner's approval. The offline evaluation only proves the scorer and the post-validation,
  not what a real model writes.
- **`worker:build` failed under Node 24** in one agent run; the repository pins Node 22
  (`.nvmrc`). The cause was not investigated and the build was not re-run under Node 22 here, so
  the Worker bundle with the embedded prompt library 1.6.0 is **unverified**. Run
  `npm run worker:build` and `npm run deploy -- --skip-build --dry-run` under Node 22 before any
  deploy. No deploy was made.
- **Per-IP rate limit versus alternatives weight.** Production allows 5 units per minute per IP
  and `alternatives` costs 3, so one user gets one alternatives call plus two other calls a minute.
  The setting was not changed (it is a production setting).
- **4,000-token output cap** may truncate a large alternatives reply (up to three whole
  architectures). A truncated reply fails the schema and costs the repair attempt. The prompts ask
  for compact output (12 components per alternative) to stay under it.
- **No `remove_group` operation.** Boundaries a change leaves empty stay.
- **Selection is a picker, not canvas selection.** The component or relationship the assistant
  focuses on is chosen in the tab, not by clicking the canvas.
- **Review de-duplication is heuristic.** An AI observation is dropped as a duplicate when it
  shares a component or relationship with a rule finding in an overlapping category; this can hide
  a genuinely different point or keep a near-duplicate.
- **Persistence.** Assistant data lives in memory and is kept only by explicit downloads
  (Markdown, JSON, "Save assistant data"). Reloading the page loses it.
- **Simulation and Story integration is limited** to what the existing tabs support: opening the
  tab on the current diagram, and Story chapters built from an architecture's flows (or the
  Phase 4 explain walkthrough).
- **Not re-run after the QA fixes:** typecheck, lint, the browser project, the builds and the
  licence check. The pre-fix full CI was green (section 1).
- **Untested branches:** the stale-proposal race in `proposeChange` and the undo refusal in
  `main.ts` are covered by code review and the browser flow only, not by a dedicated test.
- Pixel and display-list goldens were not touched: nothing in the engine path changed.
