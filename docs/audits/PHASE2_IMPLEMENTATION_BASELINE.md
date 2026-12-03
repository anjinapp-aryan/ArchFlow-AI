# Phase 2 — implementation baseline (2026-12-03)

Recorded before any Phase 2 change.

## Repository state

- Branch `main`, commit `05c4b1e`, working tree clean. A1, A2 and A3 are part of this history.
- Canonical schema `archflow/canonical@1`, minor 3.

## Baseline checks

`npm run ci`, exit 0: 60 test files passed and 1 skipped; 955 tests passed and 1 skipped; licences OK (287 packages, 5 exceptions). This matches the figures in the authorization.

Importer bundle: 61,716 bytes gzip (budget 64,000). Web application bundle built from `05c4b1e`: 121,180 bytes gzip.

## What already existed

| Area | Existing | Where |
| --- | --- | --- |
| Geometry | Validator warnings `geometry.nodes_overlap` and `geometry.node_outside_group`; errors for unknown references and self loops | `canonical-model/src/rules.ts` |
| Geometry | Route, label and crossing checks, used only by tests; title-fit rule | `apps/web/test/routing-report.ts`, `visual-qa.test.ts` |
| Geometry | Diagnostics list with "Show on diagram" and highlight | `apps/web/src/main.ts`, `locate.ts`, `player.ts` |
| Themes | Default, Light, Dark, Blueprint, High contrast; live restyle; same look in export | `renderer-adapter/src/themes.ts` |
| Themes | WCAG contrast functions, used only by tests. The theme was not saved anywhere | `themes.ts` |
| Story | No story, chapter or caption concept. Notes, a deterministic camera planner and an application-owned clock | `camera.ts`, `player.ts`, `export.ts` |
| LLM | One typed line (3 to 300 characters) to instructions; cannot accept a diagram | `packages/llm-instructions` |
| Export | WebCodecs with `webm-muxer` and `mp4-muxer`, progress, cancel, MediaRecorder fallback | `apps/web/src/export.ts` |

## Missing

Product-side geometry diagnostics and fixes; contrast warnings; Midnight and Monochrome themes; theme persistence; the whole of story mode.

## Reuse decisions

No new dependency. Reused: the routing and title-fit checks, the adapter's anchor routing, `contrastRatio`, the engine's design-system mechanism, `CameraPlan` and `cameraBoundsAt`, the player clock, the painter's world mapping and the existing highlight drawing.

## Risks and constraints identified

- A schema change raises the minor version; older deployed builds refuse newer minors.
- Default theme output is covered by mandatory goldens and must stay byte-identical.
- The importer bundle includes the validator, so schema additions cost budget.
- Several engine colours (packet label chip, note cards, timer text) cannot be changed by a theme.
- `CLAUDE.md` says the page uses no storage, but interface preferences already use `localStorage`. Nothing new was added to it.
- An export used the live engine, so loading another diagram during an export could corrupt the video.
