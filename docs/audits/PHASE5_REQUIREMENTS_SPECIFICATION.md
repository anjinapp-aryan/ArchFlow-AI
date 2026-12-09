# Phase 5 requirements specification (the requirements stage of the assistant)

Status: written 2026-12-09 from `packages/architecture-intelligence/src/assistant/contracts.ts` and
`requirements.ts`, the `requirements` workflow, and `apps/web/src/assistant-requirements.ts`.
This document describes the specification format the assistant produces. It is not a list of
requirements for Phase 5 itself.

## 1. Purpose

The first stage turns what the user wrote (up to 4,000 characters of free text) into a structured,
numbered specification that later stages (architecture, alternatives, decisions, review, change)
can point at by id. The central rule is honesty about origin: what the user said and what the
assistant concluded are kept apart, and the user decides on every conclusion.

## 2. Format (`archflow.requirements/1`)

- `title`, `summary`.
- **Requirements** (ids `REQ-001`...). Each has: description; category (one of 16); kind
  (functional, non_functional, constraint); priority (must, should, could); confidence (high,
  medium, low); `origin`; `sourceText`; `dependsOn` (other requirement ids); `openQuestions`.
- **Assumptions** (`ASM-001`...). Each has text, the requirement ids it supports, and a status:
  `proposed` (the model always writes this), `accepted`, `modified` (text edited by the user) or
  `rejected`.
- **Gaps** (`GAP-001`...). A question whose answer would change the design, why it matters, and an
  optional default assumption to use if the user does not answer.
- **Conflicts**: plain sentences for requirements that pull against each other.

Limits: schema maxima are 60 requirements, 30 assumptions, 10 gaps, 10 conflicts; the prompt asks
for at most 40, 15, 8 and 8.

### Explicit versus inferred

- `explicit`: the user said it. `sourceText` must quote or closely paraphrase the user's words.
- `inferred`: the assistant concluded it. `sourceText` is empty, confidence is not high, and an
  assumption must list the requirement in its `requirementIds`, so the user can accept or reject
  the reasoning.

Numbers (users, requests per second, latency, availability, retention) appear only when the user
gave them. A vague word ("fast", "very large") is kept as the user's word and a gap asks for the
figure.

## 3. Deterministic checks (`sanitizeRequirementsSpec`)

Run on the server before a reply is accepted and again in the browser. They never trust the model:

1. Duplicate requirement, assumption and gap ids: the later duplicate is dropped (ids are never
   renumbered, because other ids point at them).
2. References to unknown requirements (in `dependsOn` and assumptions) or to an unknown default
   assumption are removed; a requirement depending on itself loses that link.
3. An explicit requirement with empty `sourceText` is treated as inferred.
4. When the user's text is available, an explicit requirement whose source text shares fewer than
   40 percent of its (three-letter-or-longer) words with it gets confidence "low" and an issue note.
5. An inferred requirement that no live assumption supports is downgraded: confidence low,
   priority could, and the open question "Unconfirmed inference: confirm or remove."
6. All text is stripped of control characters and bounded. A reply with no requirements is refused
   and sent through the one repair attempt.

## 4. User decisions

In the Requirements stage the user can:

- **Accept**, **Reject** or **Edit** each assumption (`decideAssumption`). Edit sets status
  `modified` and the new text; an empty edit or an unknown id changes nothing. After each decision
  the specification is sanitised again, so requirements that depended only on a rejected assumption
  are downgraded as in rule 5 instead of staying presented as fact.
- **Use default** for a gap (accepts its default assumption) or **Answer in the text** (appends a
  "Question / Answer" stub to the requirements text for the user to complete; extracting again
  sends the existing specification so ids and decided assumptions are kept). Extraction needs at
  least 20 characters of text. A new extraction clears any architecture and alternatives generated
  from the older specification.
- **Export requirements (Markdown)** (`requirementsToMarkdown`): requirements by priority,
  assumptions with status, gaps, conflicts. Markdown output is escaped (no raw HTML, no accidental
  headings or links from model text).
- **Continue to Architecture**. An architecture can be generated from any specification with at
  least one requirement; proposed (undecided) assumptions are shown as a count but do not block it.

## 5. How other stages use the specification

- `architecture` and `alternatives` take the whole specification. Each proposed component carries
  `requirementIds` and a rationale; coverage per requirement is recomputed from those links, and
  an uncovered "must" requirement is reported.
- `decisions` may take the specification so records link to requirement ids.
- The context sent for review, change and chat may carry up to 60 requirement ids with a short
  description and priority, and changes and review items may cite them as provenance. Unknown
  requirement ids are removed.

## 6. Limits of the approach

- The assistant extracts and structures; it does not know the user's real numbers. Everything
  quantitative stays a gap until the user supplies it.
- The "source text matches" check is a word-overlap heuristic. It catches invented quotes, not
  subtle misreadings, which is why the user reviews every item.
- Nothing is stored: the specification lives in memory and is kept only by the Markdown export or
  the "Save assistant data" JSON download.
