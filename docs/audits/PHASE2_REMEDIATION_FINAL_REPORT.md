# Phase 2 remediation — final report (2026-12-08)

## 1. Verdict: PASS WITH LIMITATIONS

The four blockers (I-1, U-1, I-2, H-1) and the seven recommended defects (H-2, U-7, U-8, G-1, E-1,
I-3, I-6) are fixed and covered by browser tests in the production build. No P0 or P1 defect is
known to remain. 5 P2 and 13 P3 defects stay open (section 6). The verdict rests on automated
tests and one static review; no manual browser pass was repeated.

## 2. Defects, root causes and fixes

| ID | Root cause | Fix |
| --- | --- | --- |
| I-1 (P0) | Undo restored snapshots that referred to an older diagram | Each undo step keeps its diagram and is reconciled when restored; what cannot be restored is named |
| U-1 (P0) | Simulation views went through the authored story editor, and returning cleared the remembered source story | The authored story and its undo history are set aside during a simulation and returned unchanged; a load without a source story no longer forgets it |
| I-2 (P1) | Importer connector ids are positional and only ids were compared | Connectors are matched by endpoints and label, groups by label; unmatched references are removed and named |
| H-1 (P1) | Returning from a simulation reloaded the engine document built with the old style | The document is restyled before it is reloaded |
| H-2 | Restyling cleared the live overlay | The overlay layer is kept |
| U-7 | Findings stayed those of the edited document; fixes returned silently | Findings are recomputed; fixes are replaced by an explanation; "Show" works or is disabled |
| U-8 | Story controls stayed active during a live run | They are paused, with a message |
| G-1 | Stale findings kept working buttons | No show, fix or undo buttons while the animation is stale |
| E-1 | The dialog measured the one-chapter preview | The preview ends when the dialog opens |
| I-3 | Shortening or reconciling left `highlights: []`, which outlines nothing | Empty lists are deleted |
| I-6 | Add caption read a caption that did not exist | Guarded; a full short chapter gets a message |

Reconciliation also covers a case found during the work: a callout whose component was removed
could become a second bottom caption at the same time, which the validator refuses. It now goes to
a free position, or is removed and named.

### Found by the independent review and fixed

| Problem | Fix |
| --- | --- |
| A refused live restart, or Back to editing and Reset during an export, could leave the simulation view with no way back and the authored story set aside | The edited diagram is restored on those paths; leaving is refused while a video renders |
| The new set-aside story would have been missing from a JSON download during a live run | A download during a live run saves the authored document and story |

These needed changes in `simulate-ui.ts`, which the baseline had not listed.

## 3. Multi-agent use

Nearly all fixes land in three shared files, so the lead implemented them alone to avoid concurrent
edits. One agent (E) did an independent read-only review. Agents A to D were not started.

## 4. Tests and evidence

- New: `apps/web/test/phase2-remediation.browser.test.ts`, 10 tests: connector identity across
  inserted and removed lines; undo after a source edit with save and reopen; short chapters; story
  preservation over repeated instant and live runs; download during a live run and refused restart;
  paused story controls; themes (Light and Midnight) on canvas and in a decoded WebM, live overlay,
  exit during an export; export dialog figures; stale and simulation-time diagnostics.
- New unit tests in `packages/renderer-adapter/test/story.test.ts` for matching, ambiguity, reversed
  connectors, callouts and empty lists.
- Counter-check: the first 9 browser tests all failed against the original sources. The H-2
  assertion was checked separately by removing its one-line fix, and failed. The tenth test and the
  export-exit steps were added after the review and were not run against the original code.
- Existing tests and goldens were not weakened or changed, apart from the download helper below.

### The intermittent failure

15 repeat runs of the targeted Phase 2 suite (113 tests) gave 4 failing runs, each
`SyntaxError: Unexpected end of JSON input`: the test helper read a download before the browser had
finished writing it. `story.browser.test.ts` had the same helper. Both now wait for complete JSON,
and 15 of 15 further runs passed.

This is a likely explanation of the earlier "2 of 72" failure, but **not a proven one**: that run's
output was not captured.

## 5. Full CI and builds

| Check | Result |
| --- | --- |
| `npm run ci` (typecheck, ESLint, Prettier, unit and browser tests, licences) | exit 0; 84 files passed, 1 skipped; 1,337 tests passed, 1 skipped; licences OK, 5 exceptions |
| `web:build` | app 179,365 bytes gzip (was 178,204), CSS 6,491, engine 161,713 |
| `worker:build`, `deploy -- --skip-build --dry-run` | succeeded; nothing published |
| `engine:verify`, corpus check, prompt manifest check | passed |
| Golden files | unchanged |

The builds and checks in the last four rows ran before the final edit, which touched test files
only. One earlier CI run failed at lint on two unused helpers in the new test file; they were
removed.

**ENV-1.** `.github/modernize/.runtime/` is another tool's untracked folder inside the repository,
which repository-wide ESLint and Prettier therefore scanned. Only `.github/modernize` is now
excluded, in both configurations. The folder was left in place.

## 6. Limitations and risks

Open defects: I-4, I-5, U-4, U-5, U-6 (P2); G-2, G-3, G-5, G-6, G-7, H-3, H-4, I-7, I-8, I-9, U-9,
U-10, U-11 (P3).

Behaviour of the new reference matching, deliberately conservative:

- A connector whose direction flips is reported as removed. In a sequence diagram this happens when
  a new earlier message goes the other way between the same two participants.
- Identical parallel connectors (same ends and label) are dropped if their number changes. If the
  number is unchanged they are matched in order.
- The only connector between two components is still followed after its label changes, so replacing
  it with a different one in the same edit would be followed too.
- A draw.io or JSON connector rewired under the same id is now reported as removed.
- Renaming a component id removes its references.
- A removed reference does not come back when the source line is restored, unless a Story Undo step
  still holds it.

Other:

- The Story tab has no Redo; "redo" was tested only as re-applying source edits.
- Download JSON during a recorded simulation run still saves the run without the authored story, as
  before.
- The theme check of the video compares the background of its first frame at 1280×720 WebM, after a
  live reset. Return from an instant run is checked on the canvas only.
- Seen while testing, not filed or fixed: applying a very incomplete simulation configuration logs
  browser warnings (`The specified value "undefined" cannot be parsed`).
- Stories still do not survive a page reload without Download JSON.
- The manual checks listed in the acceptance report (other browsers, large exports, devices, screen
  reader, live site) remain open. The visual QA report was not updated.

## 7. Changed files (against `d4b841f`)

- Application: `apps/web/src/{main,story-ui,quality-ui,simulate-ui}.ts`,
  `packages/renderer-adapter/src/story.ts`
- Tests: `apps/web/test/phase2-remediation.browser.test.ts` (new),
  `apps/web/test/story.browser.test.ts`, `packages/renderer-adapter/test/story.test.ts`
- Tooling: `eslint.config.js`, `.prettierignore`
- Documents: `docs/architecture/WEB_APP.md`; `docs/audits/PHASE2_{ACCEPTANCE_MATRIX,
  DEFECT_REGISTER,BROWSER_E2E_REPORT,FINAL_ACCEPTANCE_REPORT}.md`;
  `docs/audits/PHASE2_REMEDIATION_{BASELINE,FINAL_REPORT}.md` (new)

## 8. Boundaries

Branch `main`, base `d4b841f`. Nothing was committed, pushed or deployed. No schema, golden,
dependency, licence exception, secret or production setting was changed, and no worktree was
created. To prove the tests, four source files were temporarily replaced with their `HEAD` versions
after being copied aside, then copied back.
