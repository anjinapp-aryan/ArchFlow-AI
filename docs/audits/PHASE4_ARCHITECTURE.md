# Phase 4 architecture: intelligence and interoperability

Status: implemented on `main` (uncommitted), 2026-12-09. Companion documents:
[PHASE4_REUSE_AUDIT.md](PHASE4_REUSE_AUDIT.md) (what was reused and why),
[PHASE4_IMPORTER_SUPPORT_MATRIX.md](PHASE4_IMPORTER_SUPPORT_MATRIX.md) (what each importer reads),
[PHASE4_VALIDATION_RULES.md](PHASE4_VALIDATION_RULES.md) (rules, patterns, finding contract),
[PHASE4_TEST_REPORT.md](PHASE4_TEST_REPORT.md) and [PHASE4_FINAL_REPORT.md](PHASE4_FINAL_REPORT.md).

## 1. Shape of the change

Phase 4 adds four infrastructure formats to the importer family, one new pure package that
reasons over canonical documents, one new LLM feature on the existing server path, and one new
side tab in the web app. Nothing new reaches the engine: every result is still a canonical
document that passes the strict validator and the renderer adapter.

```
.tf / .tf.json / K8s YAML+JSON / Compose / OpenAPI 3.x
   │  diagram-importers/src/infra (detect ─► parse ─► ArchitectureSpec)
   ▼
buildArchitecture (graph.ts): ids, dangling refs, dedupe, limits, dagre layout, secret redaction
   ▼
canonical document, schema minor 5 (nodes/edges may carry `provenance`)
   ├─► existing pipeline: synthesizer ─► validator ─► renderer-adapter ─► engine (unchanged)
   └─► architecture-intelligence (pure, deterministic, no DOM, no network)
          understand()   components, roles, dependencies, protocols, boundaries, patterns
          validate()     extensible rule registry ─► findings (stable ids, evidence, remediation)
          compare()      two documents ─► added / removed / modified / renamed, never mutates
             ▼
   apps/web Analyze tab (analyze-model.ts pure, analyze-ui.ts DOM)
          Understand │ Validate │ Compare │ Explain ──► POST /api/explain (user click only)
                                                        llm-instructions explain-handler
                                                        (dev server and production Worker)
```

## 2. Canonical model, minor 5: provenance

`packages/canonical-model/src/schema.ts` adds an optional, closed `provenance` object to nodes
and edges: `format` (one of terraform, kubernetes, compose, openapi, drawio, mermaid, plantuml,
text), `ref` (the source address, e.g. `aws_db_instance.primary`), optional `type`, `file`,
`line`, `inferred`, `evidence`, and `attrs` (at most 40 string entries, keys ≤ 64, values ≤ 200
characters). Migration 4 → 5 only restamps the minor version; older documents stay valid.
Provenance never reaches the engine: `packages/renderer-adapter/test/provenance.test.ts` proves
the engine document is byte-identical with and without it. The attribute vocabulary the analysis
reads (`public`, `replicas`, `min_replicas`, `encrypted`, `tls`, `auth`, `privileged`,
`secrets_inline`, `healthcheck`, `multi_az`, `ports`, `op:<METHOD> <path>`) is documented in
`infra/graph.ts` and `docs/architecture/CANONICAL_MODEL.md`.

## 3. Importers (workstream 4.1)

All four infrastructure importers share one back end so limits, ids, layout and redaction
behave identically:

| Module | Role |
| --- | --- |
| `infra/detect.ts` | Content and file-name detection (`.tf`, `.tf.json`, `.tfvars`, K8s `apiVersion`+`kind` in YAML or JSON, Compose `services:`, OpenAPI `openapi: 3.x`). Canonical JSON is excluded so it keeps its own path. |
| `infra/yaml.ts` | Safe YAML: `yaml` 2.9.1 (ISC), core schema, no custom tags, unique keys, alias expansion capped at 100, depth 64, at most 1000 documents. |
| `infra/hcl.ts`, `terraform.ts` | A bounded HCL subset reader (no expressions evaluated, no modules or providers fetched) and resource/reference extraction. |
| `kubernetes.ts`, `compose.ts`, `openapi.ts` | Format semantics into an `ArchitectureSpec`. OpenAPI `$ref` is resolved only inside the document; external references are reported, never fetched. |
| `infra/graph.ts` | `buildArchitecture`: stable id mapping, dangling references reported as warnings, duplicate collapse, node/edge limits, dagre layout, `safeValue`/`safeAttrs` secret redaction. |

`src/index.ts` is a thin dispatcher (`detectFormat`, `importDiagram`); the Phase 1 diagram
importers moved unchanged to `src/diagrams.ts` so the diagram bundle can still be measured on its
own (see §7). Imported text is treated as untrusted data: nothing is executed, evaluated or
fetched, 4 MB file limit, secrets are replaced with `[redacted]` before any value is stored.

## 4. Architecture understanding and validation (4.2, 4.4)

`packages/architecture-intelligence` depends only on `canonical-model`. Every result carries
evidence (`{ text, file?, line?, inferred }`) and a confidence (`high`, `medium`, `low`), and
explicit source facts are kept apart from inferences.

- `understand.ts`: component roles from provenance type, shape and label (in that order of
  trust), dependencies with protocol, trust boundaries (public exposure, namespaces, VPC/subnet
  containment), and the pattern detectors in `patterns.ts` (three-tier, microservices,
  event-driven, API gateway, CQRS, event sourcing, service discovery, cache-aside, read replicas,
  load balancing).
- `validate.ts` + `rules/*`: a registry of independent rules (structure, dependency, resilience,
  infrastructure, security). Each finding has a stable id derived from rule id and affected
  elements, a severity, category, affected components, evidence, explanation, remediation and
  confidence. `findingsToIssues` maps findings to the app's existing Issue shape. The review is
  labelled as an architecture review, never as a complete security audit.
- `compare.ts`: matches components by stable semantic identity, never by position: provenance
  format + ref, then canonical id, then unique label of the same kind, then structure (matched
  neighbours). Ties are reported as removed + added with `ambiguous: true` instead of guessed;
  layout and styling are never changes. Output: added, removed, modified (with
  field-level before/after) and renamed elements, a summary, and categories for filtering. Inputs
  are deep-frozen in tests to prove they are not mutated.

## 5. Explain with AI (4.5)

`packages/llm-instructions/src/explain.ts` and `explain-handler.ts` reuse the existing provider
configuration, failover order, timeouts, key redaction and request body. Since this phase the
single provider attempt is one shared function, `attemptProvider` in `client.ts`, used by both
"Convert to Instructions" and "Explain". The reply schema `archflow.explanation/1` (Zod) accepts
plain-text points only; markup is stripped, every referenced id must exist in the submitted
context, and each point is labelled Source or Inferred. A reply that fails the check moves on to
the next provider; total failure returns a typed error the UI shows in plain language. Prompts
live in `prompts/explain/` and are recorded in `versions/prompt-manifest.json` (1.5.0).

The client (`apps/web/src/explain.ts`) sends a bounded architecture summary (at most 20 KB) only
on a user click; the Worker adds the same origin, JSON, rate-limit checks as `/api/instructions`
with a 24 KB body cap. `@archflow/llm-instructions` is still never imported from `apps/web/src`.

## 6. Web app

A new **Analyze** side tab (between Simulate and Diagnostics) holds Understand, Validate,
Compare and Explain sections. The editor gained Terraform, Kubernetes, Compose and OpenAPI
source tabs with samples, and file open/drop detects the format (several `.tf` files can be
opened at once). `analyze-model.ts` is pure and unit tested; `analyze-ui.ts` renders with DOM
APIs only (no `innerHTML` for imported text) under the existing strict CSP. Canvas highlighting
and focus reuse the player's selection and camera (`focusOn` now keeps a minimum view area so a
single component is not over-zoomed). Long lists are paged at 100 entries.

## 7. Budgets and dependencies

- New dependency: `yaml` 2.9.1, ISC, in the SPDX allow-list; notice in `licenses/yaml-ISC.txt`
  and `THIRD_PARTY_NOTICES.md`. No licence exception was added.
- Importer bundle budget: the existing diagram importer bundle stays under 64,000 B gzip
  (measured 63,519 B). The infrastructure importers add 62,489 B gzip, checked against a new
  `INFRA_BUDGET` of 64,000 B in `packages/diagram-importers/test/browser.browser.test.ts`. That
  budget was approved by the owner on 2026-12-09; both budgets are enforced separately.

## 8. Known limits

See the final report for the full list. In short: HCL expressions, modules, `count`/`for_each`
and variables are read as text, not evaluated; Helm templates are refused and Kustomizations only
warned about; OpenAPI external `$ref` is reported, not followed; pattern detection and rules are
heuristics with stated confidence, not proofs.
