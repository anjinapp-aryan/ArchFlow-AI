# Phase 2 remediation — baseline (2026-12-08)

Baseline: `main` at `d4b841f`, working tree clean. Defect descriptions and reproduction steps are
those of `PHASE2_DEFECT_REGISTER.md`; root causes below were confirmed by reading the code.

| ID | Reproduction (short) | Root cause | Modules | Minimal fix |
| --- | --- | --- | --- | --- |
| I-1 | Remove a referenced component, Animate, Story Undo, Download, open | Undo snapshots are not reconciled with the new diagram | `story-ui.ts` | Keep each snapshot with the diagram it refers to; reconcile when restored |
| U-1 | Story source, rename chapter, simulate, back, Animate | Simulation views pass through the authored story editor; `restore()` clears the remembered source story | `story-ui.ts`, `main.ts` | Set the authored editor state aside during simulation; never clear the source story |
| I-2 | Insert a Mermaid line above, Animate | Importer connector ids are positional; `reconcileStory` matches ids only | `renderer-adapter/src/story.ts` | Match connectors by endpoints and label; report the rest |
| H-1 | Simulate, change theme, back | `restore()` reloads the engine document built with the old style | `main.ts` | Restyle before reloading |
| H-2 | Live run, change theme | `player.load` clears the overlay layer | `main.ts` | Keep the layer across restyle |
| U-7 | Simulation result, Diagnostics buttons | Findings belong to the edited document; fixes return early | `main.ts`, `quality-ui.ts` | Recompute findings; replace fix buttons with an explanation |
| U-8 | Live run, Preview story | Story controls stay active | `story-ui.ts`, `main.ts` | Pause story controls during a live run |
| G-1 | Break source, Animate, Separate | Stale findings keep working buttons | `main.ts`, `quality-ui.ts` | No action buttons while stale |
| E-1 | Preview chapter, open Export | Dialog reads the one-chapter preview | `main.ts` | End the preview before filling the dialog |
| I-3 | Late timed highlight, shorten chapter | `resizeChapter` leaves `highlights: []` | `story.ts` | Delete empty keys |
| I-6 | Add caption on a chapter under 0.5 s | `addCaption` reads an absent last caption | `story-ui.ts` | Guard and explain |
| ENV-1 | `npm run lint` | `.github/modernize/.runtime/` (another tool's untracked files) is not excluded | lint configs | Exclude `.github/modernize` only |

Existing tests: `packages/renderer-adapter/test/story.test.ts`, `apps/web/test/{story,themes,
simulate,simulate-live}.browser.test.ts`. None combines stories or themes with simulation, or edits
the source after a story was authored.

## Ownership and coordination

Nearly every defect lands in `main.ts`, `story-ui.ts` or `story.ts`, so splitting implementation
across agents A–D would mean concurrent edits to shared files, which the mission forbids. The lead
implements all fixes; one independent QA agent (E) reviews the diff afterwards, read-only.

## Regression risks

Walkthrough stories of simulation runs, story retention when switching examples, layout-fix undo,
theme restore from saved JSON, and video export following the story.
