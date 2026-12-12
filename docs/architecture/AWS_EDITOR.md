# AWS visual editor (Build tab)

Files: `apps/web/src/aws-editor-model.ts`, `aws-editor-hit.ts`, `aws-editor-history.ts`, `aws-palette-model.ts` (pure, tested in
Node) and `aws-editor.ts`, `aws-palette.ts` (DOM). The host glue is `awsEditorHost` in `main.ts` (about 50 lines). Markup is the
`pane-build` section of `index.html`; styles are the "AWS visual editor" block at the end of `styles.css`.

## What it does

- **Palette** (`aws-palette-model.ts`, `aws-palette.ts`): "Containers" (Cloud, Account, Region, VPC, AZ, three subnet kinds, Auto
  Scaling group, security group, network ACL, generic) and one section per catalogue category (`listServicesByCategory`). Search uses
  `searchServices` (ranked, at most 40 results). Every entry is a button with the official icon (`serviceIcon` / `groupIcon`) drawn
  unmodified on a small `<canvas>` the first time its section opens; no `<img>`/SVG DOM, names via `textContent`.
- **Adding**: drag an entry onto the canvas (HTML5 drag and drop, drag type `application/x-archflow-aws-palette`), or click / Enter on
  an entry to add it to the selected container (top level when nothing is selected).
- **Container-aware placement**: the drop target is the innermost container frame under the pointer (`innermostGroup`). The edit is
  built on a copy of the document and accepted only when `validateCanonical` passes and the copy has no AWS issue the original did
  not have: every `AWS_ERROR_CODES` error and the four placement warnings (`aws.vpc_service_outside_vpc`,
  `aws.global_service_in_region`, `aws.regional_service_in_subnet`, `aws.service_bad_parent`). `aws.single_az` and
  `aws.typed_group_without_frame` stay advisory so a VPC can be built one zone at a time. While dragging, the target container is
  outlined green (allowed) or red (refused) and the status line says why, for example "VPC ... is not inside a Region ... A VPC can only
  be placed in: Region." A refused drop changes nothing. The same gate applies to moving, re-parenting, changing a service and changing
  a container kind.
- **Placement and growth**: a new element is centred on the drop point, clamped into the container's inner area and moved to the
  nearest free spot (`findFreeSpot`, deterministic ring search). Container frames then grow to contain it using
  `layoutAws(doc, { keep: all ids })`, which keeps every existing position and only grows frames.
- **Manual positions**: elements the user placed, dragged, nudged or positioned are "pinned". `Tidy up` runs
  `layoutAws(doc, { keep: pinned })`; `Re-layout all` runs it with an empty set and clears the pins. Pins are part of the undo
  snapshot; they are not saved in the document (positions are).
- **Moving**: drag a component, or a container by its header band (the body of a container stays free for panning the zoomed view).
  The drop container under the pointer becomes the new parent when it differs (rules above). Arrow keys nudge the selection by 8 px
  (Shift 40 px); presses are collected and applied as one edit after 400 ms. The inspector has X/Y fields and a Container select.
- **Inspector** (component, container, connector): service (select grouped by category), label, subtitle, container, X/Y, settings
  (`node.config` rows checked against `CONFIG_LIMITS`: 24 entries, key `[A-Za-z0-9_.-]{1,48}`, value at most 120 characters; known
  keys of the service are offered in a datalist), container kind, connector label and step badge (1-99), connections list with
  "Connect to", Delete.
- **Undo / redo**: `EditorHistory` keeps immutable whole-document snapshots (up to 100). Buttons, Ctrl+Z, Ctrl+Y, Ctrl+Shift+Z.
  Undo and redo re-apply the snapshot through the pipeline.
- **Keyboard**: Tab through palette and panel; Up/Down move between palette entries; Enter/Space adds; the "Elements" list selects
  any component, container or connector; on the canvas arrows move, Delete removes, Enter jumps to the inspector, Escape deselects.
  Status messages go to an `aria-live` region.

## Never silently overwriting

Starting is explicit: "Edit current diagram" or "New AWS diagram" first shows what will be replaced (counts, that the Diagram source
becomes generated ArchFlow JSON, that the scenario is generated again) and waits for "Start editing". The source before editing is
remembered; "Discard changes" restores it, "Done" keeps the result. Every edit is applied through `host.apply`, i.e. the normal path
(`restoreSnapshot` of the JSON source, then `run` = `prepare`: schema validation, AWS layout and hierarchy checks, scenario synthesis,
engine). If the pipeline refuses an edit the previous source is restored and the user is told. If the source text is changed outside
the editor (typing in the Diagram tab, the assistant), the session ends instead of overwriting that change.

## Canvas interaction

`AwsEditor` registers capture-phase listeners on `#canvas` that only act while a session is open and the Build tab is visible:
pointer down/move/up (select and move), click (select; replaces play/pause), keydown, dragover/drop. The selection outline and the
drag ghost are painted through `Player.layer` (playback only; never exported). `Player.load` clears that layer, so the editor repaints
after every apply; the Simulate tab uses the same single slot.

## Known limits

See `docs/audits/AWS_PHASE2_EDITOR.md`.

## Legend section

The Build tab also holds the "Legend" section (`apps/web/src/aws-legend-ui.ts`): the entries of the
legend derived from the diagram being edited, with "Show on diagram", "Compact" and "Include in
exports". The list is rebuilt after every editor change because each edit goes through the normal
pipeline and `Player.setCameraDocument` rebuilds the scene; the legend is not an element of the
canonical document and cannot be selected or edited on the canvas. See `AWS_LEGEND.md`.
