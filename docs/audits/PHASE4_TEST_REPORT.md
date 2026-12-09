# Phase 4 test report

Date: 2026-12-09. Machine: Windows 11, Node 24, headless Chrome (browser project). Branch `main`,
HEAD `939ef00`, all Phase 4 work uncommitted.

## 1. Full CI

`npm run ci` (typecheck, eslint, prettier check, all vitest projects, licence check): **exit 0**.

| Check | Result |
| --- | --- |
| Typecheck (`tsc --noEmit`, one root config) | clean |
| Lint (`eslint .`, `prettier --check .`) | clean |
| Tests | 106 files passed, 1 skipped (107); **1,634 tests passed, 1 skipped** (1,635), after the closure pass (`PHASE4_FINAL_REPORT.md` section 8; before it: 1,626). The skipped file is the manual live LLM evaluation (`eval-live.test.ts`), skipped unless `ARCHFLOW_LIVE_EVAL=1`. |
| Licences | 288 packages scanned, OK, 5 exceptions (unchanged; none added) |
| `npm run web:build` | exit 0; app 832,852 B (274,530 B gzip), CSS 32,032 B, engine 375,849 B |
| `npm run worker:build` | exit 0; Worker 139 KB, prompt library 1.5.0 |
| `npm run deploy -- --skip-build --dry-run` | exit 0, nothing published (closure pass) |
| `git status fixtures/golden` | empty: no golden changed |
| `git diff --check` | clean |

Last reported baseline before Phase 4 (`PHASE3_1_FINAL_REPORT.md`): 1,322 tests passed, 1 skipped.

Two CI runs before the green one failed on wall-clock assertions only, never on behaviour:
`compose.test.ts` "imports ~300 generated services quickly" (2,188 ms against 2,000) and
`security.test.ts` "a security group allowing ingress from itself" (5,466 ms against 5,000, then
the 5 s default test timeout). Alone they take about 0.6 s and 2 s; the full suite runs files in
parallel and slows them about 4x. The bounds were raised to 5,000 ms and 8,000 ms (the regressions
they guard took 10 s or more alone) and the large-input tests got explicit 30 s test timeouts. No
assertion about results was changed.

## 2. Phase 4 tests by area (unit project)

| Area | Files | Tests |
| --- | --- | --- |
| Canonical model minor 5, provenance | `canonical-model/test/provenance.test.ts`, `renderer-adapter/test/provenance.test.ts` | 3 + 1 |
| Shared infra back end | `diagram-importers/test/infra/graph.test.ts` | 3 |
| Terraform (+ HCL reader) | `terraform.test.ts`, `hcl.test.ts` | 20 + 23 |
| Kubernetes | `kubernetes.test.ts` | 7 |
| Docker Compose | `compose.test.ts` | 19 |
| OpenAPI 3.x | `openapi.test.ts` | 14 |
| Importer security and QA | `security.test.ts` | 28 |
| Understanding and patterns | `understand.test.ts`, `patterns.test.ts`, `integration.test.ts` | 12 + 14 + 3 |
| Validation rules | `validate.test.ts` | 23 |
| Comparison | `compare.test.ts` | 18 |
| Architecture-intelligence QA | `qa.test.ts` | 9 |
| Explain with AI (server) | `llm-instructions/test/explain.test.ts`, `explain-security.test.ts`, `apps/worker/test/explain.test.ts` | 18 + 21 + 6 |
| Web app (pure parts) | `pipeline-infra.test.ts`, `analyze-ui.test.ts`, `explain.test.ts` | 18 + 10 + 10 |

Counts are top-level test cases as reported by the vitest verbose reporter; `it.each` rows count
once per row. Existing tests restamped from schema minor 4 to 5 (no assertion weakened):
`migrate.test.ts`, `anchors.test.ts`, `story.test.ts`, both `drawio-anchors.test.ts`, and the
`aws-alb` scenario fixture.

## 3. Browser tests (headless Chrome)

`packages/diagram-importers/test/browser.browser.test.ts` (5): importer bundle budgets (diagram
importers < 64,000 B gzip, measured 63,519 B; infrastructure increment < `INFRA_BUDGET` 64,000 B,
measured 62,489 B, budget approved by the owner on 2026-12-09) and byte-identical results in the browser and
in Node for every file in `fixtures/infra`.

`apps/web/test/phase4.browser.test.ts` (16 tests; the first item is 4 rows), against the production build with the real CSP:

1. Each built-in example (Terraform, Kubernetes, Compose, OpenAPI) imports, animates and shows the import summary (explicit vs inferred counts).
2. Pasted Kubernetes YAML is detected; several Terraform files open at once.
3. An unknown YAML file and a Terraform syntax error are explained in plain language.
4. Understand: components, dependencies of the selected component, canvas highlighting.
5. Analyze section tabs work from the keyboard.
6. Validate: dashboard, severity and category filters, expandable findings with evidence, canvas highlight.
7. Compare: another version as BEFORE, change list, previous/next, highlight, removed items.
8. Explain with AI against a mocked endpoint: Source vs Inferred points, references, walkthrough handed to Story.
9. Simulate runs on the imported Compose architecture.
10. Download JSON keeps provenance; reopening restores the analysis.
11. A large architecture paints first and keeps lists paged.
12. Narrow window: the Analyze tab stacks without horizontal overflow.
13. No console errors, no CSP violations, no request leaves the origin.

Screenshots from the run are in `artifacts/phase4/` (git-ignored): import-compose, analyze-understand,
analyze-validate, analyze-compare, analyze-explain, analyze-narrow, walkthrough-story.

## 4. Security and robustness (QA pass)

The QA review found and fixed nine defects; the tests in `security.test.ts`, `qa.test.ts` and
`explain-security.test.ts` pin them:

- Secrets reached the document (Compose `DB_PWD`, `sk_live_…`, JWTs, OpenAPI server URLs with
  `?api_key=`). Redaction now covers secret-named query and connection-string parameters,
  common token formats and long tokens used as URL user names.
- Hostile input could hang an import: a 200k-character Compose value (13 s), HCL interpolation
  nesting (22 s), escaped `.tf.json` keys (quadratic), a self-referencing security group
  (quadratic). All bounded or linear now.
- YAML duplicate-key checking in the `yaml` library is quadratic (4 MB Compose: 10.5 s); `yaml.ts`
  now checks keys and line positions itself in linear time.
- A hub with more than about 110 connectors produced a node taller than the canonical maximum
  (`layout.ts` height cap).
- JSON syntax errors echoed input (possible secret); Compose "declared?" checks were fooled by
  names like `constructor`; `safeAttrs` dropped keys named like `Object.prototype` members.
- `/api/explain` drops credential-looking attributes on the server before calling a provider.

After the QA pass the lead fixed the open layout issue it reported: long dependency chains laid
out left to right passed the canonical coordinate limit (300 Compose services with 3 dependencies
each reached x ≈ 187,000). `buildArchitecture` now retries top to bottom and keeps the smaller
layout, or fails with `<format>.too_large_to_draw`. Tests: 300 and 500 chained services import.

4 MB import times measured by the QA tests (alone): Terraform 0.6–0.7 s, Compose 1.7–2.3 s,
Kubernetes 1.0–2.1 s, OpenAPI 1.4–1.9 s. Analysis of a 500-node, 1,500-edge document: 0.1–0.2 s.

No test calls a paid API: all provider calls are mocked.

## 5. Not covered

- Pixel goldens were not regenerated or extended (no rendering change); display-list goldens are
  unchanged.
- No live LLM evaluation of the explain prompts was run (manual, costs money; needs the owner).
- Secret detection is pattern-based: plain values under innocent keys are not caught.
