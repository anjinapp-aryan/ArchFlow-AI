# AWS importer bundle split

Owner decision (2026-12-12): the AWS importer code moves into a separate, lazily loaded bundle; the `diagrams` and `infra` budgets stay at exactly 64,000 B gzip.

## Before and after (gzip bytes)

| Bundle | Before | After | Budget |
| --- | --- | --- | --- |
| diagrams (draw.io, Mermaid, PlantUML) | 64,294 (over) | 63,711 | < 64,000 (unchanged) |
| infra (Terraform, Kubernetes, Compose, OpenAPI, yaml) | 82,412 (over) | 63,645 | < 64,000 (unchanged) |
| AWS importer (new, lazy) | n/a (inline in the two above) | 20,007 | <= 21,008 (measured + 5%, approved 2026-12-12) |
| API Worker, raw / gzip | 1,153,839 / 301,858 (via validate -> icons) | 619,722 (605 KB) / 144,739 | Cloudflare Workers free plan: 3 MB compressed script size |

The Worker "before" is the same source with `validate.ts` importing `icons.ts` again (rebuilt for comparison); the QA report's figure was about 1089 KB / 292 KB gzip, the older baseline about 430 KB. The remaining growth over 430 KB is the AWS catalogue and rules the assistant legitimately uses. At 145 KB gzip the Worker is far below the free plan limit, with no paid plan and no new dependencies.

## What moved

- `infra/cloudformation.ts` -> `aws/cloudformation.ts`.
- draw.io `AWS4_SERVICES` (icon -> service id) and the `aws4 *` rows of the icon -> kind table (`kinds.ts`) -> `aws/drawio-icons.ts`.
- Terraform: the `aws_*` plumbing regular expression -> `aws/terraform-plumbing.ts`; `serviceForTerraform` (catalogue) is called through the hooks.
- The catalogue is imported from `@archflow/aws-architecture/catalog` (new subpath export), never from the package index, so icons, layout and fixtures are not pulled in.
- `aws-architecture`: `validate.ts` checks icon keys through `icon-keys.ts` (generated `icon-keys.generated.json`, checked by `node scripts/aws-icons.mjs --check` and a unit test) instead of `icons.ts`; browser behaviour is identical.

## How bundles are measured

`test/bundles.ts`: diagrams and all are minified IIFEs with `aws/index.ts` replaced by an empty stub (infra = all - diagrams, as since Phase 4); the AWS bundle is the code reachable only through the dynamic import in an ESM, code-split build of `index.ts`. Shared code (YAML parser, graph builder) is counted in the always-loaded bundle.

## Tests

- `browser.browser.test.ts`: three budgets, plus the byte-identical browser/Node comparison (the full IIFE inlines the dynamic import).
- `aws-bundle-split.test.ts` (Node): no catalogue service id, CloudFormation type, AWS4 table, icon key or SVG data in the always-loaded bundles; the AWS chunk holds the catalogue and the CloudFormation importer.
- `aws-architecture/test/icons.test.ts`: the key index equals the manifest keys.

## Web app and CSP

`apps/web/build.mjs` now emits ESM with splitting (`<script type="module" src="assets/app-....js">` plus `assets/chunk-*.js`). `script-src 'self'` covers module scripts and dynamic imports; the eval/`new Function` scan covers every emitted file. Web app total after: see `build-manifest.json` (app, CSS, engine and the chunks).

## Limitations

- Synchronous `importTerraform` / `kindFromIcon` / `serviceFromIcon` need `await loadAwsImporter()` first for AWS fidelity (documented in IMPORTERS.md); `importDiagram`, `importDrawio` and the web pipeline do it automatically.
- `importCloudFormation` is no longer exported from the package root; use `importDiagram` or `@archflow/diagram-importers/aws`.
- In the web app the catalogue is shared with the editor, so the lazy chunk saves little there; the split matters for the importer package budgets and the Worker.
