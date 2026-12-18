# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

ArchFlow AI animates how requests and data travel through an existing architecture diagram (packets along the original connectors, request/response, parallel consumers, failures, retries) with exact playback controls and WebM/MP4 export. Everything runs in the browser. The only server code is three LLM endpoints, all in `packages/llm-instructions`: `POST /api/instructions` ("Convert to Instructions"), `POST /api/explain` ("Explain with AI", Analyze tab) and `POST /api/assistant` (architecture assistant, Assistant tab). Locally they are served by `npm run web:serve` (`scripts/serve-web.mjs`) with credentials from the git-ignored `.env.local`; in production by the small Cloudflare Worker in `apps/worker` (only `/api/*` runs it; everything else is static assets), with provider keys as Worker secrets. See `docs/deployment/PRODUCTION_LLM_AUDIT.md`.

Response style for chat is set in `AGENTS.md` (terse "caveman" style; same text mirrored into `.cursor/rules`, `.clinerules`, `.windsurf`, `.github/copilot-instructions.md`, `.opencode`). Code, comments, commits and docs are written in normal prose.

## Commands

Node ≥ 22 (`.nvmrc`), npm workspaces (`packages/*`, `apps/*`). Python 3 and Chrome (or `CHROME_EXE`) are needed for the engine build and browser tests.

```bash
npm ci
npm run engine:build   # clone pinned upstream + emsdk into .tools/, build WASM into build/engine (first run 3-5 min)
npm run build          # bundle packages/engine-host for the browser (needed before browser tests)
npm run ci             # typecheck + lint + all tests + licence check

npm run typecheck      # tsc --noEmit over all workspaces (one root tsconfig)
npm run lint           # eslint . && prettier --check .
npm run format         # prettier --write .
npm run test:unit      # Node-only vitest project
npm run test:browser   # *.browser.test.ts: headless Chrome, WASM engine, goldens; fails loudly without engine:build or Chrome
npm run test:timing    # *.timing.test.ts: exact wall-clock bounds, alone and serially (own CI step)

npx vitest run packages/canonical-model/test/validate.test.ts   # single file
npx vitest run --project unit -t "name of test"                 # single test by name

npm run web:build && npm run web:serve   # production site in apps/web/dist, served at http://127.0.0.1:8788/ with real _headers
npm run worker:build                     # API Worker into apps/worker/dist (prompt library embedded; refuses unrecorded prompt edits)
npm run deploy -- --skip-build --dry-run # validate the full Cloudflare upload (site + Worker) without publishing; CI runs this
npm run golden:update                    # rewrite goldens for this environment; review diff and PNGs before committing
node scripts/prompt-manifest.mjs --check # LLM prompt files vs versions/prompt-manifest.json (also a unit test)
node scripts/prompt-manifest.mjs --write --prompt-version x.y.z --notes "..."   # record a prompt change (versions must grow)
ARCHFLOW_LIVE_EVAL=1 npx vitest run --project unit packages/llm-instructions/test/eval-live.test.ts   # manual live prompt evaluation (real API calls, never in CI)
npm run corpus:generate                  # regenerate fixtures/diagrams; CI checks with `node scripts/make-corpus.mjs --check`
npm run engine:verify                    # compare build/engine/manifest.json with engine/expected-hashes.json
```

Test split is by filename: `*.browser.test.ts` runs in the `browser` project (serial, 120 s timeouts); `*.timing.test.ts` in the `timing` project; everything else under `packages/*/test` and `apps/*/test` is `unit`. `npm test` runs unit and browser at the same time, then `npm run test:timing` alone, so a wall-clock bound belongs in a `*.timing.test.ts` file (never raise a bound to survive the parallel load). `packages/qa/test/test-projects.test.ts` guards the split and the CI step.

The browser tests' automation hook `globalThis.__archflowWorkspace` exists only in the test build (`node apps/web/build.mjs --test-hooks --out <dir>`, never into `apps/web/dist`); the production build refuses a bundle containing it.

Most `apps/web/test/*.browser.test.ts` files rebuild `apps/web/dist` in `beforeAll` and serve it through `scripts/serve-web.mjs` (`startServer(port, { root })`; `ARCHFLOW_DIST` overrides the default folder). Never run two browser runs, or a browser run and `web:build`, at the same time: they overwrite each other's dist.

`npm run deploy` is a guarded Cloudflare deploy (Worker `app`, account pinned in `wrangler.jsonc`, refuses other accounts). CI deploys `main` after approval and then runs `npm run smoke:live`. Do not deploy without the owner's OK. See `docs/architecture/DEPLOYMENT.md`. A real (non-dry-run) deploy also exits with code 3 while any asset in `licenses/ASSETS.json` has a `redistribution.status` other than `"approved"` (AWS icons, see `docs/audits/AWS_LICENSING_DECISION.md`); CI treats 3 as "skipped". Never bypass this gate.

## Architecture

Packages export TypeScript source directly (`"exports": "./src/index.ts"`, `allowImportingTsExtensions`, imports use `.ts` extensions). There is no per-package compile step; only `engine-host` and `apps/web` have bundling builds (esbuild).

Data flow (see `docs/architecture/WEB_APP.md`, `RENDERER_STRATEGY.md`):

```
source text ─► apps/web/src/pipeline.ts (pure, no DOM, unit tested in Node)
   diagram-importers (draw.io, Mermaid flowchart/sequence, PlantUML; infra: Terraform, Kubernetes, Compose, OpenAPI)
   or scenario-synthesizer text parser
   ─► canonical-model document ─► scenario-synthesizer (if source has no scenario)
   ─► canonical-model validator ─► renderer-adapter ─► engine document JSON (AnimatedDiagrams v3)
player.ts ─► engine-host (pinned WASM engine) ─► display list ─► painter.ts (canvas)
export.ts ─► same engine + painter on OffscreenCanvas ─► WebCodecs ─► webm-muxer / mp4-muxer
```

- **canonical-model**: ArchFlow's own renderer-independent, versioned schema (Zod mini) and validator with stable machine-readable error codes (`codes.ts`), plus `migrate.ts` for schema versions. This is the contract between importers/synthesizer/AI and rendering. See `docs/architecture/CANONICAL_MODEL.md`.
- **renderer-adapter**: pure canonical → engine-document mapping. Rejects unsupported features explicitly instead of letting them through. Also owns themes, auto camera, dim-inactive and labels. Swapping the engine should only touch this package and engine-host.
- **engine-host**: typed wrapper around the WASM build of upstream AnimatedDiagrams; deterministic text metrics (`measure.ts`); `painter.ts` is ported from the upstream player and is tested pixel-identical to it.
- **engine/**: `upstream.lock.json` is the single source of truth for the pinned upstream revision and toolchain; `expected-hashes.json` records artifact hashes. Do not modify the upstream clone; any needed patch goes in as a patch file applied to the pinned revision.
- **scenario-synthesizer**: diagram → animation scenario (health/routing, failures, retries) and text description → diagram. See `SYNTHESIZER.md`.
- **simulation**: deterministic discrete-event simulation (traffic, failures, retries, circuit breakers, queues, cache, replicas), metrics, scenario library and the adapter that turns a recorded run into a canonical animation. No DOM, wall clock or `Math.random`. See `PHASE3_SIMULATION_ARCHITECTURE.md`.
- **diagram-importers**: diagram formats plus `src/infra/` (detect ─► parse ─► `ArchitectureSpec` ─► `buildArchitecture` in `graph.ts`: ids, dangling refs, limits, dagre layout, secret redaction). Nodes/edges may carry `provenance`. See `docs/architecture/IMPORTERS.md`, `docs/audits/PHASE4_IMPORTER_SUPPORT_MATRIX.md`.
- **architecture-intelligence**: pure, deterministic reasoning over canonical documents (no DOM, no network): `understandArchitecture`, `validateArchitecture` (extensible rule registry in `rules/`, findings with stable ids), `compareArchitectures`, and `assistant/` (request/reply contracts, context builder, sanitizers, change preview, ADRs). Shared by the browser (Analyze and Assistant tabs: `apps/web/src/analyze-*.ts`, `assistant-*.ts`) and the server. Assistant diagram edits reach the editor only as a canonical document through the normal pipeline. See `docs/audits/PHASE4_ARCHITECTURE.md`, `PHASE5_ARCHITECTURE.md`.
- **llm-instructions**: server-only handlers for all three endpoints (`handleInstructionsRequest`, `handleExplainRequest`, `handleAssistantRequest`). Versioned prompt library (`prompts/`: core rules, keyword-selected domain guidance, golden examples, `versions/prompt-manifest.json`), Zod-validated reply schema `archflow.instructions/2`, provider failover, and the evaluation cases (`evaluation/cases`, scored by `test/evaluate.ts`). See `docs/architecture/PROMPTS.md`.
- **aws-architecture**: pure AWS layer over canonical documents (no DOM/network/clock/randomness): group hierarchy (Cloud > Account > Region > VPC > AZ > subnet), checks, layout, icon catalog (`./catalog` export, generated icon data), legend, story and simulation helpers. Used by the importers (AWS bundle split into its own chunk) and the web app's AWS editor (`apps/web/src/aws-*.ts`). See `docs/architecture/AWS_MODEL.md`, `AWS_RENDERING.md`, `AWS_EDITOR.md`, `AWS_LEGEND.md`.
- **workspace** (Phase 6): browser-local persistence in IndexedDB with an in-memory fallback (`degraded`), behind a `StorageProvider` whose provider owns revisions and whose `batch` is atomic. Projects, documents, versions (dedupe, 60 s coalescing, cap 50, restore + undo), compare, export/import bundles, artifacts, autosave, recovery snapshots, templates. Every stored canonical document passes `validateCanonical`; archived projects are read only; lookups by id take an owner scope. The web side is `apps/web/src/workspace-*.ts`, loaded by dynamic `import()` and reaching the editor only through `WorkspaceHost` in `main.ts`. There is no server store. The editor's document is written only into the project document it was loaded from. A stored document the pipeline refuses is `unloaded`: it receives editor content only through an approved repair (`repairedFor` / `adoptEditor` in `workspace-ui.ts`), which first keeps the stored content as a version. Contract: `docs/architecture/PHASE6_CONTRACTS.md` (sections 10-12 are binding); UI: `WORKSPACE_UI.md`.
- **qa**: golden-frame infrastructure driven by headless Chrome (puppeteer-core).
- **importer-eval**: importer fidelity corpus, scorer, comparison against native oracle and CogniFlow.
- `docs/audits/` holds per-phase architecture, test and final reports (written by the `archflow-phase-implementation` skill). Where a document and the code disagree, the code is right.
- `poc/`, `research/`, most of `docs/research` are preserved Phase 0/1.0 evidence, not product code (ignored by lint).

The app owns its clock, so play/pause/step/speed are exact and export renders frame by frame without real-time playback.

## Working in this repo

- Work is authorized by the owner in batches (pasted briefs with a scope, a forbidden list and a stop condition); the project skill `.claude/skills/archflow-phase-implementation` covers carrying one out and writing its report in `docs/audits/`. Commits, pushes and deploys need the owner's separate OK.
- Never create a git worktree or scratch copy whose `node_modules` links to this repo's `node_modules`, and never force-delete such a tree: the npm workspace junctions in `node_modules/@archflow/*` point at `packages/*` and `apps/*`, and a removal once emptied them. To inspect HEAD, use `git show HEAD:<path>` or `git archive` into a scratch folder.

## Goldens

- Display-list goldens (`fixtures/golden/<fixture>/displaylist.json`) use deterministic text metrics, are platform-independent and mandatory.
- Pixel goldens (`…/pixels/<os-arch-chromeNNN>/`) are only valid for the recorded environment; elsewhere the test is skipped with a message and candidates go to `artifacts/golden-candidates/`.
- Final video hashes are never used as the determinism test.

## Rules enforced in code

- All imported or AI data is validated against the closed, strict canonical schema before reaching the engine. The engine silently normalises bad documents, so validation must stay in ArchFlow.
- No `eval` / `new Function` / implied eval (ESLint errors; `web:build` refuses a bundle containing them; engine built with `DYNAMIC_EXECUTION=0`).
- No GSAP anywhere.
- Strict CSP with no inline scripts or inline style attributes (`wasm-unsafe-eval` only). Labels are drawn on canvas, never inserted as HTML.
- Importers treat input as data: XML DOCTYPE/entities refused, bounded decompression, nothing referenced by a file is fetched. 4 MB file limit.
- Local storage is limited to the user's own data on their own device: the Phase 6 workspace in IndexedDB (`packages/workspace`, projects, documents, versions, artifacts; see `docs/architecture/PHASE6_CONTRACTS.md`) and the existing preference keys in `localStorage`. Nothing stored is ever sent anywhere.
- No network requests, cookies or analytics after page load, except user-clicked same-origin `POST`s to the three `/api/*` endpoints (one request per click, no credentials). Replies are untrusted: the browser re-parses them against the same closed schema. Provider keys stay server-side; never import `@archflow/llm-instructions` from `apps/web/src`. Tests mock the provider; never call a paid API from tests.
- The production API Worker (`apps/worker`) only adds HTTP checks around the shared handlers: same-origin only, JSON only, body caps (instructions 4 KB, explain 24 KB, assistant 48 KB), and Workers Rate Limiting bindings per IP and site-wide, shared by all endpoints (it refuses to call providers without them). Do not reimplement LLM, prompt or schema logic there.
- New npm dependencies must pass `npm run licenses:check` (SPDX allow-list, exceptions in `scripts/license-exceptions.json`); engine-compiled code needs notices in `licenses/` and `THIRD_PARTY_NOTICES.md`.
- Line endings are LF (`.gitattributes`). On Windows, `scripts/build-engine.mjs` strips `MSYSTEM` itself; paths with spaces are supported.
