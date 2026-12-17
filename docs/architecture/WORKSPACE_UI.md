# Workspace UI (Phase 6): projects, autosave, versions

How the web app uses `@archflow/workspace` (browser-local IndexedDB, see
`docs/architecture/PHASE6_CONTRACTS.md`). Storage, versions, compare, export/import and
templates live in the package; this document covers the app side only.

## Modules

| File | Role |
| --- | --- |
| `apps/web/src/workspace-model.ts` | Pure: dashboard rows, search/filter/sort, relative times, save indicator texts, cross-tab change verdicts (`judgeChange`), conflict plan, version rows (pruned parents, undoable restore), readable diff sections, `docKey`, blank document. Unit tested in Node. |
| `apps/web/src/workspace-artifacts.ts` | Pure adapter: `AssistantUi.state` <-> artifact payloads (`requirements`, `adrs`, `alternatives`, `ai-conversation`, `assistant-state`), the `ai-proposal` ledger (base version, approval state, resulting version), simulation configuration and summary, preferences. Loading re-checks every value with the assistant's own closed schemas (payloads can come from an imported bundle). Unit tested in Node. |
| `apps/web/src/workspace-dialogs.ts` | DOM helpers: shared modal (confirm, prompt, form), focus return, labelled fields, Blob download. |
| `apps/web/src/workspace-ui.ts` | `WorkspaceUi`: dashboard dialog, header save status, autosave, conflicts, recovery, version history dialog, preview bar, artifact persistence. Talks to the editor only through `WorkspaceHost`. |
| `apps/web/src/main.ts` | One import, `workspaceHost` (about 50 lines, like `awsEditorHost`), four `workspace?.documentChanged()` calls (animate, reload, story shown, style change) and the construction (`new WorkspaceUi(host)`, `workspace.wrapAssistantHost(assistantHost)`). |
| `apps/web/index.html` | Header buttons `#ws-open` (Projects), `#ws-status` (save status), `#ws-retry`; live region `#ws-live`; dialogs `#ws-dialog`, `#ws-history-dialog`, `#ws-modal`; preview bar `#ws-preview`. |

`@archflow/workspace` is loaded with a dynamic `import()` after the editor is up (its own
chunk, like the AWS importer), so the main bundle carries only the UI code. No new npm
dependency, no network request: IndexedDB and `BroadcastChannel` only.

## Editor association

- **Scratch mode** (no project open): the editor works exactly as before; the status button
  reads "Scratch" and nothing is stored. Ctrl+S offers "Save as a new project" (with the
  story, theme and the assistant's scratch work).
- **Open document**: its canonical JSON is loaded through the normal pipeline as `json` source
  (`WorkspaceHost.load`), so validation, scenario, story and theme behave as for any JSON file.
- **What is saved**: `WorkspaceHost.authored()` = the animated document plus the story editor's
  story and the theme/dimming as `presentation` (the same document "Download JSON" writes).
  Undefined while a simulation or a version preview is shown, so neither is ever saved.
- **A stored document the pipeline refuses** (for example from an imported bundle): the editor
  keeps showing what it showed before, so the document is marked `unloaded` and nothing from the
  editor is written to it by autosave or snapshots. The source panel holds the stored JSON. The
  status reads "Not saved" (state `error`), and Ctrl+S refuses: the previous project's diagram is
  never saved into the document (F1).
- **Repairing it** (N1): once the editor animates a diagram whose components, connectors or
  groups differ from what it showed when the load failed (`repairedFor`, compared by
  `diagramKey`; a theme change or story edit of the previous diagram is not a repair), the status
  becomes "Unsaved" (state `dirty`, "Unsaved repair"), and the repair is written as a recovery
  snapshot only. It reaches the document only by an explicit approval: Ctrl+S (or "Save now")
  asks "Save the repaired diagram into this document?", and "Save and leave" when leaving. On
  approval the stored content is first kept as a version ("Before replacing content that could
  not be animated", `coalesce: false`, so it can never be merged into another version), then the
  repair is saved and the document behaves normally. Closing or switching projects with an
  unsaved repair asks (Stay / Discard and leave / Save and leave); closing the tab triggers the
  browser's `beforeunload` prompt. Restoring a recovery snapshot into a refused document loads it
  as a pending repair under the same rules; it is never saved without approval. A restore of a
  version that animates, or "Reload theirs" with content that animates, clears the mark.
- **Change detection**: `documentChanged()` compares `docKey(authored)` with the stored key and
  schedules autosave only on a real change. Loads made by the workspace itself set `loading`
  and are not edits.
- **Switching projects** (`leaveCurrent`): flushes artifacts, saves pending edits, asks before
  discarding unsaved or conflicting changes, disposes autosave, then `resetSession()`: assistant
  undo stack, AWS editor session (ended), layout fixes, simulation view, and the assistant state
  (replaced in place). The next project's artifacts are then restored.

## Save status and autosave

`createAutosave` (debounce 1200 ms, 3 retries with backoff, recovery snapshot every 30 s while
dirty). States shown: Scratch, Unsaved, Saving…, Saved, Not saved (+ Retry button; quota errors
advise export), Conflict, Read only (archived). The text is announced in `#ws-live`
(`role="status"`). Explicit save: Ctrl+S or "Save now"; "Save version…": Ctrl+Shift+S.

Every operation that moves the document revision (snapshot, restore, conflict resolution) runs
through `exclusive()`; autosave waits for it and the returned `documentRevision` is adopted, so
there are no false conflicts.

## Conflicts (other tabs)

Writes are broadcast by the package (`archflow-workspace` channel). `judgeChange` turns a remote
write to the open document with a different revision into a conflict (a deletion detaches the
editor to scratch). In conflict, autosave never writes. The status button opens the choice:

- **Keep mine as new version**: the other tab's content is snapshotted first (source `import`,
  so it can never coalesce with the next snapshot), then this tab's content is saved and
  snapshotted (`manual-edit`). Both stay in the history.
- **Reload theirs**: shows the stored content; this tab's unsaved edits are discarded.
- **Decide later**: nothing happens; the indicator stays.

## Recovery

On open, a `meta/recovery/<documentId>` snapshot newer than the stored document and different
from it (`shouldOfferRecovery`) is offered in a dialog: restore or discard. Never applied
automatically.

## Version history

Dialog from the dashboard ("Version history"). Rows: number, summary, source
(Manual / AI change / AI generated / Import / Restore / Template), author, time, current badge,
"Parent pruned" when the parent was removed by the cap. Actions: Preview (read-only render via
the pipeline: `prepare("json")` + the player's simulation view; the source and document are
untouched; a bar offers "Restore this version" / "Back to current"), Compare with previous,
Restore (confirmation; current content snapshotted first by the package), Undo restore (shown
while the newest version is a restore result). Compare pickers include "Current document
(editor)"; results list components, connections, groups and hierarchy moves, requirements and
ADR changes (captured with each version), story/scenario/theme and layout-only counts.

## Artifacts per project document

Saved debounced (800 ms) when the Assistant or Simulate panes change (MutationObserver plus
input/change/click) and on leave/pagehide; only kinds whose content changed are written.

| Kind | Content |
| --- | --- |
| `requirements` | `{ requirements, spec, text, specIssues, resolvedGaps }` |
| `adrs` | `{ adrs, adrIssues }` |
| `alternatives` | `{ alternatives, alternativeIssues, selectedAlternativeId }` |
| `ai-conversation` | `{ messages }` (last 40 turns, as the assistant keeps them) |
| `assistant-state` | architecture proposal, review, recommendations, filters, drafts, selection |
| `ai-proposal` | `{ entries }`: proposal + approved operations, base version id, state, result version id |
| `simulation` | `{ config, scenarioId, summary }` (no run history) |
| `import-metadata` | last imported file name and format (merged with the restore log the package writes) |
| `preferences` (project level) | playback speed, loop, automatic camera |

Applying an AI change goes through `wrapAssistantHost`: after the editor accepted it, pending
edits are saved and a version is created with `source: "ai-proposal"`, `aiProposalId` = the
ledger entry id, and the entry is marked applied with the resulting version id. Opening an AI
architecture creates an `ai-generate` version. Story Mode is part of the canonical document.

## Dashboard

Name, description, architecture type (AWS / Canonical / Mixed, from the documents), last
updated, last opened, document count, status, workspace label, favorite. Search (name,
description, label), filter (active / favorites / archived / all, workspace label), sort
(updated / opened / name), recent projects. Create from the editor's diagram, blank, or a
template (`TEMPLATES`: starter, microservices, ALB routing, AWS A-E). Edit details, duplicate
(without history), archive / unarchive (archived = read only), delete (archived only, confirmed
by typing the name), export (Blob download), import with a preview (copy or merge; never an
overwrite). Loading and empty states; degraded banner when IndexedDB is unavailable; the
`navigator.storage.persist()` result.

## Accessibility

Native modal dialogs (focus stays inside, Escape closes, focus returns to the opener), labelled
fields, `aria-label`s that name the project on row actions, `aria-pressed` on favorites,
`aria-busy` while lists load, polite live region for save status, keyboard shortcuts
Ctrl+S / Ctrl+Shift+S. No new side tab, so the existing tab order is unchanged.

## Testing

- `apps/web/test/workspace-model.test.ts`, `workspace-artifacts.test.ts` (Node).
- `apps/web/test/workspace-journey.browser.test.ts` (production build, real IndexedDB):
  AWS and non-AWS journeys, assistant data across reload, two-project isolation, stale write
  from a second tab, dashboard search/filter/archive/delete/focus.
- Test hook: `globalThis.__archflowWorkspace` (`info`, `ready`, `seedAssistant` through the
  adapter, `assistantPayloads`, `flush`, `stored`, `editor`, `versions`, `recovery`). It exists
  only in the test build: `node apps/web/build.mjs --test-hooks --out <dir>` defines
  `__ARCHFLOW_TEST_HOOKS__` as true and writes outside `apps/web/dist`. The production build
  defines it as false (esbuild drops the code) and refuses a bundle that still names the hook;
  the journey file builds both, drives the test build, and checks that the production bundle and
  page expose no hook. Both builds are otherwise the same bundle.
