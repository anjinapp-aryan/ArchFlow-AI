# ArchFlow diagram importers (`@archflow/diagram-importers`)

Status: implemented in P1.4 (2026-11-26). Evidence: `docs/research/IMPORTER_FIDELITY.md`; acceptance test: `packages/importer-eval/test/acceptance.test.ts`.

## 1. Decisions (long-term)

| Question                    | Decision                                                                                                                                                                                                                                                                                                                                                                                       | Why                                                                                                                                                                                                                                       |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Importer route              | **Our own TypeScript importers that emit the canonical model directly.** CogniFlow is a reference, not a dependency; the native AnimatedDiagrams importer is the oracle.                                                                                                                                                                                                                     | The only browser-capable candidate (CogniFlow) failed the corpus and its output model cannot carry size, stroke, routing, groups or nesting. The native importer cannot run in the browser. Emitting the canonical model avoids a second lossy model. |
| Reuse                       | Parsers and layout are reused, not written: **saxes** (strict XML, ISC) and **dagre** (layered layout, MIT, the algorithm family Mermaid uses). Mermaid syntax is parsed by our own small parser.                                                                                                                                                                                               | REUSE > BUILD where a mature permissive library exists. The official Mermaid parser needs the full Mermaid runtime and a DOM (megabytes); a focused parser for the two supported diagram types is small (all of our code, validator included, is about 46 KB minified) and fully testable. |
| Groups                      | **Kept** in the canonical model, now with an optional `frame` rectangle (canonical minor 1). The renderer adapter still cannot draw them: it rejects groups by default and offers an explicit `groups: "flatten"` option that reports `info.groups_flattened`.                                                                                                                                | Groups are real architecture information (VPCs, subnets, bounded contexts). Losing them at import time would make them impossible to support later; losing them at render time is visible and reversible.                                 |
| Plain lines                 | A connector with **no arrowhead imports as `direction: "none"`**; an arrow only at the source is `backward`. Nothing is inferred.                                                                                                                                                                                                                                                             | Inventing a direction sends animated packets the wrong way. The validator allows packets either way on `none` edges; the product can ask the user later.                                                                                 |
| Native importer             | Stays a **dev oracle**, frozen in `fixtures/diagrams/results.json`. Not needed by CI or users.                                                                                                                                                                                                                                                                                                  | Windows + Qt binary; useful to compare behaviour, never shipped.                                                                                                                                                                        |
| Runtimes                    | Identical behaviour in Node and browsers: no DOM, no font measurement, no clocks, no randomness. draw.io decompression uses the standard `DecompressionStream("deflate-raw")`.                                                                                                                                                                                                                 | Deterministic outputs (proven byte-identical in Chrome and Node by a test) and server-free use on Cloudflare static hosting.                                                                                                           |

## 2. API

```ts
importDrawio(text, { page?, diagramId?, name? }): Promise<ImportResult>
importMermaid(text, { diagramId?, name? }): ImportResult
importDiagram(text, "drawio" | "mermaid", options): Promise<ImportResult>
detectFormat(text, fileName?): "drawio" | "mermaid" | undefined

type ImportResult =
  | { ok: true; document: CanonicalDocument; warnings: ImportIssue[] }
  | { ok: false; errors: ImportIssue[]; warnings: ImportIssue[] };
interface ImportIssue { code: string; message: string; source?: string } // source = cell id or "line N"
```

Every successful result has passed `validateCanonical`; validator warnings are passed through as `validation.*` warnings. A document that would fail validation is returned as `ok: false` (an importer bug, never a silent repair).

## 3. What is supported

### draw.io / diagrams.net (`.drawio`, `.xml`)

- Uncompressed and **compressed** pages (base64 + raw DEFLATE + URI encoding), `<mxfile>` with several pages (page 1 by default, `page` option, warning when more exist), bare `<mxGraphModel>`.
- Shapes on every layer; `UserObject`/`object` wrappers (id and label taken from the wrapper).
- **Absolute geometry**: children of containers are converted from parent-relative coordinates through any depth; width/height kept; shapes below 20 px enlarged with a warning.
- Containers (`swimlane`, `container=1`, titled `group`, or any shape with child shapes) become canonical **groups** with frames and nesting; untitled selection groups are flattened (warning).
- Connectors: source/target, `startArrow`/`endArrow` (default end arrow `classic` as in draw.io), arrowhead shape (`classic/block` -> triangle, `open`, `diamond*`, `oval/circle/dot`; others -> triangle with a warning), `dashed`, dotted (`dashPattern` starting with 1), routing (`curved=1`, orthogonal/elbow/entity-relation styles), waypoints (absolute), labels from `value` plus **edge-label child cells**.
- **Connection points** -> canonical `fromAnchor`/`toAnchor` (minor 3), computed as draw.io does (`src/drawio-anchors.ts`, ported from draw.io `44dc33fb`): a point needs both `exitX` and `exitY` (`entryX`/`entryY` at the target); `exitDx`/`exitDy` are added in pixels; with the default `exitPerimeter` the point is projected onto the frame along the ray from the centre (`RectanglePerimeter`, including its corner rule); `direction` (with the default `anchorPointDirection`), `rotation` and, with `exitPerimeter=0`, `flipH`/`flipV` are applied in draw.io's order. Reported and left out: a half-specified point (`drawio.anchor_partial`), non-numeric values (`drawio.anchor_invalid`; a bad Dx/Dy counts as 0 as in draw.io), a point that does not end up on the frame because of rotation or `exitPerimeter=0` (`drawio.anchor_unsupported`). Points on ellipse, rhombus, triangle, hexagon or cloud outlines are attached to the frame in the same direction (`drawio.anchor_approximated`, except at side midpoints, where both agree). A custom `jettySize` on an anchored orthogonal connector is reported (`drawio.jetty_size_ignored`; ArchFlow uses draw.io's automatic 20 px).
- Labels: HTML labels are converted to plain text (tags removed, never interpreted; entities decoded once); plain labels verbatim; > 200 characters truncated with a warning.
- **Semantic metadata** on `UserObject`/`object` wrappers (custom attributes):
  - `kind` on a shape: explicit component kind (canonical name, case-insensitive, or the aliases `database`, `load balancer`/`load_balancer`/`lb`, `api_gateway`, `message_queue`, `actor`).
  - `async` on a connector: `true`/`1` -> `interaction: async_message`, `false`/`0` -> `interaction: sync_request`. Explicit, so it overrides the line style (a dashed line no longer implies async).
  - `timeout` (milliseconds, or a number with `ms`/`s`) and `isolates_failure` (`true`/`false`/`1`/`0`): validated, then reported as `drawio.attribute_unsupported`. The canonical model has no field for them yet (proposal: `docs/audits/CANONICAL_MINOR3_SEMANTIC_PROPOSAL.md`).
  - Invalid values (`drawio.attribute_invalid`), attributes in the wrong place (`drawio.attribute_unsupported`) and any other custom attribute (`drawio.attribute_ignored`) are reported and never applied. draw.io's own wrapper attributes (`label`, `tooltip`, `link`, `linkTarget`, `placeholders`, `tags`) are not metadata.
- **Component kind**, in this order of precedence:
  1. explicit `kind` attribute;
  2. cloud icon from the draw.io shape libraries (AWS `mxgraph.aws4.*` shape or `resIcon`, Azure `mxgraph.azure.*` and `img/lib/azure2/...svg`, GCP `mxgraph.gcp2.*`, Kubernetes ingress `prIcon=ing`): `ICON_KINDS` in `src/kinds.ts`;
  3. generic shape: cylinder/datastore -> `db`, rhombus -> `decision`, document, cloud, actor -> `user`, queue;
  4. strict label keywords (`inferImportedKind`): only `queue`, `cache`, `db`, `gateway`, `balancer`; never when the label names a role ("User Service", "Kafka Consumer", "DB Proxy"); several matching kinds ("Redis DB") are ambiguous and reported as `drawio.kind_ambiguous`;
  5. `service`.

  Kinds from steps 2 and 4 are listed in one `drawio.kind_inferred` warning. Container platforms (ECS, EKS, AKS, GKE, Kubernetes pods/services) have no canonical kind and stay `service`. The text-description parser keeps its own first-match inference (`inferKind`, same keyword table).
- Ids rewritten deterministically to the canonical charset (FNV-1a suffix for long ids), unique per kind, reported once.

### Mermaid flowchart (`flowchart`, `graph`)

- Directions TB/TD/BT/LR/RL; frontmatter `title`; `%%` comments and `%%{init}%%` directives; `;` separators.
- Node shapes `[]`, `()`, `([])`, `[[]]`, `[()]` (-> `db`), `(())`, `((()))`, `{}` (-> `decision`), `{{}}`, `[//]`, `[/\]`, `>]`, and `id@{ shape: ..., label: ... }`.
- Labels: quoted, markdown strings, `#quot;`/`#35;` entity codes, HTML entities, `<br>`.
- Links: `-->`, `---`, `-.->`, `-.-`, `==>`, `<-->`, `<-.->`, `o--o`, `--o`, `x--x`, `--x`, longer links, `|label|` (quoted labels may contain `|`), `-- label -->`, `== label ==>`, `-. label .->`, chains, `&` fan-out, edge ids `e1@-->`.
- Subgraphs (`id [title]`, `id["title"]`, `"title"`, bare words), nesting; a node first used outside joins the first subgraph that lists it.
- Layout: dagre, rank separation 70, node separation 50; node width from a **deterministic** text-width table (no font measurement); group frames enclose members and child groups plus a title band.

### Mermaid sequence diagrams (`sequenceDiagram`)

Diagram **and** scenario:

| Mermaid                                      | Canonical                                                                                                       |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `participant X as Label`, `actor` (-> `user`) | node in a row (left to right)                                                                                    |
| `box Title ... end`                           | group with frame                                                                                                 |
| each communicating pair                       | one connector; `both` if requests flow both ways                                                                 |
| `->>`, `->`                                   | packet `request`                                                                                                 |
| `-->>`, `-->` (dashed)                        | packet `response` with `respondsTo` the latest unanswered opposite request that has ended; otherwise `success` |
| `-x`, `--x`                                   | packet `error`                                                                                                   |
| `-)`, `--)`                                   | packet `event` (async)                                                                                           |
| `+` / `-`, `activate` / `deactivate`          | `node_state` `active` intervals                                                                                  |
| `Note ...`                                    | `note` event                                                                                                     |
| `par ... and ... end`                         | branches start at the same instant; continues after the longest branch                                         |
| `loop`, `alt`, `opt`, `critical`, `break`     | played once in document order (warning: logic not represented)                                                  |

Timing: first message at 300 ms, each message 800 ms, 200 ms gap; deterministic. The scenario always passes the semantic validator (responses never start before their request ends).

## 4. What is not supported (reported, never silent)

draw.io: connectors to containers or text cells, self-loops, dangling connectors (all dropped with a warning); free text cells (ignored with a warning; not components); `%placeholders%` (imported as written); images/icons, colours, fonts; embedded draw.io in `.svg`/`.png`.

Mermaid: every diagram type except flowchart/graph and sequenceDiagram (`mermaid.unsupported_diagram`); links to subgraphs; invisible links; styling (`classDef`, `class`, `style`, `linkStyle`), `click` (never followed); per-subgraph `direction`; thick links are imported as solid; cross arrowheads as triangles; sequence `destroy`, `autonumber`, `title`, `link(s)`, `properties`, `details`; bidirectional messages (`<<->>`) as one message.

## 5. Issue codes

Errors (import fails): `drawio.not_text`, `drawio.too_large`, `drawio.empty`, `drawio.malformed`, `drawio.doctype_rejected`, `drawio.too_complex`, `drawio.no_model`, `drawio.no_page`, `drawio.decompress_failed`, `drawio.no_components`, `drawio.too_many_nodes`, `drawio.too_many_edges`, `drawio.too_many_groups`; `mermaid.not_text`, `mermaid.too_large`, `mermaid.empty`, `mermaid.unsupported_diagram`, `mermaid.not_flowchart`, `mermaid.not_sequence`, `mermaid.no_nodes`, `mermaid.no_participants`, `mermaid.sequence_too_long`, `mermaid.too_many_events`; `validation.*` (importer produced an invalid document, i.e. a bug).

Warnings (import succeeds): `import.ids_rewritten`, `import.label_truncated`; `drawio.multiple_pages`, `drawio.placeholders_not_expanded`, `drawio.duplicate_cell_id`, `drawio.selection_group_flattened`, `drawio.text_ignored`, `drawio.missing_geometry`, `drawio.node_resized`, `drawio.dangling_edge`, `drawio.edge_to_group`, `drawio.edge_unsupported_endpoint`, `drawio.self_loop`, `drawio.waypoints_truncated`, `drawio.arrow_mapped`, `drawio.kind_inferred`, `drawio.kind_ambiguous`, `drawio.attribute_invalid`, `drawio.attribute_unsupported`, `drawio.attribute_ignored`, `drawio.anchor_partial`, `drawio.anchor_invalid`, `drawio.anchor_unsupported`, `drawio.anchor_approximated`, `drawio.jetty_size_ignored`; `mermaid.ignored_<keyword>`, `mermaid.unrecognised_statement`, `mermaid.unbalanced_end`, `mermaid.unclosed_subgraph`, `mermaid.unclosed_block`, `mermaid.subgraph_direction_ignored`, `mermaid.id_conflict`, `mermaid.invisible_link`, `mermaid.edge_to_group`, `mermaid.self_loop`, `mermaid.thick_link`, `mermaid.cross_arrow`, `mermaid.destroy_ignored`, `mermaid.block_flattened`, `mermaid.deactivate_inactive`, `mermaid.self_message`, `mermaid.bidirectional_message`; `validation.<warning code>`.

## 6. Security and resource limits

- Input is data only. Nothing is executed, fetched or followed (no URLs, no `click` handlers, no image loading). HTML labels are stripped as text, never parsed by a browser.
- XML: `DOCTYPE`/`ENTITY` refused before parsing (no entity expansion, no external entities); strict well-formedness (saxes); at most 50,000 elements and depth 64.
- Inputs above 4,000,000 characters rejected; compressed pages above 16 MB after inflation rejected (decompression-bomb guard, streamed).
- Output bounded by the canonical limits (500 nodes, 1,500 edges, 100 groups, 5,000 events, 10 min scenarios).
- Fuzzing: 1,200 seeded mutations of the corpus per run; importers never throw and never return an invalid document.

## 7. Size

Browser bundle of importers + validator, esbuild minified: 147,732 B, **49,117 B gzip** (our code 45.7 KB, dagre 48.0 KB, zod 25.8 KB, saxes 23.6 KB, xmlchars 4.1 KB before gzip).

## 8. Infrastructure importers (Phase 4)

Four more importers read infrastructure source as untrusted data and emit canonical documents with **provenance** (canonical minor 5). Every node and edge records where it came from:

- `format`;
- `ref`, a stable source identity such as `aws_lb.web`, `Deployment/shop/api`, `service:web` or `tag:pets`;
- `type`, `file` and `line`;
- `inferred`, for relationships that are conclusions rather than statements of the source;
- `evidence`;
- a bounded, redacted `attrs` record. Its standard keys (`public`, `replicas`, `encrypted`, `tls`, `auth`, `privileged`, `secrets_inline`, `healthcheck`, `multi_az`, `ports`, `op:<METHOD> <path>`) feed architecture validation and comparison.

Provenance is never rendered. Each importer parses its format into a source-keyed spec, and the shared builder (`src/infra/graph.ts`) maps it to canonical ids, drops dangling references with a warning, enforces the limits, lays the graph out with dagre and validates the result.

- **Terraform** (`.tf`, `.tf.json`, one file or a module directory). A bounded, hand-written HCL2 parser (`src/infra/hcl.ts`); expressions are never evaluated.
  - Resource types map to component kinds through AWS/Azure/GCP tables, and unknown types become `service`.
  - VPCs, subnets, VNets and resource groups become nested boundaries.
  - IAM, routing, listeners, target groups and similar plumbing are hidden, but still connect components.
  - AWS security groups become attrs (plus inferred edges between groups).
  - Modules become one `cloud` component each; module sources are never read.
- **Kubernetes** (multi-document YAML, `kind: List`).
  - Workloads become components, with the kind guessed from the image or name. Services become `balancer`s connected to the workloads they select. An Ingress becomes a `gateway`.
  - ConfigMaps and Secrets are drawn only when referenced; Secret data is never read. PVCs and PVs become storage. Namespaces become boundaries.
  - HPA, NetworkPolicy and ServiceAccount become attrs.
  - Inferred edges come from env/ConfigMap values that name a Service.
  - Helm templates are refused; kustomizations are skipped.
- **Docker Compose**.
  - Services become components and named volumes become `document`s; a service is placed in its first network, as a boundary.
  - `depends_on`, `links`, `volumes_from` and `network_mode: service:x` give explicit edges. Environment values naming another service give inferred edges.
  - Dockerfiles, env files, secrets, `extends` and `include` are never read, and `${VAR}` is never resolved.
- **OpenAPI 3.0 / 3.1** (YAML or JSON).
  - The model is API client -> API gateway -> one service per tag (or first path segment) -> the 40 most referenced schemas. OAuth2/OIDC identity providers and webhook/callback subscribers are added.
  - Operations become `op:` attrs.
  - External `$ref`s and server URLs are never fetched. Swagger 2.0 is refused.

API (all exported from `@archflow/diagram-importers`; the infrastructure exports come from `src/infra/index.ts`):

```ts
// format detection and the single entry point (src/index.ts)
type SourceFormat = "drawio" | "mermaid" | "plantuml" | "terraform" | "kubernetes" | "compose" | "openapi";
detectFormat(text, fileName?): SourceFormat | undefined        // diagram extensions first, then detectInfraFormat, then diagram content
importDiagram(text, format: SourceFormat, { page?, fileName?, diagramId?, name? }): Promise<ImportResult>
detectInfraFormat(text, fileName?): "terraform" | "kubernetes" | "compose" | "openapi" | undefined

// infrastructure importers (synchronous)
importTerraform(text, { fileName?, diagramId?, name? }): ImportResult
importTerraformFiles(files: { name: string; text: string }[], { diagramId?, name? }): ImportResult
importKubernetes(text, { fileName?, diagramId?, name? }): ImportResult
importCompose(text, { fileName?, diagramId?, name? }): ImportResult
importOpenApi(text, { fileName?, diagramId?, name? }): ImportResult

// shared back end, also exported
buildArchitecture(spec, issues), safeValue(key, value), safeAttrs(entries), isSecretKey(key), lineOf(text, offset),
parseYamlStream(text, issues, format), YAML_LIMITS
```

The `ImportResult` contract is the same as in section 2: a successful result has passed `validateCanonical`. Issue codes use the format as prefix (`terraform.*`, `kubernetes.*`, `compose.*`, `openapi.*`) plus the shared `import.*` and `validation.*` codes.

The complete per-format construct tables, issue code lists, detection rules, security and resource limits, redaction rules, test performance figures and bundle sizes are in [`docs/audits/PHASE4_IMPORTER_SUPPORT_MATRIX.md`](../audits/PHASE4_IMPORTER_SUPPORT_MATRIX.md). The validation rules that read the provenance attrs are in [`docs/audits/PHASE4_VALIDATION_RULES.md`](../audits/PHASE4_VALIDATION_RULES.md).

## 9. AWS structure and CloudFormation (canonical minor 6)

Terraform and CloudFormation imports write the typed AWS vocabulary of canonical minor 6: `node.service` (catalogue id from `serviceForTerraform` / `serviceForCloudFormation`; `kind` is unchanged) and `group.kind`. draw.io keeps the service id of `mxgraph.aws4.*` shapes (`serviceFromIcon` in `kinds.ts`; only ids the catalogue guarantees, no group kinds yet).

- **Containers.** VPC -> `aws.vpc` inside an `aws.region` container (literal provider region; otherwise labelled "Region (not stated)"; CloudFormation never states it). Regional services outside any VPC are placed in the Region. A literal `availability_zone` (Terraform) or a literal zone / `Fn::Select [i, Fn::GetAZs]` (CloudFormation, labelled "Availability Zone i+1") creates an `aws.availability-zone` container inside the VPC and the subnet moves into it.
- **Subnet tiers.** Public: `map_public_ip_on_launch` / `MapPublicIpOnLaunch` true, or a route to an internet gateway in its route table. Private: a route out through anything else (NAT gateway, transit gateway, peering, ...). Isolated: a route table with no route out. Terraform also honours `aws_route`, the main route table and `aws_vpc.x.main_route_table_id`. Anything else stays an untyped subnet.
- **Empty containers** are dropped as before, so a tier that spans several subnets (a load balancer in two public subnets) sits in the VPC.
- **CloudFormation** (`importCloudFormation`, `.json`/`.yaml`/`.yml`/`.template`, SAM types mapped directly): same pipeline as Terraform (`detect -> parse -> ArchitectureSpec -> buildArchitecture`), provenance format `cloudformation`, ref = logical id. YAML short forms (`!Ref`, `!GetAtt`, `!Sub`, ... see `CFN_INTRINSIC_TAGS`) are rewritten to their long form as plain data by `parseYamlStream`; intrinsics are never evaluated, macros/transforms are not run, nested stacks and URLs are never fetched. Edges: references (`Ref`, `Fn::GetAtt`, `${X}` in `Fn::Sub`), `DependsOn`, and connector resources (listeners, listener rules, target groups, event source mappings, SNS subscriptions, API Gateway methods/integrations, WAF associations). Limits: 4 MB, 2,000 resources read, depth 64, 200,000 values walked, canonical node/edge limits.
- **New standard attrs**: `backup_retention`, `pitr` (read by `aws.backup_recovery`).

New warning codes: `terraform.aws_region_unknown`, `terraform.subnet_tier_unknown`, `cloudformation.aws_region_unknown`, `cloudformation.subnet_tier_unknown`, `cloudformation.plumbing_hidden`, `cloudformation.unknown_resource_type`, `cloudformation.nested_stack_not_expanded`, `cloudformation.transform_not_expanded`, `cloudformation.too_many_resources`, `cloudformation.too_complex`, `cloudformation.invalid_resource`, `cloudformation.multiple_documents`. Errors: `cloudformation.syntax_error`, `cloudformation.yaml_error`, `cloudformation.too_deep`, `cloudformation.no_resources`, `cloudformation.too_large`, `cloudformation.empty`, `cloudformation.no_components`.

## AWS importer bundle (lazy, separate budget)

The AWS-specific importer code is a separate bundle, loaded only when an AWS source is imported, so the always-loaded importers keep their original budgets. Details and numbers: [`docs/audits/AWS_BUNDLE_SPLIT.md`](../audits/AWS_BUNDLE_SPLIT.md).

- **In the AWS bundle** (`packages/diagram-importers/src/aws/`): the CloudFormation importer, the AWS service catalogue (imported through the `@archflow/aws-architecture/catalog` subpath, which does not reach the icon data), the Terraform resource -> service mapping and AWS plumbing types, and the draw.io `mxgraph.aws4.*` tables (service ids and kinds). Public subpath: `@archflow/diagram-importers/aws` (`importCloudFormation`, `AWS_IMPORTER`, limits).
- **Loading**: `src/aws-loader.ts` holds `loadAwsImporter()` (one dynamic `import("./aws/index.ts")`), `awsImporter()` (the loaded hooks or undefined) and `needsAwsImporter(format, text)` (CloudFormation always; Terraform when the text names `aws_*` resources or the `aws` provider). `importDiagram` and the web `pipeline.ts` await it before the synchronous importers run; `importDrawio` loads it itself after decoding the page when the XML uses `mxgraph.aws4.`. The importers read the loaded hooks through `awsImporter()`.
- **Synchronous callers** (`importTerraform`, `importTerraformFiles`, `kindFromIcon`, `serviceFromIcon`) see the hooks only after `await loadAwsImporter()`. Without them Terraform still imports, but AWS nodes carry no `service` id, AWS plumbing types (IAM, routes, listeners, ...) are not hidden and regional services are not placed in a Region container. Use `importDiagram`, or load the importer first (tests do).
- **`importCloudFormation` is no longer exported from `@archflow/diagram-importers` / `infra/`.** Use `importDiagram(text, "cloudformation")` or `@archflow/diagram-importers/aws`.
- **Web build**: `apps/web/build.mjs` builds the app as an ES module with code splitting (`<script type="module">`, content-hashed chunks next to the app file); the `import()` becomes a chunk fetched on demand. Same-origin module scripts satisfy `script-src 'self'`; no inline code. In the web app the catalogue is also used by the editor, so esbuild places it in a chunk shared with the app; the importer-only chunk is small.
- **Budgets** (gzip, enforced by `packages/diagram-importers/test/browser.browser.test.ts`, built by `test/bundles.ts`; leak guard in `test/aws-bundle-split.test.ts`): diagrams < 64,000 (63,711), infra < 64,000 (63,645), AWS <= 21,008 (20,007 + 5%, approved 2026-12-12).
- **API Worker**: server code imports `@archflow/aws-architecture` for the catalogue and `validateAwsHierarchy`. The validator takes icon-key knowledge from `icon-keys.ts` (a 3 KB key index generated by `scripts/aws-icons.mjs`), not from `icons.ts`, so the 540 KB of icon SVG data stays out of the Worker bundle.
