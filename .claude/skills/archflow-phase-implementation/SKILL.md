---
name: archflow-phase-implementation
description: Carry out an owner-authorized ArchFlow implementation batch end to end - implement exactly the approved scope, verify with the full CI, importer bundle budget, goldens and licence checks, write the audit report in docs/audits/, then stop and wait for approval. Use this whenever the user pastes or names an approved phase, batch or item ("APPROVED PHASE 1 IMPLEMENTATION", "A1 Implementation Authorization", "implement A2 + A3", "Phase 2 Batch 1"), or asks to implement an item from an audit or proposal in docs/audits/, even if they do not say "skill" or "report".
---

# ArchFlow phase implementation

The owner authorizes work in batches. Each batch arrives as a pasted brief with a scope, a list of
things that are forbidden, and a stop condition. The owner reviews the result through the audit
report, not the chat, and approves commits and deploys separately. A batch is only useful if it
stays exactly inside the brief, is verified by the real CI, and is documented so the owner can
decide without re-reading the diff.

## 1. Read the brief before touching anything

Extract and keep in view for the whole batch:

- **Scope**: each item that must be delivered (e.g. "optional `fromAnchor`/`toAnchor` in minor 3",
  "budget raised to exactly 64,000"). Numbers in the brief are exact, not suggestions.
- **Forbidden list** ("You may NOT ..."): dependencies, licence exceptions, replacing dagre or the
  engine, Cloudflare settings, secrets, commit, push, deploy, Rentora.
- **Report path and stop condition**: usually `docs/audits/PHASE<n>_BATCH<m>_<items>_IMPLEMENTATION.md`
  and "STOP ... wait for my explicit approval".

Then read the documents the brief builds on (earlier audits and proposals in `docs/audits/`, the
relevant `docs/architecture/*.md`) and the code it touches. Record the baseline: `git status`,
`git log -1 --format=%h`, and the current importer bundle size if importers are in scope.

If a requirement cannot be met inside the approved scope - it needs a new dependency, a bigger
budget, a semantic change the brief excluded, a change to a forbidden area - stop and ask with
`AskUserQuestion`. Explain the conflict and the options. Do not improvise a workaround; the owner
has repeatedly asked for decisions to come back to them.

## 2. Standing boundaries (apply to every batch)

These come from the owner and from incidents in this repository:

- Never print, log or put API key values in reports, tests or terminal output. Keep API calls
  server-side; tests mock the LLM provider; CI makes no paid calls.
- No commit, push or deploy unless the brief or a later message explicitly says so. Never touch
  the Rentora Cloudflare account. Never change secrets, tokens or production Cloudflare settings.
- Preserve existing uncommitted work. The working tree often holds earlier batches that are not
  committed yet; build on them, never revert them.
- Filesystem safety: never create a git worktree that links, symlinks or shares `node_modules`
  with the main workspace (removing one once followed the workspace junctions and wiped `apps/`
  and `packages/`). Never run `git reset --hard`, `git clean -fdx`, broad recursive deletes, or
  delete/recreate `apps/`, `packages/`, `node_modules/`, `dist/` to measure something. Do
  measurements in a temporary directory outside the repository. If files unexpectedly disappear
  or the repository state becomes uncertain, stop immediately and report.

## 3. Implement

Follow `CLAUDE.md` for architecture and code rules. Points that batches keep running into:

- **Canonical schema changes**: a new optional field means a minor bump (`schemaMinor`). Check the
  working tree, not only `HEAD`, for the current minor; an uncommitted batch may already have used
  the next number. Whenever a minor or major version changes, the plan and the verification must
  each address, item by item:
  1. the version table in `docs/architecture/CANONICAL_MODEL.md` (a new row);
  2. the schema version constants and declarations (`CANONICAL_SCHEMA_MINOR` and any test that
     pins the current minor);
  3. the migration step in `MINOR_MIGRATIONS` (`packages/canonical-model/src/migrate.ts`) and
     backward compatibility: older documents still load, and documents without the new field
     render exactly as before;
  4. stored fixtures (`fixtures/scenarios/*.canonical.json` and any other stored canonical
     documents): inspect which ones carry `schemaMinor` and restamp those. Do not assume
     "they migrate on read" makes restamping unnecessary; state the decision and the reason;
  5. serialization and deserialization: the new field round-trips through import, validation,
     migration and the renderer adapter;
  6. validation and migration regression tests, with stable error codes in `codes.ts` for any new
     failure mode;
  7. existing goldens and expected outputs: unchanged unless the brief approves a change.
- **Importers**: unsupported or lossy input becomes a stable warning code (documented in
  `docs/architecture/IMPORTERS.md`), never a silent guess.
- **Importer bundle budget**: enforced in `packages/diagram-importers/test/browser.browser.test.ts`.
  Change the number only if the brief approves a specific value, and add a comment recording the
  approval. If the change does not fit, compact the code first; if it still does not fit, stop
  and ask.
- **Ported third-party code**: pin the upstream commit, add an attribution header to the ported
  file, put the licence text in `scripts/license-sources/`, run `npm run licenses:collect`, and
  list the ported functions and files in `THIRD_PARTY_NOTICES.md`. No new npm dependency unless
  the brief allows it.
- **Tests**: unit tests for each package touched, a full-path test in `apps/web/test/` (source
  text through `prepare` to engine JSON), and a `*.browser.test.ts` against the real WASM engine
  when rendering behaviour changes. If the brief says a behaviour stays unchanged, pin it with a
  test that names it as a deliberate limitation.
- Update the architecture docs the change affects.

## 4. Verify

Run, in this order, and keep the exact output lines for the report:

1. Focused tests while developing: `npx vitest run <file>`.
2. `npm run build` if browser tests depend on the engine host bundle.
3. `npm run ci` on the final tree (typecheck, lint, all tests, licence check). It takes several
   minutes; run it in the background and wait for the notification. Do not report success
   without exit 0.
4. `git status fixtures/golden` must be empty unless the brief approved golden changes.
   If the canonical schema version changed, confirm each item of the schema checklist in
   section 3 and record the result in the report.
5. `npx prettier --check` on every file you wrote, including the report.

If anything fails, fix the cause and re-run the full CI. Report failures honestly; never loosen a
test tolerance or budget just to pass without saying so in the report.

## 5. Write the audit report

Write `docs/audits/<NAME>_IMPLEMENTATION.md` in plain prose for the owner, who decides from it
whether to approve. Use this structure, adapting the middle sections to the batch:

```markdown
# Phase <n>, Batch <m> — <items> implementation: <one-line subject>

## 1. Summary verdict (PASS / PASS WITH LIMITATIONS / FAIL) and what changed

## 2. Contract and examples new fields, codes, behaviour, with small examples

## 3..k. One section per scope item mapping, migration, renderer integration, unsupported cases

## Tests and results new test files, counts, what each proves

## Full CI exact `npm run ci` summary lines and exit code; golden status

## Importer bundle size table: baseline / previous batch / now, gzip bytes, budget, % used

## Licence status sources, commits, notices, exceptions count before and after

## Limitations and risks everything not reproduced, approximations, unchanged behaviours

## Exact changed files modified and new files vs the baseline commit

## Git status and boundaries branch and commit, "No commit, push or deploy was made", areas not touched, no worktree, no destructive commands, no secrets in the diff
```

Leave out sections that do not apply (for example, the bundle table when importers are untouched),
but always keep Summary, Full CI, Limitations and risks, Exact changed files, and Git status and
boundaries.

## 6. Stop

Reply with a short summary: verdict, report path as a link, CI counts, bundle size against the
budget, the main limitations, and an explicit statement that nothing was committed, pushed or
deployed. Then wait. Do not start the next item, the next phase, or any proposal mentioned in the
brief as future work until the owner explicitly approves.

**Plan-only requests.** When the owner asks for an audit, implementation plan, architecture
proposal or implementation breakdown without authorizing implementation, deliver exactly that,
then STOP. Do not begin implementation, even when the plan makes the next steps obvious. End the
reply by saying that you are stopping and waiting for explicit approval. If the plan is approved,
the implementation batch ends with its report and another stop.
