# AWS architecture generation: independent QA report

Date: 2026-12-12. Reviewer: independent QA pass (did not write the code). Baseline for "before AWS" comparisons: commit
`d2c94f0`; working tree on top of `52f25a1` plus uncommitted Phase 2 to 5 work. No commit, push, deploy, build or paid LLM
call was made. `npm run ci` and `npm run build` were not run (the lead owns them). No source file was changed; only the
two QA test files below and this report were added.

QA tests added (both prettier, eslint and `tsc --noEmit` clean, 86 tests, all passing):

- `packages/aws-architecture/test/qa-aws-structure.test.ts` (41 tests: icons, hierarchy, subnets, fixtures A to E, determinism,
  edge cases).
- `apps/web/test/qa-aws-web.test.ts` (45 tests: hostile AI proposals, rules, importers, editor model, SVG export, simulated
  labels, pipeline).

Other evidence runs: `npx vitest run --project unit packages/aws-architecture packages/architecture-intelligence
packages/diagram-importers packages/llm-instructions packages/renderer-adapter packages/canonical-model apps/web apps/worker`
gave 102 files passed, 1 skipped, 1822 tests passed. `npx tsc --noEmit -p tsconfig.json` is clean. `node scripts/aws-icons.mjs
--check` prints "144 icons OK". `node scripts/check-assets.mjs` and `node scripts/check-licenses.mjs` pass.
`node scripts/prompt-manifest.mjs --check` prints "up to date (prompt 1.7.0)".

## Verdicts

| # | Check | Verdict |
| --- | --- | --- |
| 1 | Official icon provenance, no placeholder boxes, SVG safety | PASS (attribution display gap, see D3) |
| 2 | Container hierarchy and rejection of invalid placement | LIMITED |
| 3 | Public, private and isolated subnet distinction | PASS (weak visual difference, see D9) |
| 4 | Multi-AZ, Auto Scaling group, load balancer placement | PASS |
| 5 | Fixtures A to E validate and match the descriptions | PASS |
| 6 | AI generation: mocked flow, unknown ids, no SVG or JS, prompts | PASS |
| 7 | Deterministic AWS rules | PASS |
| 8 | Terraform and CloudFormation import, malicious input | PASS |
| 9 | Editor model: invalid drops, undo and redo, no silent overwrite | PASS (one low defect, D7) |
| 10 | SVG and PNG export safety | PASS for SVG; PNG LIMITED (not run, needs a browser); one low defect, D6 |
| 11 | Story and simulation labelled as simulated | LIMITED |
| 12 | Painter identity without underlay, goldens untouched | LIMITED (static evidence; browser goldens not run) |
| 13 | CSP compliance of new code | PASS |
| 14 | No new npm dependencies or licence exceptions | PASS |
| 15 | Determinism | PASS |
| 16 | Secrets | PASS |

## Evidence per check

### 1. Icons

- Catalogue has 136 entries and the manifest 144 icons (136 service or resource icons plus 8 group icons). Test "every
  catalogue service resolves to a real icon": every entry resolves through `serviceIcon`, the SVG is non-trivial (more than 300
  bytes, has a `viewBox` and drawing primitives), and no two services share one icon key (printed `QA1 shared icon keys: []`).
- A name-token cross-check of service id, short name and aliases against the icon's package path found 0 mismatches.
- Provenance: for all 144 icons the manifest file exists, its SHA-256 equals the SHA-256 of the bytes on disk, and the manifest
  `svg` text equals the disk text. `scripts/aws-icons.mjs --check` confirms the same independently. Release 24-2026.07.31,
  package zip SHA-256 `d2d166c4...6526` is recorded in the manifest and in `docs/architecture/AWS_ICONS.md`. I did not
  re-download the official zip (no network), so "byte identical to AWS" rests on the recorded hashes.
- Safety: no icon contains `script`, `foreignObject`, `iframe`, `object`, `embed`, `image`, `style`, `a`, animation, `on*=`
  handlers, `javascript:`, `data:`, `http(s)://` other than the XML namespace, DOCTYPE, ENTITY or `@import`; every `href` and
  `url()` is a local `#fragment`.
- Group styles: Availability Zone, security group, network ACL and generic have no icon (AWS has none for them); all other
  group kinds resolve. The renderer never draws a generic box for a missing icon (`layoutAwsScene` records
  `missingIcons`, validation reports `aws.unknown_icon`, and an unknown service id blocks the pipeline).

### 2. Hierarchy and rejection

Result matrix (from my tests and a pipeline probe):

| Case | Validator | Pipeline (JSON, Terraform, CloudFormation) | Editor | AI output |
| --- | --- | --- | --- | --- |
| Full chain Cloud, Account, Region, VPC, AZ, subnet, service | clean | renders | n/a | clean |
| Subnet outside VPC (top level or in Region) | error `aws.subnet_outside_vpc` | BLOCKED | rejected | rejected |
| AZ outside Region | error `aws.az_outside_region` | n/a | rejected | rejected |
| VPC outside Region, Region in VPC, Cloud in Region | error | n/a | rejected | rejected |
| Unknown service id | error `aws.unknown_service` | BLOCKED | rejected | rejected or dropped |
| Database (RDS) in a public subnet | WARNING `aws.service_bad_parent` | RENDERS with a warning | rejected | rejected |
| Global service (CloudFront) in a Region | WARNING `aws.global_service_in_region` | RENDERS with a warning | rejected | rejected |
| VPC service outside VPC, regional service in subnet | warnings | RENDERS with a warning | rejected | rejected |

The verdict is LIMITED because "db in public subnet" and "global service in region" are rejected by the editor and by AI
output but only warned about when a document is imported or pasted as JSON (D2).

### 3. Subnet tiers

`createAwsHierarchy().subnetTier` returns public, app and data correctly for public, private and isolated subnets. Group
styles differ: public stroke `#7AA116`; private and isolated both `#00A4A6`, isolated is dashed (D9).

### 4. Multi-AZ, ASG, LB

`aws.single_az` warns for a VPC whose subnets are all in one AZ and not for two AZs. An Auto Scaling group is accepted in a
subnet, AZ or VPC and rejected in a Region (`aws.group_bad_parent`). A load balancer directly in the VPC is clean.

### 5. Fixtures

For each of A to E: `validateCanonical` ok, `validateAwsHierarchy` zero errors and zero warnings, every service node has an
icon, and the built fixture equals the committed `fixtures/aws/*.canonical.json`.

- A: Cloud and Region (plus a VPC), Elastic Load Balancing, two AZs (us-east-1a, us-east-1b), two Auto Scaling groups, one per
  AZ, with four EC2 instances. Matches the description (the VPC is an addition).
- B: Cloud, Region, VPC; AZs us-east-1a and us-east-1b; public subnets with web EC2; private (app) subnets with app EC2;
  private (data) subnets with RDS primary and standby, one per AZ; four separate Auto Scaling groups (web and app disjoint).
  Flows: users, internet gateway, ALB, web EC2, internal ALB, app EC2, RDS, with RDS to RDS replication. No edge from web to
  RDS. Matches. Note: the data subnets are `aws.subnet.private`, not `isolated`, which fits "private DB subnets".

The two reference images were never provided (Phase 0), so no visual comparison with them was possible.

### 6. AI generation

All with mocked data, no provider call. `git diff d2c94f0 -- packages/llm-instructions/prompts` shows one added file
(`assistant/aws-architecture.md`) and the manifest change (1.6.0 to 1.7.0); the only removed line is the old version number.
Existing prompt files are unchanged. Hostile proposals (my tests): unknown service ids including `<svg onload=...>`,
`aws.ec2<script>`, `../../etc/passwd` and `javascript:` are all rejected; db in public subnet, global service in Region,
subnet outside VPC and AZ outside Region are all rejected; an unknown boundary kind is rejected; extra `svg` and `html` fields
on a component are rejected by the closed schema; a change proposal with an unknown service is dropped, a db in a public
subnet or an EC2 directly in the Region is refused at preview (`change.invalid`), and a valid EC2 in a private subnet is
applied. The reply schema has no field that could carry SVG or code. Labels with markup survive in the browser-side
document (D8) but are only ever drawn on canvas or XML-escaped.

### 7. Rules

`validateArchitecture` gives byte-identical findings twice for every fixture. A bad design (database in a public subnet)
fires ten `aws.*` rules (hierarchy, subnet placement, backup, load balancer, auto scaling, database Multi-AZ, network
boundary, traffic flow, single-AZ workload, security group).

### 8. Importers

- CloudFormation YAML with `!Ref`, `!Sub`, `!ImportValue` and a parameter default `SUPERSECRETVALUE123`: the default and the
  pseudo-parameters never appear in the result (not evaluated).
- YAML alias bomb (12 levels of 9 aliases) and 5000-deep nesting: refused (`ok: false`) in about 22 ms, no throw.
- 2050 resources: truncated to 500 nodes (canonical limit); a 5 MB input is refused; Terraform 5 MB refused; 6000 Terraform
  resources import in 128 ms.
- XML with DOCTYPE and ENTITY is refused by the CloudFormation, Terraform and draw.io importers.
- Terraform with `file("/etc/passwd")`, `local-exec`, `user_data` with a `curl` pipeline and a variable holding a password:
  none of those strings or the password reach the output.

### 9. Editor model

Ten invalid drops (RDS in public subnet, subnet in Region, subnet at top level, AZ in Cloud, VPC in Cloud, CloudFront in
Region, EC2 in Region, S3 in subnet, unknown service, unknown parent) are all rejected and leave the input byte-identical.
Re-parenting an RDS into a public subnet, a VPC into a subnet, an AZ into a subnet, a missing element, `NaN` and `Infinity`
positions are rejected; `1e12` is clamped to 100000. Deleting a VPC (children hoisted) is rejected because the internet
gateway would leave the VPC. A kind change that breaks the hierarchy, a service swap to CloudFront, a blank label, a config key
with a space, a duplicate key, a self-connector and a connector to a missing node are rejected. Twelve repeated adds of EC2 into
one subnet give twelve unique ids, no overlap between them, and existing nodes keep id and geometry. Undo and redo return the
identical snapshots, the redo branch is dropped by a new edit, and the history is bounded.

### 10. Export

For each fixture, light and dark: the container and tile SVG contains no script, foreignObject, iframe, style, DOCTYPE, event
handler attribute or non-`data:image/svg+xml;base64,` `href`; every embedded base64 icon decodes to an SVG with no script,
external URL, image, style or entity. Hostile labels, subtitles and group labels (`"><script>...`, `<image href=https://...>`)
are XML-escaped and produce no element or external reference. PNG export was not run (needs the engine and a browser).
One defence-in-depth gap is D6.

### 11. Simulated labelling

Fixture stories: title or description, every chapter description and the first caption of every chapter start with or contain
"Simulated" for A to E; the stories validate. Presets: every title and summary contains "Simulated", every metric label starts
with "Simulated", the run's notice equals `AWS_SIMULATION_NOTICE`, generated story and chapter titles are prefixed. LIMITED
because the preset picker and metrics are not wired into the UI at all (D1), so only the fixture stories (loaded from
`samples.ts`) are user-reachable, and two captions point at a UI that does not exist.

### 12. Painter identity and goldens

`git status --short fixtures/golden` is empty and `git diff d2c94f0 --stat -- fixtures/golden engine` is empty. The only
painter change is an optional `underlay` hook, called only when `framing.underlay` is set (`packages/engine-host/src/painter.ts`,
about lines 112 and 174); `apps/web/src/player.ts` passes it only when an AWS scene exists. The adapter change keeps the old
node literal for nodes without `service`. `fixtures/scenarios/aws-alb.canonical.json` changed `schemaMinor` 5 to 6 only. Unit
tests for renderer-adapter and engine-host pass. The browser golden and pixel tests were not run by me (they need `npm run
build` and Chrome; the lead's CI run covers them), hence LIMITED.

### 13. CSP

Searched all new and changed `.ts`, `.mjs`, `.html` and `.css` (tracked diff plus untracked files) for `eval`,
`new Function`, `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `.style.x =`, `setAttribute("style")`,
`cssText`, `DOMParser`, `fetch`, `XMLHttpRequest`, storage, cookies, `WebSocket`, `sendBeacon`, inline `style=`, `<script>`,
inline handlers and CSS `@import` or `url()`: no hits in new code (the `.style.left` and `.style.setProperty` lines in
`main.ts` are CSSOM calls that are not part of the diff and are CSP-safe). `apps/web/_headers` is unchanged. Icons are drawn
from `data:` URLs, which the existing `img-src` already allows. `buildWorker({write:false})` completed (it refuses a bundle
with `eval` or `new Function`).

### 14. Dependencies

The diff of every `package.json` and of `package-lock.json` against `d2c94f0` adds only workspace links
(`@archflow/aws-architecture` and an `@archflow/architecture-intelligence` link already declared). No third-party dependency,
no change to `scripts/license-exceptions.json` (exceptions: 5, unchanged). New licence files cover diagram-as-code (Apache-2.0
and NOTICE) and diagramon (MIT), recorded in `licenses/MANIFEST.json`.

### 15. Determinism

`layoutAws` twice (also on a deep clone, and applied twice) gives identical JSON for A to E; it does not mutate its input;
`buildAwsFixture`, `buildAwsStory`, `prepare` (engine JSON) and `runAwsPreset` give identical results on repeat.

### 16. Secrets

Grep of the whole diff against `d2c94f0` plus all untracked files (excluding the icon JSON and `assets/`) for AWS access keys,
Google, Groq, NVIDIA, OpenAI-style, GitHub and Slack tokens, private key headers, `aws_secret_access_key`, 12-digit account
ids in ARNs and long quoted secret-like assignments: no matches. `.env.local` is git-ignored. The test keys in
`packages/llm-instructions/test/helpers.ts` are the existing fake values.

### Edge cases probed

| Input | Result |
| --- | --- |
| Empty document, `validateAwsHierarchy` and `layoutAws` | no issue, no throw |
| Empty document through `prepare` | refused with `synth.empty` (expected) |
| Duplicate ids, cyclic groups, unknown parents (unvalidated) | no throw in validator, hierarchy or layout |
| Duplicate ids, unknown kind, cyclic groups through `parseCanonical` | rejected |
| 3000 nodes in 66 groups, `layoutAws` plus validator | 11 ms |
| Schema maximum (100 nested groups, 500 nodes) | 4 ms |
| 1500 extra nodes through `prepare` | refused `schema.too_big` |
| Unknown group kind straight into `layoutAws` | throws `TypeError` (D5) |
| 2000 nested groups straight into `layoutAws` | `RangeError` stack overflow (D5) |
| Config key `__proto__` in the editor | reported ok but dropped (D7) |

## Defects

Severity is my judgement. None is a data-loss or remote-exploit defect.

| ID | Severity | Where | Finding |
| --- | --- | --- | --- |
| D1 | Medium | `packages/aws-architecture/src/story.ts:102` and `:169`; `apps/web/src/aws-story.ts` (exports unused by `apps/web/src/main.ts`) | The story captions tell the user to "Try the Availability Zone failure preset in the Simulate tab" and to "See the Availability Zone failure and Multi-AZ database failover presets in the Simulate tab". No AWS preset picker exists in the UI (`awsPresetOptions` and `runAwsPreset` are referenced nowhere outside their own file and tests), so the instruction points at a feature that is not there. Also: story chapters for A and B describe a zone loss while the scripted animation shows an instance failure (documented in `AWS_PHASE5_STORY_SIMULATION.md` limitations, labelled "Simulated"). |
| D2 | Medium | `apps/web/src/pipeline.ts:273-298` (`prepareAws`), `packages/aws-architecture/src/validate.ts` | Imported or pasted documents with a database in a public subnet, a global service in a Region, or a VPC service outside a VPC render with a warning only; only the editor and AI paths reject them. If the mission wording "rejection of invalid placement" covers imports, this is a gap. Subnet outside VPC, AZ outside Region and unknown services do block. |
| D3 | Medium | `apps/web/src` (no use of `AWS_ICON_ATTRIBUTION`), `apps/web/index.html`, `export-image.ts` | `docs/architecture/AWS_ICONS.md` sections 5 and 6 say attribution is shown wherever icons are displayed or exported and that ArchFlow states it is not affiliated with AWS. The UI, the SVG and the PNG contain neither text (the notice exists only in `THIRD_PARTY_NOTICES.md` and the README). This weakens the recorded legal mitigation. |
| D4 | Medium | `packages/aws-architecture/src/icons.ts` imported through `validate.ts:3`, `packages/architecture-intelligence/src/assistant/aws.ts:1` | The API Worker now bundles all icon SVGs. In-memory `buildWorker({write:false})`: 1089 KB raw, 292 KB gzip, against 430 KB for the stale `apps/worker/dist` built on Dec 10. The server never draws icons; the extra weight is the 542 KB manifest, and it puts the redistribution-gated icon files into the production API bundle as well as the web app. Importing a narrower module (catalogue and hierarchy only) would avoid it. |
| D5 | Low | `packages/aws-architecture/src/layout.ts:236` and `:241` | `layoutAws` throws on a group with an unknown `kind` (`Cannot read properties of undefined (reading 'icon')`) and overflows the stack at about 2000 nested groups. Not reachable through the pipeline (schema rejects unknown kinds, `maxGroups` is 100) and the assistant wraps it in try and catch (`change.ts:757`), but the function is public and `validateAwsHierarchy`/`createAwsHierarchy` are documented as never throwing on unvalidated input. |
| D6 | Low | `apps/web/src/export-image.ts:428`, `:458` (`stroke="${halo}"`, `stroke="${under}"`) and `:463` (`stroke="${background}"`) | `tilesSvg` writes the `background` colour into attributes without `xml()`, while `renderSvg` escapes it for the one background rect. A hostile string produced `"/><script>` inside the SVG in my probe. Not exploitable today: the value is the engine background or a `#rrggbb` theme or diagram value (schema regex). Defence in depth only. |
| D7 | Low | `apps/web/src/aws-editor-model.ts:545` (`config[key] = value`) | `checkConfigEntries` accepts the key `__proto__` (it matches the key regex), then the assignment is silently ignored, so `setConfig` returns ok and the setting vanishes. Use a null-prototype object or reject the key. |
| D8 | Info | `packages/architecture-intelligence` `proposalToDocument`, `sanitizeProposal` | A label such as `A<svg onload="x"><script>...` is kept verbatim in the browser-side document (the server handler strips it, per the existing test). It is only drawn on canvas or XML-escaped, so no sink was found, but the sanitisation is not enforced on the browser side as the docs suggest. |
| D9 | Info | `packages/aws-architecture/src/groups.ts:104-116` | Private and isolated subnets have the same colours; only the dashed border differs. |
| D10 | Info | `docs/architecture/AWS_ICONS.md` section 6 | Commercial redistribution of the icons is still unresolved by the owner; the doc itself says production builds that include them must not be deployed. This QA did not re-check AWS terms. |

## Overall verdict

CONDITIONAL PASS for engineering, NOT cleared for production deploy.

The structural core is sound: the closed schema and the hierarchy validator reject the structural errors, fixtures A to E
are valid, deterministic and match their descriptions, icons are real, hash-verified and safe, import and AI paths treat input
as data, the editor cannot create an invalid placement, and nothing new violates the CSP, licence or secrets rules. The
deploy gate remains the unresolved icon redistribution decision (D10). Before release I would fix D1 (remove or wire the
Simulate-tab pointer), decide D2, add the AWS attribution and non-affiliation text to the UI and exports (D3), and keep the
icon data out of the Worker bundle (D4). D5 to D9 are small hardening items.

## Remediation

Date: 2026-12-12. The verdicts above are unchanged; this section records what was fixed afterwards. No commit, push or deploy.
New tests: `apps/web/test/aws-remediation.test.ts` (22 tests). Verified: `tsc --noEmit` clean; `vitest --project unit` 125 files
passed, 1 skipped, 2261 tests passed; `npm run build` ok; `vitest --project browser apps/web` 17 files, 159 tests passed;
`npm run web:build` ok; eslint and prettier clean on every touched file. The importer bundles were not touched.

| ID | Status | Change |
| --- | --- | --- |
| D1 | Fixed | New `apps/web/src/aws-sim-ui.ts` and an "AWS presets (simulated)" section in the Simulate tab (`apps/web/index.html`), wired in `main.ts` through the existing simulate host. It lists `awsPresetOptions`, runs `runAwsPreset`, shows the animation and walkthrough, a results table (labels start with "Simulated") and the simulation notice, all via `textContent`. The section is hidden for diagrams with no fitting preset. The zone-loss chapters of fixtures A and B in `packages/aws-architecture/src/story.ts` now say the animation shows one instance failing, not a zone loss, and point to the "AWS presets of the Simulate tab". |
| D2 | Fixed, with a scope limit | `prepareAws` in `apps/web/src/pipeline.ts` turns `aws.service_bad_parent`, `aws.global_service_in_region` and `aws.vpc_service_outside_vpc` into errors (stable codes kept, message ends "Move it to a valid container."). They apply to services that sit inside some AWS container. A loose service with no AWS container (typical draw.io import) and importer-derived nodes (those with `provenance`) stay warnings, except a service in the wrong subnet (for example a database in a public subnet), which blocks for all sources. Reason: Terraform and draw.io importers often cannot see the VPC or subnet, and blocking those broke 11 existing pipeline tests. A Terraform `aws_db_instance` in a public subnet imports, then is refused with `aws.service_bad_parent`. Fixtures A to E and the importer fixtures still render. `layoutAws` failures are reported as error issues instead of throwing. |
| D3 | Fixed | `apps/web/src/aws-attribution.ts` holds the attribution and non-affiliation text (a test keeps it equal to `AWS_ICON_ATTRIBUTION`). The page footer shows it (set with `textContent`), and every SVG export that contains AWS content embeds it as an XML-escaped `<metadata>` element. PNG export carries no caption by design (it is the canvas as drawn); the notice is in the footer of the page that produces it. |
| D4 | Not fixed | Worker bundle size from importing the icon manifest was out of scope for this pass. |
| D5 | Fixed | `layoutAws` calls a bounded, iterative pre-check and throws `AwsLayoutError` with code `aws.layout_unknown_group_kind` or `aws.layout_too_deep` (`MAX_LAYOUT_DEPTH` 256; the schema allows 100) instead of a `TypeError` or stack overflow. Cyclic groups are left to the validator as before. |
| D6 | Fixed | `tilesSvg` accepts only `#rrggbb` for the background (`safeHexColor`), falling back to a theme colour. |
| D7 | Fixed in the editor only | `checkConfigEntries` rejects `__proto__`, `constructor` and `prototype` with a visible message. `ConfigSchema` in `packages/canonical-model/src/schema.ts` was not changed (contract file owned by the lead). |
| D8 to D10 | Not changed | Informational; D10 (icon redistribution) still gates production deploy. |
