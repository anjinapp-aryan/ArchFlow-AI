# Phase 2 G — geometry diagnostics

**Status: PASS WITH LIMITATIONS**

## What was built

- `apps/web/src/geometry.ts`: pure `analyzeGeometry(doc, { measureTitle })`. Each finding has a stable `id` (code plus element ids), `code`, `severity`, `message`, `suggestion`, `nodes`, `edges`, an optional rectangle and an optional fix.
- `apps/web/src/geometry-fix.ts`: pure `applyGeometryFix`.
- `apps/web/src/quality-ui.ts`: "Layout and readability" in the Diagnostics tab: counts, grouping by severity, "Show on diagram", fix buttons, undo.
- `packages/renderer-adapter/src/route.ts`: `drawnPath`, the connector route including anchors and ports, also used for highlights. `adapt.ts` was not changed.

## Rules

| Code (`layout.`) | Severity | Rule | Fix |
| --- | --- | --- | --- |
| `invalid_geometry` | error / warning | non-finite or non-positive geometry; connector under 1 px or an off-axis orthogonal segment | |
| `missing_endpoint` | error | unknown end or self loop | |
| `node_outside_canvas` | info | negative x or y (there is no canvas size; this is the definition used) | Move into view |
| `node_overlap` | warning | areas overlap; touching does not count | Separate |
| `label_overlap` | warning | connector label on a component or another label | |
| `edge_through_node` | warning | exact route enters a component | |
| `excessive_crossings` | warning | more than max(10, 0.5 × connectors) | |
| `long_connector` | info | over 600 px and over 3 × the median | |
| `tight_spacing` | info | gap under 12 px | |
| `misaligned` | info | connected components off centre by 1 to 6 px | Align |
| `text_overflow` | warning | title does not fit at the minimum size | |

At most 20 findings per code.

## Safety of fixes

A fix never changes connector ends, direction, style, anchors, labels, component kinds or scenario events other than note positions. "Move into view" translates the whole diagram. "Separate" and "Align" move one component. A fix is refused when the result is invalid, the problem remains, or a new warning or error appears. The source text is never rewritten: the fix applies to the animated document and the JSON download, is re-applied when the same source is animated again, and can be undone.

## Tests

`geometry.test.ts` and `geometry-fix.test.ts` (29 tests): positive and near-miss cases per rule, stable ids and ordering, semantic invariants of fixes, built-in samples without errors. `story.browser.test.ts` covers list, focus, fix, download and undo in the production build.

Built-in samples: no errors; `drawio-real` has one `text_overflow` warning and `puml-component` one `misaligned` suggestion. Neither was checked by eye.

## Limitations

- Curved connectors, and orthogonal ones without bend points, are skipped by the through-component, label and crossing rules.
- Label sizes are estimates; labels are checked only when they have an anchor position. A label lying on another connector's line is not reported.
- Group titles, notes, state badges and packet labels are not checked.
- The fixes never reroute a connector, so crowded diagrams may be refused.
- An overlap also appears in the source messages above (the validator's own warning).
- Findings are recomputed after animate, theme change, fix and undo, not on each keystroke.
- Thresholds are judgement calls and may need tuning on real diagrams.
