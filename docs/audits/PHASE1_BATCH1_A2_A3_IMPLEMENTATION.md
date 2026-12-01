# Phase 1, Batch 1: A2 + A3 implementation report

**Date:** 2026-11-30
**Scope (approved):**
- **A2:** draw.io `UserObject` semantic attributes.
- **A3:** strict, importer-specific component-kind inference, using draw.io sidebar style names as the icon dictionary.

**Baseline:** `PHASE1_BATCH1_DRAWIO_BASELINE.md` (commit `6ec970e`).

**Verdict: PASS WITH LIMITATIONS.**
- A2 and A3 are implemented against existing canonical fields only. The full CI is green.
- Limitations: `timeout` and `isolates_failure` remain unsupported pending the proposal in `CANONICAL_MINOR3_SEMANTIC_PROPOSAL.md`, and the importer bundle is now at its size budget (§8).

## 1. Files changed

| File | Change |
| --- | --- |
| `packages/diagram-importers/src/kinds.ts` (new) | Shared kind keyword table. `inferKind` keeps the text parser's behaviour. Also: strict `inferImportedKind` (unique match, role-word veto, ambiguity), `parseKindName` (explicit kinds and aliases), `kindFromIcon` with the draw.io icon dictionary. |
| `packages/diagram-importers/src/drawio.ts` | Reads wrapper attributes, plus kind precedence, `async` → `interaction`, validation and reporting of all metadata, `parseBool`, `parseDurationMs`. `kindFromStyle` returns `undefined` when the shape says nothing. |
| `packages/diagram-importers/src/index.ts` | Exports the kind functions |
| `packages/scenario-synthesizer/src/text.ts` | The keyword table moved to `kinds.ts`. `inferKind` is imported and re-exported (same API, same results). |
| `packages/diagram-importers/test/kinds.test.ts` (new) | 9 tests |
| `packages/diagram-importers/test/drawio-semantics.test.ts` (new) | 13 tests |
| `apps/web/test/drawio-semantics.test.ts` (new) | 7 full-pipeline tests |
| `fixtures/drawio/semantic-metadata.drawio` (new) | UserObject metadata, AWS/Azure/GCP/Kubernetes icons, ambiguous and role labels, async/sync, invalid and missing attributes |
| `fixtures/diagrams/results.json` | Importer-fidelity baseline. **Only** `warnings` lists change: 9 draw.io corpus files now report the informational `drawio.kind_inferred`. All scores are unchanged. |
| `THIRD_PARTY_NOTICES.md`, `licenses/drawio-Apache-2.0.txt`, `licenses/MANIFEST.json`, `scripts/collect-licenses.mjs`, `scripts/license-sources/README.md`, `scripts/license-sources/drawio-44dc33fb-LICENSE.txt` | Attribution for the draw.io style names (§6) |
| `docs/architecture/IMPORTERS.md` | Semantic metadata, kind precedence and new issue codes |
| `docs/audits/CANONICAL_MINOR3_SEMANTIC_PROPOSAL.md` (new) | The required design gate for `timeout` and `isolates_failure` (proposal only) |

No canonical schema change, no new dependency, no change to the engine, adapter, synthesizer logic, prompts, LLM code, Worker, Cloudflare configuration or secrets.

## 2. A2: semantic attributes

**Reading the attributes.**
- All attributes of a `UserObject`/`object` wrapper are read, except draw.io's built-ins: `id`, `label`, `placeholders`, `tooltip`, `link`, `linkTarget`, `tags`.
- Cell ids, labels, styles and geometry are kept exactly as before; a test covers wrapped shapes, wrapped connectors, `<object>` and nesting.

**Mapping:**

| Attribute | Where | Canonical mapping | Invalid value |
| --- | --- | --- | --- |
| `kind` | shape | `node.kind`, an existing enum. Canonical names in any case, plus the aliases `database`, `load balancer`/`load_balancer`/`load-balancer`/`loadbalancer`/`lb`, `api_gateway`, `message_queue`, `actor`. | `drawio.attribute_invalid`; the kind is then inferred |
| `async` | connector | `true`/`1` → `edge.interaction = "async_message"`; `false`/`0` → `"sync_request"` (existing minor-2 field). Explicit, so it overrides the line style. | `drawio.attribute_invalid`; the line style decides as before |
| `timeout` | shape or connector | **No canonical field.** Validated (ms, or a number with `ms`/`s`, 1 … 600 000), then `drawio.attribute_unsupported` with the normalised value | `drawio.attribute_invalid` |
| `isolates_failure` | shape or connector | **No canonical field.** Validated (`true`/`false`/`1`/`0`), then `drawio.attribute_unsupported` | `drawio.attribute_invalid` |
| `kind` on a connector, `async` on a shape | — | none | `drawio.attribute_unsupported` ("applies to …") |
| any other custom attribute | shape or connector | none | `drawio.attribute_ignored` (lists the names) |
| any attribute on a container, text cell or connector label | — | none | `drawio.attribute_ignored` |

- **Booleans** accept exactly `true`, `false`, `1` and `0`, in any case and with surrounding spaces. That is draw.io's own convention: style flags use `1`/`0`. Anything else, including an empty value, is invalid and never applied.
- **Rule: nothing is silently dropped or converted.** Every attribute is applied, reported as unsupported, reported as invalid, or reported as ignored.

## 3. A3: deterministic kind inference

**Precedence:**
1. Valid explicit `kind`.
2. Cloud icon from the draw.io shape libraries.
3. Generic shape (cylinder, rhombus, document, cloud, actor, queue; unchanged).
4. Strict label keywords.
5. `service`.

**Icon dictionary** (`ICON_TABLE` in `kinds.ts`). It lists 81 names, all verified in the audited draw.io commit (§6):
- AWS: `shape=mxgraph.aws4.<name>` or `resIcon=mxgraph.aws4.<name>`. `_alt` drawing variants map to their base icon.
- Azure: `mxgraph.azure.<name>`, and `img/lib/azure2/<category>/<Name>.svg`.
- GCP: `mxgraph.gcp2.load_balancing` and `task_queues_2`. These are the only GCP2 kind-specific style names; GCP2 product icons are inline data URIs with no name.
- Kubernetes: Ingress (`mxgraph.kubernetes.icon2;prIcon=ing`).

Container platforms (ECS, EKS, AKS, GKE, Kubernetes pods and services) and network gateways (NAT, internet, transit, VPN) are deliberately absent. They have no canonical kind and are not API gateways.

**Strict label inference** (`inferImportedKind`):
- Only `queue`, `cache`, `db`, `gateway` and `balancer` are inferred. People, clients, clouds and external systems are never guessed from a label.
- A label containing a role word yields no inference: "User Service", "Kafka Consumer", "Cache Warmer Job", "Database Proxy", "Gateway Service", "Redis client".
- Several matching kinds count as ambiguous: "Redis DB" → `drawio.kind_ambiguous`, kept as `service`.
- Matching is case-insensitive and word-bounded: "Kafkaesque" and "Dbeaver" do not match.
- Inferred kinds (icon or label) are listed in one `drawio.kind_inferred` warning.

**Text parser.** Its behaviour is unchanged: `inferKind` uses only the original rules in their original order. A test pins 14 results, including "User Service" → `user` and "Redis DB" → `cache`, which the importer deliberately refuses to guess. The importer-only additions (ingress, NLB, ElastiCache, Aurora, Service Bus, …) are flagged `legacy: false` and never reach the text parser.

**Effect on existing draw.io diagrams** (`fixtures/diagrams`):

| Fixture | Before | After |
| --- | --- | --- |
| 01-linear | all `service` | API Gateway → `gateway`, PostgreSQL → `db` |
| 02-branching | – | Gateway → `gateway`, Shared DB → `db` |
| 03-parallel-consumers | – | Kafka → `queue`, PostgreSQL → `db` |
| 04-multiple-connectors | – | Cache → `cache` |
| 05-bidirectional | – | Database → `db` |
| 06-nested-groups | – | Load Balancer → `balancer`, Database → `db` |
| 08-dashed-curved | – | Queue → `queue` |
| 10-order-flow | – | API Gateway → `gateway`, Kafka → `queue`, PostgreSQL → `db` |
| 12-linear-compressed | – | Gateway → `gateway` |
| 07, 09, 13 | unchanged | unchanged (13's "Orders DB" was already `db` by its cylinder shape) |

Importer-fidelity scores do not change; kind is not scored.

## 4. Full-path behaviour (`apps/web/test/drawio-semantics.test.ts`)

draw.io XML → `importDrawio` → canonical → `synthesizeScenario` → `toEngineDocument`:
- Canonical kinds reach the engine document unchanged (client, balancer, cache, queue, db, gateway).
- The explicit `kind="client"` makes the browser the entry of the generated scenario. The first packet is browser → edge.
- `async="true"` on a solid line produces a one-way message with no response packet.
- `async="false"` on a dashed line produces a synchronous request and response (`respondsTo`).
- A dashed line without metadata stays asynchronous, as before.
- **Connector styles.** An explicit interaction uses the adapter's existing interaction style (`connector-style.ts`: async is drawn dotted with running dashes, sync is drawn solid). Without metadata the drawn line is kept.
- All five new warning codes reach the app's diagnostics with no errors.

## 5. Unsupported attributes and reasons

| Attribute | Reason | Next step |
| --- | --- | --- |
| `timeout` | No canonical connector or component timeout field. The synthesizer has only the global `SynthesisOptions.timeoutMs`. | `CANONICAL_MINOR3_SEMANTIC_PROPOSAL.md` proposes `edge.timeoutMs` (awaiting approval) |
| `isolates_failure` | No canonical failure-isolation concept, and no failure propagation exists yet | The proposal defines `edge.isolatesFailure` and its future propagation semantics |
| Shape-level `timeout` / `isolates_failure` | Ambiguous meaning per component | Proposed to stay unsupported |

## 6. Source reuse and attribution

| Source | Revision | Licence | Used | Notices |
| --- | --- | --- | --- | --- |
| jgraph/drawio | `44dc33fb1ec64c9675b4346e667191a4e0de24de` (32.7.7) | Apache-2.0 (no NOTICE file at that commit) | **Style names only**, read from `src/main/webapp/js/diagramly/sidebar/Sidebar-AWS4.js`, `Sidebar-Azure.js`, `Sidebar-Azure2.js`, `Sidebar-GCP2.js`, `Sidebar-Kubernetes.js`. No code, stencils, icon images or trademark. Modification: selected and grouped by kind. | `THIRD_PARTY_NOTICES.md` ("Reference data and ported algorithms"); `licenses/drawio-Apache-2.0.txt` (SHA-256 `43070e2d…79c1`), produced by `npm run licenses:collect` from `scripts/license-sources/drawio-44dc33fb-LICENSE.txt` |
| anidiagram | — | — | Not used in this batch | — |

`npm run licenses:collect` regenerated `licenses/`. Only the new draw.io file and its manifest entry changed; every other file is byte-identical. `npm run licenses:check` passes: 287 packages, 5 exceptions, unchanged, and no new dependency.

## 7. Verification

| Check | Result |
| --- | --- |
| New unit tests | `kinds.test.ts` 9, `drawio-semantics.test.ts` 13, `apps/web/test/drawio-semantics.test.ts` 7: **29 new tests, all pass** |
| Importer, synthesizer and web pipeline unit tests | pass |
| Typecheck (`tsc --noEmit`) | pass |
| Lint (ESLint + Prettier) | pass |
| Licences | OK, 287 packages, 5 exceptions |
| **Full `npm run ci`** | **exit 0. Test files: 55 passed, 1 skipped (56). Tests: 877 passed, 1 skipped (878).** Baseline was 52 files / 848 tests: +3 files, +29 tests. The skipped file is `eval-live` (real API, manual only). |
| Goldens | Unchanged: no file under `fixtures/golden/` changed (`git status`). The goldens are built from text or canonical sources. |
| Importer bundle budget (`browser.browser.test.ts`, gzip < 60,000 B) | 57,130 B at baseline → **59,973 B**. See §8. |

## 8. Known limitations

1. **The importer bundle is at its budget.**
   - Size grew by about 2.8 KB gzip (keyword rules, icon table, metadata handling and messages).
   - The first CI run measured 60,068 B and failed the 60,000 B budget.
   - Compacting the icon table into one string per kind, folding AWS `_alt` icons, and shortening four warning messages brought it to 59,973 B. No behaviour changed, and the budget was not raised.
   - A1 will add the ported draw.io connection-point code, so **A1 will need a decision**: raise the budget (for example to 64,000 B gzip), or code-split the draw.io importer.
2. **The synthesizer still treats queue-like endpoints as asynchronous.** An explicit `async="false"` on a connector to a component named "Kafka" (or of kind `queue`) is stored faithfully as `sync_request`. The synthesizer, however, still treats calls to queue-like components as asynchronous (`synthesize.ts:420-422`, existing behaviour, not changed in this batch).
3. **The icon dictionary covers only the clearly mapped icons.** Other cloud icons fall back to the generic shape and label rules.
4. **`kind_inferred` is a single summary warning.** It lists the first 10 components, then a count.

## 9. Incident during this batch (resolved)

- **What happened.** While measuring the bundle size at HEAD, a temporary git worktree was created with a symbolic link to the main `node_modules`. Removing that worktree with `--force` followed the npm workspace links (`node_modules/@archflow/*` → `packages/*`, `apps/*`). It **emptied `apps/` and `packages/` in the working tree**: 166 tracked files, the uncommitted batch files, and the ignored `dist` build outputs.
- **What was not affected.** `.git`, root files, `.env.local`, docs, fixtures, licences, scripts and the npm packages themselves (`npm ls` reported no problems). The user had no uncommitted changes in `apps/` or `packages/` (the working tree was clean at session start).
- **Recovery:**
  1. Ran `git restore --source=HEAD -- apps packages`, which restored all 166 files byte-identical to `6ec970e`.
  2. Re-applied this batch's edits: the same scripted patches, with an identical diffstat.
  3. Re-created the new files.
  4. Rebuilt `dist` (`npm run build`, `web:build`, `worker:build`). The engine asset hash `engine-c6a4845b2c` matches earlier local builds.
  5. The full CI above ran **after** the recovery.
- **Prevention.** Recorded as a standing rule: never link `node_modules` into a scratch worktree, and never force-delete trees that may contain junctions.

## 10. Git status

- No commit, push or deployment.
- Modified: the 9 tracked files in §1.
- New, untracked:
  - `kinds.ts` and the two importer tests;
  - the web test;
  - `fixtures/drawio/`;
  - the licence files;
  - `docs/audits/`;
  - `docs/research/ARCHITECTURE_SKILLS_AUDIT.md` (from the earlier research task).
