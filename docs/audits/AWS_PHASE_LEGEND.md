# AWS legend, PDF export and catalogue check

Verdict: **PASS WITH LIMITATIONS**

Not marked COMPLETE: the owner's licensing gate is still open. `npm run licenses:check` passes
(288 packages, OK) and `node scripts/aws-icons.mjs --check` verifies all 144 icon hashes, but the
commercial redistribution status of the AWS icons is UNRESOLVED (`docs/architecture/AWS_ICONS.md`
section 6) and was not changed. Architecture: `docs/architecture/AWS_LEGEND.md`.

## Requirement check

| Requirement | Result | Evidence |
|---|---|---|
| Legend generated only from what the diagram uses; services, boundaries, connections, trust boundaries | Done | `packages/aws-architecture/src/legend.ts`; fixtures A-E give 11, 17, 12, 13 and 18 entries |
| Pure `buildAwsLegend`, stable order; pure `layoutLegend` outside the diagram, multi-column and compact | Done | unit tests incl. a 60-service diagram (compact, several columns, `maxHeight`, fixed columns, no row overlaps) |
| Drawn in the AWS overlay, included in bounds and camera, not an editable element | Done | `paintLegend`, `legendLayoutFor`, `contentBounds(.., view)`; test: no "legend" in the document |
| UI panel with icons on canvases, show/hide, compact, include in export; no storage | Done | `aws-legend-ui.ts`; browser test (keyboard toggle changes the canvas) |
| SVG, PNG and new PDF export; legend toggle in the Export dialog | Done | `legendSvg`, `exportPdf`, `export-pdf.ts`; unit and browser tests |
| PDF without dependency, PDF 1.4, FlateDecode RGB image, abstract compressor | Done | `buildPdf` tests: header, xref offsets, `/Length`, inflate round trip, `%%EOF`; browser test with the real `CompressionStream` |
| Catalogue completeness (ids, names, categories, asset, release, provenance, category coverage, group icons) | Done, no gaps | `legend.test.ts` "AWS icon catalogue completeness"; `AWS_ICONS.md` section 7 |
| QA validation on fixtures A-E and reference architectures | Done | `apps/web/test/aws-legend.test.ts` (A-E, three-tier Terraform and CloudFormation, serverless CloudFormation) |
| Regeneration after editor add and remove | Done | unit test with `addItem` / `deleteElement`; browser test with the palette and undo |
| Docs | Done | this file, `AWS_LEGEND.md`, `AWS_RENDERING.md`, `AWS_EDITOR.md`, `AWS_ICONS.md` |

## Tests added

- `packages/aws-architecture/test/legend.test.ts` (34): per fixture legend content, no duplicates,
  icons, placement; unknown service; DLQ, monitoring and response classes; 60-service layout;
  catalogue completeness; group icons.
- `apps/web/test/aws-legend.test.ts` (18): reference architectures, bounds and camera, editor
  regeneration, SVG content and safety (no script, handler or external reference, escaping), PDF
  structure and image round trip.
- `apps/web/test/aws-legend.browser.test.ts` (5): panel visibility, entries with painted samples,
  keyboard show/hide, regeneration, PNG/SVG/PDF export with and without the legend.
- `apps/web/test/aws-render.browser.test.ts`: +10 (legend drawn for A-E, light and dark; screenshots
  in `artifacts/aws-screenshots/*-legend.png`).

## Limitations

1. The PDF is a raster (the PNG render); text is not selectable. Vector PDF is not implemented.
2. A section heading is not repeated when its entries continue in the next column.
3. The renderer draws a dead-letter connector like any dotted connector, so its legend sample
   equals "secondary"; only the label differs.
4. Video: the legend is included only while shown in the preview.
5. Reference images for fixtures A-E do not exist; the legend was checked against the documents,
   not against a reference picture.
6. Licensing gate open (above).
