# Phase 5 AI workflows

Status: written 2026-12-09 from the code. Companion to [PHASE5_ARCHITECTURE.md](PHASE5_ARCHITECTURE.md).
Schemas and limits are in [PHASE5_PROMPT_AND_SCHEMA_CATALOG.md](PHASE5_PROMPT_AND_SCHEMA_CATALOG.md).

The assistant has seven workflows, one per stage of the Assistant tab. Each is one `POST
/api/assistant` call. The stages are sequenced by the user, not by the server: the Worker is
stateless, and every step needs the user's review anyway. Each stage also works alone.

Common to all workflows: strict request, prompt 1.6.0, one provider attempt per provider in the
configured order, at most one repair attempt per request, text stripped of markup and URLs, a
closed reply schema, ids checked against the request, a second schema check in the browser, and
state kept in memory only.

## 1. Workflow-to-function mapping

| Stage in the tab | `workflow` | Input (server) | Server check (`checkAssistantReply`) | Shared pure functions (`architecture-intelligence/src/assistant`) | Browser file |
| --- | --- | --- | --- | --- | --- |
| Requirements | `requirements` | `text`, optional `existing` spec | `sanitizeRequirementsSpec` against the user text | `sanitizeRequirementsSpec`, `decideAssumption`, `requirementsToMarkdown` | `assistant-requirements.ts` |
| Architecture | `architecture` | `spec`, optional `preferredStyle` | `sanitizeProposal` | `sanitizeProposal`, `proposalToDocument` | `assistant-architecture.ts` |
| Alternatives | `alternatives` | `spec`, optional `count` (2 or 3) | `sanitizeAlternatives`, near-duplicate and recommendation checks | `sanitizeAlternatives`, `tradeoffMatrix`, `proposalToDocument` | `assistant-architecture.ts` |
| Decisions | `decisions` | optional `spec`, `context`, optional `topics` (at most 6) | `sanitizeAdrs` | `sanitizeAdrs`, `canSetAdrStatus`, `setAdrStatus`, `adrToMarkdown`, `adrsToMarkdown`, `adrsToJson` | `assistant-decisions.ts` |
| Review | `review` | `context` | `checkReview` (ids, empty citations, confidence cap) | `buildReviewList` (merges Phase 4 rules and AI observations) | `assistant-review.ts` |
| Changes | `change` | `instruction`, `context` | `checkChangeAgainstContext`, clarification handling | `sanitizeChangeProposal`, `bindProposal`, `previewChange`, `applyChange`, `documentFingerprint` | `assistant-changes.ts` |
| Chat | `chat` | `question`, `history` (at most 10), `context` | `sanitizeChatReply`, basis and change-note rules | `sanitizeChatReply`, `buildAssistantContext` | `assistant-chat.ts` |

Server code for all seven: `packages/llm-instructions/src/assistant.ts` (request, prompt, checks,
provider loop) and `assistant-handler.ts` (HTTP-independent handler, weights). Context for the
four context-carrying workflows (`decisions`, `review`, `change`, `chat`) is built in the browser
by `buildAssistantContext`.

## 2. Requirements (`requirements`)

Turns free text (up to 4,000 characters) into a numbered specification: requirements (REQ-001...)
with category, kind (functional, non-functional, constraint), priority (must/should/could),
confidence, `origin` (`explicit` = the user said it, `inferred` = the assistant concluded it),
quoted `sourceText`, dependencies and open questions; plus assumptions (ASM-...), gaps (GAP-...)
and conflicts. Details: `PHASE5_REQUIREMENTS_SPECIFICATION.md`.

Deterministic post-checks: duplicate ids dropped, dangling references removed, an explicit
requirement without source text becomes inferred, an inferred requirement not backed by a live
assumption is downgraded (low confidence, "could", open question), an explicit requirement whose
source shares fewer than 40 percent of its words with the user's text is lowered to low
confidence, and a reply with no requirements at all is refused (repair).

User actions in the tab: accept, edit or reject each assumption; use a gap's default assumption or
answer it in the text; export Markdown; continue to Architecture. Accepting or rejecting
re-runs the sanitiser, so requirements that depended only on a rejected assumption are downgraded.

## 3. Architecture (`architecture`)

Generates one architecture proposal from a specification. The style is chosen from the
requirements (optionally a preferred style); the prompt forbids defaulting to microservices and
requires the reply to say why the style fits. The proposal has boundaries, components (each linked
to requirement ids with a rationale), relationships, flows, requirement coverage, assumptions,
limitations, advantages, disadvantages, cost drivers, qualitative trade-off ratings and short text
on scalability, reliability, security, operations, data and communication.

Deterministic post-checks (`sanitizeProposal`): boundary parent cycles broken, unknown boundaries
and requirement ids removed, dangling, self-looping and duplicate relationships dropped, flows
restricted to existing relationships, and requirement coverage recomputed from the components' own
requirement links (a model's "covered" is corrected when the links do not support it). A "must"
requirement that no component covers is reported. A proposal with no components is refused.

"Open in editor" runs `proposalToDocument`: components become nodes (provenance format `text`,
type `ai_proposal`, `inferred: true`, rationale as evidence), relationships become connectors
(asynchronous messages and events dashed), boundaries become groups, empty boundaries are omitted,
geometry comes from the shared layered layout, and the result goes through the canonical validator.
The editor loads it as ArchFlow JSON through the normal pipeline with one undo snapshot. Before
that click, nothing in the editor changes.

## 4. Alternatives (`alternatives`)

Two or three architectures for the same specification, a recommendation and a qualitative
trade-off matrix over ten criteria (complexity, scalability, availability, performance,
consistency, maintainability, development speed, operational overhead, infrastructure cost, team
suitability). Missing ratings are shown as "unrated", never filled in.

Deterministic post-checks: each alternative goes through `sanitizeProposal`; fewer than two usable
alternatives, two alternatives with the same style and about 80 percent or more of the same
component names, or a recommendation naming a non-existent alternative make the reply unusable
(repair). The UI shows a cost note because this call draws three rate-limit units. The user can
select one, open it in the editor, or go to Decisions.

## 5. Decisions (`decisions`)

Architecture decision records (ADR-001...) in the MADR field order: status (proposed, accepted,
rejected, superseded), context, problem, decision, considered alternatives with pros and cons,
consequences, assumptions, and links to requirement, component and relationship ids. The context
may include the existing ADRs so new ones do not repeat them.

Post-checks (`sanitizeAdrs`): unknown reference ids removed, unusable records dropped with a
reason. An honest empty set is allowed when the context does not justify a decision. In the tab
the user changes status (`canSetAdrStatus` refuses an unknown record, a record that
supersedes itself, a missing replacement, or a supersede cycle) and
exports Markdown (`adrsToMarkdown`) or JSON (`adrsToJson`). Exported text is escaped so model
text cannot become headings, HTML or links.

## 6. Review (`review`)

AI observations on the diagram, merged by `buildReviewList` with the deterministic Phase 4 rules
(`validateArchitecture`, not re-implemented). Each observation has severity, category, title,
cited component and relationship ids, evidence, explanation, expected benefit, drawbacks,
suggested change, confidence, requirement ids and a basis (`observed` or `inferred`).

Server post-checks: duplicate ids, observations citing ids that are not in the diagram, and
observations citing nothing are dropped; requirement ids are filtered; an `inferred` observation
cannot claim high confidence (capped at medium). Browser merge: observations that restate a rule
finding (shared component or relationship in an overlapping category) are removed, AI conclusions
beyond the diagram are labelled `ai_inferred`, the list is sorted by severity, then confidence,
then rules before AI, and capped at 25. Each item shows an origin badge (Rule, AI, Inferred).
"Propose a fix" sends the item to the `change` workflow. Duplicate detection is heuristic (see the
test report, section 6).

## 7. Changes (`change`)

Turns an instruction into closed, id-based operations: `add_node`, `update_node`, `remove_node`,
`add_edge`, `update_edge`, `remove_edge`, `add_group`. At most 40 operations per proposal (the
prompt asks for at most 12). For an ambiguous instruction the model returns exactly one
`clarification` question and no operations. Server post-checks drop operations that cite unknown
ids, collide with existing ids, dangle (for example an edge to a node whose `add_node` was
refused) or duplicate an operation id; if every operation is refused the reply is unusable
(repair). Requirement and ADR references that are not in the context are removed from the
operation, not fatal.

Everything after this point is the change engine: see `PHASE5_CHANGE_ENGINE.md`. The approval and
undo flow is described in `PHASE5_ARCHITECTURE.md`, section 6.

## 8. Chat (`chat`)

Answers a question about the diagram with evidence chips (component, relationship, requirement and
ADR ids from the context, clickable to highlight on the canvas). The reply states its basis:
`source` (the diagram says so), `inferred`, or `general` knowledge. Post-checks: ids outside the
context are dropped and counted; an answer that claims `source` but cites nothing is downgraded to
`inferred`; markup, code blocks and links are stripped; when `wantsChange` is true and the answer
does not already say so, a fixed note is appended: nothing has been changed yet and the change is
applied only after review and confirmation in the app. "Turn into change proposal" copies the user's question into
the Changes stage; the `change` workflow runs only when the user clicks "Propose changes". The chat sends the last 8 turns
(each shortened to 600 characters) and keeps 40 in memory. "Clear conversation" empties it.

## 9. Links to existing tabs

- Validate: opens the Analyze tab's Validate section (Phase 4 rules).
- Simulate: opens the Simulate tab on the diagram in the editor.
- Story: "Walk me through this in Story" builds chapters from the architecture's flows without an
  AI call; if there are no flows it falls back to the existing `explain` walkthrough
  (`POST /api/explain`, Phase 4).
- Integration goes no further than what those tabs support today (see the test report, section 6).
