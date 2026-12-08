# Phase 2 acceptance — requirement matrix (2026-12-08, `main` at `2fb270a`)

**Updated after remediation (2026-12-08):** rows that name remediation were retested by automated browser tests on the working tree on top of `d4b841f` (`PHASE2_REMEDIATION_FINAL_REPORT.md`). Other rows are as originally accepted; the original matrix is in git at `d4b841f`.

Statuses: VERIFIED, VERIFIED WITH LIMITATIONS (VWL), FAILED, NOT IMPLEMENTED, NOT TESTABLE. Defect ids refer to `PHASE2_DEFECT_REGISTER.md`. Screenshots are in `artifacts/phase2_acceptance/shots/`. Automated test files all passed in the run recorded in the final report.

| Stage | Requirement | Automated evidence | Browser evidence | Result |
| --- | --- | --- | --- | --- |
| G | Rules, codes, severity, ids, suggestions, determinism | `geometry.test.ts` | `G-sheet1..3.png`; `missing_endpoint` and the error form of `invalid_geometry` are unreachable in the app (validator rejects first) and were checked by direct calls | VWL (G-5) |
| G | Valid diagrams give no findings | `geometry.test.ts` | `G-clean.png` (high-contrast theme only; Default adds contrast warnings; G-5 misses visible label collisions on built-in samples) | VWL |
| G | Panel, counts, severity groups | `story.browser.test.ts` | `UI-1440-2-diag.png`, `G-cap.png` | VWL (G-2, G-7) |
| G | Click to focus | `story.browser.test.ts` | `G-overlap-show.png` | VWL (G-3, G-6) |
| G | Safe corrections and undo | `geometry-fix.test.ts`, `phase2-remediation.browser.test.ts` | `G-rich-before.png`, `G-rich-after.png`; downloaded JSON compared; one contrived fuzz exception in 16,646 fixes; export after a fix not tested | VWL (G-1 and U-7 fixed in remediation) |
| G | Refresh, no stale findings | `story.browser.test.ts`, `phase2-remediation.browser.test.ts` | `G-stale-after-fix-1.png` | VERIFIED after remediation (G-1, U-7 fixed) |
| H | Seven themes selectable and drawn (Default, Light, Dark, Blueprint, High contrast, Midnight, Monochrome) | `themes.test.ts`, `themes.browser.test.ts` | `H-aws-alb-*.png`, `H-highlight-*.png` | VERIFIED |
| H | Theme preview | — | Selection applies immediately; there is no separate preview control | NOT IMPLEMENTED (not in the Phase 2 reports) |
| H | Switching during edit, playback, story, diagnostics | `story.browser.test.ts` | `H-story-light.png`, `H-diagnostics-light.png` | VWL (H-3) |
| H | Switching during or after simulation | `phase2-remediation.browser.test.ts` | `H-sim-exit-stale-1.png`, `H-live-after-resume-1.png` | VERIFIED after remediation (H-1, H-2 fixed) |
| H | Persistence | `story.browser.test.ts` | Saved JSON restores theme and dim; reload returns to Default (documented) | VWL (H-4) |
| H | Contrast validation | `contrast.test.ts` | Independent WCAG 2 recalculation of 37 reported pairs: 0 mismatches | VWL (fixed engine colours and dimmed components not checked; warn ring not viewed) |
| I | Create, add, edit, delete, reorder, undo | `story.browser.test.ts`, `phase2-remediation.browser.test.ts` | Six-chapter story on an imported diagram | VWL (I-1 fixed; I-7, I-9 open) |
| I | Story title and description | model tests | no UI | NOT IMPLEMENTED in UI (I-5) |
| I | References stay correct after source edits | `renderer-adapter/test/story.test.ts`, `phase2-remediation.browser.test.ts` | `I-stale-ch3.png` | VWL after remediation (I-1, I-2 fixed; matching limits in the remediation report) |
| I | Captions: position, timing, visibility | `story.test.ts`, `phase2-remediation.browser.test.ts` | `I-ch1-mid.png` … `I-ch6-mid.png` | VWL (I-3, I-6 fixed; I-4, U-6 open) |
| I | Camera: component, group, selection, whole, easing | `renderer-adapter/test/story.test.ts` | `I-ch3-mid.png`, `I-trans-*.png`; a group keyframe can crop highlighted components; chapter preview starts from the whole diagram | VWL (I-8) |
| I | Free pan and zoom keyframes | — | — | NOT IMPLEMENTED (documented, deferred) |
| I | Highlights | `story.test.ts`, `phase2-remediation.browser.test.ts` | chapter screenshots | VERIFIED after remediation (I-3 fixed) |
| I | Playback, navigation, reset, loop, speed, determinism | `story.browser.test.ts`, `export-timing.test.ts` | identical pixels on revisit | VWL (I-8) |
| I | Save and restore | `story.browser.test.ts`, `phase2-remediation.browser.test.ts` | JSON round trip deep-equal; no survival across reload (documented) | VWL (U-1 fixed; no survival across reload) |
| I | LLM story outline | — | — | NOT IMPLEMENTED (deferred) |
| Export | Story WebM: duration, frames, size | `story.browser.test.ts`, `export-safety.test.ts` | Decoded file: 27.000 s, 1280×720, 811 of 811 frames | VERIFIED |
| Export | Theme, caption, camera consistency | `story.test.ts`, `phase2-remediation.browser.test.ts` | `E-sheet-default-1.png`, `E-sheet-midnight.png` (21 instants each, preview forced to 16:9). Portrait and square not pixel-compared; Light and Mono checked for background and fill only | VWL (H-1 fixed; portrait and square not pixel-compared) |
| Export | MP4, square, portrait, cancel, no-story | `export-safety.test.ts` | `E-sheet-mp4.png`, `E-sheet-portrait.png` | VWL (this Chrome only) |
| Export | Dialog information | `phase2-remediation.browser.test.ts` | `I-export-info-preview-run1.png` | VERIFIED after remediation (E-1 fixed) |
| Export | Full HD and 4K completing, Firefox, Safari, Edge, background tab, real-time fallback | — | not run | NOT TESTABLE here / not run |
| I | Offline outline, speaker notes saved and never drawn, invalid edits refused | `story.test.ts`, `semantic.test.ts` | `I-invalid-edit.png`, chapter and export frames | VWL (I-9) |
| G | Fix re-applied on re-animate; source text never rewritten | `story.browser.test.ts` | compared by the G agent | VERIFIED |
| Compatibility | Older documents load and render unchanged; default engine document and goldens unchanged; story does not change the engine document | `migrate.test.ts`, golden tests, `renderer-adapter/test/story.test.ts` | not checked by hand | VWL (automated only) |
| Export | Load blocked during export | `story.browser.test.ts` | covered by that test | VERIFIED |
| Export | Cancel during final flush, late encoder error, fallback recorder | `export-safety.test.ts` (stand-ins) | not run | VWL (automated only) |
| Integration | Phase 1 (anchors, metadata, kind inference, import) | importer and anchor tests | `UI-j-drawio-ports.png`, fixture counts match | VERIFIED |
| Integration | Phase 3 and 3.1 on their own | `simulation/test`, `simulate*.browser.test.ts` | `UI-sim-inspect.png`, `UI-sim-walkthrough.png` | VWL (instant-run cancel not testable; U-11) |
| Integration | Phase 2 together with Phase 3 | `phase2-remediation.browser.test.ts` | `UI-inter-*.png` | VWL after remediation (U-1, H-1, H-2, U-7, U-8 fixed; U-11 open) |
| UI | 360, 390, 768, 1024, 1440 px | `workspace.browser.test.ts` | `UI-<width>-*.png`; no horizontal overflow | VWL (U-4, U-5, U-6, U-9) |
