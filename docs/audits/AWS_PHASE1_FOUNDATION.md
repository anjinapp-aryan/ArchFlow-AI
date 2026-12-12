# AWS architecture generation, Phase 1: contracts, catalogue, icons, hierarchy, layout and rendering

Verdict: **PASS WITH LIMITATIONS.** The limitation that matters is the unresolved icon
redistribution permission (`AWS_LICENSING_DECISION.md`). Baseline commit `52f25a1`. Nothing was
committed, pushed or deployed.

## What was built

| Area | Where | Result |
| --- | --- | --- |
| Canonical contract (minor 6): group `kind`, node `service` and `config`, edge `step`, `cloudformation` provenance | `packages/canonical-model/src/schema.ts`, `migrate.ts`, `docs/architecture/CANONICAL_MODEL.md` | Additive. Older documents load and render as before. Stored fixture restamped, version table row added, pins updated. |
| Service catalogue | `packages/aws-architecture/src/catalog.ts`, `search.ts` | 136 services, ten required categories populated, IaC mappings for Terraform and CloudFormation. |
| Official icons | `assets/aws-architecture-icons/Release-24-2026.07.31/`, `icon-data.generated.json`, `scripts/aws-icons.mjs` | 144 unmodified files, sha256 verified, safety scan (no script, style, external reference). The AWS logo variant is not vendored. |
| Group library | `groups.ts` | Cloud, account, region, AZ, VPC, public, private and isolated subnet, security group, NACL, Auto Scaling group, generic. Official group icons where the release has them. AZ, security group and NACL have no official icon and are styled frames. |
| Hierarchy rules and validation | `hierarchy.ts`, `validate.ts` | Stable error and warning codes, never throws. |
| Auto-layout | `layout.ts` | Deterministic, keeps manual positions through a `keep` set, orthogonal connectors. |
| Fixtures A to E | `fixtures.ts`, `fixtures/aws/*.canonical.json` | Zero errors and warnings, layout is a fixed point. Built from the text descriptions. |
| Rendering and export | `apps/web/src/aws-render.ts`, `export-image.ts`, `packages/renderer-adapter/src/aws.ts` | Container underlay, service tiles, step badges, SVG and PNG. Painter has one optional `underlay` hook; with it absent, output is unchanged (pixel parity and goldens pass). |

## Limitations

- Reference images were never provided, so fixtures A to E are checked against the written
  descriptions only. Screenshot-level visual comparison is outstanding.
- In fixtures B and E the ALB is a VPC-level node spanning the zone columns, not inside a subnet.
- Connector ends stop at the 120 px layout tile edge, up to 36 px from the 48 px icon.
- Connector crossings between connectors are not minimised, and edge labels are not placed.
- The icon release is the one taken on 2026-12-11; AWS asks for current icons, so refresh quarterly.
