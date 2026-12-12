# AWS architecture legend

An automatic legend for AWS diagrams. It is a derived view: built from the canonical document on
screen, never stored in it, and rebuilt whenever the document changes (editor add, remove or edit,
import, assistant, simulation). Nothing is persisted.

## Content

`buildAwsLegend(doc)` (`packages/aws-architecture/src/legend.ts`, pure and deterministic) returns
entries `{ kind, id, label, description, count, ... }`. It lists only what the diagram uses; a
document without AWS services or typed containers has no legend.

| kind | One entry per | Source | Sample drawn |
|---|---|---|---|
| `service` | distinct catalogue service used by a node (`node.service`) | `getService` (name, category) and `serviceIcon` (official icon) | the official service icon, unmodified |
| `boundary` | container kind present: AWS Cloud, AWS account, Region, Availability Zone, VPC, Auto Scaling group, generic group | `AWS_GROUP_STYLES` | swatch with the container's border colour, line style and fill, plus the official group icon where the release has one |
| `security` | trust boundary present: public, private and isolated subnet, security group, network ACL | `AWS_GROUP_STYLES` | same swatch; listed here and not again under `boundary` |
| `connection` | connector convention present | `edge.interaction`, `edge.stroke`, `edge.step`, scenario packets | the connector line as the renderer draws it |

Connection conventions: `primary` (solid, synchronous), `secondary` (dotted or dashed,
asynchronous or optional), `response` (dashed grey, open arrowhead), `monitoring` (thin dashed
teal), `dlq` (a connector whose label or target id/label names a dead-letter queue; it wins over
its interaction), `step` (numbered badge), `traffic` (the scenario has packets). The sample line is
the one the connectors are really drawn with (an explicit `async_message` is drawn dotted, an
implicit one keeps its authored stroke).

Ids are stable and unique: `service:aws.ec2`, `boundary:aws.vpc`, `security:aws.security-group`,
`connection:primary`. Order is fixed: services (by category order, then name), boundaries (in
`GROUP_KINDS` order), trust boundaries, connections. `count` is the number of nodes, containers
or connectors the entry stands for.

A service whose icon is missing from the vendored release is listed by name with `iconMissing`
and reported as `aws.legend_missing_icon` by `legendIssues(doc)`; an unknown service id is left
out and reported as `aws.legend_unknown_service`. There is never a generic placeholder box. These
two codes live in `legend.ts` (`AWS_LEGEND_CODES`), not in the frozen `contract.ts`.

## Layout

`layoutLegend(legend, frame, { measure, columns?, compact?, maxHeight?, gap? })` is pure geometry.
It places the legend centred below `frame` (the bounds of everything the diagram draws), with a
28 unit gap, so it can never overlap the architecture. Rows flow down balanced columns; a heading
stays with the first entry after it. Column count: as many as fit the frame's width, no more than
the content needs (about five rows per column), at most 6, and more (up to 8) when `maxHeight`
would otherwise be exceeded. `compact` is `"auto"` by default: compact (smaller icons and type)
above 36 entries. Text is measured with the scene's measure function; long official names lose a
trailing parenthesis ("... (Amazon SNS)") before they are cut with an ellipsis.

## Rendering and framing

`apps/web/src/aws-render.ts`: `AwsScene.legend` holds the entries; `legendLayoutFor(scene,
engineBounds, view)` lays them out below the union of the engine content and the AWS layers
(cached per scene, bounds and compactness); `paintLegend` draws panel, title, headings and
samples in world coordinates as the last step of `paintAwsOverlay`. `contentBounds(engine, aws,
view?)` in `framing.ts` includes the legend when a view is given, so the automatic camera, the
manual view and every export frame it. Hidden legend: bounds are exactly what they were before.

## UI

Build tab, section "Legend" (visible only for AWS diagrams): "Show on diagram" (default on),
"Compact" (defaults to the automatic choice until touched), "Include in exports" (default on), a
summary line and the entry list in collapsible sections. Each entry's sample is drawn on a small
canvas with the same painter (`paintLegendSample`); names use `textContent`. The Export dialog has
a mirrored "Include the AWS legend" checkbox. All controls are native checkboxes and `details`
elements, so they are keyboard accessible. State lasts until the page closes (no storage).

## Exports

- PNG: legend painted by the same code as playback; the image grows by the legend's height.
- SVG: `<g id="aws-legend">` after the services: panel, title, headings, one
  `<g data-legend="<id>">` per entry; icons are `data:image/svg+xml;base64` images; all text is
  escaped; no script, handler or external reference.
- PDF: `apps/web/src/export-pdf.ts`, a hand-written PDF 1.4 writer (no dependency): catalog,
  pages, one page, content stream, one RGB 8-bit image XObject with `FlateDecode`, info
  dictionary (title as UTF-16BE hex string), xref table and trailer. The compressor is injected:
  `CompressionStream("deflate")` in the browser, `node:zlib` in tests. The page is the diagram
  (and legend) size in points (1 diagram unit = 1 point, at most 14400 per side); the raster is
  the PNG render, scaled down if it would exceed 12 megapixels.
- Video: the legend is included only when it is also shown in the preview (the camera plan is made
  for what the preview shows) and "Include the AWS legend" is on.

## Limitations

- The PDF is a raster. Text is not selectable or searchable and shapes are not vector. Vector PDF
  is not implemented.
- A section heading is not repeated when its entries continue in the next column.
- A dead-letter connector is drawn like any other dotted connector by the renderer, so its legend
  sample matches "secondary" and is told apart by its label only.
- Legend icons use the same vendored official icons; the redistribution status in
  `AWS_ICONS.md` section 6 is UNRESOLVED and unchanged by this work.
