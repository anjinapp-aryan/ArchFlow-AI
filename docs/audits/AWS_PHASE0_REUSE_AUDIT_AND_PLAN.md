# AWS architecture generation — Phase 0: reuse audit, icon sourcing, gap analysis and plan

Date: 2026-12-11. Baseline: branch `main`, HEAD `d2c94f0` ("final phase 5"), working tree clean.
This document is research and planning only. No product code, prompt, golden, dependency or
configuration was changed. Nothing was committed, pushed or deployed. No paid LLM call was made.

## 1. Summary verdict

**BLOCKED on owner decisions** for the parts listed in section 7. Everything else in the mission is
implementable on the existing contracts, but five decisions belong to the owner. The most
important one is whether official AWS Architecture Icons can be bundled into the product.

Main findings:

1. **Icons are a legal question, not a code question.** The official package (Release 24,
   2026-07-31, 1,852 SVGs) contains no licence file. AWS only states that "customers and partners
   [may] use these toolkits and assets to create architecture diagrams". No AWS text read grants a
   third-party commercial product the right to redistribute the set inside its web app. The AWS
   Site Terms ("does not include any resale or commercial use") read literally against it. Many
   commercial tools listed by AWS do ship the icons, but whether they hold written agreements is
   not verified.
2. **ArchFlow does not draw groups today.** The renderer adapter flattens all groups
   (`packages/renderer-adapter/src/adapt.ts`, `apps/web/src/pipeline.ts`), so Cloud, Region, AZ,
   VPC and subnet containers must be drawn by a new ArchFlow underlay layer.
3. **The engine display list has no image primitive.** Icons must be drawn by an ArchFlow overlay
   (painter tags 1–5 only, `packages/engine-host/src/painter.ts`). Patching the pinned engine is
   not required and not recommended.
4. **There is no visual editor, no PNG export and no SVG export.** Editing is source-text only.
   Phase 2 of the mission (palette, drag-and-drop, inspector, undo/redo, SVG/PNG export) is new
   UI built on the existing canvas player, not an extension of an existing editor.
5. **The canonical model can nest groups** (`parentId`, frames, cycle checks) but has no group
   kind, no node service identifier and no step number. A canonical minor 6 is required.
6. **CloudFormation import does not exist.** Terraform import exists (VPC and subnet groups only).
7. **The two reference images named in the mission were not provided** in the session. Golden
   fixtures A–E can be built from the written descriptions; visual comparison against the images
   needs the files.

## 2. Repositories audited

Activity is stars and last push as of 2026-12-11. Licences were read from each repository's
`LICENSE` and README.

| Repository | Type | Language | Activity | Code licence | Icon/asset licence | Verdict |
|---|---|---|---|---|---|---|
| patrickchugh/terravision | Terraform/AI diagram generator | Python + Graphviz | 1.7k, 2026-12-10 | AGPL-3.0 | Ships ~840 AWS PNGs, no icon licence | Reference only (AGPL) |
| mingrammer/diagrams | Diagram-as-code library | Python + Graphviz | 42.9k, 2026-12-09 | MIT | 562 AWS PNGs under blanket MIT, no AWS statement | Reference only |
| jgraph/drawio | Browser editor | JavaScript | 9.8k, 2026-12-08 | Apache-2.0 | Stencil restriction for Atlassian products | Adapt style values only |
| awslabs/aws-icons-for-plantuml | PlantUML sprite library | Python + .puml | 1.1k, 2026-10-24 | MIT (`LICENSE-CODE`) | CC-BY-ND 2.0 (`LICENSE`) | Adapt group colours only |
| dataengileb/diagramon | Animated cloud-diagram workbench | JavaScript | 0, created 2026-10-05 | MIT | AWS icons "not covered by this license" | Adapt Terraform/CFN catalogue with attribution |
| pingedbrain/archdiagram | YAML to SVG generator | Python | 0, created 2026-10-08 | MIT | Fetches official zip, does not redistribute | Reference only (fetch-on-demand pattern) |
| awslabs/diagram-as-code (awsdac) | Diagram-as-code CLI | Go | 1.6k, 2026-12-04 | Apache-2.0 | Loads official zip at run time, does not redistribute | **Adapt (best candidate)** |
| awslabs/diac | — | — | 404 | — | — | Does not exist; the project is awslabs/diagram-as-code |
| cycloidio/inframap | Terraform graph | Go | 2.1k, 2026-04 | MIT | none | Reference only |
| 28mm/blast-radius | Terraform d3 graph | JS/Python | 2.2k, 2024-08 | MIT | none | Reject (inactive) |
| mhlabs/cfn-diagram | CloudFormation visualiser | JavaScript | 82, 2024-06 | none | none | Reject (no licence) |
| npm `aws-icons` / `aws-react-icons` | Repackaged AWS SVGs | TypeScript | 0, 2026-12 | MIT tag | AWS-owned icons | Reject (MIT tag does not cover AWS artwork) |
| npm `aws-svg-icons` | Repackaged AWS SVGs | JavaScript | 2021-08 | ISC tag | AWS-owned icons | Reject (stale, mismatch) |
| `@iconify-json/logos` | Logo collection | TypeScript | active | CC0 | AWS brand logos, not architecture icons | Reject (wrong asset class) |

Reuse decisions (REUSE → ADAPT → COMPOSE → BUILD):

- **No new npm dependency is needed.** Nothing found is worth a runtime dependency.
- **ADAPT, awslabs/diagram-as-code (Apache-2.0):** port the CloudFormation-type to group/resource
  role table (~327 `AWS::*` entries) into a generated TypeScript table under ArchFlow icon keys,
  with Apache-2.0 attribution and NOTICE text in `THIRD_PARTY_NOTICES.md`. Its icon references
  are file names inside AWS's PowerPoint and are not reusable.
- **ADAPT, dataengileb/diagramon (MIT):** port the ~80-row Terraform/CloudFormation/kind/service
  catalogue and the connector "bridges" table (verified against AWS docs, not trusted as-is), with
  the MIT copyright line. Do not take its embedded icons.
- **ADAPT, facts only:** group colours and line styles from the AWS PowerPoint toolkit, cross-checked
  with awslabs/aws-icons-for-plantuml and draw.io's AWS4 sidebar. Colours are facts; sources cited.
- **REJECT** all repackaged icon npm packages: they pass the SPDX checker while carrying AWS-owned
  artwork, which is exactly the failure mode the mission warns about.
- **3D presentation:** no candidate found that is suitable, permissively licensed and small. Not
  recommended in this mission (the mission makes it optional).

## 3. AWS icon sourcing

- Source: <https://aws.amazon.com/architecture/icons/>, "AWS Architecture Icons Release
  24-2026.07.31". Icon package `Icon-package_07312026.zip` (14.0 MB) from `d1.awsstatic.com`.
- Contents: 1,220 service SVGs (305 per size 16/32/48/64), 15 group SVGs (32 px), 104 category
  SVGs, 513 resource SVGs. No Availability Zone or Security group icon exists: in the AWS toolkit
  these are plain bordered boxes.
- Safety scan of all 1,852 SVGs: no scripts, event handlers, `<image>`, `data:` URIs,
  `foreignObject`, external `href`, `<style>`, DOCTYPE or entities. 60 files use local
  `url(#…)` references. Folder names do not match viewBox sizes (for example `48/Arch_Amazon-EC2_48.svg`
  is `viewBox="0 0 64 64"`). They must still be sanitised and size-normalised on ingest.
- CSP already allows `img-src 'self' data: blob:`, so SVGs can be decoded with `createImageBitmap`
  and drawn on canvas without DOM insertion.
- AWS usage rules from the toolkit that become product constraints if icons are used: do not
  resize out of aspect, crop, flip, rotate, recolour or reshape icons; use current icons only;
  "AWS" or "Amazon" always with the service name; no use in ArchFlow branding; no implied AWS
  endorsement. The AWS logo group icon has regional restrictions (for example China).
- There is no SPDX identifier for these terms. Bundling would need a documented non-SPDX entry
  and a new asset inventory, because `scripts/check-licenses.mjs` only checks npm packages.

Group styling (AWS PowerPoint Light-BG deck, slide 25; 1.25 pt lines, no fill, 12 pt labels):

| Group | Border | Line |
|---|---|---|
| AWS Cloud | text colour (#232F3E) | solid |
| Region | #00A4A6 | dotted (sysDash) |
| Availability Zone | #00A4A6 | dashed |
| VPC | #8C4FFF | solid |
| Public subnet | #7AA116 | solid |
| Private subnet | #00A4A6 | solid |
| Security group | #DD344C | solid |
| Auto Scaling group | #ED7100 | dashed |
| AWS account | #E7157B | solid |
| Generic / corporate data center | #7D8998 | solid or dashed |

## 4. Gap analysis against the current code

| Area | Today | Needed |
|---|---|---|
| Canonical model | Minor 5; nested groups with `parentId` and `frame`; node `kind` enum of 12; no style/icon | Minor 6: `node.service` (bounded catalogue id, never a URL), `group.kind` (cloud, account, region, az, vpc, subnet-public/private/isolated, security-group, nacl, asg, generic), optional `edge.step`, `cloudformation` provenance format; overlapping groups (security group, ASG spanning AZs) need a membership list instead of a single parent |
| Renderer | Groups flattened; engine kinds draw a text glyph | Underlay pass for typed group frames before `drawItems`, framing bounds that include frames, icon overlay keyed by node id, shared by player and export |
| Export | WebM/MP4 only | PNG (OffscreenCanvas `convertToBlob`) and SVG (display list to SVG serializer plus frames and icons) |
| Editor | Source textarea; pan/zoom only; undo-only source snapshots for assistant changes | Hit-testing, selection, drag with container-aware reparenting, palette with search, inspector, document-level undo/redo; every edit round-trips to canonical JSON source |
| Assistant | `architecture/1` boundaries have no kind; components have no service id; assistant prompt has no domain guidance | `architecture/2` and `change/2` with boundary kind and service id; new `assistant/aws-architecture.md` prompt file; prompt manifest bump |
| Intelligence | 14 rules, AWS only by name regexes, boundary kind guessed from labels | AWS rule pack over typed groups (section 5, Phase 4) with fact/check/advisory/unknown labels |
| Import | Terraform: VPC and subnet groups only; draw.io `mxgraph.aws4` mapped to kinds, service dropped | Terraform: Region/AZ/public-private classification and service ids; draw.io: keep AWS service id; CloudFormation: new format in the existing `src/infra` pipeline with its own bundle budget |
| Licences | npm-only SPDX check | Machine-readable third-party asset inventory (`licenses/ASSETS.json`), checked in CI |

## 5. Proposed implementation plan

All phases reuse the existing packages. No new npm dependency, no engine patch, no second model,
editor or LLM stack.

- **Phase 1 — Foundation.** New `packages/aws-catalog` (pure data + lookup): service catalogue
  (~120 services with canonical id, aliases, Terraform and CloudFormation types, category, default
  `kind`, allowed parent group kinds, icon key), group-kind table with styles, ported tables with
  attribution. Canonical minor 6 with migration, codes and docs. Hierarchy validation codes
  (`aws.subnet_outside_vpc`, `aws.az_outside_region`, and so on). Asset inventory and CI check.
  Fixtures A–E as canonical documents.
- **Phase 2 — Renderer and editor.** Group underlay and icon overlay in engine-host/apps/web;
  light and dark AWS styles; PNG and SVG export; palette, search, drag-and-drop, inspector,
  container-aware placement, auto-layout via existing dagre compound layout, manual overrides,
  undo/redo. Existing documents without typed groups render exactly as before (display-list
  goldens unchanged).
- **Phase 3 — AI generation.** `architecture/2` and `change/2` contracts, AWS prompt file,
  requirements/assumptions/alternatives through the existing workflows, mocked-provider tests and
  evaluation cases. Changes go through the existing preview, stale detection and undo.
- **Phase 4 — Intelligence and import.** AWS rule pack; Terraform enrichment; CloudFormation
  (JSON and YAML via the existing YAML parser) inside `src/infra`.
- **Phase 5 — Presentation.** Story Mode and simulation presets for fixtures A–E (request flow,
  load balancing, cross-AZ, event-driven, database failover), labelled as simulated.

Each phase ends with full `npm run ci`, an audit report in `docs/audits/AWS_PHASE<n>_*.md` and
an independent review pass.

## 6. Risks

- Shipping AWS icons without clear rights; mitigated by the decision in section 7.
- AGPL contamination: no code or tables from terravision, including from memory.
- Young, single-maintainer data sources (diagramon, archdiagram): every ported row is checked
  against AWS documentation.
- Group underlay changes `paintFrame`, which is pixel-tested against the upstream player; the
  underlay must be a separate pass that draws nothing when no typed group is present.
- Scope: Phase 2 (visual editor) is the largest item and the most likely to need more than one batch.
- The local machine has Node 24.23.0; the repository pins Node 22. CI results must be produced
  under Node 22 (a portable Node 22 was used for earlier phases).

## 7. Decisions needed from the owner

1. **AWS icons:** bundle the official package (needs legal sign-off and a non-SPDX asset entry),
   load a user-supplied official package from local disk at run time (never redistributed), or
   wait for written permission from AWS.
2. **Prompt change:** approval to add an AWS assistant prompt file and bump the prompt manifest
   (required for Phase 3).
3. **Batching:** stop for review after each phase (as in earlier phases) or run all five phases
   in one pass.
4. **Reference images:** the two images referenced by the mission, as file paths in the workspace.
5. **Contract change:** canonical minor 6 and assistant contracts `/2` as described in section 4.

## 8. Git status and boundaries

Branch `main`, HEAD `d2c94f0`. The only new file is this report. No commit, push or deploy was
made. No production settings, secrets, prompts, goldens or dependencies were touched. No worktree
was created and no destructive git command was run. The icon package and toolkit were downloaded
only to the session scratchpad for inspection, outside the repository.
