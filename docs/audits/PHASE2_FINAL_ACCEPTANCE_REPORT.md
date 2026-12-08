# Phase 2 — Story and Layout Intelligence: final acceptance report (2026-12-08)

> **Historical record.** The verdict below describes `2fb270a`. The blockers were fixed afterwards; the current verdict is **PASS WITH LIMITATIONS**, see `PHASE2_REMEDIATION_FINAL_REPORT.md`.

## Verdict: BLOCKED

Phase 2 is not ready for acceptance. G, H and I are implemented and their main paths work in the real application, but two critical (P0) data-loss defects and two major (P1) defects remain. This is a short list of fixes, not a rebuild.

| Blocker | In one line |
| --- | --- |
| I-1 (P0) | Undo after a source edit produces a saved file that cannot be opened |
| U-1 (P0) | After a simulation, animating again silently discards story edits |
| I-2 (P1) | Inserting or removing a source line silently moves a story's connector highlights to other connectors |
| H-1 (P1) | After a simulation, the canvas and the exported video can use a different theme from the selected one |

Both P0 triggers are narrow; they are rated P0 because user work is lost or unopenable. For I-1, animating again in the same session repairs it.

## Status by stage

| Stage | Result | Main points |
| --- | --- | --- |
| G geometry diagnostics | Works, with limitations | Rules, focus, fixes and undo verified; fixes preserve connectors, labels, kinds, scenario and story. Stale buttons after a failed animate (G-1) |
| H themes and contrast | Works on its own; fails with Simulate | Seven themes; contrast numbers match an independent calculation; wrong theme and lost overlay around simulation (H-1, H-2) |
| I story mode | Core works; data handling does not | Create, edit, captions, camera, playback, save and restore verified; I-1, I-2, U-1; no UI for story title and description |
| Export | Verified | Decoded video matches the preview; dialog figures wrong during chapter preview (E-1) |
| Phase 1, 3, 3.1 | No regression found on their own | Combining Phase 2 with Phase 3 has defects |

The acceptance request lists story metadata, which the model supports but the Story tab cannot edit (I-5).

## Test results (exact)

| Check | Result |
| --- | --- |
| `npm run ci` as is | **Exit 1** at lint: 4 errors in the untracked tool folder `.github/modernize/.runtime/` (ENV-1) |
| Typecheck | exit 0 |
| ESLint, excluding that folder | exit 0 |
| Prettier | `prettier --check .` flags only that file; with the folder excluded, all files pass (`build.log`) |
| `vitest run` (unit and browser, including Phase 2, export, importer bundle budget and regression suites) | 83 files passed, 1 skipped; **1,322 tests passed, 1 skipped**; 149.7 s |
| `licenses:check` | OK, 287 packages, 5 exceptions |
| `build`, `web:build`, `worker:build` (`build.log`) | succeeded; app 178,204, CSS 6,491, engine 161,713 bytes gzip; prompt 1.4.0 |
| `engine:verify` | 2 artifact hashes verified (win32-x64) |
| Corpus and prompt manifest checks | exit 0 |
| `deploy -- --skip-build --dry-run` | exit 0, nothing published |

The importer bundle stays under its 64,000-byte budget (its test passed). The application bundle has no enforced budget; it was about 138,500 bytes at the Phase 2 report and is 178,204 now, after Phase 3 and 3.1.

The tests passing while 29 product defects exist shows the gap: no automated test combines authored stories, themes or layout fixes with simulation, edits the source after authoring a story, or checks narrow widths of the story pane's text fields.

## Still open from the earlier Phase 2 report

Its unexplained intermittent failure (2 of 72 tests in one targeted run) did not appear in the one full run here. One passing run does not close it.

## Evidence

- Features tested and journeys: `PHASE2_BROWSER_E2E_REPORT.md`.
- Requirement status: `PHASE2_ACCEPTANCE_MATRIX.md`.
- Screenshots: `PHASE2_VISUAL_QA_REPORT.md`.
- Defects: `PHASE2_DEFECT_REGISTER.md` (P0 2, P1 2, P2 11, P3 14, environment 1).

Screenshots, scripts and exported videos are in `artifacts/phase2_acceptance/`, which is git-ignored and exists only on this machine.

## Known limitations (documented earlier, still present)

No LLM story outline; no free pan and zoom keyframes; stories and themes do not survive a reload without Download JSON, and there is no warning; export holds the whole file in memory; Mediabunny migration deferred; documents declare schema minor 4.

## Remaining manual checks

Firefox, Safari and Edge export; Full HD and 4K exports to completion; background-tab export; the real-time recording fallback; a real phone or tablet; a screen reader; the owner's judgement of the Default and Light contrast warnings; the live site (not touched by this acceptance); walkthrough story against an authored story; story mode on a draw.io import; undo of a layout fix after a simulation.

## Recommendation

Do not sign off yet. Approve one fix batch, then repeat only the affected checks:

1. **Required:** I-1, U-1, I-2, H-1.
2. **Strongly advised in the same batch**, as they are small and mostly share code with the above: H-2, U-7, U-8, G-1, E-1, I-3, I-6.
3. **Then or later:** I-4, I-5, U-4, U-5, U-6 and the P3 items.

Add browser tests for the four blockers. With them fixed and re-verified, the expected verdict is PASS WITH LIMITATIONS.

## Boundaries kept

No application code, test, golden file or schema was changed; no dependency or licence exception added; nothing committed, pushed or deployed. The only new tracked-path files are the six `PHASE2_*` acceptance documents.
