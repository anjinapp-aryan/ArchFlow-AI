# Phase 6 independent QA review

Date: 2026-12-16. Reviewer: independent QA (did not write the code). Scope: commit `b7d3c36`
("phase 6") plus the uncommitted fixes in `apps/web/src/main.ts` and
`apps/web/test/workspace-journey.browser.test.ts`: `packages/workspace`, the workspace modules in
`apps/web/src` (`workspace-model.ts`, `workspace-artifacts.ts`, `workspace-dialogs.ts`,
`workspace-ui.ts`, the `workspaceHost` in `main.ts`), the contracts
(`docs/architecture/PHASE6_CONTRACTS.md` sections 10 to 12, `WORKSPACE_UI.md`) and the
`docs/audits/PHASE6_*.md` reports.

## Verdict: APPROVE WITH LIMITATIONS

The storage package is solid. Revision checks, atomic batches, cascade deletes, id generation,
hashing, the validation gate, version history and import hardening all held up under review and
under the probes below. I found one **major** defect in the web app: opening a project whose
stored document the pipeline cannot animate leaves the previous project's diagram in the editor,
and the next theme change saves that diagram over the opened project's document. I reproduced
it in the production build with real IndexedDB. It is reachable only through a stored document
the pipeline refuses (I used an imported bundle), so it does not block normal use, but it loses
data across projects. **Fix F1 before deploying.** The other findings are minor. Several report
statements claim more than the code delivers (section 4).

## 1. What I checked and how

- **Code reading.** I read every file in `packages/workspace/src` and the workspace parts of
  `apps/web/src`, and checked them against contract sections 10 to 12.
- **Existing tests, run by me on 2026-12-16:**
  - `npx vitest run --project unit packages/workspace apps/web/test/workspace-model.test.ts apps/web/test/workspace-artifacts.test.ts`:
    18 files, 201 tests passed.
  - `npx vitest run --project browser apps/web/test/workspace-journey.browser.test.ts packages/workspace`:
    3 files, 15 tests passed. This covers the 7 journeys, IndexedDB conformance and the
    IndexedDB performance tests.
- **Throwaway probes.** I wrote two temporary test files in `apps/web/test`, ran them and
  deleted them (`git status` shows nothing of mine left besides this report):
  - A unit probe (Node, `MemoryProvider` plus `pipeline.ts`) for the package-level edge cases.
  - A browser probe on the production build with real IndexedDB and the real CSP. It
    reproduced F1 and checked conflict detection in a background tab.
- **Static checks.**
  - Searched for `innerHTML`, `insertAdjacentHTML`, `outerHTML` and `style=` across the
    workspace modules and `index.html`.
  - Read the built `apps/web/dist/_headers` CSP.
  - Searched for every lookup of a version or artifact by id in the UI.

## 2. Findings

### F1 (major): opening a project whose document fails the pipeline saves the previous project's diagram into it

- **Where:**
  - `apps/web/src/workspace-ui.ts:662` and `:670` (`openDocument`). The return value of
    `host.load` is used only for a message. `savedKey` is computed from
    `this.host.authored() ?? doc.canonical`.
  - `apps/web/src/main.ts:1037` (`workspaceHost.authored`). It returns `current.document` even
    when the last `run()` failed: `run()` leaves `current` unchanged and only sets `stale`
    (`main.ts:525-545`).
  - The same pattern appears in "Reload theirs" (`workspace-ui.ts:554`, `:559`) and in restore
    and undo restore (`workspace-ui.ts:1719`, `:1724`).
- **Mechanism.** When the stored document is schema-valid but the pipeline refuses it,
  `host.load` returns false and the editor keeps animating the previous project's document.
  `savedKey` is computed from that document, so the project is opened with the previous
  project's diagram marked as already saved. Any later change to the editor's authored document
  then autosaves the previous project's diagram over the opened document. Changing the theme is
  enough: it calls `workspace.documentChanged()` (`main.ts:1277`).
- **Reproduction (production build, real IndexedDB):**
  1. Create project A from the "starter-linear" template (nodes `a`, `b`, `c`).
  2. Import, as a copy, a valid bundle whose only document has `nodes: []`. It passes
     `parseCanonical` and every import check. The pipeline refuses it with `synth.empty`.
  3. Open the imported project.
  4. Change the theme to "Dark".
- **Evidence (probe output):**
  `{"editorAfterOpeningB":["a","b","c"],"storedNodesBefore":0,"storedNodesAfterThemeChange":["a","b","c"],"storedDiagramName":"Linear three","storedRevision":2}`.
  The imported project's document now holds project A's diagram. The bundle had no versions,
  so the original content is gone from storage.
- **Reach.** Any stored document the pipeline refuses can trigger this:
  - imported bundles (the import path only runs `parseCanonical`);
  - documents created through the package API;
  - documents that a later pipeline rule (for example, AWS hierarchy checks in `prepareAws`)
    stops accepting.

  Documents created in the editor cannot trigger it, because the editor only saves what it
  animated.
- **Suggested fix.** When `load` returns false:
  - use `docKey(doc.canonical)` for `savedKey`;
  - do not let autosave write until the opened document has animated once (for example, open it
    read-only with a message);
  - alternatively, make `authored()` return undefined while the pipeline result is stale.

  Add a journey test with a refused document.

### F2 (minor): "archived = read only" is not enforced for every write

- **Where:** `packages/workspace/src/documents.ts:252` (`removeDocument`), `recovery.ts:297`
  (`writeRecovery`) and `artifacts.ts:284` (`removeArtifact`). None of them checks the project
  status.
- **Evidence (probe):** on an archived project, `recovery.write`, `artifacts.remove` and
  `documents.remove` all succeed. The last one deletes the document with its versions and
  artifacts.
- **Impact.** The UI does not call these on archived projects (`o.readonly` guards recovery),
  so this is an API inconsistency, not a user-visible bug.

### F3 (minor): `snapshotVersion` accepts a parent version from another project

- **Where:** `packages/workspace/src/versions.ts:264` and `:351-352`. `parentVersionId` is
  checked for format only, not for ownership.
- **Evidence (probe):** a snapshot of project B's document with `parentVersionId` set to a
  version of project A is stored as given.
- **Impact.** The UI never passes `parentVersionId`, so this is not reachable from the app. It
  does contradict the security report (section 4).

### F4 (minor): a storable artifact payload can make the project's own backup unimportable

- **Where:** `packages/workspace/src/artifacts.ts:101` allows payload depth 64.
  `export-import.ts:303` runs `jsonSafetyIssue` (`hash.ts:200`, max depth 64) from the bundle
  root, where a payload already sits 3 levels deep. Version-captured artifacts have the same
  problem: they are checked at their own root but sit 4 levels deep in a bundle.
- **Evidence (probe):** an artifact payload nested 62 levels deep is accepted by
  `artifacts.put`. The export of that project fails preview with "nested too deeply".
- **Impact.** Real assistant payloads are far shallower, so this is a corner case. It does
  break the stated guarantee (section 4).

### F5 (minor): coalescing can overwrite an explicitly named version

- **Where:** `packages/workspace/src/versions.ts:311-343`.
- **Evidence (probe):** two "Save version" snapshots with source `manual-edit` less than 60 s
  apart ("Before refactor", then "After refactor") leave one version: "After refactor" with the
  new content. The first named version's content is gone.
- **Assessment.** This matches contract section 6, and the UI says "Version updated". Two
  consequences are surprising:
  - Two AI proposals applied within 60 s coalesce (source `ai-proposal`). The first proposal's
    ledger entry then points (`resultVersionId`) at a version that holds the second proposal's
    result, and its `aiProposalId` is replaced.
  - "Keep mine" uses source `import` for the other tab's content (`workspace-ui.ts:534`). It can
    coalesce into a recent "Initial version (imported)" and replace it.
- **Suggestion.** Exclude explicit named saves and AI proposals from coalescing.

### F6 (minor): artifacts are last-write-wins across tabs

- **Where:** `apps/web/src/workspace-ui.ts:872` puts artifacts without `expectedRevision`
  (`artifacts.ts:173-212`). `judgeChange` only watches the document.
- **Impact.** With one document open in two tabs, the conversation, requirements, ADRs and
  preferences of one tab silently replace the other's. Contract 10.10 only promises conflict
  protection for the document. The package documents this ("artifacts are derived state"), but
  the conversation and requirements are user work.

### F7 (minor): the test hook ships in production

- **Where:** `apps/web/src/workspace-ui.ts:142` (`globalThis.__archflowWorkspace`).
- **Assessment.** The hook is frozen and same-page only. `seedAssistant` can write assistant
  artifacts of the open project. With the strict CSP (`script-src 'self'`, no inline script) and
  textContent-only rendering, I found no way for injected content to call it. The project
  management report discloses it (section 7). Removing it from production builds is still
  advisable.

### F8 (minor): an import preview failure is not caught

- **Where:** `apps/web/src/workspace-ui.ts:1323-1324`. `file.text()` and `ws.previewImport`
  have no try/catch, and the method is called as `void this.importFile(f)`.
- **Impact.** If storage is unavailable during preview, the rejection is unhandled and the user
  sees no message. `previewImport` does not throw for bad files, only for storage failures.

### F9 (minor, informational): pruning leaves dangling parent links

The probe ran nine snapshots at cap 5 and left 1 of the 5 remaining versions with a
`parentVersionId` that no longer exists. This is documented in the version history report, and
the UI shows "Parent pruned". No action needed.

## 3. Checks that passed

- **Revisions and lost updates.** Revisions belong to the provider in both providers.
  `expectedRevision: 0` means the record must not exist yet. The IndexedDB batch does
  read-check-write inside one transaction and aborts on the first conflict. The memory provider
  stages writes and swaps them in only when all succeed. Document save, rename and remove,
  project mutations, restore and import all carry revision checks. The UI adopts
  `documentRevision` after snapshots.
- **Cascade.** Project delete and document delete run inside one batch through `deleteWhere` on
  the `projectId` and `documentId` indexes. That includes meta records: recovery snapshots,
  artifact slots and the recent list. Delete requires the project to be archived first, and the
  UI asks for the name to be typed.
- **Ids.** 14 random bytes from `crypto.getRandomValues`, of which 110 bits are encoded in
  Crockford base32. I checked the bit packing in `encodeId`. Every public entry point validates
  ids.
- **Hashing.** `canonicalJSON` sorts keys, escapes through `JSON.stringify`, drops `undefined`
  members, and refuses non-finite numbers, non-plain objects and cycles. Version hashes are
  computed on the normalised (`parseCanonical`) value, so duplicate detection is stable.
- **Validation gate.** Every document, version, recovery and import write goes through
  `parseCanonical` (migrate plus `validateCanonical`) and stores `result.value`. Forbidden keys
  are refused on every write path.
- **Versions.** I confirmed the following:
  - Duplicate snapshots are skipped.
  - Coalescing keeps the same id and parent and recomputes the hash.
  - The cap protects the new version and the anchors of the latest restore.
  - Restore writes the pre-restore snapshot, the result, the document, the import metadata and
    any pruning in one batch.
  - Undo is limited to the document's own pre-restore version.
  - Restore refuses a target with a hash mismatch.
  - Compare pairs elements by id, ignores layout, and normalises defaults.
- **Import and export.** I confirmed the following:
  - The size limit is checked before `JSON.parse`, and the UI checks `file.size` against the
    same limit (64 MB).
  - Forbidden keys and non-JSON values are refused, and depth is limited.
  - The schemas are closed `strictObject`s with count limits.
  - The integrity hash is checked, but safety does not rely on it: the whole bundle is
    re-validated.
  - Ownership and references are checked, every write uses `expectedRevision: 0`, and the whole
    import is one batch.
  - Merge never overwrites. It drops version links that point at local versions outside the
    bundle.

  A re-hashed bundle that reuses an existing project's id can add new documents to that project
  through "merge" (probe: 1 document added, `documentCount` correct). That is the designed
  merge behaviour for the user's own file, and the preview warns that the project exists.
- **Project isolation.**
  - Lists go through the indexes.
  - The UI's only lookup of a version by id (`ownVersion`) passes the owner scope, and the UI
    does not follow artifact payload ids.
  - Switching projects resets the assistant, undo stacks and the AWS editor. The Simulate pane
    resets through `diagramChanged` (I checked a suspected leak of `#sim-json`; it is reset).
  - The isolation journey passes. F1 is the exception.
- **Cross-tab.** The browser probe confirmed that a background tab detects the conflict
  without being brought to the front (`backgroundTabDetectedConflict: true`). The report's
  claim about the changed stale-tab test therefore holds, although the test itself no longer
  proves it. In conflict state autosave never writes, and resolution offers either "keep mine"
  (the other tab's content is kept in history) or "reload theirs".
- **Autosave and recovery.**
  - Debounce, trailing save, retries with backoff and no retry on conflict all behave as
    documented.
  - Recovery is only offered when the snapshot is newer and different. It is never applied
    automatically, and a successful save clears it.
- **XSS and CSP.**
  - Workspace UI text is set with `textContent`, `new Option` or DOM nodes. There is no
    `innerHTML` and no `style=` in `index.html`.
  - The only `.style` writes in `main.ts` predate Phase 6 and use the CSSOM, which the CSP
    allows.
  - The CSP is unchanged (`script-src 'self' 'wasm-unsafe-eval'`, `style-src 'self'`,
    `connect-src 'self' data:`).
  - The journey test watches for CSP violations and off-site requests.

## 4. Overclaims and stale statements in the reports

| Report | Statement | Reality |
| --- | --- | --- |
| `PHASE6_PROJECT_MANAGEMENT_REPORT.md:31` (section 2) | Isolation: after switching, "project B shows exactly its stored document" | True only when B's document animates. F1 shows the reverse: A's document is shown and then saved into B. |
| `PHASE6_PERSISTENCE_REPORT.md:60` | "Writes to archived projects are refused" | Recovery writes, artifact removal and document removal succeed on archived projects (F2). |
| `PHASE6_SECURITY_REPORT.md:29` | "every cross-reference is checked on write" | A snapshot's `parentVersionId` is not checked (F3). |
| `PHASE6_RELIABILITY_REPORT.md:24` | "S1 guarantees that whatever can be stored can be exported and imported again" | Not for payloads nested 62 to 64 levels deep (F4). A stored zero-node document also round-trips but cannot be opened (F1). |
| `PHASE6_VERSION_HISTORY_REPORT.md:83`, `:166` | Import size limit of 8 MB; tests "more than 8 MB" | Stale: the limit is now 64 MB (`BUNDLE_LIMITS.maxBytes`). The document was not updated. |
| `PHASE6_VERSION_HISTORY_REPORT.md`, request 4 | `duplicateProject` does not remap restore links | Stale: `projects.ts:391-400` now remaps them. |
| `PHASE6_PROJECT_MANAGEMENT_REPORT.md`, section 3 | Stale-tab test: "the conflict was already detected in the background tab before that" | True (verified by my probe), but after the edit the journey test waits for the conflict after `bringToFront`, so the test no longer proves it. |

`docs/audits/PHASE6_RELIABILITY_REPORT.md` was modified in the working tree by someone else
during this review. My references are to the file as it stood when I read it.

## 5. What I could not verify

- A real `QuotaExceededError` from Chrome. Only the mapping and the simulated quota in the
  memory provider are tested.
- Browsers other than Chrome, private or incognito modes, and storage eviction.
- `onblocked` and `onversionchange` beyond the existing browser tests, and multiple tabs
  across a database upgrade.
- Whether the `pagehide` flush actually completes in a real browser.
- The live AI path (`wrapAssistantHost` → `ai-proposal` version) with a real provider. No paid
  calls were made.
- Screen reader behaviour and an automated accessibility audit.
- The performance figures in the reliability report (not re-measured).
- Every possible pipeline refusal of a stored document. I only reproduced `synth.empty`. F1
  applies to any refusal.

## Re-verification (2026-12-16)

The lead fixed F1, F2, F3, F4 and F8 in the working tree (uncommitted). I re-checked each fix
independently. I read the diffs, re-ran the suites, and re-ran my own probes (new throwaway
files, deleted afterwards) against a fresh production build with real IndexedDB. I did not
change any source or test files.

### Test runs

- `npx vitest run --project unit packages/workspace apps/web/test/workspace-model.test.ts apps/web/test/workspace-artifacts.test.ts`:
  203 tests passed.
- `npx vitest run --project browser apps/web/test/workspace-journey.browser.test.ts`:
  8 tests passed, including the new "a stored document the pipeline refuses is never overwritten
  with the previous diagram".
- No existing assertion was weakened. The lead added tests in `export-import.test.ts`,
  `projects.test.ts`, `security-isolation.test.ts` and the journey file.

### Results per finding

| Finding | Status | Evidence |
| --- | --- | --- |
| F1 (major) | **Fixed** | See the F1 details below. |
| F2 (minor) | **Fixed** | See the F2 details below. |
| F3 (minor) | **Fixed** | See the F3 details below. |
| F4 (minor) | **Fixed** | `BUNDLE_LIMITS.maxDepth = ARTIFACT_LIMITS.maxDepth + 8` (`export-import.ts:59`, used at `:309`). Probe: the deepest artifact the write gate accepts (63 levels) and the deepest version-captured artifact (63 levels) both export, and the export previews with `ok: true` and no errors. |
| F8 (minor) | **Fixed** | Reviewed only: no way to inject a storage failure in the browser. `file.text()` and `previewImport` are now in a try/catch that shows "The file could not be read: …" (`workspace-ui.ts:1336-1345`). |
| F5, F6, F7 | Unchanged, accepted as documented limitations | Contract behaviour or design decisions, now listed in `PHASE6_PROJECT_MANAGEMENT_REPORT.md`. |
| F9 | Unchanged | Informational. |

**F1 details.** `OpenDoc.unloaded` (`workspace-ui.ts:685`) is set from the result of
`host.load` on open, on "Reload theirs" and on restore. When it is set:

- `documentChanged` returns early (`:198`);
- save, recovery, snapshots and the compare pseudo-version use `authoredFor(o)`, which returns
  undefined;
- `savedKey` is computed from the stored document.

My original reproduction no longer corrupts data. I created project A (nodes a, b, c),
imported a bundle with a zero-node document as a copy, opened it and changed the theme. The
probe output was
`{"editorNow":["a","b","c"],"afterTheme":0,"versionsNodes":[0]}`:

- the stored document still has 0 nodes;
- an explicit "Save version" (Ctrl+Shift+S) stored the stored content (0 nodes), not A's
  diagram;
- the status reads "Not shown: this document could not be animated, so the editor is not saved
  to it".

**F2 details.** `assertWritable` now guards `removeDocument` (`documents.ts:265`),
`removeArtifact` (`artifacts.ts:288`) and `writeRecovery` (`recovery.ts:28`). On an archived
project, the probe shows:

- document delete, artifact delete and recovery write each fail with `invalid` ("the project
  is archived");
- `recovery.clear` and the project delete (archived only) still work, as they should.

**F3 details.** `versions.ts:274-276` refuses a parent version that is not one of the
document's own versions. The probe shows:

- a parent from another project: refused (`invalid`);
- a parent from another document of the same project: refused;
- an unknown parent id: refused;
- the document's own version: accepted.

### New finding from the F1 fix

**N1 (minor): a refused document cannot be repaired by editing, and the repair is lost without
a warning.**

- **Where:** `apps/web/src/workspace-ui.ts:198`, `:340`, `:598`, `:709` and `:732`.
- **Behaviour after opening a refused document:**
  - The editor's source panel shows the stored JSON.
  - If the user repairs it there (adds a component) and animates it successfully, the
    document now animates, but `unloaded` stays true. Nothing is saved.
  - The save indicator's state stays "saved". Its accessible label keeps saying the document
    "could not be animated", which is now stale.
  - "Close project" leaves without any prompt. `leaveCurrent` only warns for dirty or conflict
    states, so the repair is silently discarded.
- **Probe output:**
  `{"stored":[],"status":"saved","warnedOnLeave":false,"projectAfterClose":null}`.
- **Same pattern on recovery:** `offerRecovery` still runs for an unloaded document (`:709`).
  "Restore unsaved changes" loads the snapshot (`:732`) without clearing `unloaded`, so those
  restored changes are not saved either.
- **Why it is minor:** no stored data is overwritten or lost. The editor content was never
  saved, and the stored document and versions are intact. A document with no version that
  animates can only be fixed by creating a new project from the editor.
- **Suggestion:** when a later `run()` succeeds while the open document is unloaded and the
  source panel still holds that document's own JSON, clear `unloaded` (or offer "Save this as
  the document"). At minimum, warn on leave and keep the save indicator's state honest.

### Remaining overclaims

- The overclaims in section 4 for F2, F3, F4 and the version history report's 8 MB figure are
  resolved by the fixes. The version history report was also edited in the working tree.
- The isolation statement in `PHASE6_PROJECT_MANAGEMENT_REPORT.md` section 2 now holds: a
  refused document is never written with another project's diagram.
- I did not re-review `PHASE6_FINAL_REPORT.md`, which appeared during this re-verification.

### Final verdict: APPROVE WITH LIMITATIONS

- The major defect F1 is fixed and covered by a browser test.
- F2, F3, F4 and F8 are fixed and covered by tests.
- What remains is minor:
  - N1, a usability gap for documents the pipeline refuses; no data is corrupted;
  - F5, F6 and F7, accepted and documented limitations;
  - F9, informational.

The verdict depends on the lead's full `npm run ci` passing on this working tree. I did not run
it, as instructed.

## Second re-verification (2026-12-17): N1 and the production test hook

Scope: the N1 fix (refused-document repair), the removal of the automation hook from the
production bundle (F7), and the isolation of the wall-clock test. I read the working-tree diff
of `workspace-ui.ts`, `versions.ts`, `main.ts`, `build.mjs`, `serve-web.mjs`, `vitest.config.ts`,
`package.json`, `ci.yml` and the moved test, ran the suites below, and drove the real app in
headless Chrome with real IndexedDB using throwaway probes. I changed no source, test or doc
file other than this section. The probes were deleted (see "Cleanliness").

### Test runs

| Command | Result |
| --- | --- |
| `npx vitest run --project unit packages/workspace apps/web/test` | 51 files, 634 tests passed |
| `npx vitest run --project browser apps/web/test/workspace-journey.browser.test.ts` | 1 file, 11 tests passed (about 21 s) |

The journey run also rebuilt `apps/web/dist` (production build, flag false) and a test build in
a temporary folder. `git status` was identical before and after.

### N1: refused-document repair

Code review (`workspace-ui.ts`): a refused document opens with `unloaded` and `shownKey` (the
diagram that was in the editor). Every write path I traced uses `authoredFor(o)`, which is
undefined while unloaded, so the previous project's diagram cannot reach the document by
autosave, Ctrl+S, Ctrl+Shift+S (`saveVersion`, `:1851`), `aiApplied` (`:1112`), the conflict
"keep mine" step (`:692`), the pseudo-current entry in the history, or `flush`. The only route
in is `adoptEditor`, which needs the editor's diagram to differ from `shownKey`, asks for
approval (unless "Save and leave"), checks that the stored revision is unchanged (otherwise it
raises a conflict), snapshots the stored content with `coalesce: false`, and only then clears
`unloaded`. The `coalesce` option is validated in `versions.ts` and has a unit test.

Probes (production bundle plus hook build, real IndexedDB, Chrome):

| Case | Observed |
| --- | --- |
| Open refused doc, change theme, toggle "Dim inactive", wait, Ctrl+S | Message "Nothing saved ...", no dialog, stored nodes `[]`, revision unchanged, state `error`, no recovery snapshot written |
| Same, then Ctrl+Shift+S "probe version" | Version holds the stored content (`nodes: []`), not the previous diagram; the previous project afterwards byte-identical to before |
| Repair in source, animate | State `dirty`, label "Unsaved repair ..."; stored still `[]`; recovery snapshot holds the repair |
| Ctrl+S, dialog "Save the repaired diagram into this document?", Cancel | Nothing written, state stays `dirty` |
| Theme change after the repair, Ctrl+S, "Save into this document" | Stored `["fixed-a","fixed-b"]` with theme `dark`; state `saved`; versions list has "Before replacing content that could not be animated" with `nodes: []` (the original) |
| Reload and reopen | Stored and editor `["fixed-a","fixed-b"]`, state `idle`; the previous project and its versions unchanged, no `fixed-a` in them |
| Repair, open another project from the dashboard | Modal "Repair not saved"; "Discard and leave" opens the other project with nothing written, recovery cleared; reopening the refused doc shows `[]`, no recovery offer, no `beforeunload` block |
| Repair, close the page, reopen the project | (journey test) recovery offered; restore leaves the document unchanged and the state `dirty`; "Save and leave" keeps the original as a version, then saves |
| Repair, "Close project", Stay | (journey test) nothing changes; the document stays open |
| After a successful save | `beforeunload` is not blocked, recovery cleared (journey test) |

All stated requirements are met on the main paths. The previous project's diagram never reached
the refused document in any probe. Stored version contents in the probes matched what was
expected (original content as a version, no cross-project content).

#### New findings (all minor, none corrupts stored data)

**N2 (minor): restoring a version while a repair is pending discards the repair without a
prompt.**

- **Where:** `workspace-ui.ts:1872` (`restore`) and `:1904` (`applyRestore`, load at `:1923`).
- **Evidence (probe P7):** a document whose current content is refused but with an older good
  version "good v". After repairing in the source (state `dirty`), Restore of "good v" shows
  only "The current content is saved as a version first, so nothing is lost". After confirming:
  editor and stored are `good-a, good-b`, state `saved`, versions are
  `[Restored, "Before restore" (nodes: []), good v]`. The repair (`fixed-a`, `fixed-b`) is in no
  version. Only the old recovery snapshot still holds it, and it is not offered or mentioned.
- **Why it matters:** the leave paths prompt, this path does not, and the dialog text is untrue
  for a pending repair. No stored content is lost (the original is still a version).
- **Fix suggestion:** treat a pending repair like the leave case (Stay / Discard / Save first),
  or say in the dialog that the unsaved repair will be dropped.

**N3 (minor): after a failed restore load, the pending repair is no longer recognised.**

- **Where:** `workspace-ui.ts:1923-1924` (`shownKey` is set to the diagram in the editor).
- **Evidence (probe P4):** with a repair in the editor, restoring a version that also cannot be
  animated leaves the repair in the editor but the state is `error` ("Not saved: this document
  could not be animated ...") and Ctrl+S would refuse, because `shownKey` was reset to the
  repair's own key. The user must edit the diagram again before it can be saved. The recovery
  snapshot still holds the repair.
- **Impact:** no loss; confusing state. Rare (needs a refused document with a refused version).

**N4 (minor): "Keep mine as new version" on a conflict, while a repair is pending, saves
nothing of the repair but says "yours is current" and deletes its recovery snapshot.**

- **Where:** `workspace-ui.ts:692` (`mine` falls back to the stored content), `:720`
  (`recovery.clear`), `:723` (message).
- **Evidence (probe P5):** tab two repaired and saved the refused document; tab one, with its own
  different repair pending, got the conflict, chose "Keep mine". Result: stored stays tab two's
  content, tab one's repair is only in the editor (state `dirty`, `beforeunload` blocked,
  "Close project" still asks "Repair not saved"), its recovery snapshot is gone, and the live
  message reads "Conflict resolved: both versions are in the history; yours is current."
- **Impact:** no silent loss (the leave prompt still protects it), no previous-diagram leak.
  The message and the cleared recovery snapshot are wrong. In the same probe tab two's content
  was preserved as a version, as designed.

**N5 (observation, minor): any diagram change counts as a "repair".** `repairedFor` compares
only to the diagram shown when the load failed. If the user edits the previous project's diagram
(or applies an assistant change to it, because the Assistant works on the editor's diagram, or
loads an example) while the refused document is open, the state becomes "Unsaved repair" and the
approval dialog offers to save that into the refused document. It needs an explicit Ctrl+S and a
confirmed dialog, and the original is kept as a version, so F1's "never silently" holds. But the
dialog does not say that the diagram may come from somewhere else. By code reading,
`aiApplied` (`:1090`) in that state records the proposal as applied to a version holding the
stored content, not the AI result. I did not drive the Assistant in a probe.

### F7: production build ships no automation hook

- **Production bundle:** after the journey run's `web:build` equivalent, `grep` over
  `apps/web/dist/assets/*.js` and `index.html` finds 0 matches for `__archflowWorkspace`,
  `__ARCHFLOW_TEST_HOOKS__`, `seedAssistant` and `assistantPayloads`. The build refuses a bundle
  that contains the hook name (`build.mjs`), and esbuild drops the `if (false)` block, so the
  hook functions are gone as well, not only their name.
- **Test build:** `--test-hooks` requires `--out`, refuses `apps/web/dist` and any path under it,
  and refuses a non-empty folder that is not an earlier build. The journey and my probes used it
  through `startServer(0, { root })` without touching `dist`.
- **Page behaviour:** the journey test loads the production build and gets
  `typeof __archflowWorkspace === "undefined"`, with project storage working (`data-ready`).
- **Residual:** the guard is a substring check on the hook name; a renamed hook would pass, but
  the hook code is only reachable through the build-time constant. `apps/web/dist` is
  git-ignored, so a stale local dist built by an older source could still contain a hook until
  rebuilt; deploys build first.

### Timing-test isolation

- The Terraform assertion `expect(ms).toBeLessThan(8000)` and the node-count and warning
  assertions in `pathological.timing.test.ts` are identical to the removed block in
  `security.test.ts` (compared with `git diff`); the test is not skipped, not `only`, and exists
  once.
- `vitest.config.ts`: the `unit` and `browser` projects exclude `*.timing.test.ts`; the `timing`
  project is serial. `packages/qa/test/test-projects.test.ts` (in the unit run above) checks that
  each test file belongs to exactly one project, that `npm test` and `ci` run the timing step,
  and that the CI step exists once without `continue-on-error`.
- I did not run `npm run test:timing` or the full CI (the lead does).

### What I could not verify

- The full `npm run ci`, the timing project run, and lint/typecheck of the changes.
- A true "stale revision during approval" race without an earlier cross-tab notification (the
  `stale` branch in `adoptEditor`). The conflict raised by the cross-tab notification was
  exercised (P5) and behaves as described in N4.
- The Assistant apply path in the browser (reasoned from code only, N5).
- A `recovery.write` that completes after "Discard and leave" cleared recovery (theoretical race,
  not observed).
- Hash-level verification of stored versions: I compared canonical content and node ids through
  the test hook, not hashes.

### Cleanliness

My probe file `apps/web/test/zz-qa-probe.browser.test.ts` was deleted. The probe output went to
the scratchpad. `git status --short` is identical to the state before my work, apart from this
section of this file. No source, test, script, CI or config file was modified by me.

### Verdict: APPROVE WITH LIMITATIONS

- N1 is fixed for the paths it targeted: a refused document can be repaired, the original is kept
  as a version before replacement, replacement needs approval, the status and the leave and
  reload prompts are correct, recovery is restored only as a pending repair, and the previous
  project's diagram was never written into the refused document in any probe (theme, dim,
  Ctrl+S, Ctrl+Shift+S, conflict, switch, discard, reload).
- F7 is fixed: the production bundle contains no hook text or hook code.
- The timing test is moved unchanged and isolated.
- Open items are minor: N2 (restore with a pending repair drops it without a prompt) is the one
  I would fix before calling the feature complete; N3, N4, N5 are polish. None of them loses or
  corrupts stored data. The verdict depends on the lead's full `npm run ci` passing.

### Follow-up (N2–N5)

Re-verification of the lead's fixes for N2 to N5 in `workspace-ui.ts` (`settleRepair`, the
`resolveConflict` changes, the `aiApplied` guard, the adopt and "Save version" dialog text).

**Test runs.**

- `npx vitest run --project unit packages/workspace apps/web/test`: 51 files, 634 tests passed.
- `npx vitest run --project browser apps/web/test/workspace-journey.browser.test.ts`: 13 of 13
  passed on three runs. One earlier run, started right after the unit run, reported 2 failed of
  13 (46 s); I did not capture the failure text, and three consecutive reruns were green. I
  cannot say whether it was a flake or a collision with another build in the shared
  `apps/web/dist`.

**Probes** (throwaway browser test, test build, real IndexedDB; deleted afterwards).

| Item | Observed |
| --- | --- |
| N2 restore with a pending repair | The restore asks first: "Repair not saved" with Cancel / Discard repair and restore / Save repair, then restore. Cancel: nothing changes, state `dirty`, repair intact. Discard: the good version is restored, state `saved`, recovery cleared. Save: the stored empty content becomes a version, the repair becomes the "Before restore" version (`fixed-a+fixed-b`), then the good version is restored. No repair is lost without a choice. |
| N3 restore whose load fails | After Discard the editor shows the repair, the state is `error`, and Ctrl+S refuses (nothing stored). This is the intended behaviour you described; the content is only in the editor, and the user chose to discard it. |
| N4 conflict, no repair | A refused document with no repair offers only "Decide later" and "Reload theirs". |
| N4 conflict, repair pending | "Keep mine" saves the repair: stored `one-a, one-b`; versions hold the other tab's `fixed-a+fixed-b` and the original empty content; state `saved`; `beforeunload` not blocked; no modal left open. |
| N5 adopt dialog | States the diagram "may come from a repaired source, but also from another file, an example or an assistant change" and asks the user to check it. |
| N5 "Save version" dialog | Notes that the repair is not saved yet and that the version holds the stored content. |
| N5 assistant apply | Not driven in the browser; `aiApplied` (`workspace-ui.ts:1134`) now returns early for an unloaded document with a message that nothing is saved, and does not create a version or mark the proposal applied. Read from code only. |

**Recovery snapshot offered to a second tab.** I do not consider it a problem. It is existing
recovery behaviour. The restored content arrives only as a pending repair, which needs the
approval dialog and the revision check in `adoptEditor` before it replaces anything, and a
conflicting save is caught as a conflict.

**New findings.** None. N2, N3 (as intended), N4 and N5 are resolved. Not re-probed: the
`adoptEditor` stale-revision branch itself.

**Cleanliness.** The probe file was deleted; `git status --short` is identical to its state
before this follow-up, and I changed nothing but this section.

**Updated verdict for the outstanding fixes: APPROVE.** N1 and N2 to N5 are fixed with the
behaviour confirmed in the browser. The remaining conditions are the lead's full `npm run ci`
and the one unexplained journey failure above, which did not recur.

### Lead's note (not part of the QA review)

After the follow-up, the lead ran `npm run ci` on the final tree: exit 0. Unit and browser: 176
files passed, 1 skipped; 2748 tests passed, 6 skipped. Timing: 1 passed. The journey file passed
13 of 13 in three more runs. The failure QA saw once was not reproduced. Details are in
`PHASE6_FINAL_REPORT.md` section 10b.
