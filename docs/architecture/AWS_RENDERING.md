# AWS rendering and image export

How typed AWS diagrams (canonical minor 6: `group.kind`, `node.service`, `edge.step`) are drawn, in
playback, video, PNG and SVG. Where this document and the code disagree, the code is right.

## Layers

The engine has no containers and no image primitive, and the pinned engine is not patched. ArchFlow
therefore adds two canvas layers around the unchanged engine frame:

```
background ─► underlay: typed containers (fill, border, group icon)   [paintFrame `underlay` hook]
           ─► engine display list: connectors, packets, notes, glow rings
           ─► overlay: container labels, service tiles (icon + label + state badge), step badges
           ─► story overlay, live layer, highlights (unchanged)
```

- `packages/engine-host/src/painter.ts`: `Framing.underlay?(ctx, k)` is called after the world
  transform is set and before the display list. Omitted, nothing changes (the pixel-parity test
  against the upstream player stays at 0 differing bytes).
- `packages/renderer-adapter/src/aws.ts`: `typedContainers`, `serviceNodeStyle`, `hasTypedContent`.
  Plain groups stay flattened. Typed groups with a frame are drawn by ArchFlow, so
  `info.groups_flattened` counts only the groups nobody draws.
- A service node keeps its canonical rectangle in the engine (connectors and packets attach to it)
  but has an empty title, subtitle `" "`, no glyph, no shadow, and fill, stroke and accent in the
  colour it sits on (`AdaptOptions.serviceSurface`). In the normal state nothing generic shows. A
  state change tints and rings the box (the engine's own colours), dimming fades it, effects move
  it. The overlay reads the box (matched by its unique corner radius 7.25) back from the display
  list and gives the icon tile the same opacity and transform, so dim, effects and failures work.
  Documents without `service` and `kind` produce byte-identical engine documents (pinned by
  `packages/renderer-adapter/test/aws.test.ts`, hashes recorded at commit d2c94f0).
- `apps/web/src/aws-render.ts`: pure geometry (`layoutAwsScene`), icon decoding, painting. Icons are
  the vendored official SVGs, unmodified, decoded once through `Image` from a `data:` URL, drawn with
  their aspect ratio (dark-background variants on dark looks). `createAwsScene(...).ready` resolves
  when all are decoded; the player does not paint and export does not start before that.
- Look: light or dark follows the animation theme's background, or the "AWS style" selector (Follow
  the theme / Light / Dark). Container colours come from `AWS_GROUP_STYLES`.
- Framing (`framing.ts` `contentBounds`) includes container frames, labels and badges; playback, the
  automatic camera, video and image export all use it.

## Tile and badge geometry

- Service tile: official icon `min(48, w, h)` px centred at the top of the node rectangle; label
  12 px, wrapped to two lines, centred below with a halo in the colour beneath; subtitle 10.5 px.
- Container: 1.25 px border (solid, dashed or dotted), optional fill, 32 px group icon top-left,
  label 12.5 px beside it (centred for Availability Zone and Auto Scaling group styles).
- Step badge: dark (light look) or white (dark look) circle, radius 10. On an unlabelled connector
  at its midpoint; on a labelled one beside a horizontal connector (opposite the label) or before
  the label along a vertical one.

## Export

`apps/web/src/export-image.ts`, buttons "PNG" and "SVG" in the Export dialog (current frame, whole
diagram, no manual zoom or camera):

- PNG: `OffscreenCanvas` with the same `paintFrame` + overlay as playback, 2 px per diagram unit,
  longest side capped at 8192.
- SVG: serialisation of the display list (rect, ellipse, path, arc and text items, with the
  painter's shadow/glow/dash/clip/transform semantics) followed by containers, tiles and badges.
  Icons are `<image href="data:image/svg+xml;base64,...">` with preserved aspect ratio. Output is a
  Blob; no script, no event handler, no external reference, never inserted into the DOM.

## Pipeline

`pipeline.ts` runs `layoutAws` when a typed container has no frame or service nodes overlap
(`needsAwsLayout`), then `validateAwsHierarchy`: errors block rendering with the normal error UI,
warnings are listed with the others, and `info.aws_layout` records an automatic layout.

## Tests

- `apps/web/test/aws-render.test.ts` (Node): fixtures A-E through the pipeline, tile/frame/badge
  counts, label overlap, SVG structure.
- `apps/web/test/aws-render.browser.test.ts` (real engine, headless Chrome): every icon drawn,
  container border colours, no overlapping labels, PNG size, SVG parsed by `DOMParser`; screenshots
  of A-E (light, dark) go to `artifacts/aws-screenshots/`.

## Known limitation

Layout tiles are 120 x 96 while the icon is 48 px wide, so connectors end at the tile edge, up to
36 px from the icon. Making the engine node the icon box needs the layout to keep connector ends
within the icon's span; not done to keep geometry consistent across camera, labels and highlights.

## Legend and PDF export

The automatic AWS legend is laid out below the diagram (`legendLayoutFor`), included in
`contentBounds` when visible, painted at the end of `paintAwsOverlay` and serialised by
`legendSvg` in SVG exports. The Export dialog also has a "PDF" button: a raster PDF written by
`apps/web/src/export-pdf.ts` without any library (vector PDF is not implemented). See
`AWS_LEGEND.md`.
