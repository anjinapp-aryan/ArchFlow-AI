# AWS Architecture Icons and service catalogue

How ArchFlow sources, stores, verifies and uses the official AWS Architecture Icons, and the open
legal question about shipping them. Last reviewed 2026-12-11.

## 1. What is bundled

| Item | Location |
| --- | --- |
| 144 official SVG files, unmodified, original names and folders | `assets/aws-architecture-icons/Release-24-2026.07.31/` |
| Provenance and AWS usage rules next to the files | `assets/aws-architecture-icons/README.md` |
| Icon manifest: key -> `{ file, source, sha256, kind, svg }` (generated) | `packages/aws-architecture/src/icon-data.generated.json` |
| Typed access: `AWS_ICON_RELEASE`, `AWS_ICON_PACKAGE`, `ICON_KEYS`, `iconAsset(key)`, `serviceIcon(id, { dark })`, `groupIcon(key, { dark })`, `AWS_ICON_ATTRIBUTION` | `packages/aws-architecture/src/icons.ts` |
| Service catalogue (136 entries) and lookups | `packages/aws-architecture/src/catalog.ts`, `search.ts` |
| Third-party asset inventory | `licenses/ASSETS.json` (checked by `scripts/check-assets.mjs`) |
| Notices | `THIRD_PARTY_NOTICES.md` ("Bundled third-party image assets", ported data rows) |

Manifest size: 542,109 bytes raw, 158,950 bytes gzip (the SVG text dominates). The files on
disk total 475,257 bytes.

Icon keys:

- `service.<name>`: service icons from `Architecture-Service-Icons_07312026/Arch_<Category>/48/`.
  The folder says 48 but the files declare `viewBox="0 0 64 64"`; renderers must scale by the
  viewBox, uniformly.
- `resource.<service>.<resource>`: resource icons (`Resource-Icons_07312026/Res_<Category>/`), for
  example `resource.elb.alb`, `resource.vpc.nat-gateway`, `resource.vpc.internet-gateway`,
  `resource.vpc.endpoints`. General icons (users, user, client, mobile client, internet, server)
  use the `Res_48_Light` variants.
- `group.<name>`: group icons (`Architecture-Group-Icons_07312026/*_32.svg`, 40x40 viewBox):
  AWS Cloud, AWS account, Region, VPC, public subnet, private subnet, Auto Scaling group,
  corporate data center (used by the `aws.general.on-premises` node). `group.aws-cloud.dark` is
  the package's dark-background variant (`AWS-Cloud_32_Dark.svg`).
- Availability Zone, security group and network ACL have no icon in the package; in the AWS
  toolkit they are plain bordered boxes (`groups.ts` styles them with `icon: null`).
- The AWS **logo** variant of the AWS Cloud group icon (`AWS-Cloud-logo_32.svg`) is deliberately
  not vendored: it is the AWS logo, which carries stricter trademark and regional restrictions.
  ArchFlow uses the plain AWS Cloud group icon.

## 2. Provenance

- Source page: <https://aws.amazon.com/architecture/icons/>, "Icon package", release
  "AWS Architecture Icons Release 24-2026.07.31" (packages are released quarterly).
- Download URL:
  `https://d1.awsstatic.com/onedam/marketing-channels/website/public/shared/architecture-icon-release/Icon-package_07312026.5846e92413caa21490223536cc97f1269e44fa92.zip`
- SHA-256 of the zip: `d2d166c453526471749d520e0db022c459abef759d2946cf2dd1d1c992dc6526`
  (13,988,918 bytes). Two separate downloads on 2026-12-11 produced the same hash, and every one of
  the 144 vendored files was compared byte for byte with the corresponding entry read straight from
  that zip.
- The package contains 1,852 SVGs (plus PNGs) and no licence file.
- Safety: all 1,852 SVGs pass the safety check in `scripts/aws-icons.mjs` (`svgProblems`): no
  DOCTYPE or ENTITY, no `script`, `style`, `foreignObject`, `image`, `a`, embedded content or
  animation elements, no `on*=` attributes, no `javascript:` or `data:` URLs, no `@import`, and
  every `href`/`url()` is a local `#fragment` reference. The generator refuses to vendor a file
  that fails, and `--check` re-runs it on the vendored text.
- Some files use CRLF line endings. They are kept byte-identical: `.gitattributes` marks
  `assets/aws-architecture-icons/**/*.svg` as `-text`, and the manifest JSON is in
  `.prettierignore`.

## 3. Service catalogue

`AWS_SERVICES` (`catalog.ts`) holds one `AwsServiceEntry` per service or resource: canonical id
(the `node.service` value, matching `ServiceIdSchema`), official name, short name, category,
generic canonical kind, icon key, lower-case aliases, Terraform and CloudFormation resource types,
placement (`global`, `regional`, `vpc`, `regional-or-vpc`, `any`), allowed parent group kinds,
inbound interaction (`async_message` for SQS, SNS, EventBridge, Kinesis, Firehose, MSK, MQ, SES,
Scheduler, Pipes) and known `node.config` keys.

Lookups: `getService(id)`, `serviceForTerraform(type, attrs?)`,
`serviceForCloudFormation(type, attrs?)`, `listServicesByCategory()`, `AWS_CATEGORY_ORDER`,
`AWS_CATEGORY_NAMES`, and `searchServices(query, limit)` (deterministic ranking over id, short
name, name and aliases; ties keep catalogue order). Each resource type maps to at most one entry.
Attribute refinements: `aws_lb` / `AWS::ElasticLoadBalancingV2::LoadBalancer` default to the
ALB, and `load_balancer_type` / `Type` of `network` or `gateway` give the NLB or GWLB; an RDS
cluster with a non-Aurora `engine` / `Engine` is `aws.rds`; an ECS service with launch type
`FARGATE` is `aws.fargate`. Container resources (`aws_vpc`, `aws_subnet`, accounts) are not node
services and are not mapped; they become typed groups.

Ported data (attributed in the file header, `THIRD_PARTY_NOTICES.md` and `licenses/ASSETS.json`):
Terraform/CloudFormation pairs from dataengileb/diagramon (MIT, `src/iac.js` `CATALOG`, commit
`456599a0`) and CloudFormation type names from awslabs/diagram-as-code (Apache-2.0,
`definitions/definition-for-aws-icons-light.yaml`, commit `8df0cb8d`). Every row was checked
against the CloudFormation resource reference and the Terraform AWS provider; `AWS::Glacier::Vault`
and `AWS::DirectConnect::Connection` were dropped as not being CloudFormation types. Nothing was
taken from patrickchugh/terravision (AGPL), and no icon was taken from any repository.

## 4. Update procedure (new AWS release)

1. Download the new icon package from <https://aws.amazon.com/architecture/icons/> into an empty
   scratch folder outside the repository; record its URL and SHA-256. Extract it there. Treat it
   as untrusted data (nothing in it is executed).
2. Update `RELEASE`, `RELEASE_DIR` and `PACKAGE` in `scripts/aws-icons.mjs` and the folder name
   prefixes (`..._07312026`) if they changed. Fix any `ICON_SOURCES` path that the release renamed.
3. `node scripts/aws-icons.mjs --from <extracted dir>` — vendors the selection, removes files that
   are no longer selected, regenerates the manifest, then runs `--check`. It refuses unsafe SVGs.
   Move or delete the old release folder (the inventory covers only the listed folder).
4. Update `licenses/ASSETS.json` (release, URL, package hash, retrieved date, coverage path) and
   run `node scripts/check-assets.mjs --write`, then review the diff.
5. Update `assets/aws-architecture-icons/README.md`, this document and `THIRD_PARTY_NOTICES.md`.
6. Re-read the AWS icons page, trademark guidelines and Site Terms for changed terms (section 6).
7. `npx vitest run packages/aws-architecture` (catalogue, icons, `--check`, inventory) and the
   visual goldens of the AWS fixtures; review the rendered icons.

Adding a service: add the `ICON_SOURCES` row (key -> package path), add the catalogue entry with
that key, run step 3 with the package. The tests fail if a catalogue icon is missing, if a
vendored icon is not referenced, or if a resource type is mapped twice.

## 5. Usage constraints (product rules)

From the AWS Architecture Icons page and toolkit guidance:

- Icons are drawn **unmodified**: no recolouring, cropping, flipping, rotating, reshaping or
  resizing out of aspect ratio. Only uniform scaling to the node size.
- Current icons only; replace them when AWS publishes a newer release.
- Services are named with "AWS" or "Amazon" as in the official name (`name` in the catalogue).
- No use of the icons in ArchFlow's own branding, logo, product name or marketing artwork; no
  implied endorsement by or partnership with AWS.
- Attribution wherever the icons are displayed or exported (`AWS_ICON_ATTRIBUTION`): "Amazon Web
  Services, AWS, the Powered by AWS logo, and the AWS icons are trademarks of Amazon.com, Inc. or
  its affiliates."
- Icons are decoded and drawn on canvas; SVG text is never inserted into the DOM (strict CSP).

## 6. Commercial redistribution status: UNRESOLVED

**This gates production shipping.** The owner decided to bundle the icons in the repository and
build; whether AWS permits a third-party commercial product to redistribute them is not settled.

What AWS says:

- AWS Architecture Icons page: "We allow customers and partners to use these toolkits and assets
  to create architecture diagrams." It also says icons may be put "in materials like whitepapers,
  presentations, data sheets, and posters", and "You can build diagrams with preexisting
  libraries on third-party tools."
- AWS Site Terms (<https://aws.amazon.com/terms/>, last updated 2025-06-04), licence and site
  access: "This license does not include any resale or commercial use of the AWS Site or its
  contents." The icon package is downloaded from the AWS site.
- AWS Trademark Guidelines (<https://aws.amazon.com/trademark-guidelines/>) govern use of AWS
  marks; they do not grant a licence to redistribute the icon set.
- The package itself contains no licence file.

Web check on 2026-12-11 (read-only fetch of <https://aws.amazon.com/architecture/icons/>): the
served page contains no FAQ section and no sentence about licensing, redistribution, modification,
commercial use or trademarks beyond the quotes above; the only contact offered is the general
"Contact Us" link. No newer explicit redistribution statement was found. (If an FAQ is rendered
only by client-side script, it was not visible to the fetch; re-check in a browser before
relying on this.)

Reading: the permission covers using the icons **to create architecture diagrams**, which is what
ArchFlow's users do, and third-party diagram tools are acknowledged. It does not expressly allow
a third party to redistribute the icon files inside a commercial product, and the Site Terms
read literally against commercial use of site contents. Many commercial diagram tools ship the
icons, but whether they hold written agreements with AWS is not known.

What ArchFlow does to reduce the risk:

- Icons are vendored **unmodified** (byte-identical, SHA-256 pinned), from the **current** release.
- Only the icons needed (144 of 1,852) are bundled; the AWS logo group icon is excluded.
- Services carry their **full official names** ("Amazon EC2", "AWS Lambda").
- Attribution: "Amazon Web Services, AWS, the Powered by AWS logo, and the AWS icons are trademarks
  of Amazon.com, Inc. or its affiliates." (`AWS_ICON_ATTRIBUTION`, README, notices).
- **No implied endorsement**: the icons are not used in ArchFlow branding; ArchFlow states it is
  not affiliated with or endorsed by AWS.
- The asset is inventoried with its terms and status in `licenses/ASSETS.json`, and a unit test
  keeps the inventory and hashes honest.

Recommended resolution before any production deploy that includes the icons:

1. Ask AWS for **written confirmation** that bundling the unmodified icon set in a commercial web
   diagramming product is permitted, via the AWS Architecture Icons contact (the "Contact Us"
   route on the icons page) or AWS legal / trademark contacts; or
2. obtain a **counsel opinion** that the use is permitted under the published terms.

Until then, production builds that include the icons must not be deployed. If permission is
refused, the fallback recorded in the Phase 0 plan is to load a user-supplied official package
from local disk at run time (never redistributed by ArchFlow).

## 7. Catalogue completeness and the legend

`packages/aws-architecture/test/legend.test.ts` enforces, for every catalogue entry: a stable id
matching `ServiceIdSchema`, a display name, a category in `AWS_CATEGORY_ORDER`, an icon key that
resolves to a vendored asset with a SHA-256, a provenance path inside the official package
(`source`), an existing repository file, and the single icon release (`AWS_ICON_RELEASE`, Release
24). All 136 entries resolve; there are no gaps. The ten required categories (compute, networking,
storage, database, security, application integration, analytics, management, developer tools,
AI/ML) each have services. A missing icon is never replaced by a generic box: the validator
reports `aws.unknown_icon` and the legend reports `aws.legend_missing_icon`.

Container icons: the release has icons for AWS Cloud, account, Region, VPC, public and private
subnet and Auto Scaling group (`groupIcon`). It has none for Availability Zone, security group,
network ACL or a generic group; those containers are drawn, and shown in the legend, as styled
frames (`AWS_GROUP_STYLES`: colour and line style from the toolkit), and the test pins that list.
The isolated subnet reuses the private subnet icon with a dashed border. No needed official icon
is missing from the vendored release, so none is listed as missing. See `AWS_LEGEND.md`. Section 6
(redistribution UNRESOLVED) is unchanged.
