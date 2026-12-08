# Phase 2 acceptance — baseline (2026-12-08)

## Tree under test

- Branch `main` at `2fb270a`, working tree clean at the start.
- The Phase 2 report (`PHASE2_FINAL_REPORT.md`) was written against uncommitted changes on `05c4b1e`. That work is now committed, followed by Phase 3, Phase 3.1 and bug-fix commits. Acceptance is of `2fb270a`, not of the tree the earlier report described.
- Node 24.23.0, Windows 11 (win32-x64), headless Chrome 158. Engine artifact hashes verified.

## Method

1. Build and test with the repository's own commands.
2. Serve a frozen copy of the production build with the real `_headers` (CSP) and drive it with `puppeteer-core`.
3. Four independent agents: geometry (G), themes (H), story and export (I, E), browser, responsive and regression (UI). One independent review (R). The lead re-reproduced the most serious findings.
4. No application code, test or golden file was changed. The AI endpoint was never called.

Local evidence is in `artifacts/phase2_acceptance/` (git-ignored): `shots/`, `findings/`, `agents/` (scripts), `downloads/`, `ci.log`, `ci-rest.log`.

## Requirements and traceability

Requirements come from the Phase 2 reports and the acceptance request. Themes and fields not implemented were not invented.

| Stage | Requirement | Implementation | Existing tests |
| --- | --- | --- | --- |
| G | Layout rules with code, severity, ids, suggestion | `apps/web/src/geometry.ts` | `apps/web/test/geometry.test.ts` |
| G | Safe fixes and undo | `apps/web/src/geometry-fix.ts`, `main.ts` | `geometry-fix.test.ts`, `story.browser.test.ts` |
| G | Panel, focus, refresh | `quality-ui.ts`, `main.ts`, `renderer-adapter/src/route.ts` | `story.browser.test.ts` |
| H | Theme selection and persistence | `renderer-adapter/src/themes.ts`, canonical `presentation` | `themes.test.ts`, `themes.browser.test.ts`, `story.browser.test.ts` |
| H | Contrast warnings | `renderer-adapter/src/contrast.ts` | `contrast.test.ts` |
| I | Chapter model and editing | canonical `story`, `story-ui.ts` | `canonical-model/test/story.test.ts`, `story.browser.test.ts` |
| I | Timing, camera, captions, highlights | `renderer-adapter/src/story.ts`, `overlay.ts`, `player.ts` | `renderer-adapter/test/story.test.ts`, `apps/web/test/story.test.ts` |
| Export | Video follows story and theme | `export.ts`, `overlay.ts` | `export-safety.test.ts`, `export-timing.test.ts`, `story.browser.test.ts` |
| Integration | Phase 1 (A1–A3) preserved | importers, canonical model | importer and anchor tests |
| Integration | Phase 3 and 3.1 preserved | `packages/simulation`, `simulate-*.ts` | `simulation/test`, `simulate*.test.ts` |

## Existing limitations carried in (from the Phase 2 reports)

- G: curved and unrouted orthogonal connectors are skipped by some rules; label sizes are estimates; findings refresh on animate, theme change, fix and undo only.
- H: nothing is stored in the browser; some engine colours cannot be themed; Default and Light show real contrast warnings (owner decision pending).
- I: no free pan or zoom keyframes; stories are kept for the session and saved only by Download JSON; LLM story outline deferred.
- Export: background tabs may stall exports; files are held in memory; Mediabunny migration deferred.
- Documents declare schema minor 4; an older deployed build refuses them.

## Evidence that was missing before this acceptance

Narrow-width checks of the Phase 2 panes; decoded video compared with the preview; theme and story behaviour combined with Phase 3 simulation; a visual check of geometry findings on the built-in samples.
