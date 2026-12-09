# Phase 4 final report: architecture intelligence and interoperability

**Verdict: PASS WITH LIMITATIONS** (accepted by the owner on 2026-12-09). All five workstreams are
implemented and the full CI passes. A closure and hardening pass (section 8) approved the
infrastructure importer budget, fixed dangerous JSON keys in `/api/explain`, and re-verified the
final working tree. The remaining limitations are listed in section 5.

Nothing was committed, pushed or deployed. No production setting, secret or Cloudflare resource was
touched.

## 1. Repository state

| | Initial | Final |
| --- | --- | --- |
| Branch | `main` | `main` |
| HEAD | `939ef00c35308170be4dd11f30a19a1168236891` | `939ef00c35308170be4dd11f30a19a1168236891` (unchanged) |
| Working tree | clean | 34 modified files, 87 new files (all Phase 4, uncommitted) |

No destructive git command was used; no worktree was created; goldens are unchanged.

## 2. What was delivered

| Workstream | Delivered | Where |
| --- | --- | --- |
| 4.1 Import | Terraform (`.tf`, `.tf.json`, multi-file), Kubernetes YAML/JSON (multi-document, `List`), Docker Compose (YAML/JSON), OpenAPI 3.0/3.1 (YAML/JSON). Detection by name and content, file open/drop/paste, import summary (explicit vs inferred), plain-language errors, canonical conversion with provenance, opens in the editor and player like any diagram. | `packages/diagram-importers/src/infra/`, `apps/web/src/pipeline.ts`, `main.ts` |
| 4.2 Understand | Component roles, dependencies with protocol, trust boundaries, ten pattern detectors (three-tier, microservices, event-driven, API gateway, CQRS, event sourcing, service discovery, cache-aside, read replicas, load balancing), each with evidence, confidence and explicit/inferred marking. | `packages/architecture-intelligence/src/understand.ts`, `patterns.ts` |
| 4.3 Compare | Two versions: added, removed, modified (field-level before/after), renamed; stable semantic identity; ambiguous matches reported, not guessed; summary, filters, canvas highlighting on both sides, previous/next; inputs never mutated. | `compare.ts`, Analyze → Compare |
| 4.4 Validate | Extensible rule registry (14 rules: missing references, orphans, invalid relationships, duplicates, cycles, coupling, single points of failure, infrastructure inconsistencies, public exposure, security concerns). Each finding: stable id, severity, category, affected components, evidence, explanation, remediation, confidence. Presented as an architecture review, not a security audit. | `validate.ts`, `rules/`, Analyze → Validate |
| 4.5 Explain | `POST /api/explain` on the existing LLM path (same provider failover, timeouts, rate limits, key handling); Zod schema `archflow.explanation/1`; plain text only (never code, scripts or SVG); every point labelled Source or Inferred; unknown references dropped; typed failures shown in plain language; walkthrough can be handed to Story. Prompt library 1.5.0. | `packages/llm-instructions/src/explain*.ts`, `prompts/explain/`, `apps/worker`, `apps/web/src/explain.ts` |

Supporting changes: canonical schema minor 5 (optional node/edge `provenance`, migration 4 → 5,
engine output unaffected); new dependency `yaml` 2.9.1 (ISC, allow-listed, notice added); one
shared provider attempt function (`attemptProvider`) for both LLM features.

Design: [PHASE4_ARCHITECTURE.md](PHASE4_ARCHITECTURE.md). Reuse:
[PHASE4_REUSE_AUDIT.md](PHASE4_REUSE_AUDIT.md). Importers:
[PHASE4_IMPORTER_SUPPORT_MATRIX.md](PHASE4_IMPORTER_SUPPORT_MATRIX.md). Rules:
[PHASE4_VALIDATION_RULES.md](PHASE4_VALIDATION_RULES.md). Tests:
[PHASE4_TEST_REPORT.md](PHASE4_TEST_REPORT.md).

## 3. Security

- Imported files are data: nothing is executed (no Terraform, shell, Dockerfile or manifest
  execution), no URL or external `$ref` is fetched, 4 MB file limit, bounded YAML (no custom tags,
  alias cap 100, depth 64, at most 1,000 documents), Helm templates refused, kustomizations
  warned about.
- Secret values are redacted before anything is stored (secret-named keys, PEM blocks, URL
  credentials, secret query parameters, common token formats); Kubernetes Secret data and
  ConfigMap values are never read; OpenAPI examples and defaults are never read.
- Hostile-input regressions (quadratic or slow paths found by the QA pass) are fixed and tested.
- The explain request is user-clicked, same-origin, bounded (20 KB client, 24 KB Worker cap),
  rate-limited with the existing bindings, and credential-looking attributes are dropped on the
  server. `@archflow/llm-instructions` is not imported from `apps/web/src`. Tests mock providers.
- Strict CSP unchanged; Analyze UI renders imported text with DOM text nodes only.

## 4. Verification

Final evidence is in section 8 (closure run on the final working tree). In short: `npm run ci`
exit 0 with 1,634 tests passed and 1 skipped (the manual live LLM evaluation); typecheck, lint,
prettier and licence check (288 packages, 5 existing exceptions) clean; `web:build`,
`worker:build` and the deploy dry run exit 0; browser journeys (16 Phase 4 tests, 5 importer
browser tests) pass in headless Chrome; goldens unchanged. Details in the test report.

## 5. Limitations and decisions needed

1. Importer bundle budgets (approved 2026-12-09, enforced separately): diagram importers
   63,519 B gzip against 64,000; infrastructure importers 62,489 B against `INFRA_BUDGET`
   64,000. Headroom is small (481 B and 1,511 B); the next importer change may need a decision.
2. Terraform: HCL is read, not evaluated. Variables, `locals`, `count`/`for_each`, modules and
   functions are not expanded; references inside them are found textually. State and plan JSON
   are not supported.
3. Kubernetes: Helm charts must be rendered first (`helm template`); kustomizations are not built.
4. OpenAPI: external `$ref` is reported, not followed; components are grouped by tag or first
   path segment.
5. Patterns and rules are heuristics with stated confidence, not proofs; the review is not a
   security audit. Secret detection is pattern-based (`FOO: hunter2` is not caught).
6. Very large graphs: layouts that pass the canonical coordinate limit in both directions are
   refused with `<format>.too_large_to_draw` (500 chained Compose services still import).
7. The Diagnostics tab shows one review summary line; individual findings live in Analyze →
   Validate (`findingsToIssues` is exported but deliberately not used by the app).
8. A provider reply body is read without a size limit (same as the existing instructions path).
   Non-browser clients that send an attribute literally named `constructor` or `prototype` now
   get HTTP 400 (the browser never sends one).
9. Pending owner approval, not run: paid live LLM evaluations (section 8.4). There is no live
   evaluation harness for the explain prompts yet; the existing one covers instructions only.
10. Not verified: the explain fix through a live HTTP request in workerd or the dev server (the
    handler was tested directly in Node, which uses the same V8 `JSON.parse`).

## 6. Changed files

Modified (34): `THIRD_PARTY_NOTICES.md`, `apps/web/index.html`, `apps/web/package.json`,
`apps/web/src/{diagnostics,main,pipeline,player,samples}.ts`, `apps/web/src/styles.css`,
`apps/web/test/drawio-anchors.test.ts`, `apps/worker/src/worker.ts`,
`docs/architecture/{CANONICAL_MODEL,IMPORTERS,PROMPTS}.md`,
`fixtures/scenarios/aws-alb.canonical.json`, `licenses/MANIFEST.json`, `package-lock.json`,
`packages/canonical-model/src/{migrate,schema}.ts`,
`packages/canonical-model/test/{anchors,migrate,story}.test.ts`,
`packages/diagram-importers/package.json`, `packages/diagram-importers/src/{index,layout}.ts`,
`packages/diagram-importers/test/{browser.browser,drawio-anchors}.test.ts`,
`packages/llm-instructions/prompts/versions/prompt-manifest.json`,
`packages/llm-instructions/src/{client,index,prompts}.ts`,
`scripts/{collect-licenses,prompt-manifest,serve-web}.mjs`.

New (87):

- `apps/web/src/{analyze-model,analyze-ui,explain}.ts`;
  `apps/web/test/{analyze-ui,explain,pipeline-infra}.test.ts`, `apps/web/test/phase4.browser.test.ts`;
  `apps/worker/test/explain.test.ts`.
- `docs/audits/PHASE4_{ARCHITECTURE,FINAL_REPORT,IMPORTER_SUPPORT_MATRIX,REUSE_AUDIT,TEST_REPORT,VALIDATION_RULES}.md`.
- `fixtures/infra/` (compose 2, kubernetes 2, openapi 5, terraform 5 files); `licenses/yaml-ISC.txt`.
- `packages/architecture-intelligence/` (package.json; src: compare, graph-utils, index,
  patterns, types, understand, validate, rules/{common,dependency,infrastructure,resilience,security,structure};
  test: compare, integration, patterns, qa, understand, validate tests and two fixture modules).
- `packages/canonical-model/test/provenance.test.ts`, `packages/renderer-adapter/test/provenance.test.ts`.
- `packages/diagram-importers/src/diagrams.ts`, `src/infra/{compose,detect,graph,hcl,index,kubernetes,openapi,terraform,yaml}.ts`,
  `test/infra/{compose,graph,hcl,kubernetes,openapi,security,terraform}.test.ts`.
- `packages/llm-instructions/prompts/explain/` (12 files), `src/{explain,explain-handler}.ts`,
  `test/{explain,explain-security}.test.ts`, `test/explain-fixtures.ts`.

## 7. Next steps for the owner

1. Review and commit the change set (nothing was committed).
2. Approve or decline the paid live evaluations (section 8.4).
3. Deploy only with an explicit OK; the dry run passed.

## 8. Closure and hardening (2026-12-09)

### 8.1 Dangerous JSON keys in `/api/explain`

Finding (QA): the explain request parser accepted dangerous object keys. Investigation (independent
reviewer): with the pinned Zod, a top-level `__proto__` was already a 400 (`strictObject`) and a
`__proto__` attribute key was dropped by `z.record` without touching a prototype, but `constructor`
and `prototype` attribute keys reached the server context. No prototype pollution was possible;
the gap was in input validation.

Fix:

- `packages/llm-instructions/src/explain.ts`: `FORBIDDEN_JSON_KEYS` (`__proto__`, `constructor`,
  `prototype`) and `parseRequestJson`, a `JSON.parse` reviver that refuses these keys at every
  depth before Zod runs. `readExplainRequest` answers HTTP 400 `input.invalid` ("contains a key
  that is not allowed"); syntax errors and parser stack overflows stay a 400 "must be JSON".
- `apps/web/src/explain.ts`: the context builder never sends these keys (`UNSENDABLE_KEYS`), so
  real users cannot hit the 400. A test checks that the browser and server lists stay equal.
- `/api/instructions` was checked and needs no change: it accepts only the `prompt` key
  (`Object.keys`), which already refuses `__proto__`.

Regression tests (`explain-security.test.ts`, `apps/web/test/explain.test.ts`): each key at the
top level, in the context, a component, component attrs, a relationship, `counts`, and 50 levels
deep, with no provider call and `Object.prototype` untouched. The same words as values are still
accepted, 12,000-level nesting is a 400 (not a crash), and the browser drops the keys. The earlier
test "a raw `__proto__` key is never applied to a prototype" now requires 400 instead of
accepting 200 or 400.

### 8.2 Independent security review

A separate reviewer agent (read-only) verified the fix: **FIX VERIFIED**, no security issues.
Checked: every request path (Worker `worker.ts:195-207` with its 24 KB cap, dev server
`serve-web.mjs:173-174`, `explain-handler.ts`) goes through `parseRequestJson` before Zod;
bypass attempts all refused (unicode-escaped `"\u005f\u005fproto__"`, duplicate keys, keys in
arrays of objects, 2,400 keys within 24 KB in about 1.2 ms, 12,000 nested arrays and 4,000 nested
objects gave 400, never 500); no post-Zod code copies keys by assignment; model replies with
`__proto__`/`constructor.prototype` are cleaned by `z.object` and `checkExplanation`; no false
positives (`Constructor`, `__PROTO__` attr keys and the words as values are accepted). Its two
low notes were addressed (deep nesting test through the handler; browser/server list equality
test). Not verified by the reviewer: a live HTTP request through workerd or the dev server.

### 8.3 Final verification on the final working tree

| Check | Result |
| --- | --- |
| `npm run ci` | exit 0; 106 test files passed, 1 skipped; **1,634 tests passed, 1 skipped** (the skip is `eval-live.test.ts`) |
| Licences | 288 packages, OK, 5 exceptions (unchanged; `scripts/license-exceptions.json` not modified) |
| `npm run web:build` | exit 0; app 832,852 B (274,530 B gzip), CSS 32,032 B, engine 375,849 B |
| `npm run worker:build` | exit 0; Worker 139 KB, prompt library 1.5.0 |
| `npm run deploy -- --skip-build --dry-run` | exit 0. Confirmed non-publishing first: `scripts/deploy-web.mjs` passes `--dry-run` to `wrangler deploy`, which validates the bundle and exits ("--dry-run: exiting now"); the script printed "nothing was published". Bindings unchanged: both rate limits, assets, allowed origin, provider order and models. No secret or setting was changed. |
| Diagram importer budget | 63,519 B gzip < 64,000 (browser test, enforced on its own) |
| Infrastructure importer budget | 62,489 B gzip < `INFRA_BUDGET` 64,000 (browser test, enforced on its own) |
| Goldens | `git status fixtures/golden` empty |
| Dependencies | only `yaml` 2.9.1 (ISC) and the workspace package `@archflow/architecture-intelligence` added to `package-lock.json`; nothing removed |
| Production settings | `wrangler.jsonc`, `.github/` and `scripts/license-exceptions.json` unchanged |
| Secrets | added lines scanned for provider-key and cloud-token formats: only fake test fixtures (the AWS documentation example key, sequential placeholders); `.env.local` not read |
| `git diff --check` | clean |
| `git status --short` | 34 modified, 87 new files; HEAD `939ef00` unchanged; nothing committed, pushed or deployed |

After this CI run only this report and `PHASE4_TEST_REPORT.md` changed (counts and build sizes); `npm run lint` was re-run on the final tree.

### 8.4 Paid live LLM evaluations: pending approval, not run

Configured models (Worker vars): `gemini-3.6-flash`, then `openai/gpt-oss-120b` (Groq), then
`nvidia/nemotron-3.5-lightning-30b-a3b`. Estimates assume flash-class list prices of roughly
US$0.30 per million input tokens and US$2.50 per million output tokens; check the providers'
current price lists and free-tier quotas before approving.

| Evaluation | Calls | Tokens per call (upper bound) | Estimated cost |
| --- | --- | --- | --- |
| Existing instructions evaluation (`eval-live.test.ts`, 6 cases) | 6 | about 8,000 in, 4,000 out | about US$0.08 |
| Explain prompts, one call per mode (10 modes; manual, no harness yet) | 10 | about 7,000 in (24 KB context cap), 3,000 out (`maxOutputTokens`) | about US$0.10 |

Worst case with every call failing over to all three providers: about three times as much, under
US$0.60 in total. On free tiers the cost may be US$0.
