# Phase 2 acceptance — visual and responsive QA (2026-12-08)

All paths are relative to `artifacts/phase2_acceptance/shots/` (local, git-ignored; no golden file was touched).

## Requested screenshots

| View | File | What it shows |
| --- | --- | --- |
| Main editor | `00-editor-1440.png` | Default load |
| Diagnostics with real issues | `UI-1440-2-diag.png`, `G-overlap-show.png` | Overlap, title overflow and contrast findings; focused components outlined |
| Corrected architecture | `G-rich-before.png`, `G-rich-after.png` | Before and after fixes |
| Each theme | `H-aws-alb-{default,light,dark,blueprint,high-contrast,midnight,mono}.png` | Same instant in all themes. Default and Dark look identical (documented) |
| Story chapter editor and playback | `I-ch3-mid.png` | Chapter list, heading, caption, highlighted gateway and auth service |
| Captions and camera | `I-ch1-mid.png` … `I-ch6-mid.png`, `I-trans-*.png` | Chapter framing and transitions |
| Preview against export | `E-sheet-midnight.png`, `E-sheet-default-1.png` | Preview and decoded video side by side |
| Export dialog | `UI-1440-7-export.png` | Export settings |

## Responsive layouts

| Width | Horizontal overflow | Problems |
| --- | --- | --- |
| 360 | none | Toolbar covers the story heading (U-6, `UI-360-5-playback.png`); footer link covered (U-9) |
| 390 | none | U-6, U-9 |
| 768 | none | U-9 |
| 1024 | none | Diagnostics badge clipped (U-5); the timeline is narrow (166 px) but works |
| 1440 | none | U-5 |

Theme popover and export dialog stay inside the viewport at every width. The smallest canvas was 360×381 px.

## Visual findings

- Highlights, camera targets and captions are correct and readable on wide diagrams. A callout caption can touch a neighbouring component (`I-ch3-mid.png`, and chapter 3 in portrait export).
- On a tall diagram a bottom caption completely hides the highlighted component (I-4, `I-tall-ch6.png`).
- Story editor textareas look like loose text, without border or focus ring (U-4, `I-ch3-mid.png`).
- After leaving a simulation the canvas can show a theme other than the selected one (H-1).
- Light theme: packet labels on the engine's dark chip are hard to read, and the app reports it. This is the owner decision still open from the H report, as are the subtitle warnings on the Default theme.
- Dimmed components are very faint and are not covered by the contrast check.
- Portrait export of a wide diagram looks small in overview chapters; the menu says so.
- Observation, not filed: an imported Mermaid subgraph was not drawn in the themes tried, although it can be a camera target. Not investigated.

## Accessibility basics

Controls on the Story, Diagnostics, Simulate and theme panels have labels; tab order and Escape work. Failures: textarea focus visibility (U-4) and focus loss (G-7, U-10). Screen readers were not tested.
