# Phase 6 — Final report: persistent projects, version history and workspace management

Date: 2026-12-16. Baseline: `726f5a6` (AWS work, deploy gate). Phase 6 code was committed by the
owner as `b7d3c36` ("phase 6") while integration was still in progress; the fixes listed in
section 4.3 are uncommitted in the working tree. No commit, push or deploy was made by this work.

Updated 2026-12-17 (final defect remediation): N1 and its follow-ups N2 to N5 fixed, the
automation hook removed from the production build (QA F7), the importer timing bound moved to a
dedicated serial CI step, full CI green on the final tree, independent QA approved. See sections
4.4, 10b and 16.

## 1. Initial repository state

- Branch `main`, clean apart from the untracked Phase 6 contract draft and a partial
  `packages/workspace/` from an earlier session.
- That partial package was reviewed first and failed review: the id generator returned the same
  id every time (10,000 calls, 1 distinct id), the validation gate treated
  `validateCanonical` as throwing (so nothing was validated), the two storage providers counted
  revisions differently, lost updates were silently accepted, and typecheck, lint and formatting
  failed. It was rewritten, not patched (`PHASE6_PERSISTENCE_REPORT.md`, section 1).
- **No database existed anywhere in ArchFlow** (no SQLite, PostgreSQL, D1, KV, Durable Objects or
  R2). The Worker is a stateless proxy for three LLM endpoints. Before Phase 6 the only durable
  state was four `localStorage` preference keys (`PHASE6_ARCHITECTURE_AND_REUSE_AUDIT.md`).

## 2. Agents used and their ownership

| Agent | Ownership | Result |
| --- | --- | --- |
| Lead (this session) | Contract corrections (`PHASE6_CONTRACTS.md` sections 10–12), integration, CLAUDE.md storage rule, fixes after QA, final verification and this report | — |
| A — architecture and reuse audit | `PHASE6_ARCHITECTURE_AND_REUSE_AUDIT.md`, `PHASE6_CLOUDFLARE_FREE_LIMITS.md` | Found the non-injective content hash (fixed) |
| P — persistence core | Providers, schema, ids, hash, projects, documents, artifacts, autosave, recovery, events, workspace | `PHASE6_PERSISTENCE_REPORT.md` |
| V — version history | Versions, compare, export/import | `PHASE6_VERSION_HISTORY_REPORT.md` |
| S/R — security and reliability | Isolation, malformed input, failure injection, performance, Kubernetes template | `PHASE6_SECURITY_REPORT.md`, `PHASE6_RELIABILITY_REPORT.md`; 6 defects fixed |
| U — web UI integration | Dashboard, save status, autosave, conflicts, recovery, history UI, artifact persistence, journeys | Stopped on the usage limit before finishing; the Lead completed it (`PHASE6_PROJECT_MANAGEMENT_REPORT.md`) |
| Q — independent QA | Read-only review and probes, did not write the code | `PHASE6_INDEPENDENT_QA.md` |

## 3. Repositories and libraries audited

In-repo: `canonical-model` (validation, migration), `architecture-intelligence`
(`compareArchitectures`, assistant schemas), `aws-architecture`, the web app's pipeline and
assistant state. External candidates (`PHASE6_ARCHITECTURE_AND_REUSE_AUDIT.md`, section 4):
`idb` (ISC; not adopted, raw IndexedDB behind a provider interface instead), Dexie,
JSON diff/patch libraries (not needed: `compareArchitectures` already gives a semantic diff),
D1, Durable Objects with SQLite, KV, R2 and Cloudflare Access for a future server store
(design only). **No new npm dependency was added**; `packages/workspace` depends only on existing
workspace packages and the already-present `zod` 4.6.7.

## 4. Implementation summary

### 4.1 Package `@archflow/workspace` (browser-local)

IndexedDB provider and in-memory fallback behind one `StorageProvider` contract (provider owns
revisions; atomic batches with revision checks and `deleteWhere`; cross-tab change events on
`BroadcastChannel` "archflow-workspace"). Projects, documents, versions, artifacts, recovery
snapshots, templates (starter, microservices, ALB routing, Kubernetes shop, AWS A–E), compare,
export/import bundles (`archflow/project-bundle@1`), autosave controller.

### 4.2 Web app

`workspace-model.ts`, `workspace-artifacts.ts`, `workspace-dialogs.ts`, `workspace-ui.ts`, and a
`workspaceHost` in `main.ts`. The package is loaded with a dynamic `import()` after the editor is
up. Design: `docs/architecture/WORKSPACE_UI.md`.

### 4.3 Fixed during this closing pass (uncommitted)

| Item | Where | Test |
| --- | --- | --- |
| Typecheck failure (`hidden` is `boolean \| "until-found"`) | `apps/web/src/main.ts` | `npm run typecheck` |
| Opening a project without `presentation` kept the previous project's theme | `main.ts` `workspaceHost.load` | journey "two projects" |
| QA F1 (major): a stored document the pipeline refuses was overwritten with the previous project's diagram | `workspace-ui.ts` (`OpenDoc.unloaded`, `authoredFor`) | new journey test; fails without the fix |
| QA F2: archived projects accepted document delete, artifact delete and recovery writes | `documents.ts`, `artifacts.ts`, `recovery.ts` | `projects.test.ts` |
| QA F3: a snapshot accepted a parent version of another document or project | `versions.ts` | `security-isolation.test.ts` |
| QA F4: an artifact nested to the allowed maximum could be stored but its export not imported | `export-import.ts` (`BUNDLE_LIMITS.maxDepth`) | `export-import.test.ts`; fails without the fix |
| QA F8: an error while reading or previewing an import file was not shown | `workspace-ui.ts` | — (code path only) |
| QA N1 (found in re-verification): a refused document could not be repaired, status said "Saved", leaving discarded editor changes silently | `workspace-ui.ts`; completed on 2026-12-17, see 4.4 | journey tests; re-verified by QA |
| Stale-tab journey test hung on a background tab (no animation frames in headless Chrome) | test brings the tab to the front | journey "stale write" |
| Stale statements in the reliability and version history reports (8 MB limit, resolved requests) | reports | — |

### 4.4 Final defect remediation (2026-12-17, uncommitted)

| Item | Where | Test |
| --- | --- | --- |
| N1: a refused document can be repaired in its source editor. A repair is recognised once the animated diagram (components, connectors, groups: `diagramKey`) differs from what the editor showed when the load failed, so a theme change or story edit of the previous diagram is not a repair (F1 kept). The status becomes "Unsaved repair" (`dirty`). The repair is saved only by Ctrl+S with an approval dialog, or by "Save and leave". The stored content is first kept as a version (`coalesce: false`), and the stored revision is re-checked first (conflict if another tab changed it). Leaving asks (Stay / Discard and leave / Save and leave), and closing the tab triggers `beforeunload`. The repair is written as a recovery snapshot only, and restoring it into a refused document gives a pending repair, never an automatic save. | `workspace-ui.ts` (`repairedFor`, `adoptEditor`, `settleRepair`, `documentChanged`, `updateIndicator`, `offerRecovery`) | journey: refused document never overwritten (tightened: Ctrl+S now refuses the previous diagram after a theme change); repair, save, version and reload; recovery after a closed tab |
| `SnapshotInput.coalesce: false` (never update the latest version in place) | `packages/workspace/src/versions.ts` | `versions.test.ts` |
| QA N2/N3: a restore or undo-restore with a pending repair dropped it silently | `applyRestore` asks through `settleRepair` (Cancel / Discard repair and restore / Save repair, then restore) | journey "a restore with an unsaved repair asks first" |
| QA N4: "Keep mine" on a conflict saved nothing of a pending repair but said "yours is current" | `resolveConflict`: no "Keep mine" without a repair; with one, the repair is saved on top of the other tab's content, which is kept as a version (`coalesce: false`) | journey "a conflict while a repair is pending" |
| QA N5: the adopt dialog did not say the diagram may come from elsewhere; an AI apply on a refused document recorded the stored content as the AI version | dialog wording; `aiApplied` returns early for a refused document; the "Save version" dialog notes an unsaved repair | code path (assistant not driven in the browser) |
| QA F7: test hook in production | `__ARCHFLOW_TEST_HOOKS__` build-time constant (`apps/web/src/build-flags.d.ts`). The production build defines it as false (code removed) and refuses a bundle containing `__archflowWorkspace`. The test build is `node apps/web/build.mjs --test-hooks --out <dir>` and refuses `apps/web/dist`. `serve-web.mjs` `startServer(port, { root })` | journey "the production build ships no automation hook" (bundle grep and `typeof` on the production page) |
| Importer timing bound | moved verbatim to `packages/diagram-importers/test/infra/pathological.timing.test.ts`; `timing` vitest project; `npm run test:timing`; CI step | `packages/qa/test/test-projects.test.ts` guards the split (section 10b) |

## 5. Database and persistence architecture

Database `archflow-workspace` in IndexedDB, stores `projects`, `documents`, `versions`,
`artifacts`, `meta`, each record versioned (`schemaVersion`) with lazy migration on read
(`migrateRecord`; a failing step leaves the stored record untouched). Ids are
`p_|d_|v_|a_` plus 22 Crockford base32 characters from `crypto.getRandomValues`. Every canonical
document is stored only when `validateCanonical(...).ok`, and the normalised value is stored.
Content hashes are SHA-256 over canonical JSON. Workspaces are a label on each project.
Details: `PHASE6_PERSISTENCE_REPORT.md` sections 2–4; contract `PHASE6_CONTRACTS.md`.

**Migration procedure** (documented in `PHASE6_PERSISTENCE_REPORT.md` section 3): a schema bump
adds a step to the store's migration table; records migrate when read; a database from a newer
build is refused untouched and the app falls back to memory with a banner. No production
migration exists or was run: there is no server database.

**Recovery and backup procedure** (`PHASE6_RELIABILITY_REPORT.md` section 7): recovery snapshots
every 30 s while unsaved, offered on open, never applied automatically. Backup is **manual
export** of a project bundle; there is no automated backup.

## 6. Version history design

Snapshots with duplicate skipping, coalescing of same-source snapshots within 60 s (hash
recomputed), cap of 50 per document with "parent pruned" marking, restore that first saves the
current content and can be undone, semantic compare (components, connections, groups, hierarchy,
requirements and ADRs captured with each version, story, scenario, theme, layout-only). AI changes
create versions with `source: "ai-proposal"` linked to the proposal ledger. Details:
`PHASE6_VERSION_HISTORY_REPORT.md`.

## 7. Project lifecycle functionality

Dashboard with search, filter, sort, recent projects; create (from editor, blank, template),
edit, duplicate, archive/unarchive (read only), delete (archived only, typed confirmation,
cascade), export, import with preview (copy or merge, never overwrite); save status, autosave,
conflicts between tabs, recovery. Details: `PHASE6_PROJECT_MANAGEMENT_REPORT.md`.

## 8. Security findings

- Threat model: one person per browser profile; no accounts, sessions or server state.
  **Server-side authorization does not exist because there is no server store.** The mission's
  rule "a user must never access another user's private project through a guessed project ID"
  is met trivially today (no project ever leaves the device) and becomes a real requirement only
  with a server store, which is designed (D1 + owner check per request) but not built.
- Fixed: 5 package defects by S/R (forbidden keys, cross-project merge links, cross-project
  lookups by id, migration mutation) and QA F2–F4.
- Imports are data only: size cap 64 MB, depth cap, plain-JSON check, forbidden keys, strict
  schema, every cross-reference checked, integrity hash (detects corruption, not tampering).
- UI renders stored text with `textContent` only; CSP unchanged; no inline styles.
- Test hook `globalThis.__archflowWorkspace` ships in production (QA F7, minor): same-page only,
  does nothing a user or any same-origin script could not already do.

Details: `PHASE6_SECURITY_REPORT.md`, `PHASE6_INDEPENDENT_QA.md`.

## 9. Performance measurements

Headless Chrome 158, real IndexedDB, development machine (indicative, single runs):

| Document | create | save | load | snapshot | compare | export | import |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 500 nodes / 1500 edges (schema maximum) | 5.8 ms | 6.9 ms | 0.6 ms | 9.9 ms | 7.4 ms | 14.3 ms | 35.6 ms |

50 versions of a 500-node document: 13.8 ms mean per snapshot, export 117 ms, import 355 ms,
bundle 12.2 MB, about 100 KB stored per version. Larger documents (for example 2000 nodes) are
refused by the existing canonical schema cap. Source: `PHASE6_RELIABILITY_REPORT.md` section 4.
Autosave cost per save is 3–7 ms at 500 nodes against a 1.2 s debounce.

## 10. Full CI results

`npm run ci` (typecheck, lint, all unit and browser tests, licence check) on 2026-12-16, before
the QA fixes:

- First run: exit 1, one failure:
  `packages/diagram-importers/test/infra/security.test.ts` "Terraform: a security group allowing
  ingress from itself with many users", `expected 8060.2576 to be less than 8000`. This is a
  timing bound in an importer test that Phase 6 does not touch; the file passes alone (28/28).
  The bound was not changed.
- Second run: **exit 0, 175 files passed, 1 skipped; 2736 tests passed, 6 skipped.**

### 10a. Final tree (after the QA fixes)

Two runs of `npm run ci` on the final working tree, both **exit 1** with the same single failure
and everything else passing:

```
FAIL |unit| packages/diagram-importers/test/infra/security.test.ts > pathological input stays fast (regressions) > Terraform: a security group allowing ingress from itself with many users
AssertionError: expected 8233.7299 to be less than 8000      (second run: 8685.1986)
Test Files  1 failed | 174 passed | 1 skipped (176)
Tests  1 failed | 2738 passed | 6 skipped (2745)
```

The failing test is a wall-clock bound in a Phase 4 importer test (2.0 s when run alone, measured
today; its comment says about 5.5 s in the full suite). `npm test` runs the unit and browser
projects at the same time, and Phase 6 added CPU-heavy work to that run (the journey test builds
the web app and drives Chrome; the performance tests snapshot 50 large versions), so the
importer test now crosses 8 s on this 20-thread machine in 3 of the last 4 runs. Nothing in
Phase 6 changes importer code. **The bound was not raised**: changing a test bound needs the
owner's approval (owner decision 6). Typecheck, lint, the licence check and every other test
pass.

`git status fixtures/golden`: no changes. `node scripts/prompt-manifest.mjs --check`: up to date
(prompt 1.7.0).

### 10b. Final tree (2026-12-17, after the final remediation)

**CI execution strategy.** The Terraform importer bound ("a security group allowing ingress from
itself with many users", `expect(ms).toBeLessThan(8000)`, unchanged) is the only test in
`*.timing.test.ts`, the new `timing` vitest project (`fileParallelism: false`). The unit and
browser projects exclude that pattern, so it runs exactly once.

- `npm test` is now `vitest run --project unit --project browser && npm run test:timing`. The
  timing project starts only after the parallel run has finished, and its failure fails
  `npm test` and `npm run ci`.
- In GitHub Actions, the `check` job (ubuntu and windows) has a separate mandatory step,
  "Timing bounds, alone and serially", that runs `npm run test:timing` after `npm run test:unit`,
  with no `continue-on-error`.
- `packages/qa/test/test-projects.test.ts` (unit) fails if any of the following changes:
  - a timing file is matched by any other project, or any other file by more than one project;
  - the 8000 ms assertion changes or gets a skip;
  - the `test` or `test:timing` scripts change;
  - the CI step is missing or duplicated.

The bound was not raised.

**Timing.** The test alone takes 1955 ms (verbose run) against the 8000 ms bound. The `timing`
step takes about 2.3 s.

**Full CI.** `npm run ci` on the final tree: **exit 0**, 4 min 22 s.

- Unit and browser: 176 files passed, 1 skipped; 2748 tests passed, 6 skipped. The skips are
  pixel goldens not recorded for this environment, as before.
- Timing: 1 file, 1 test passed.

An earlier run the same day, before the N2 to N5 fixes, was also exit 0: 2746 passed, 6
skipped, plus timing.

**Other checks on the final tree:**

- `npm run typecheck`, `npm run lint`, `npm run licenses:check` (5 exceptions): pass.
- Workspace unit tests (`npx vitest run --project unit packages/workspace apps/web/test`): QA
  ran them, 634 passed.
- `workspace-journey.browser.test.ts`: **13 of 13** in 3 consecutive extra runs.
- `npm run web:build`: ok; the production bundle has no `__archflowWorkspace`.
- `npm run worker:build`: 604 KB, prompt 1.7.0.
- `npm run deploy -- --skip-build --dry-run`: "dry run OK … nothing was published".
- `node scripts/prompt-manifest.mjs --check`: up to date.
- `npm run engine:verify`: 2 hashes verified.
- `node scripts/make-corpus.mjs --check`: 0 drifted.
- `git status fixtures/golden`: no changes. No golden was modified.

## 11. Browser test results

`apps/web/test/workspace-journey.browser.test.ts` (production build, real CSP, real IndexedDB,
headless Chrome 158): AWS journey and non-AWS journey (create from template, save, reload,
reopen identical, modify, save version, compare, restore, undo restore, reload intact),
assistant data across reload, two-project isolation, refused document never overwritten,
stale write from a second tab, dashboard lifecycle with keyboard and focus, and no console
errors, CSP violations or off-site requests: **8 of 8 passed** (2026-12-16). On 2026-12-17 the
file has 13 tests, adding: the N1 repair journey, recovery after a closed tab, restore with a
pending repair, conflict with a pending repair, and the production-build hook check. All 13 pass.
The journeys drive the test build, which is the production bundle plus the hook. The production
build is built and checked in the same file. Package browser tests
(`indexeddb.browser.test.ts`, `perf-indexeddb.browser.test.ts`): 8 of 8 passed.

The journeys start from templates instead of a live AI generation, because tests never call a
paid API. **Only Chrome was tested. Firefox, Edge and Safari are not verified.**

## 12. Cloudflare Free compatibility

Verified against the current official limits pages (retrieved 2026-12-15,
`PHASE6_CLOUDFLARE_FREE_LIMITS.md`): Phase 6 adds no Worker code, binding or request. Worker
build 604 KB raw (unchanged by Phase 6; limit 64 MiB uncompressed, no compressed limit). Static
site 38 files, 2,504,376 bytes (limit 20,000 files, 25 MiB per file).
`npm run deploy -- --skip-build --dry-run`: "dry run OK … nothing was published".

## 13. Zero-spending verification

No paid plan, service, API call or dependency. Storage is the user's own browser. No Cloudflare
binding added (`apps/worker`, `wrangler.jsonc`, `.github` unchanged since `726f5a6`). The lock
file gained only the local `@archflow/workspace` workspace entry. Tests mock all providers. A
future server store on D1 fits the Free tier for a small user base but would share the 100,000
requests/day Worker budget; it is not built.

## 14. Known limitations

- Single device and browser profile; no sync, no accounts, no sharing, no server authorization.
- In-memory fallback (blocked IndexedDB, some private modes) loses data on reload (banner shown).
- No automated backup; export is the backup. Safari may evict script-written storage after 7 days
  without use (not tested).
- Only Chrome tested; no screen reader or axe audit.
- A real storage-quota error was simulated, not triggered.
- Assistant data is last-write-wins across tabs (QA F6).
- More than about four concurrent document creations in one project can return a conflict; a
  rare orphan can survive if another tab deletes the project at the same moment.
- A document the pipeline refuses is protected. It can be repaired in the source editor and
  saved with explicit approval (N1). Only Chrome was tested.
- An unsaved repair is the document's recovery snapshot, so another tab that opens the document
  is offered it. It arrives only as a pending repair that needs approval; QA does not consider
  this a problem.
- One run by QA of the journey file reported 2 of 13 failed, without captured output. It may
  have collided with another build of `apps/web/dist`. It did not recur in 3 QA reruns, 3 lead
  reruns and the full CI run.
- QA did not probe the `adoptEditor` stale-revision branch (revision changed between the dialog
  and the save). It is covered by code reading only.
- Within 60 s, coalescing can still merge two named "Save version" snapshots or two AI changes
  (QA F5). "Keep mine" and the repair snapshot are now exempt (`coalesce: false`).
- The AWS icon licence gate still blocks deployment (unchanged, not bypassed).

## 15. Remaining owner decisions

1. Server-side store and accounts (D1 + Cloudflare Access or another free identity option) for
   multi-device use and real server-side authorization. Not started; needs an explicit decision.
2. AWS icon redistribution licence (blocks any deploy, unchanged).
3. ~~Test hook in production (QA F7)~~: removed from the production build (4.4).
4. Whether named versions and AI changes should be exempt from 60 s coalescing (QA F5; a
   contract change).
5. Commit of the uncommitted fixes in sections 4.3 and 4.4.
6. ~~Importer timing bound~~: resolved by the owner's choice of a dedicated serial step with the
   8000 ms bound kept (section 10b). The new CI step only takes effect on GitHub after a push.

## 16. Final Phase 6 verdict

### Completion requirements

| # | Requirement | Status | Evidence |
| --- | --- | --- | --- |
| 1 | Projects persist across browser sessions | PASS | Journeys reload and reopen with identical canonical and revision (Chrome) |
| 2 | Architecture documents persist correctly | PASS | Validation gate, revision checks; journeys; 185 package tests |
| 3 | Requirements and ADRs persist | PASS | Journey "requirements, ADRs and the AI conversation survive a reload" |
| 4 | AI conversation history persists where intended | PASS | Same journey (last 40 turns, as the assistant keeps them) |
| 5 | Story Mode and simulation data remain intact | PASS WITH LIMITATIONS | Story is part of the canonical document; simulation stores configuration and summary only, not run history |
| 6 | Architecture version history works | PASS | Journeys; `versions.test.ts` |
| 7 | Version comparison works | PASS | Journeys; `compare.test.ts` |
| 8 | Restore and rollback work safely | PASS | Restore keeps the current content as a version; undo restore; journeys |
| 9 | Project dashboard and lifecycle work | PASS | Dashboard journey (search, filter, archive, typed delete, focus) |
| 10 | Project isolation is tested | PASS WITH LIMITATIONS | Between projects in one browser profile (`security-isolation.test.ts`, two-project journey). No multi-user isolation exists because there is no server |
| 11 | Migration and recovery procedures are documented | PASS | Section 5; persistence and reliability reports |
| 12 | Existing functionality passes regression | PASS | 2748 passed, 6 skipped (pixel goldens of other environments), timing test passes alone; goldens unchanged (10b) |
| 13 | Full CI passes | PASS | `npm run ci` exit 0 on the final tree, 2026-12-17 (10b) |
| 14 | Build passes | PASS | `npm run build`, `web:build`, `worker:build`, deploy dry run |
| 15 | Independent QA approves | PASS | `PHASE6_INDEPENDENT_QA.md`. Phase 6 overall: APPROVE WITH LIMITATIONS. The outstanding fixes (N1, N2 to N5, F7, timing isolation): **APPROVE** on 2026-12-17, conditional on full CI, which passed |
| 16 | Zero additional spending is verified | PASS | Section 13 |
| 17 | Cloudflare compatibility verified with current official documentation | PASS | Section 12; `PHASE6_CLOUDFLARE_FREE_LIMITS.md` |

### Verdict

**PASS WITH LIMITATIONS** (2026-12-17). Full CI is green on the final tree. Independent QA
approved the outstanding fixes (N1, N2 to N5, F7, timing isolation). Persistence, version
history, project management, refused-document repair, isolation between local projects,
backup by export and recovery work, and are tested end to end in Chrome against the production
bundle with real IndexedDB.

The limitations are in section 14:

- only Chrome was tested;
- single device, no sync or accounts. Multi-user, server-side storage and authorization are
  deliberately not built under the zero-spending policy;
- QA F5 and F6 remain;
- one unexplained, non-recurring journey failure in a QA run;
- deployment is still blocked by the AWS icon licence gate.

No commit, push or deploy was made. No production setting, secret or database was touched. The
AWS licence deployment gate was not bypassed. No git worktree, reset, clean or stash was used.
Goldens are unchanged.
