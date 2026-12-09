# Phase 4: reuse audit (infrastructure import, architecture intelligence, AI explain)

**Date:** 2026-12-08
**Status:** read-only audit written alongside the Phase 4 implementation. It records and checks the lead's dependency decisions; it changes no code, manifest or lockfile.
**Strategy applied:** REUSE → ADAPT → INTEGRATE → IMPROVE → BUILD only if necessary (same as `PHASE1_OPENSOURCE_REUSE_AUDIT.md`).
**Inputs:** `CLAUDE.md`, `docs/architecture/DEPENDENCY_DECISIONS.md`, `docs/audits/PHASE1_OPENSOURCE_REUSE_AUDIT.md`, `scripts/check-licenses.mjs`, `scripts/license-exceptions.json`, `packages/diagram-importers/package.json`, the Phase 4 sources present in the working tree on 2026-12-08 (several are still contract stubs).

## Method and boundaries

- **Metadata:** `npm view <pkg> version license dependencies repository.url time.modified dist.unpackedSize` and `gh api repos/<owner>/<repo>` (licence SPDX id, last push, archived flag, top language, stars), all run on 2026-12-08. READMEs were read through `gh api …/readme` where a claim depended on them.
- **One measurement:** `yaml` 2.9.1 bundled with esbuild (`--bundle --minify --platform=browser`, exports `parseAllDocuments`, `LineCounter`, `isNode`) into the scratchpad: **97,369 B minified, 30,349 B gzipped**, no `new Function` and no `eval(` in the output.
- **Not done:** no package installed, no candidate code executed, no clone, no test run. Anything not checked this way is marked _not verified_.
- **Licence gate:** shipped code must be MIT, ISC, BSD-2/3, Apache-2.0, 0BSD, BlueOak, Unlicense, CC0, Python-2.0 or Zlib (`scripts/check-licenses.mjs`); MPL/EPL/LGPL/GPL/AGPL fail unless an exception is recorded in `scripts/license-exceptions.json` (today only dev-only exceptions exist).
- **Product rules that decide most rows** (from `CLAUDE.md`): everything runs in the browser; importers treat input as data and fetch nothing a file references; no `eval`/`new Function`; no execution of user-supplied tooling; 4 MB input cap; all output validated against the strict canonical schema.

## 1. Executive summary

**Verdict: one new runtime dependency (`yaml` 2.9.1, ISC, zero dependencies). Everything else is BUILD on existing ArchFlow components or REFERENCE (ideas only).** No research finding requires reversing a lead decision.

Two corrections to the lead's stated rationale (decisions stand):

1. **js-yaml is not "YAML 1.1 only".** Its README (5.5.1, 2026-12-06) says "YAML 1.2 parser and serializer" and "Supports the YAML 1.2 and YAML 1.1 specifications", and claims to pass the full YAML Test Suite. The honest reasons to prefer `yaml` are: (a) a document/AST API with source ranges plus `LineCounter`, which the importers use to cite the line of each piece of evidence (`infra/yaml.ts` `lineAt`); js-yaml reports positions only on errors (`YAMLException.mark`); (b) a built-in `maxAliasCount` (default 100) applied during `toJS`, while js-yaml has no documented alias-expansion limit (_not verified_ for 5.x); (c) zero runtime dependencies, whereas js-yaml 5.5.1 declares `argparse` (CLI); (d) per-document errors and warnings without throwing, which maps directly onto `Issues`. Note that js-yaml has had three release lines published on 2026-12-06 (5.5.1, 4.3.3, 3.15.3), which looks like a coordinated fix; the reason was _not verified_.
2. **Terraform CDK is archived.** `hashicorp/terraform-cdk` reports `archived: true`, so `@cdktf/hcl2json` (0.21.0, last modified 2025-06-04) is unmaintained in addition to being MPL-2.0. This strengthens decision 2.

Security observation for the implementers (not a dependency issue): the npm name **`tree-sitter-hcl` is a `0.0.1-security` placeholder**, i.e. npm replaced a malicious or squatted package under that name. The real grammar is `@tree-sitter-grammars/tree-sitter-hcl`. Anyone revisiting tree-sitter must not install the unscoped name.

| # | Area | Decision | Dependency added |
| --- | --- | --- | --- |
| 1 | YAML (Kubernetes, Compose, OpenAPI) | REUSE `yaml` 2.9.1 | yes: `yaml` (ISC, 0 deps) |
| 2 | Terraform / HCL2 | BUILD bounded HCL2-subset parser (+ `.tf.json` via `JSON.parse`) | no |
| 3 | Kubernetes | BUILD plain object walk over `yaml` output | no |
| 4 | Docker Compose | BUILD; validate only the subset read; compose-spec schema deferred | no |
| 5 | OpenAPI | BUILD internal `$ref` resolution with cycle protection; external refs never fetched | no |
| 6 | Architecture comparison | BUILD semantic identity matching | no |
| 7 | Validation / patterns | BUILD rule engine; REFERENCE rule-id/severity/evidence model of IaC scanners | no |
| 8 | AI explain | REUSE `llm-instructions` provider failover; no agent frameworks | no |

## 2. YAML parser

| Candidate | Version (date) | Licence | Size / deps | Browser | Security notes | Decision |
| --- | --- | --- | --- | --- | --- | --- |
| [`yaml`](https://github.com/eemeli/yaml) (eemeli) | 2.9.1 (2026-09-11); repo pushed 2026-09-23; `3.0.0-2` prerelease exists | ISC | 686 KB unpacked; **0 runtime deps**; 97 KB min / 30 KB gzip measured | yes (`browser` field in `package.json`, ESM build) | `maxAliasCount` (default 100, billion-laughs guard); `customTags: []` + `resolveKnownTags: false` keep `!!js/function`-style tags inert; `uniqueKeys`; no code generation in the bundle (measured) | **REUSE** (lead decision) |
| [`js-yaml`](https://github.com/nodeca/js-yaml) | 5.5.1 (2026-12-06) | MIT | 1.66 MB unpacked; dep `argparse` | yes | Safe by default since 4.x (no JS types); alias limit _not verified_; positions only on errors | REJECTED: no position-per-node API for evidence lines, one extra dependency. Licence and spec support are fine. |
| `@kubernetes/client-node` bundled `js-yaml` | – | – | – | – | – | see §4 |

How ArchFlow uses it (`packages/diagram-importers/src/infra/yaml.ts`): `parseAllDocuments` with `schema: "core"`, `customTags: []`, `resolveKnownTags: false`, `uniqueKeys: true`, `merge: true`; `toJS({ maxAliasCount: 100 })`; plus ArchFlow's own limits (`maxDocuments: 1000`, `maxDepth: 64`) and errors as `<format>.yaml_error` issues with a line number. Licence text must be added to `licenses/` and `THIRD_PARTY_NOTICES.md` when the web bundle ships it (same rule as saxes/dagre in `DEPENDENCY_DECISIONS.md` §8).

## 3. Terraform / HCL2

ArchFlow reads static `.tf` / `.tf.json` text only. Anything that runs Terraform, a provider plugin or a Go binary is out of scope by product rule ("everything runs in the browser", "nothing referenced by a file is fetched", no execution).

| Candidate | Repo / version | Licence | Activity | Size / deps | Browser | Decision and reason |
| --- | --- | --- | --- | --- | --- | --- |
| `@cdktf/hcl2json` | hashicorp/terraform-cdk, 0.21.0 | **MPL-2.0** | npm last modified 2025-06-04; **repo archived** | 1.84 MB unpacked (Go → WASM + Go runtime glue); dep `fs-extra` | _not verified_ (Node `fs` dependency suggests Node-first) | REJECTED: fails licence gate without an exception, unmaintained, ~1.8 MB for a format we read a subset of. |
| `hcl2-parser` | benc-uk/hcl2-parser, 1.0.3 | MIT | npm 2022-05-04; **repo archived** (last push 2021-08) | 4.04 MB unpacked (GopherJS build of HashiCorp HCL) | yes (GopherJS) | REJECTED: archived, 4 MB opaque generated JS blob that cannot be reviewed or bounded; GopherJS output not checked for `new Function` (_not verified_). |
| `@evops/hcl-terraform-parser` | eu-evops, 1.0.0 | MIT | npm 2022-04-05 | 6.3 MB unpacked | _not verified_ | REJECTED: stale, size. |
| `hcl-to-json` | gokmen, 0.1.1 | MIT | 2022 | deps `debug`, `lodash.get/set` | – | REJECTED: HCL1-era, stale. |
| `web-tree-sitter` + HCL grammar | tree-sitter/tree-sitter 0.27.2 (2026-11-07, MIT); `@tree-sitter-grammars/tree-sitter-hcl` 1.2.0 (Apache-2.0, repo pushed 2026-09-17) | MIT + Apache-2.0 | active | `web-tree-sitter` 4.7 MB unpacked; the grammar npm package ships a native addon (`node-addon-api`, `node-gyp-build`), so a grammar `.wasm` would have to be built by ArchFlow (tree-sitter CLI + Emscripten) and pinned like the engine; `tree-sitter-wasms` (prebuilt, Unlicense) is 51.8 MB unpacked | yes (WASM; `wasm-unsafe-eval` already allowed); dynamic-linking glue not checked for `new Function` (_not verified_) | REJECTED for now: second WASM toolchain and pinned artifact, concrete-syntax tree still needs a full evaluator for the subset we need, large integration cost. **Do not install the unscoped `tree-sitter-hcl` npm name** (security placeholder). Reconsider only if the in-house parser's coverage proves insufficient on real configurations. |
| `hcl2json` CLI | tmccombs/hcl2json | Apache-2.0 | active (pushed 2026-11-16) | Go binary | no | REJECTED: requires executing a binary. |
| `terraform-config-inspect` | hashicorp | **MPL-2.0** | pushed 2026-09-28 | Go library/CLI | no | REJECTED: Go, execution, MPL. |
| `terraform graph` / `terraform show -json` | HashiCorp Terraform | BUSL-1.1 since 1.6 (_not re-verified here_) | – | requires `terraform init`, providers, often credentials and state | no | REJECTED: runs Terraform and providers; also would need state that may contain secrets. |

**Decision: BUILD** a bounded HCL2 subset parser in `packages/diagram-importers/src/infra/terraform.ts` (currently a contract stub; `importTerraform`, `importTerraformFiles`). Scope it to what diagramming needs: `resource`/`data`/`module`/`variable`/`output`/`locals` blocks, attributes, nested blocks, string templates read as text, and references (`aws_lb.web.arn`, `module.x`, `var.x`) extracted as identifiers. Expressions are never evaluated; `count`/`for_each` produce one node with a multiplicity note; unknown syntax becomes a warning, not a failure. `.tf.json` uses `JSON.parse`. Hard limits on input size (4 MB, `MAX_INPUT_CHARS`), nesting depth and token count are required so pathological input cannot hang the tab.

### Terraform visualisers (ideas only)

| Tool | Licence | Activity | Runtime | Why not usable | Ideas reused |
| --- | --- | --- | --- | --- | --- |
| [Inframap](https://github.com/cycloidio/inframap) | MIT | pushed 2026-04-23 | Go CLI; reads tfstate or HCL; output via `dot` | server/CLI, Go | Per-provider "only show what matters" filtering: hide plumbing resources (IAM attachments, route-table associations, security-group rules) and fold them into the edges/nodes they configure; provider-specific grouping. |
| [Rover](https://github.com/im2nguyen/rover) | MIT | pushed 2025-07-30 | Go server; needs `terraform plan`/`show -json` | execution | Resource-type → icon/kind table; module boundaries as groups. |
| [Blast Radius](https://github.com/28mm/blast-radius) | MIT | pushed 2024-08-14 | Python + `terraform graph` | execution, stale | Module grouping, data sources visually distinct. |
| [Pluralith](https://github.com/Pluralith/pluralith-cli) | **MPL-2.0** | last push 2023-07-14 | Go CLI + hosted service | licence, service, dormant | none beyond "plan diff colouring" as a comparison idea. |
| [terravision](https://github.com/patrickchugh/terravision) | **AGPL-3.0** | pushed 2026-12-03 | Python, runs Terraform | AGPL (same position as DrawCMS in Phase 1), execution | **No code or text read**; only the public README claim that it hides "plumbing" resources, which is the same idea as Inframap. |

Kind mapping reuses ArchFlow's existing kind vocabulary and the draw.io sidebar style-name dictionary approach from Phase 1 (names only); no icon artwork is copied.

## 4. Kubernetes

| Candidate | Licence | Activity / size | Decision |
| --- | --- | --- | --- |
| `@kubernetes/client-node` 2.0.2 | Apache-2.0 | 55.6 MB unpacked; 16 runtime deps incl. `ws`, `undici`, `openid-client`, `tar-fs`, `socks`, `js-yaml` | REJECTED: a cluster API client for Node; we read manifests, not clusters. Its types are generated from OpenAPI and are not needed for a structural walk. |
| [KubeDiagrams](https://github.com/philippemerle/KubeDiagrams) | Apache-2.0 | pushed 2026-12-06; Python ≥ 3.9 package (GitHub's top language reads JavaScript because of bundled web assets); renders via the Python `diagrams`/Graphviz stack | REFERENCE: relationship rules (Service selector → Pod template labels, Ingress → Service backend, Deployment/StatefulSet → PVC/ConfigMap/Secret by reference, HPA → target), grouping by namespace. Helm/helmfile/live-cluster inputs are out of scope (templating = execution). |
| [k8sviz](https://github.com/mkimuram/k8sviz) | Apache-2.0 | last push 2023-08-28; Go, needs cluster access | REFERENCE: namespace-as-boundary layout, workload → pod-owner collapsing. |
| [kubeview](https://github.com/benc-uk/kubeview) | MIT | pushed 2026-12-05; Go server + web UI, live cluster | REFERENCE: ownership chain collapsing (Deployment → ReplicaSet → Pod shown as one component). |

**Decision: BUILD** (`infra/kubernetes.ts`, currently a stub): iterate the documents from `parseYamlStream`, dispatch on `apiVersion`/`kind`, unwrap `List` objects, derive edges from label selectors and named references only. Secret `data`/`stringData` values are never copied into provenance (the shared `graph.ts` already redacts and bounds attributes).

## 5. Docker Compose

| Candidate | Licence | Notes | Decision |
| --- | --- | --- | --- |
| [compose-spec](https://github.com/compose-spec/compose-spec) JSON Schema | Apache-2.0 | Repo pushed 2026-12-03. Validating with it needs a JSON-Schema validator: Ajv 8.20.0 (MIT, 4 deps, 1.03 MB unpacked) compiles schemas with `new Function` (measured in `DEPENDENCY_DECISIONS.md` §7.2), which ArchFlow's CSP and `web:build` forbid unless validators are precompiled at build time. | DEFERRED. Validating the whole spec would also reject files that ArchFlow can still draw (unknown extension keys, newer spec fields). If wanted later: precompile standalone validators at build time and use them only for warnings. |
| `compose-spec-schema` (npm) 1.0.0 | MIT | Third-party copy, last modified 2022-04-27, no repository field | REJECTED: stale copy of the schema with unclear provenance. |
| [docker-compose-viz](https://github.com/pmsipilot/docker-compose-viz) | MIT | PHP, last push 2024-11-06; Graphviz output | REFERENCE: edges from `depends_on`, `links`, `volumes_from`, `networks` membership; host port publishing shown as an external entry point; volumes as storage. |
| `docker compose config` | – | Requires the Docker CLI; interpolates env | REJECTED: execution. |

**Decision: BUILD** (`infra/compose.ts`, 664 lines in the working tree): reads `services`, `networks`, `volumes`, `depends_on` (list and map forms), `links`, `ports`, `deploy.replicas`, `extends` within the same file; variable interpolation is not performed (`${VAR}` stays text); `env_file`, Dockerfiles and `include` targets are never read (comment at `compose.ts:23`).

## 6. OpenAPI

| Candidate | Version (date) | Licence | Deps / size | Decision and reason |
| --- | --- | --- | --- | --- |
| `@apidevtools/swagger-parser` | 13.1.0 (2026-09-20) | MIT | 7 deps incl. `ajv`, `ajv-draft-04`, `@apidevtools/json-schema-ref-parser` (16.1.1, which pulls `js-yaml`) | REJECTED: the ref parser resolves external `$ref`s by reading files / fetching URLs (would need to be configured off, and its resolvers audited); Ajv brings `new Function`; full validation is not what diagramming needs. |
| `@readme/openapi-parser` | 11.0.0 (2026-11-19) | MIT | 6 deps, same ref-parser + Ajv | REJECTED: same reasons. |
| `@redocly/openapi-core` | 2.87.0 (2026-12-04) | MIT | 13 deps incl. `graphql`, `js-yaml`, `yaml-ast-parser`, a forked Ajv; 2.2 MB unpacked | REJECTED: lint/bundle toolkit, size, second and third YAML parsers. |
| `@scalar/openapi-parser` | 0.29.33 (2026-12-04) | MIT | 7 deps (uses `yaml` ^2.9.1) | REJECTED: pre-1.0, frequent releases, more surface than needed. Noted as the closest fit if full validation is ever required. |
| `@stoplight/json-ref-resolver` | 3.1.6 (2025-07-18) | Apache-2.0 | 10 deps incl. `lodash`, `immer`, `urijs` | REJECTED: dependency weight for ~60 lines of logic. |

**Decision: BUILD** (`infra/openapi.ts`, currently a stub): parse JSON or YAML (via `yaml`), resolve **internal** JSON Pointer `$ref`s (`#/components/...`) only, with a visited-set for cycles and a depth/expansion budget; external refs (`other.yaml#/...`, `http(s)://`) become a warning and are never fetched. Components come from `servers`, tags/path groups and security schemes; nothing is validated beyond the fields read.

## 7. Architecture comparison

| Candidate | Version | Licence | Why not |
| --- | --- | --- | --- |
| `jsondiffpatch` | 0.7.7 (2026-10-29) | MIT, dep `@dmsnell/diff-match-patch` | Structural diff of JSON trees: reports array index moves and text patches, not "component X changed kind" or "edge A→B removed". Ids differ between imports of different formats, so positional/key diffs are meaningless. |
| `deep-diff` | 1.0.2 | MIT | Same limitation; old codebase. |
| `microdiff` / `deep-object-diff` | 1.6.0 / 1.1.9 | MIT | Same limitation; tiny but generic. |

**Decision: BUILD** (`packages/architecture-intelligence/src/compare.ts`, stub): match components by semantic identity (provenance source key, then normalised label + kind, then neighbourhood), then compare kind, attributes and relationships per matched pair. A generic diff could be used for the final attribute-level delta, but that part is a few lines over flat string records (`provenance.attrs`), so no dependency is justified.

## 8. Validation and patterns

These tools are complementary: users should still run them on real infrastructure. ArchFlow's findings come from what the diagram and its source state, and `VALIDATION_DISCLAIMER` (`architecture-intelligence/src/validate.ts`) says explicitly that this is not a complete security audit.

| Tool | Licence | Activity | Runtime | Decision | Ideas reused |
| --- | --- | --- | --- | --- | --- |
| [OPA / Rego](https://github.com/open-policy-agent/opa) | Apache-2.0 | pushed 2026-12-08 | Go; a WASM target for compiled policies exists | REJECTED: a policy language and evaluator is far more than a fixed rule set needs; user-authored policies would be executable input. | Rule = id + description + query over a document; deny-message model. |
| [Checkov](https://github.com/bridgecrewio/checkov) | Apache-2.0 | pushed 2026-12-02 | Python | REJECTED (execution) | Stable check ids (`CKV_AWS_…`), severity, resource + file + line as evidence, skip-by-id. |
| [tfsec](https://github.com/aquasecurity/tfsec) | MIT | README says it is being consolidated into Trivy | Go | REJECTED | Same rule/evidence model. |
| [Trivy](https://github.com/aquasecurity/trivy) | Apache-2.0 | pushed 2026-12-07 | Go | REJECTED | Misconfiguration categories, severities. |
| [kube-linter](https://github.com/stackrox/kube-linter) | Apache-2.0 | pushed 2026-12-03 | Go | REJECTED | Per-check enable/disable, remediation text. |
| [kube-score](https://github.com/zegl/kube-score) | MIT | pushed 2026-12-01 | Go | REJECTED | Grading of replica count, probes, resource limits. |

**Decision: BUILD** a small declarative rule set (`VALIDATION_RULES`, `ValidateOptions.disabled`) producing findings with stable id, severity (error/warning/info), affected element ids and evidence (source file and line from `provenance`). No rule text or check implementation is copied from these projects; only the shape of the model is reused.

## 9. AI explain

| Candidate | Version | Licence | Deps / size | Decision |
| --- | --- | --- | --- | --- |
| Existing `@archflow/llm-instructions` (`client.ts` provider routes with per-attempt outcome log, prompt library, Zod-validated replies) | in repo | ArchFlow | none new | **REUSE**: the explain endpoint (`/api/explain`, `apps/web/src/explain.ts` stub) uses the same server-side provider failover, rate-limited Worker and validation pattern. |
| `langchain` | 1.6.10 (2026-12-03) | MIT | deps `@langchain/langgraph`, `langgraph-checkpoint`, `langsmith`, `zod`; 3.5 MB unpacked | REJECTED: agent/graph framework with telemetry client (`langsmith`) for what is one bounded request and one validated reply. |
| `llamaindex` | 0.12.1 (2025-12-31) | MIT | deps `lodash`, `@llamaindex/core`, `workflow`, `node-parser`, … | REJECTED: retrieval framework; there is no corpus to index, the context is the current diagram. |

Requirements carried over from `CLAUDE.md`: the browser never imports `@archflow/llm-instructions`; provider keys stay server-side; the context sent is bounded and secret-free (provenance attributes are already redacted by `graph.ts`); tests mock the provider.

## 10. Existing ArchFlow components reused

| Component | Where | Reused for |
| --- | --- | --- |
| Canonical model, schema minor 5 (`provenance`: source format, file, line, bounded attrs) | `packages/canonical-model/src/schema.ts` (`CANONICAL_SCHEMA_MINOR = 5`), `migrate.ts` | Single output of all four new importers; evidence for findings and comparison. |
| Canonical validator and stable error codes | `canonical-model/src/validate.ts`, `codes.ts`, `LIMITS`, `PROVENANCE_LIMITS` | Every imported document is validated before rendering (`finish`). |
| Importer common kit: `Issues`, `IdMapper`, `finish`, `emptyDocument`, `checkInput`, `fitLabel`, `MAX_INPUT_CHARS` | `packages/diagram-importers/src/common.ts` | Stable ids from source keys, issue codes, 4 MB cap. |
| Shared infra back end `buildArchitecture` | `diagram-importers/src/infra/graph.ts` | Dangling-reference warnings, duplicate-edge merge, limits, redaction. |
| dagre layout + ArchFlow router | `diagram-importers/src/layout.ts` (`layoutGraph`, `applyRoutes`), `@dagrejs/dagre` 3.1.3 | Layout of IaC graphs, which carry no geometry. |
| Renderer adapter (themes, camera, dim-inactive) | `packages/renderer-adapter` | Unchanged rendering path. |
| Scenario synthesizer | `packages/scenario-synthesizer` | Request flows for imported architectures with no scenario. |
| Story Mode (schema minor 4, `StorySchema`) | `canonical-model/src/schema.ts:312+`, `apps/web/src/story-ui.ts` | Guided walkthrough output of "explain". |
| Simulation | `packages/simulation` | Replica counts from `provenance.attrs.replicas` feed failure/scaling scenarios. |
| Diagnostics pane | `apps/web/src/diagnostics.ts` | Shows importer issues and validation findings with line references. |
| LLM infrastructure | `packages/llm-instructions`, `apps/worker` | Provider failover, rate limits, prompt manifest. |
| Licence gate, importer bundle budget | `scripts/check-licenses.mjs`, `apps/web/build.mjs` | Checks the `yaml` addition and the bundle size. |

## 11. Follow-ups

1. Add the `yaml` ISC licence text to `licenses/` and `THIRD_PARTY_NOTICES.md`, and a §9 row to `DEPENDENCY_DECISIONS.md`.
2. Confirm that `npm run licenses:check` passes with `yaml` (expected: ISC is allow-listed, no transitive packages).
3. Record the measured `yaml` cost (~30 KB gzipped) against the importer bundle budget; if it matters, load the infra importers lazily.
4. Fuzz the in-house HCL parser and `$ref` resolver for termination (deep nesting, self-referencing refs, unterminated heredocs) before release.
5. Revisit tree-sitter only with evidence that the subset parser fails on real-world configurations; if so, use the scoped `@tree-sitter-grammars/tree-sitter-hcl` and build its WASM in the pinned toolchain.
