# Phase 2 acceptance — defect register (2026-12-08, `main` at `2fb270a`)

No application code was changed by the acceptance. The entries below are the original findings.

## Status after remediation (2026-12-08, working tree, not committed)

| Status | Defects |
| --- | --- |
| Fixed, each with a browser regression test | I-1, U-1, I-2, H-1, H-2, U-7, U-8, G-1, E-1, I-3, I-6 |
| Fixed as part of the above | ENV-1 (targeted lint and format exclusion) |
| Open, P2 | I-4, I-5, U-4, U-5, U-6 |
| Open, P3 | G-2, G-3, G-5, G-6, G-7, H-3, H-4, I-7, I-8, I-9, U-9, U-10, U-11 |

**Open: P0 0, P1 0, P2 5, P3 13.** Root causes and remaining limits: `PHASE2_REMEDIATION_FINAL_REPORT.md`.

**Counts: P0 2, P1 2, P2 11, P3 14, environment 1.** All are product defects except ENV-1. "Lead" means re-reproduced by the acceptance lead; the rest were reproduced twice by the reporting agent (I-5 and U-4/I-10 are also visible statically). Lead logs: `agents/lead/{verify,rerun}.log`.

Full repro text and evidence per area: `artifacts/phase2_acceptance/findings/{G,H,I,E,UI}.md`; scripts under `agents/`; screenshots under `shots/` (all local, git-ignored).

## P0 — critical

### I-1 — Undo after a source edit restores stale references; the saved JSON is refused (Stage I, Lead)
- Steps: on a Mermaid diagram add a chapter that references Auth Service, add a second chapter; remove Auth Service from the source and Animate; Story tab, Undo; Download JSON; open it.
- Expected: undo history is reconciled or cleared; every download opens.
- Actual: the file fails validation (`unknown node "auth"`) and cannot be animated.
- Evidence: `agents/I/07-repro.mjs`, `shots/I-undo-file-refused.png`.
- Files: `apps/web/src/story-ui.ts` (`setDocument`, `undo`).
- Resolution: clear the undo stack in `setDocument`, or reconcile and validate the story that Undo restores.
- Severity: P0 (data loss). The saved JSON is the only way to keep a story, and this one is refused without any warning at save time. Mitigation, confirmed in the browser: animating again in the same session repairs the in-memory story, and the next download opens. The trigger is narrow.

### U-1 — Story edits are silently replaced after a simulation round trip (Integration I and Phase 3, Lead)
- Severity: P0 (data loss). The edits are discarded without a message or Undo; only an earlier download keeps them. It needs a source that carries a story.
- Steps: animate a JSON document that has a `story`; rename a chapter; Simulate, Run instantly, Back to editing; Animate again. Live Start, Pause, Reset, Animate does the same.
- Expected: the edit is kept, as it is without the simulation.
- Actual: the source title returns, Undo is disabled, no message.
- Evidence: `agents/UI/repro.mjs`.
- Files: `apps/web/src/main.ts` (`restore()` passes no source story), `story-ui.ts` (`fromSource` is then cleared).
- Resolution: `setDocument` must never clear `fromSource` when no source story is passed, on any path (`show()` for the simulation document as well as `restore()`). Test both the instant and the live path.

## P1 — major

### I-2 — Source edits silently move connector references to other connectors (Stage I, Lead)
- Steps: generate an outline for a Mermaid diagram; insert one connection line at the top of the source; Animate.
- Expected: references follow the same connector, or are removed and reported.
- Actual: chapters outline different connectors (for example `gw->auth` becomes `client->gw`); no message.
- Evidence: `agents/I/12-outline.mjs`, `shots/I-stale-ch3.png`.
- Files: `packages/renderer-adapter/src/story.ts` (`reconcileStory` matches ids only; importer edge ids are positional).
- Resolution: match referenced connectors by endpoints and label, and drop and report mismatches.
- Note: the I report lists id reuse as a limitation. In practice any inserted or removed Mermaid line triggers it, and the story then explains the wrong path.

### H-1 (= U-2) — Wrong theme after leaving a simulation, including in the exported video (H and Phase 3, Lead)
- Steps: Run instantly; set the theme to Light; Back to editing (also live Start, switch, Reset).
- Expected: the canvas and the export use Light.
- Actual: the canvas stays dark while the selector, saved JSON and export dialog say Light, and the exported video is dark.
- Evidence: `shots/H-sim-exit-stale-1.png`, `H-sim-exit-video-frame.png`.
- Files: `apps/web/src/main.ts` (`restore()`).
- Resolution: rebuild the document with the current style before reloading it.
- Severity: P1, theme and export materially wrong. Choosing a theme again repairs it.

## P2 — moderate

| ID | Stage | Steps | Expected / actual | Files and resolution | Evidence |
| --- | --- | --- | --- | --- | --- |
| H-2 (= U-3), Lead | H × Phase 3.1 | Start live run; Pause; change theme; Resume | Overlay stays / packets, badges and selection ring disappear for the rest of the run | `main.ts` `applyStyle`, `player.ts` `load`: restore `player.layer` | `shots/H-live-before-1.png`, `H-live-after-resume-1.png` |
| G-1 | G | Animate overlap; break the source; Animate; Diagnostics, Separate | Findings marked stale / old fix buttons work and the header changes to "Valid" while the source is broken | `main.ts` `run`, `fixLayout`, `undoFix`: disable while stale | `shots/G-stale-after-fix-1.png` |
| U-7 (= G-4), Lead | G × Phase 3 | Run instantly; Diagnostics, Separate or Show | Disabled or explained / nothing happens, no message | `main.ts` `fixLayout`: hide buttons while simulating | `shots/UI-inter-B-fix-noop-during-sim.png` |
| U-8 | I × Phase 3.1 | Explain story on; Simulate, Start; Preview story | Story suspended / captions cover the live run; preview cannot be paused | Suspend story mode while a live run owns the canvas | `shots/UI-inter-D2-preview-during-live.png` |
| E-1, Lead | Export | Preview chapter; open Export | Whole-story figures / shows 5 s, 151 frames; the file is the full story | `main.ts` open export: end the preview first | `shots/I-export-info-preview-run1.png` |
| I-3, Lead | I | Add timed highlight late in a chapter; shorten the chapter | Chapter outlines remain / `highlights: []` removes all outlines | `story.ts` `resizeChapter`: delete the empty key | `shots/I-resize-highlights-run2.png` |
| I-4 | I | Tall `flowchart TD`, generated outline, last response chapter | Focused component readable / bottom caption covers the highlighted database | Reserve caption bands in story framing (`overlay.ts`, `story.ts`) | `shots/I-tall-ch6.png` |
| I-5 | I | Open Story tab | Story title and description editable / no controls | `index.html`, `story-ui.ts`: add two fields | `findings/I.md` |
| U-4 (= I-10), Lead | I | Generate outline; Tab into Description | Styled fields with focus ring / textareas have no border or focus outline, 50 px gutter padding | `styles.css`: scope textarea rules to `#source` | `shots/UI-a11y-description-focused.png` |
| U-5 | UI | 1024 or 1440 px, diagram with warnings | Diagnostics count visible / badge clipped off the sidebar | `styles.css` side tabs | `shots/UI-1440-3-story.png` |
| U-6 | UI | 360 or 390 px, Preview story | Chapter heading readable / canvas toolbar covers it | `overlay.ts` heading position or toolbar CSS | `shots/UI-360-5-playback.png` |

## P2 severity reasons and unconfirmed observations

- G-1 stays P2: it needs a failed animate, the source is untouched and the next successful animate corrects the panel.
- I-3 stays P2: it needs a late timed highlight plus shortening, and Undo recovers it.
- I-4 stays P2: it depends on the layout, and the author can move the caption.
- Unconfirmed (seen once, not filed): the findings list is not refreshed on entering a simulation result until the theme or dim changes; an imported Mermaid subgraph was not drawn in the themes tried.
- Not a defect: Download JSON during a simulation saves a separate `…-simulation-1` file holding the simulated run, without the authored story. The authored story stays in the page. No message says so.

## P3 — minor

| ID | Stage | Summary (steps in `findings/`) | Resolution |
| --- | --- | --- | --- |
| G-2 | G | 20-per-code cap not shown; counts understate | Show "+N more" |
| G-3 | G | Show on diagram, then another diagram, leaves auto camera off | Restore the switch |
| G-5 | G | Visible label collisions missed without `labelPos` (documented) | Assume the default label position |
| G-6 | G | Highlight of diagonal straight connectors runs into the components | Clip to borders |
| G-7 | G | Fix collapses Suggestions and loses focus; "1 warnings" | Keep open state; pluralise |
| H-3 | H | Theme or dim change resets zoom and pan | Preserve the view |
| H-4 | H | A file saved with the default look does not reset theme or dim (may be intended) | Decide and document |
| I-6 (Lead) | I | "Add caption" on a chapter under 0.5 s throws an uncaught error | Guard the empty case |
| I-7 (Lead) | I | Selection does not follow its chapter after delete, move or undo | Select by id |
| I-8 | I | Chapter preview is labelled "1 / 1" | Keep the real number |
| I-9 | I | Out-of-range input is silently coerced; vague messages | Name the field and reason |
| U-9 | UI | Footer licence link covered at 860 px and below (age not checked) | Let body rows size to content |
| U-10 | UI | Focus lost after deleting a chapter | Move focus to a neighbour |
| U-11 | UI | "Running live" status remains after loading another diagram | Reset the status |

## Environment

### ENV-1 — `npm run ci` fails at lint on this machine (Lead)
- `eslint .` reports 4 errors in `.github/modernize/.runtime/agent-hooks/guardModernizeDelegation.mjs`, and Prettier flags the same file.
- The folder is untracked, ignored by its own `.gitignore`, and dated 2026-12-07/08; it appears to be written by another tool. It is not part of ArchFlow and was left in place.
- With it excluded, lint and format pass. Resolution: remove the folder, or add `.github/modernize/**` to the ESLint ignores and `.prettierignore`. A clean CI checkout would not contain it.
