# AWS Phase 2: visual editor audit

Verdict: **PASS WITH LIMITATIONS**

All eight requested features are implemented and tested; the limitations below are real and listed so the owner can decide on
follow-ups. Architecture: `docs/architecture/AWS_EDITOR.md`.

## Requirement check

| # | Requirement | Result | Evidence |
|---|---|---|---|
| 1 | Palette by category with search, real icons | Done | `aws-palette-model.ts`, `aws-palette.ts`; unit tests (sections, ranked search, bound); browser test checks icon canvases are painted and no `<img>`/`<svg>` in the palette |
| 2 | Drag and drop onto the canvas | Done, native drag not exercised | browser test dispatches `DragEvent`s with a `DataTransfer` on the real canvas (headless Chrome cannot start a native drag) |
| 3 | Container-aware placement, clear rejection | Done | `addItem`/`checkPlacement`/`moveElement` use `validateCanonical` + `validateAwsHierarchy` on a trial copy; 28 model tests (VPC top level, subnet in Region, EC2 outside VPC, DynamoDB in subnet, Route 53 in Region, cycles); browser test: refused drop leaves the document unchanged with a message naming "Region" |
| 4 | Inspector | Done | service, label, subtitle, container, X/Y, settings within `CONFIG_LIMITS`, container kind, connector label/step; `checkConfigEntries` tests every limit |
| 5 | Auto-layout with manual overrides | Done | `autoLayout(doc, pinned)` over `layoutAws({ keep })`; test: pinned position survives, unknown pinned ids ignored |
| 6 | Undo/redo | Done | `EditorHistory` unit tests; browser test with buttons and Ctrl+Z/Ctrl+Y |
| 7 | Canonical pipeline, no silent overwrite | Done | confirmation panel before the first change; every edit goes through `prepare`; failed edits are rolled back; "Discard changes" restores the original source (browser test) |
| 8 | Keyboard accessible, CSP-safe | Done | add with Enter, outline list, arrow nudge, Delete, Ctrl+Z/Y exercised in the browser test; no inline styles/scripts, text via `textContent`, no network |

## Tests

- `apps/web/test/aws-editor-model.test.ts` (28) and `aws-editor-hit.test.ts` (13): unit project, Node only.
- `apps/web/test/aws-editor.browser.test.ts` (8): production build served with the real CSP; confirmation, start, palette and search,
  refused and accepted VPC drop, undo/redo (buttons and keys), keyboard add + inspector rename + settings, arrow move + Delete, discard.
  The browser test also asserts there are no console errors or CSP violations.

## Limitations (honest)

1. **Native drag and drop is not tested.** Drag events are synthesised. Real mouse drags from the palette and HTML5 drag and drop
   itself are standard, but no human or native-input test was done. Touch screens do not fire HTML5 drag events; there the palette
   works through tap/click (adds to the selected container).
2. **Every edit re-runs the whole pipeline and restarts playback.** An edit takes the same time as pressing Animate (a fraction of a
   second to about a second on large diagrams). While dragging, only a ghost rectangle is shown, not a live engine preview.
3. **The scenario is not kept.** Editing replaces the source by canonical JSON without `scenario`, so the scenario is generated again
   (the confirmation says so). A hand-written scenario, and any presentation settings stored in the source, are lost on editing
   (Discard restores them). The story is kept only while it is still valid.
4. **An edit that leaves the diagram unanimatable is refused**, for example deleting the last connector (the scenario synthesiser
   needs at least one). The reason is shown.
5. **Connectors are selected from the Elements list or a component's connector list, not by clicking on the canvas**, and connector
   routing/waypoints cannot be edited by dragging.
6. **Containers are grabbed by their header band** so that the body can still pan the zoomed view; clicking the body selects it.
   Moving a container moves everything inside it.
7. **Deleting a container keeps its contents** and hands them to the parent, which can create placement warnings that the AWS
   panel then reports; it does not delete contents.
8. **Pins (manual-position set) are per session**: positions persist in the document, the "do not move" marks do not. After a new
   session `Tidy up` treats everything as movable.
9. **One canvas layer slot**: the selection outline and drag ghost use `Player.layer`, which the Simulate tab also uses; switching
   to Simulate hides the selection until the next interaction. Selection outlines are not drawn in exports (by design).
10. A single edit rejected for a placement warning is stricter than the validator (which only warns): the editor will not create a
    placement warning, but documents that already have them can still be edited and exported.
11. Not checked: screen-reader behaviour beyond the live region and native controls, dark-theme appearance of the palette, very
    large diagrams (near the 500-node limit) for edit latency.

## Files

New: `apps/web/src/aws-editor.ts`, `aws-editor-model.ts`, `aws-editor-hit.ts`, `aws-editor-history.ts`, `aws-palette.ts`,
`aws-palette-model.ts`; tests `aws-editor-model.test.ts`, `aws-editor-hit.test.ts`, `aws-editor.browser.test.ts`; docs `AWS_EDITOR.md`
and this file. Edited (minimal): `apps/web/index.html` (Build tab and pane), `apps/web/src/styles.css` (appended block),
`apps/web/src/main.ts` ("build" in `SIDE_TABS`, import, `awsEditorHost` ~50 lines, one `createAwsEditor` call).
