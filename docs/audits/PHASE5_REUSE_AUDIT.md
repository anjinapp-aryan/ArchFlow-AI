# Phase 5: reuse audit (AI architecture assistant)

**Date:** 2026-12-09
**Status:** read-only audit written alongside the Phase 5 implementation. It changes no code, manifest or lockfile.
**Strategy applied:** REUSE, ADAPT, COMPOSE, BUILD only if necessary (same as `PHASE4_REUSE_AUDIT.md`).
**Inputs:** `CLAUDE.md`, `docs/audits/PHASE4_REUSE_AUDIT.md`, `scripts/check-licenses.mjs`, `scripts/license-exceptions.json`, the package manifests in the repo, `packages/llm-instructions/src/client.ts` and `explain.ts`.

## Method and boundaries

- **Metadata:** `npm view <pkg> version license time.modified dist.unpackedSize` run on 2026-12-09, plus two standard web searches (Vercel AI SDK structured output on Workers; SEI ATAM). Everything else is _not verified_ and marked so.
- **Not done:** nothing installed, no candidate code run, no bundle measured. Unpacked sizes are npm tarball sizes, not browser bundle sizes.
- **Licence gate:** shipped code must be MIT, ISC, BSD-2/3, Apache-2.0, 0BSD, BlueOak-1.0.0, Unlicense, CC0-1.0, Python-2.0 or Zlib (`scripts/check-licenses.mjs`). The only recorded exceptions are dev-only (`lightningcss*`, `spdx-exceptions`, `spdx-ranges`). No candidate below needs an exception, but see the blocker section.
- **Rules that decide most rows** (`CLAUDE.md`): no `eval` / `new Function` (`web:build` refuses such a bundle); strict CSP; the browser never imports `@archflow/llm-instructions`; provider keys stay server-side; the Worker only adds HTTP checks around the shared handler; tests mock the provider; all AI output is validated against the strict schema before it reaches the engine.

## 1. Executive summary

**Verdict: no new dependency is recommended.** Every Phase 5 capability is covered by existing repo infrastructure plus new code in `architecture-intelligence` and `llm-instructions`. The one strong external candidate (a diff/patch library) fails on semantics, not licence. No licence exception is needed and nothing in this audit blocks the implementation.

| #   | Area                                        | Decision                                                                      | Dependency added |
| --- | ------------------------------------------- | ----------------------------------------------------------------------------- | ---------------- |
| 1   | LLM orchestration / agent workflows         | REUSE `attemptProvider` failover; BUILD a fixed, bounded call sequence        | no               |
| 2   | Structured generation + schema validation   | REUSE Zod 4.6.7 (`contracts.ts` schemas) and the existing reply-parsing style | no               |
| 3   | Architecture generation / requirements eng. | COMPOSE existing `understandArchitecture`, importers' layout and validator    | no               |
| 4   | Graph analysis                              | REUSE existing graph code (`graph.ts`, `compare.ts`) and dagre                | no               |
| 5   | ADR tooling                                 | ADAPT the MADR template as a pure serializer                                  | no               |
| 6   | Trade-off analysis                          | BUILD a small matrix; ADAPT ATAM vocabulary (not the process)                 | no               |
| 7   | Prompt / AI evaluation                      | REUSE the repo evaluation harness (`evaluate.ts`, `eval-live.test.ts`)        | no               |
| 8   | JSON diff / patch                           | BUILD typed, id-based change operations (reference RFC 6902 only)             | no               |
| 9   | Editor undo                                 | REUSE the existing undo mechanism; write the result as one edit               | no               |

## 2. LLM orchestration and agent workflows

| Candidate                                                   | Version (npm modified)  | Licence    | Size / notes                                                                                                                    | Runtime fit                                                                                                                                                                       | Decision                                                                      |
| ----------------------------------------------------------- | ----------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Vercel AI SDK (`ai`)                                        | 7.1.3 (2026-12-09)      | Apache-2.0 | 8.8 MB unpacked; separate provider packages per vendor                                                                          | Runs on Workers per its docs. Cloudflare marks `workers-ai-provider` deprecated and its agent packages now require Zod v4. A major-version cadence (v4 to v7) means API churn.    | REJECTED: replaces `attemptProvider`, whose per-attempt outcome log and failover order are already tested and Worker-hardened. |
| LangChain.js (`langchain`)                                  | 1.6.11 (2026-12-08)     | MIT        | 3.5 MB; deps `@langchain/langgraph`, `langsmith` (telemetry client), `zod`                                                      | Node-first; telemetry client conflicts with the no-analytics rule unless disabled.                                                                                                | REJECTED (same reason as Phase 4 §9).                                         |
| Mastra (`@mastra/core`)                                     | 1.87.0 (2026-12-08)     | Apache-2.0 | 44 MB unpacked                                                                                                                  | Agent/workflow/memory framework; far larger than one bounded call per feature. _Not verified_ on Workers startup limits.                                                          | REJECTED: size and surface.                                                   |
| BAML (`@boundaryml/baml`)                                   | 0.226.3 (2026-10-28)    | Apache-2.0 | Small npm shell, native/WASM core; needs a codegen step and a second DSL for prompts                                            | A second prompt source of truth next to `prompts/` and `versions/prompt-manifest.json`, which already enforces versioned prompt changes. Pre-1.0 versioning.                      | REJECTED: duplicates the prompt library and its manifest check.               |
| instructor-js                                               | not assessed            | –          | The npm name `instructor` is an unrelated 2022 ISC package; the real client is a different package, not checked.               | Retry-until-valid loop around a validator.                                                                                                                                        | REFERENCE only: the idea of re-asking once with the validation error is cheap to build. |

**Decision: REUSE + BUILD.** The assistant is a fixed pipeline (extract requirements, generate, compare alternatives, write ADRs, review, propose changes), each step one `attemptProvider` call behind `handleAssistantRequest`, validated by a contract schema. There is no open-ended tool loop, so there is nothing for an agent framework to orchestrate. Steps are sequenced by the browser client (each step needs user approval anyway), which keeps the Worker stateless and inside its rate limits. An optional single re-ask with the Zod issue list on schema failure can be added inside the handler without a library.

## 3. Structured generation and schema validation

| Candidate                                  | Licence    | Verdict                                                                                                                                                                                                  |
| ------------------------------------------ | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Zod 4.6.7 (already a dependency)           | MIT        | **REUSE.** `contracts.ts` already defines the schemas in Zod mini, matching `archflow.instructions/2` and the Phase 4 explain reply. Zod 4 JSON-schema export is available if a provider needs one.        |
| Ajv (JSON Schema)                          | MIT        | REJECTED: compiles with `new Function` (measured in Phase 4 and `DEPENDENCY_DECISIONS.md` §7.2), forbidden by CSP and `web:build`.                                                                      |
| AI SDK `generateObject`, BAML, instructor  | see §2     | REJECTED: they add a validation layer on top of Zod; the repo already validates every reply and drops unknown ids in the sanitizers (`sanitize*` functions in the shared signatures).                    |

Practical rule carried over from the AI SDK docs search: keep schemas to `.optional()` and `.nullable()` and avoid `.nullish()`, because some providers' native structured-output modes reject it. Provider-native schema modes remain an optional per-provider optimisation inside `client.ts`; ArchFlow still validates the reply itself.

## 4. Architecture generation and requirements engineering

No open-source tool generates an architecture from natural-language requirements in a form ArchFlow can use offline and validate: the candidates found are prompt collections and chat UIs, not libraries with a schema. Methods are what matter here.

| Source                                         | Licence / status                       | Decision                                                                                                                                                                                                                                  |
| ---------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Existing `understandArchitecture`, canonical validator, importers' `layoutGraph` (dagre 3.1.3), scenario-synthesizer layout | in repo (dagre MIT)                    | **COMPOSE.** `proposalToDocument` maps components to nodes (provenance `inferred: true`, rationale as evidence), runs the existing layout, then the canonical validator. Output is the same document the editor and renderer already consume. |
| EARS / user-story requirement phrasing         | public notation, no code               | ADAPT as prompt guidance and as the `explicit` / `inferred` distinction in `RequirementsSpec`: explicit requirements must quote the user text, inferred ones must reference an assumption the user can accept or reject.                  |
| Structurizr / C4 DSL, Mermaid C4               | Apache-2.0 / MIT, tooling Java or JS   | REJECTED as runtime tools. C4 level names may inform boundary and component vocabulary only. ArchFlow's canonical kinds remain the single vocabulary.                                                                                       |

## 5. Graph analysis

| Candidate                             | Version (modified)  | Licence | Decision                                                                                                                                                                                                                                       |
| ------------------------------------- | ------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Existing graph code in `architecture-intelligence` (`graph.ts`, `understand`, `compare.ts`) | in repo             | MIT     | **REUSE** for neighbourhoods (assistant context), reachability, single points of failure, dangling-reference checks and semantic matching in `compareArchitectures`.                                                                           |
| `@dagrejs/dagre` 3.1.3                | already a dependency | MIT     | **REUSE** for placing new nodes and generated diagrams.                                                                                                                                                                                         |
| `graphology`                          | 0.26.0 (2025-01-26) | MIT     | REJECTED: 2.7 MB tarball for a few traversals already written; no release for ~11 months; the existing code works on canonical documents directly, so a second graph representation would need conversion both ways. Reconsider only for community detection or centrality, which Phase 5 does not need. |

## 6. ADR tooling

| Candidate                              | Licence / status                                   | Decision                                                                                                                                                                                                                                         |
| -------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MADR template (adr.github.io/madr)     | MIT / CC0-style template, text only (_licence file not re-read here_) | **ADAPT** as the field set and heading order of `adrToMarkdown`: title, status, context and problem statement, decision drivers, considered options, decision outcome, consequences, confirmation. The template is structure, not code; no text is copied beyond headings. |
| adr-tools (npryce)                     | shell scripts, file-system workflow                | REJECTED: runs on a repository checkout; ArchFlow has no file system. Its status vocabulary (proposed, accepted, deprecated, superseded) is reused in `setAdrStatus`.                                                                           |
| log4brains 1.1.0                       | Apache-2.0, last npm publish 2024-12-17            | REJECTED: a Node CLI and static site generator over a git repo; stale release.                                                                                                                                                                  |

**Decision: BUILD** pure serializers (`adrToMarkdown`, `adrsToMarkdown`, `adrsToJson`). Output is plain text and JSON for download; ADR text from the model is escaped or fenced where it could be read as Markdown links or HTML, and is shown in the UI through `textContent` only.

## 7. Trade-off analysis

ATAM (SEI) elicits quality attribute scenarios into a utility tree, prioritises them, then records risks, non-risks, sensitivity points and trade-off points. A full ATAM is a multi-day stakeholder workshop and cannot be run by one user and a model.

**Decision: BUILD + ADAPT vocabulary.** `tradeoffMatrix` renders alternatives against criteria with a rating of low, medium, high or unrated plus a note. Criteria come from the requirements' quality attributes; a rating is shown as the model's judgement with its note, never as a computed score, and `unrated` is a first-class value so that missing evidence is visible. Scenario phrasing (stimulus, response, measure) may inform requirement text. No weighted numeric ranking is produced, because weights would be invented. Simulation (`packages/simulation`) can later supply measured evidence for individual cells; that is out of scope for Phase 5 unless the lead asks.

## 8. Prompt and AI evaluation

| Candidate           | Version (modified) | Licence | Decision                                                                                                                                                              |
| ------------------- | ------------------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| promptfoo           | 0.127.0 (2026-12-02) | MIT   | REJECTED: 35 MB, CLI with network features and telemetry defaults, and calls live providers; the repo forbids paid API calls in tests.                                  |
| evalite             | 0.19.0 (2026-11-09) | not reported by npm | REJECTED: pre-1.0, licence field missing from the registry metadata, and it brings its own runner next to vitest.                                       |
| Existing evaluation harness | in repo      | ArchFlow | **REUSE and extend:** `packages/llm-instructions/evaluation/cases`, `test/evaluate.ts` scoring, `eval-live.test.ts` (manual, `ARCHFLOW_LIVE_EVAL=1`), prompt manifest check. Add assistant cases with mocked replies for CI and live cases for manual runs. |

## 9. JSON diff, patch and undo

| Candidate                    | Version (modified)   | Licence | Notes                                                                                                                                                           | Decision                                                                                         |
| ---------------------------- | -------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `fast-json-patch` (RFC 6902) | 3.1.3 (2026-12-08)   | MIT     | 159 KB tarball. Index-path operations (`/nodes/3/label`) are fragile when the document changes between proposal and approval, and cannot express "add node and its edge or neither". | REJECTED. Keep RFC 6902 as a reference for operation names (add, remove, replace).               |
| `jsondiffpatch`              | 0.7.7 (2026-10-29)   | MIT     | Same position as Phase 4 §7: structural, not semantic.                                                                                                          | REJECTED.                                                                                        |
| `immer` (patches)            | 11.2.14 (2026-11-29) | MIT     | 1 MB tarball; produces patches from recipes, not from model-proposed intent. Uses proxies; fine in browsers.                                                    | REJECTED: the editor state is not immer-managed, and `previewChange` returns a pure new document. |

**Decision: BUILD** typed, id-based operations (`ChangeProposal` ops in `contracts.ts`) with per-op approval, dependency rules (an `add_edge` needs its `add_node` approved), a document fingerprint (`baseFingerprint`) that rejects stale proposals, and a `Comparison` for the preview via the existing `compareArchitectures`. Ids, not array indexes, make the operations stable and let partial approval stay valid.

**Undo: REUSE.** The app already has an undo path (`undoFix` in `apps/web/src/main.ts`, used by the Phase 4 layout fixes and `quality-ui.ts`). The assistant applies an approved change by writing the new document through the same editor path as one undoable step; it adds no history stack of its own. Integration needs from the UI owner: apply as a single transaction (one undo for the whole approved set), and undo must restore the pre-change document including layout.

## 10. Existing components reused

| Component                                                                          | Reused for                                                                                           |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `attemptProvider` and provider routes (`llm-instructions/src/client.ts`)           | Failover, per-attempt outcome log, timeouts for every assistant step.                                |
| `explain.ts` / `apps/web/src/explain.ts` pattern, `handleExplainRequest` shape     | Template for `handleAssistantRequest`, `/api/assistant` route, rate limits, client fetch handling.    |
| Zod 4.6.7 and `contracts.ts`                                                       | Strict reply validation, closed schemas, sanitizer input types.                                      |
| Canonical model validator, `migrate.ts`, `LIMITS`, `PROVENANCE_LIMITS`             | Every generated or changed document is validated before rendering.                                   |
| `understandArchitecture`, `validateArchitecture`, `compareArchitectures`           | Assistant context, rule-based review (AI observations are merged, not duplicated), change preview.   |
| `layoutGraph`, `@dagrejs/dagre` 3.1.3, scenario-synthesizer                        | Layout of generated architectures and new nodes; request flows for the result.                       |
| Simulation, Story Mode, export                                                     | Downstream validate, simulate, story and export steps run on the updated document unchanged.         |
| Prompt library and `versions/prompt-manifest.json`                                 | Versioned assistant prompts; unrecorded edits are refused by the existing check.                     |
| Evaluation harness, worker rate-limit bindings, licence gate                       | Quality scoring, abuse limits, dependency gate.                                                      |

## 11. Blockers and follow-ups

- **Blockers needing owner licence approval: none.** All candidates that were rejected were rejected on fit, size, runtime or maintenance. If the owner nevertheless wants the AI SDK or a diff library, both are Apache-2.0 or MIT and pass the allow-list, so the approval needed would be a dependency-policy decision, not a licence exception.
- Record the decision in `docs/architecture/DEPENDENCY_DECISIONS.md` (no new rows beyond "assistant: no new dependency").
- Add assistant prompt files through `node scripts/prompt-manifest.mjs --write` with a grown prompt version.
- Treat model-written ADR and chat text as untrusted: strip markup, render with `textContent`, drop unknown ids (sanitizers).
- Re-run this audit if a feature ever needs an open-ended tool loop (for example multi-step repair with simulation feedback); that is the point where an orchestration library would start to pay off.

## Sources

- [Vercel AI SDK generateObject reference](https://sdk.vercel.ai/docs/reference/ai-sdk-core/generate-object)
- [Cloudflare Workers AI and AI SDK](https://developers.cloudflare.com/workers-ai/configuration/ai-sdk/index.md)
- [AI SDK v4 and Zod v4 troubleshooting](https://ai-sdk.dev/v4/docs/troubleshooting/zod-v4-json-schema-type-error)
- [SEI Architecture Tradeoff Analysis Method collection](https://sei.cmu.edu/library/architecture-tradeoff-analysis-method-collection/)
