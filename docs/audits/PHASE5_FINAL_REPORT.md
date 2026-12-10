# Phase 5 final report: Advanced AI Architecture Assistant

**Verdict: PASS WITH LIMITATIONS.** Everything in the brief is implemented and covered by tests, the full CI passes, and the independent QA findings were fixed. The verdict is not COMPLETE because no live LLM evaluation was run (it costs money and needs the owner's approval), so the prompts are tested only against mocked providers and an offline scorer.

## Delivered

| Workstream | Where |
| --- | --- |
| Shared contracts (seven closed Zod schemas, bounded context) | `packages/architecture-intelligence/src/assistant/contracts.ts` |
| Requirements, generation to canonical document, alternatives and trade-off matrix, ADRs | `assistant/requirements.ts`, `generate.ts`, `alternatives.ts`, `adr.ts` |
| Change engine (fingerprint, bind, preview, partial approval, stale detection), review merge, bounded context | `assistant/change.ts`, `fingerprint.ts`, `review.ts`, `context.ts` |
| `POST /api/assistant`, seven workflows, prompt library 1.6.0, one repair retry, Worker and local server | `packages/llm-instructions/src/assistant*.ts`, `prompts/assistant/`, `apps/worker`, `scripts/serve-web.mjs` |
| Assistant tab: requirements, architecture, alternatives, decisions, review, changes, chat, Story hand-off, document undo | `apps/web/src/assistant-*.ts`, `main.ts` |

No new dependency and no licence exception (exceptions stay at 5). `diagram-importers` became a runtime dependency of `architecture-intelligence` (workspace link, for layout).

## Verification

- `npm run build` then `npm run ci` on the final tree: exit 0, 120 test files passed and 1 skipped, 1809 tests passed and 1 skipped, licences OK. This includes the 11-test assistant browser journey and the Phase 1–4 regression suites. Goldens are unchanged.
- Independent QA review found four confirmed issues and three suspected ones. Fixed: rate-limit weight bypass through duplicate JSON keys, proposal bound to a document the model never saw, undo restoring an unrelated diagram, client 64 KB versus server 48 KB cap, and `__proto__` keys in model replies. Not changed: the `*Id` key exemption in reply text stripping (no free-text field uses it today) and secret-looking text in diagram labels sent as context.
- Three of those fixes (stale proposal race, undo refusal, reply `__proto__` drop) had no dedicated test at first; the closure pass below added them.

## Limitations and risks

- No live LLM evaluation. Output quality on real providers is unmeasured.
- ~~`npm run worker:build` fails under Node 24~~: not reproducible. The closure pass built it under Node 22 and 24 (identical bytes) and the deploy dry run passed.
- The production per-IP limit is 5 requests per minute and `alternatives` costs 3 units. A full session will hit it. Not changed because it is a production setting; the closure pass made the 429 message and recovery clearer.
- Output is capped at 4000 tokens, so large alternatives can be truncated. Since the closure pass a truncated reply is detected, never used or repaired, and reported as `llm.truncated`.
- No `remove_group` operation. Canvas selection does not exist, so Chat uses pickers.
- Assistant data is kept only in memory and by explicit JSON download.
- Simulation and Story hand-off use only what the existing tabs support.

Details: the other `PHASE5_*` documents in this folder.

## Git

Branch `main`. HEAD is `5ade920` ("phase 5"), a commit that was not made by this mission: it appeared while the work was in progress. Only the audit documents `PHASE5_TEST_REPORT.md` and this report were uncommitted at the end. No push, deploy, secret or production setting was touched, and no destructive command or worktree was used.

## Closure pass (2026-12-10)

A bounded hardening pass after the PASS WITH LIMITATIONS verdict. No new features, no commit, push or deploy, no production setting, dependency, licence exception, prompt or golden changed, and no paid LLM call.

**Git provenance.** `9f90af6` ("phase 4", 2026-12-09 09:25 +0530, 121 files) is the parent of `5ade920` ("phase 5", 2026-12-09 16:19 +0530, 69 files: the assistant packages, prompts 1.6.0, the Assistant tab, the Worker route and the first six `PHASE5_*` documents). Both were authored and committed by the repository owner's git identity (`anjinapp-aryan`), are unsigned, and are on `origin/main`. `5ade920` touches no Phase 4 file; it is the Phase 5 work committed by the owner while the Phase 5 mission was still running. `7aad13a` ("fixing defect") added the two remaining reports and replaced TypeScript parameter properties in five importer files with plain fields (no behaviour change); `4368f7a` updated `CLAUDE.md`. The closure pass started from a clean tree at `4368f7a`.

**Node 22 build.** Portable Node v22.24.0 (SHA-256 checked against nodejs.org `SHASUMS256.txt`, not installed globally). `npm run worker:build` exits 0 (420 KB, prompt 1.6.0) on the final tree; `web:build` exits 0; `npm run deploy -- --skip-build --dry-run` exits 0 ("nothing was published"). The earlier Node 24 failure did not reproduce: Node 24.23.0 builds byte-identical output.

**Regression tests added.**
- `apps/web/test/assistant-regressions.test.ts` (3): proposal bound to the sent document; discarded when the diagram changes while the AI works; flagged stale when it changes before apply.
- `apps/web/test/assistant.browser.test.ts` (+1): undo refuses, clears its stack and leaves the edited source when the source changed after the assistant change.
- `packages/llm-instructions/test/assistant-regressions.test.ts` (10): own `__proto__`, `constructor` and `prototype` keys in raw replies are dropped at every depth, `Object.prototype` is never polluted, and a required field supplied only through `__proto__` is rejected.
- Each test was shown to fail with its fix reverted and pass with it restored.

**Credential redaction (best-effort, not comprehensive).** New `architecture-intelligence/src/assistant/redact.ts` (reusing the importers' `isSecretKey`/`looksSecret`). `buildAssistantContext` redacts free text before clipping; the server redacts again in `composeAssistantPrompt` and `composeExplainPrompt`. Covered: secret-named key/value pairs (including connection strings and query parameters), URL passwords, AWS key ids, `sk-`, `sk_live_`, GitHub, Slack, Google API and GitLab tokens, JWTs, Bearer/Basic credentials, PEM blocks, long base64/hex attribute values. Ids, types, technology, edges and non-secret properties are kept. Tests: 64 helper cases (positive and negative), 4 context cases and 9 provider-payload cases that capture every outgoing request body and assert none of 15 seeded secrets appears while structure remains. Known gaps: word-like secrets after `:`, unprefixed random secrets in prose. The infra importer bundle stays inside its 64,000 B budget.

**`*Id` reply-stripping exemption.** No current gap: every exempted key is an id, id list or literal in a closed schema. Tightened anyway: an exempted value must match the canonical id rule or `archflow.<name>/<n>`, otherwise it is stripped like free text (tested).

**Rate limiting and truncation.** Production limits unchanged (5/min per IP, 30/min site-wide, alternatives = 3 units). Every 429 now carries `code`, a per-minute explanation, `retryAfter: 60` and `Retry-After: 60` (period tied to `wrangler.jsonc` by a test). The browser shows when to retry, keeps the user's input, never retries automatically, and a `RequestGate` makes a double click send one request. Truncation is detected from `finish_reason` (`length`, `max_tokens`, `max_output_tokens`, any case) or, without one, an unterminated JSON object; a truncated reply is never validated, repaired or applied, and the assistant and explain endpoints return `llm.truncated`. Truncation and provider HTTP errors no longer earn the repair call, so the worst case dropped from 4 to 3 provider calls; the 4,000-token cap is unchanged. Tests: `output-limits.test.ts` (22), `apps/worker/test/rate-limit.test.ts` (10), `apps/web/test/assistant-limits.test.ts` (12).

**Final verification on the exact working tree, Node 22.24.0.** `npm run build` then `npm run ci`: exit 0, 128 test files passed and 1 skipped, 1944 tests passed and 1 skipped (the manual live evaluation), licences OK (exceptions: 5). `web:build`, `worker:build`, `prompt-manifest --check`, `make-corpus --check` and the deploy dry run: all exit 0. Goldens unchanged.

**Remaining limitations.** No live LLM evaluation (output quality on real providers unmeasured). Secret detection is best-effort. Production rate limits still make a full assistant session hit the per-IP limit. Convert to Instructions has no dedicated `llm.truncated` code, and the local dev server's 429 has no `Retry-After`. A truncated reply still fails over once to the next provider. The other limitations above are unchanged.

**Verdict: PASS WITH LIMITATIONS, closure complete.** COMPLETE still needs the owner-approved live LLM evaluation. The work is uncommitted and awaits owner review.
