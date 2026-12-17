# Phase 6 — Project and workspace management report

Date: 2026-12-16. Scope: the web app side of Phase 6 (dashboard, project lifecycle, save status,
autosave, conflicts, recovery, version history UI, persisted assistant and simulation data).
Storage, versions, compare, export/import and templates are covered by
`PHASE6_PERSISTENCE_REPORT.md` and `PHASE6_VERSION_HISTORY_REPORT.md`. The design is described in
`docs/architecture/WORKSPACE_UI.md`.

**Verdict: PASS WITH LIMITATIONS.** Every journey the mission lists runs end to end in headless
Chrome against the production build and real IndexedDB. Limitations are in section 7.

## 1. What a user can do

| Area | Behaviour |
| --- | --- |
| Dashboard | Projects dialog (`#ws-open`): name, description, architecture type (AWS / Canonical / Mixed), last updated, last opened, document count, status, workspace label, favourite. Search, filter (active, favourites, archived, all, workspace label), sort (updated, opened, name), recent projects. Loading, empty and degraded states. |
| Create | From the editor's current diagram, blank, or a template: starter, microservices order flow, ALB routing, Kubernetes shop, AWS A–E. |
| Lifecycle | Edit details, duplicate (without history), archive and unarchive (archived = read only), delete (archived only, confirmed by typing the name; cascades to documents, versions and artifacts), export a bundle, import with a preview (copy or merge, never overwrite). |
| Save status | Scratch, Unsaved, Saving…, Saved, Not saved (with Retry; quota errors advise export), Conflict, Read only. Announced in a polite live region. Ctrl+S saves, Ctrl+Shift+S saves a named version. |
| Autosave | Debounce 1200 ms, 3 retries with backoff, recovery snapshot every 30 s while dirty. Snapshot, restore and conflict resolution run exclusively, so autosave never races them. |
| Conflicts | A write from another tab to the open document turns the status into Conflict; autosave stops writing. Choices: keep mine as a new version (theirs is kept in history first), reload theirs, decide later. |
| Recovery | A recovery snapshot newer than and different from the stored document is offered on open (restore or discard); never applied automatically. |
| Version history | Rows with source, author, time, current badge and "parent pruned". Preview (read only), compare with previous or any pair (including the current editor content), restore with confirmation, undo restore. |
| Assistant and simulation data | Requirements, ADRs, alternatives, conversation (last 40 turns), assistant state, AI proposal ledger (linked to the resulting version), simulation configuration and summary, import metadata, playback preferences. Stored per document, restored on open, re-validated with the assistant's own schemas on load. |

## 2. Project isolation in the UI

Switching projects flushes pending saves and artifacts, asks before discarding unsaved or
conflicting changes, then resets the session: assistant undo stack, AWS editor session, layout
fixes, simulation view and assistant state. The browser test "two projects" checks that project
B shows exactly its stored document, carries none of project A's conversation, cannot undo into
project A, and that returning to A restores A's document and conversation.

Lookups of versions and artifacts by id pass the open project and document as an owner filter
(`versions.get(id, { documentId, projectId })`), so a version id from another project is not
found. There is no server and no account; isolation is between projects of one browser profile
(see `PHASE6_SECURITY_REPORT.md`).

## 3. Defects fixed while closing the integration (2026-12-16)

| Defect | Effect | Fix |
| --- | --- | --- |
| Opening a project whose document has no `presentation` kept the previous project's theme | Project B was shown (and would have been saved) with project A's theme | `workspaceHost.load` in `apps/web/src/main.ts` sets theme and dimming from the stored document, defaulting when absent, and puts the previous look back if the load fails |
| `assistantStale = $(...).hidden` | TypeScript error (`hidden` is `boolean \| "until-found"`), typecheck failed | `hidden !== false` |
| Stale-tab journey test timed out | Interaction with a background tab: headless Chrome gives a background tab no animation frames, so the click on the status button never completed | The test brings tab one to the front before using it, as a user would; the conflict was already detected in the background tab before that |
| Debug output left in the journey test | Noise | Removed |
| Independent QA F1 (major): opening a document the pipeline refuses (for example an imported bundle with no components) left the previous project's diagram in the editor, and the next change saved that diagram over the opened document | Silent data loss in the opened document | `OpenDoc.unloaded` in `workspace-ui.ts`: after a failed load nothing from the editor is written to the document (autosave, explicit save, recovery, snapshots, compare "current"); the status says why. Cleared when a restore or reload animates. New browser test "a stored document the pipeline refuses is never overwritten with the previous diagram" (fails without the fix, passes with it) |
| Independent QA N1 (found in re-verification): after F1, a document the pipeline refused could not be repaired, the status still said "Saved", and leaving discarded editor changes without a prompt | Repairs silently lost (nothing stored was lost) | Status shows "Not saved"; Ctrl+S asks to save the editor into the document and first keeps the stored content as a version; leaving with changed editor content asks; a recovered snapshot that animates clears the mark. The journey test covers the confirmed save; the leave prompt is not covered by a browser test |
| Independent QA F8: an exception while reading or previewing an import file was not caught | No message to the user | Caught and shown in the dashboard |

The import limit and owner-filter requests from the security and reliability reports were
already handled in the UI (`BUNDLE_LIMITS.maxBytes`; owner filter above).

## 4. Accessibility

Native modal `<dialog>` elements (focus stays inside, Escape closes, focus returns to the opener),
labelled fields, row actions whose `aria-label` names the project, `aria-pressed` on favourites,
`aria-busy` while lists load, a polite live region for the save status, keyboard shortcuts
Ctrl+S and Ctrl+Shift+S. No new side tab, so the existing tab order is unchanged. Checked by the
dashboard browser test (keyboard, Escape, focus return). No screen reader was run.

## 5. Tests

| File | Tests | What it proves |
| --- | --- | --- |
| `apps/web/test/workspace-model.test.ts` | 14 | Dashboard rows, search/filter/sort, status texts, cross-tab verdicts, conflict plan, version rows |
| `apps/web/test/workspace-artifacts.test.ts` | 11 | Assistant state ⇄ artifact payloads, closed-schema checks on load, simulation size cap |
| `apps/web/test/workspace-journey.browser.test.ts` | 8 | Production build, real IndexedDB, real CSP: AWS journey; non-AWS journey; assistant data across reload; two-project isolation; a refused stored document is never overwritten (QA F1); stale write from a second tab; dashboard search/filter/archive/delete/focus; no console errors, CSP violations or off-site requests |

Each journey: create from a template, explicit save writes nothing when unchanged, reload, reopen
(canonical identical, same revision), modify (autosave), save a named version, compare two
versions and current against previous, restore with confirmation, undo the restore, reload again
and find the project intact with 6 versions.

Run on 2026-12-16: `npx vitest run --project browser apps/web/test/workspace-journey.browser.test.ts`
gives 8 of 8 passed.

## 6. AI-generated architectures in the journeys

The mission asks for journeys that start from an AI-generated architecture. The tests start from
a template instead and seed assistant data through the same adapter a load uses. This is
deliberate: tests must never call a paid API. The code path for a real AI change is covered by
`wrapAssistantHost` (version with `source: "ai-proposal"` and the proposal ledger link), which the
browser tests do not exercise with a live provider.

## 7. Limitations

- Chrome only. Firefox, Edge and Safari were not tested; no compatibility claim is made for them.
- One browser profile on one device. No sync, no accounts, no sharing between users.
- In-memory fallback (private modes or blocked IndexedDB) loses everything on reload; the
  dashboard shows a banner in that case.
- ~~The browser test hook `globalThis.__archflowWorkspace` is present in the production
  build.~~ Resolved 2026-12-17: the hook exists only in the test build
  (`build.mjs --test-hooks --out <dir>`); the production build removes it and refuses a bundle
  containing it (`PHASE6_FINAL_REPORT.md` section 4.4).
- The stale-tab test brings the tab to the front before interacting; the behaviour of a tab that
  stays in the background throughout is only covered at the package level.
- No screen reader or automated accessibility audit (axe) was run.
- Two "Save version" actions (or two AI changes) within 60 seconds coalesce into one version, as
  contract section 6 specifies; the first summary is replaced (independent QA F5). An AI
  proposal applied within that window can then link to a version whose content also includes the
  later change.
- Assistant data (conversation, requirements, ADRs, preferences) is last-write-wins across two
  tabs of the same project, without a conflict warning (QA F6). Only the document itself has
  conflict detection.
- A document the pipeline refuses stays protected until the user explicitly saves the editor
  into it (Ctrl+S, confirmed), restores a version that animates, or exports it.
