# AWS architecture generation: final report

Date: 2026-12-12. Baseline `52f25a1` on `main`. No commit, push or deploy was made. No paid LLM
call was made. No secret was read or printed. The zero-spending policy was followed: no new npm
dependency, no AWS infrastructure, no paid service.

## 1. Overall verdict

**NOT COMPLETE. BLOCKED on one owner action: the AWS icon redistribution permission is
unresolved.** The engineering is done and verified; shipping is gated. Every phase is PASS WITH
LIMITATIONS, and the overall status stays BLOCKED until the licence is resolved (see section 4).

| Phase | Verdict | Report |
| --- | --- | --- |
| 0 Reuse audit and plan | PASS | `AWS_PHASE0_REUSE_AUDIT_AND_PLAN.md` |
| 1 Contracts, catalogue, icons, hierarchy, layout, rendering | PASS WITH LIMITATIONS | `AWS_PHASE1_FOUNDATION.md` |
| 2 Visual editor | PASS WITH LIMITATIONS | `AWS_PHASE2_EDITOR.md` |
| 3 AI generation (prompt 1.7.0) | PASS WITH LIMITATIONS | `AWS_PHASE3_AI_GENERATION.md` |
| 4 Rules, Terraform and CloudFormation import | PASS WITH LIMITATIONS | `AWS_PHASE4_INTELLIGENCE_IMPORT.md` |
| 5 Story Mode and simulation (labelled simulated) | PASS WITH LIMITATIONS | `AWS_PHASE5_STORY_SIMULATION.md` |
| Legend and PDF export | PASS WITH LIMITATIONS | `AWS_PHASE_LEGEND.md` |
| Independent QA (16 checks) | 12 PASS, 4 LIMITED at the time; defects since fixed | `AWS_QA_REPORT.md` |

## 2. Reuse decisions

Apache-2.0 awslabs/diagram-as-code (CloudFormation type table) and MIT dataengileb/diagramon
(catalogue structure) were adapted, with licence texts and notices. Icon npm packages and AGPL
terravision were rejected. The existing assistant, dagre layout, canonical model, simulation and
Story Mode were reused. 3D was not built: no permissive reuse candidate exists and the icons must
stay unmodified.

## 3. Delivered against the mission

- Containers: Cloud, Account, Region, AZ, VPC, three subnet types, security group, NACL, Auto
  Scaling group, with enforced nesting.
- Genuine AWS icons for 136 services plus group icons; no generic boxes; missing mappings reported
  with stable codes.
- AI generation through the existing assistant, canonical output only, never SVG or code; prompt
  manifest 1.6.0 to 1.7.0 with one new file, existing prompts unchanged.
- Deterministic AWS rules (10), Terraform enrichment, new CloudFormation importer (JSON, YAML, SAM,
  intrinsics read as data), draw.io service ids.
- Editor: palette with search, drag and drop, container-aware placement, inspector, auto-layout with
  manual overrides, undo and redo, no silent overwrite.
- Exports: SVG, PNG and PDF (raster), with the automatic legend. Legend: services, boundaries,
  connection styles and trust boundaries actually used, panel with show/hide.
- Story Mode and simulation presets for fixtures A to E, every output labelled "Simulated".
- Fixtures A to E from the text descriptions.

## 4. Licensing (reported separately)

Unresolved. AWS allows use of the icons "to create architecture diagrams", and its Site Terms
exclude "resale or commercial use". No AWS text covers bundling them in a commercial product. The
deploy script now refuses a real deploy until `licenses/ASSETS.json` records approval. A draft
request to AWS and the fallback (an original glyph set) are in `AWS_LICENSING_DECISION.md`. The
icons are in the repository and the local build only.

## 5. Cloudflare Free compatibility (reported separately)

Compatible. Worker 618,797 B raw, 144,447 B gzip (limit 3 MB compressed on the stricter reading).
36 static files against 20,000 allowed, largest 1.4 MB against 25 MiB. No paid plan needed.
Limits were taken from search results on Cloudflare's docs, not the live pages: see
`AWS_CLOUDFLARE_FREE_COMPATIBILITY.md`.

## 6. Verification

- `npm run ci` on the final tree: exit 0. 154 test files passed (1 skipped), 2525 tests passed
  (1 skipped). This covers typecheck, lint, prettier, unit and browser projects, goldens and the
  licence check.
- `git status fixtures/golden`: empty. Painter pixel parity passes.
- `node scripts/prompt-manifest.mjs --check`: up to date at 1.7.0.
- `scripts/aws-icons.mjs --check`: 144 icons OK. `scripts/check-assets.mjs` passes.
- Importer bundles (gzip): diagrams 63,711 of 64,000, infra 63,645 of 64,000 (both budgets
  unchanged), AWS importer 20,007 of 21,008 (new, owner approved the split).
- `npm run build`, `web:build` and `worker:build` succeed.
- Mocked providers only for assistant tests.

## 7. Limitations and open items

1. Icon redistribution permission unresolved (blocks shipping).
2. No reference images, so no screenshot-level comparison of fixtures A to E.
3. PDF is raster, not vector.
4. Synchronous Terraform callers need `await loadAwsImporter()` for AWS fidelity; the web pipeline
   and `importDiagram` do it automatically. `importCloudFormation` is no longer a root export.
5. Imported documents with a global service in a region or a VPC service outside a VPC warn but do
   not block; a service in the wrong subnet blocks for every source.
6. Simulation has no standby promotion or Auto Scaling scale-out; figures are illustrative.
7. The diagrams importer bundle has only 289 B of headroom.
8. Editor: native drag and drop is not tested (synthetic events only), touch is tap-to-add, every
   edit re-runs the pipeline.
9. No live LLM evaluation was run (policy: no paid calls).
10. Free-plan limits should be re-checked on the live Cloudflare pages before any deploy.

## 8. Changed files

About 108 paths against the baseline (53 modified, 55 new). The list is in `git status`; the main
new areas are `packages/aws-architecture/`, `assets/aws-architecture-icons/`,
`packages/diagram-importers/src/aws/`, `apps/web/src/aws-*.ts`, `fixtures/aws/`,
`docs/architecture/AWS_*.md` and `docs/audits/AWS_*.md`.

## 9. Owner decisions needed

1. Send the clarification request to AWS, or approve the original glyph set as the fallback.
2. Review the uncommitted work and approve a commit. Nothing was committed.
