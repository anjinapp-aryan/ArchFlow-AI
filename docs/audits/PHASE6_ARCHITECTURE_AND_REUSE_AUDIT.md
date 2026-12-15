# Phase 6: architecture and reuse audit (projects, persistence, versions)

**Date:** 2026-12-15
**Status:** read-only audit (Agent 1). It changes no code, manifest or lockfile. Written alongside the parallel Phase 6 implementation; `docs/architecture/PHASE6_CONTRACTS.md` (Lead-owned) is the binding contract.
**Baseline:** HEAD `726f5a6` ("Skip CI deploy cleanly while AWS icon redistribution is unapproved"), plus the uncommitted Phase 6 working tree (`CLAUDE.md` modified; `docs/architecture/PHASE6_CONTRACTS.md` and `packages/workspace/` untracked and in progress).
**Strategy:** REUSE, ADAPT, COMPOSE, BUILD only if necessary; REJECT with reasons (same method as `PHASE4_REUSE_AUDIT.md` and `PHASE5_REUSE_AUDIT.md`).
**Sources:** repository inspection (Grep, Read, `npm run worker:build`, `npm run web:build`); `npm view <pkg> version license time dist.unpackedSize dependencies` run on 2026-12-15; official Cloudflare and MDN pages fetched with WebFetch on 2026-12-15; one WebSearch (Cloudflare Access on Workers). Anything not checked this way is marked _not verified_. Cloudflare limits are in the companion `PHASE6_CLOUDFLARE_FREE_LIMITS.md`.

## 1. Executive summary

- **There is no database anywhere in ArchFlow.** The mission text assumes an existing SQLite/PostgreSQL implementation; it does not exist. No ORM, driver, D1, KV, Durable Object or R2 binding, no migration directory, no server-side state. Every "postgres", "sqlite" or "redis" hit in the code is diagram content (node kinds, importer fixtures, prompt guidance), not storage.
- **Before Phase 6, the only durable state was four `localStorage` preference keys.** Documents, assistant work, stories and simulation runs live in page memory and are lost on reload unless the user downloads them.
- **The Lead's decision (raw IndexedDB, no new npm dependency) is sound and is validated here**, with one honest caveat: `idb` (ISC, maintained, small) would remove promise-wrapping boilerplate at low risk and passes the licence gate. It is not adopted because the dependency policy makes every new package an owner decision, the storage surface is one module (`indexeddb-provider.ts`) behind a provider interface, and the hard parts (atomic batch with revision checks, lifecycle events, quota mapping) are ArchFlow-specific either way. It remains the first choice if the raw provider proves hard to keep correct.
- **No diff library is needed.** `compareArchitectures` already gives an id- and provenance-aware semantic diff; its semantics differ from the contract's `DocDiff` in three ways that the composing code must handle (section 5.2).
- **One defect found in the in-progress code** (`packages/workspace/src/hash.ts`): `canonicalJSON` does not quote or escape strings, so distinct documents can produce the same content hash. With hash-based snapshot coalescing that can silently drop a real version. Details and fix in section 7.1.

## 2. Current architecture (evidence)

### 2.1 Persistence inventory

| Question                              | Answer | Evidence |
| ------------------------------------- | ------ | -------- |
| SQL database (SQLite, PostgreSQL, …)  | None   | No driver or ORM in any `package.json` (`prisma`, `drizzle`, `knex`, `pg`, `better-sqlite3`, `sequelize`, `typeorm` absent). Runtime dependencies of the whole repo: `zod`, `@dagrejs/dagre`, `saxes`, `yaml`, `mp4-muxer`, `webm-muxer` and internal `@archflow/*` packages. |
| Cloudflare D1 / KV / Durable Objects / R2 | None | `wrangler.jsonc` declares only `assets` (binding `ASSETS`), `vars` and two `ratelimits` bindings (`AI_IP_LIMIT`, `AI_GLOBAL_LIMIT`). No `d1_databases`, `kv_namespaces`, `durable_objects`, `r2_buckets`. |
| Worker state                          | Stateless | `apps/worker/src/worker.ts`: `WorkerEnv` has `ASSETS`, the two rate limiters, `ARCHFLOW_ALLOWED_ORIGIN` and string vars/secrets. It routes `/api/instructions`, `/api/explain`, `/api/assistant` to the shared handlers and everything else to `env.ASSETS.fetch`. |
| Local dev server state                | None   | `scripts/serve-web.mjs` serves `apps/web/dist` and the same three handlers. |
| Browser `localStorage`                | 4 keys | `apps/web/src/main.ts` `prefs` (lines ~194-209, try/catch so private windows degrade): `archflow.sidebarWidth`, `archflow.sidebar`, `archflow.workspaceTheme`, `archflow.welcomed`. |
| `sessionStorage`, cookies, Cache API, IndexedDB (before Phase 6) | None | Grep over `apps/*/src` and `packages/*/src`: the only `indexedDB` reference is the new `packages/workspace/src/indexeddb-provider.ts`. |
| User authentication / identity        | None   | No login, session or user id anywhere. The API is same-origin only and rate limited per IP. |

### 2.2 Document lifecycle today

- **Open:** paste/type source text, open a file (`accept` list in `apps/web/index.html`), a built-in sample (`apps/web/src/samples.ts`) or AI generation. Text is turned into a canonical document by `apps/web/src/pipeline.ts` (import, synthesize, validate, adapt).
- **Edit:** text editing re-runs the pipeline; the AWS visual editor keeps whole-document snapshots in `EditorHistory<T>` (`aws-editor-history.ts`); assistant-applied and generated documents share one bounded `History<DocSnapshot>(20)` (`main.ts` line ~858, class in `assistant-state.ts`).
- **Save:** only by download. "Download JSON" (`#download-json`) writes the validated canonical document (diagram, scenario, presentation, story); video, image and PDF exports are outputs, not re-openable projects.
- **Close/reload:** everything is lost except the four preferences. There is no project, no multi-document grouping, no version history, no recent list.

### 2.3 Where session state lives (all in memory)

| State | Holder | Persisted today | Phase 6 mapping |
| ----- | ------ | --------------- | --------------- |
| Current document and source | module `let`s in `main.ts` (`current`, `sourceName`, `sourceKey`, `layoutFixes`, `edited`) | no (manual JSON download) | `DocumentRecord.canonical` |
| Undo stacks | `History<DocSnapshot>` (main), `EditorHistory` (AWS editor), `StoryEditor.undoStack` | no | not persisted (contract: versions replace long-term undo) |
| Assistant session | `AssistantUi.state: AssistantState` (`assistant-ui.ts` line ~58; type in `assistant-state.ts`): requirements text and spec, resolved gaps, architecture proposal, alternatives and selection, ADRs, AI review and recommendations, severity filter, change session (bound proposal, approved op ids, status), chat (max 40 turns kept, 8 sent), chat draft, selection, last proposal summary | no; explicit download `exportAssistantJson` (schema `archflow.assistant-export/1`: requirements, architecture, alternatives, selected id, ADRs, review only) | `ArtifactRecord` kinds `assistant-state`, `requirements`, `adrs`, `alternatives`, `ai-conversation`, `ai-proposal` |
| Story Mode | the story itself is **part of the canonical document** (`story` field, canonical minor 4, `packages/canonical-model/src/schema.ts`); `StoryEditor` additionally keeps `kept` stories per diagram opened this session and `scratch` stories for simulation views | via canonical JSON download only | stored with `DocumentRecord.canonical`; see 7.3 on the `story` artifact kind |
| Simulation | `SimulateUi` private fields: `config`, `scenario`, `run`, `baseline`, `view`, `marks`; AWS: `AwsSimUi` | no; "Download results" writes `{ config, metrics }` | `ArtifactRecord` kind `simulation` (config is small; a full `RunResult` event history can be large, see 7.4) |
| Analyze tab | `AnalyzeUi` | no | derived; recompute, do not store |

### 2.4 Rules that shape Phase 6

- The browser never talks to a server except the three user-clicked `POST /api/*` calls; strict CSP `connect-src 'self' data:` (from `apps/web/dist/_headers`). IndexedDB and `BroadcastChannel` are not network APIs and are unaffected by CSP.
- **Storage rule conflict:** `CLAUDE.md` at HEAD said "No network requests, storage, cookies or analytics after page load". Phase 6 persistence contradicted it. The working-tree `CLAUDE.md` (uncommitted) already amends it (contract section 10.14): local IndexedDB and the existing preference keys may hold only the user's own data; still no network, cookies or analytics. This must be committed together with the workspace code, or the next reviewer will read Phase 6 as a rule violation.
- All imported or AI data is validated against the strict canonical schema before reaching the engine; the contract extends this to every store write (`validateCanonical`) and to every bundle import.

## 3. Reuse audit: in-repo assets

| Asset | Location | Decision | Notes |
| ----- | -------- | -------- | ----- |
| Semantic document diff | `packages/architecture-intelligence/src/compare.ts` `compareArchitectures(before, after)` | REUSE (compose) | Mature, tested, used by the Assistant change preview. Semantics differ from `DocDiff`; see 5.2. |
| Schema migrations | `packages/canonical-model/src/migrate.ts` (`Migration`, `MIGRATIONS`, `MINOR_MIGRATIONS`, `migrateCanonical`, `parseCanonical`) | ADAPT (pattern) | Workspace records get the same "map of version to pure migration function" shape. Stored canonical documents must also go through `parseCanonical`/`migrateCanonical` on read, because a future canonical minor will make older stored documents older than the validator. |
| Strict validation | `validateCanonical` (canonical-model) | REUSE | Never throws; store only `result.value` (contract 10.4). |
| Content hashing | `crypto.subtle.digest("SHA-256")`, as used for build integrity in `apps/web/build.mjs` | REUSE | Available in browsers, Node 22 and Workers. Needs a correct canonical serialization (7.1). |
| Bounded history | `History<T>` (`assistant-state.ts`), `EditorHistory<T>` (`aws-editor-history.ts`) | REUSE as is | Session undo stays in memory; versions are the durable history. |
| Assistant export | `exportAssistantJson` | ADAPT | Its field selection is a good default for the `assistant-state` artifact payload and for the project bundle. |
| Download helper | `download(blob, name)` in `main.ts` | REUSE | Project bundle export. |
| Zod mini schemas | canonical-model, simulation, llm-instructions | REUSE | Validate artifact payloads per kind and bundle shape; no new validator library. |
| Deterministic clock injection | simulation package pattern (no wall clock) | ADAPT | `createAutosave({ clock })` makes debounce/backoff unit-testable without timers. |

## 4. Reuse audit: open-source candidates

Metadata from `npm view` on 2026-12-15. "Unpacked" is the npm tarball size, not the shipped bundle size; bundle sizes marked _not verified_ were not measured (nothing was installed). Licence gate: `scripts/check-licenses.mjs` allows MIT, ISC, BSD-2/3, Apache-2.0, 0BSD, BlueOak-1.0.0, Unlicense, CC0-1.0, Python-2.0, Zlib.

### 4.1 IndexedDB access

| Candidate | Version, release | Licence | Unpacked | Deps | Assessment | Decision |
| --------- | ---------------- | ------- | -------- | ---- | ---------- | -------- |
| `idb` (Jake Archibald) | 8.0.4, 2026-10-06 | ISC | 82,588 B | 0 | Thin promise wrapper that keeps IndexedDB semantics (transactions, stores, indexes, upgrade callback with `oldVersion`). Commonly cited as about 1 KB minified+gzip (_not verified here_). Actively maintained, typed, no `eval`, CSP-safe. It would shorten `indexeddb-provider.ts` and remove the "await inside a transaction auto-commits" trap partly (the trap still exists). | REJECT for Phase 6 (policy), **best fallback** |
| `idb-keyval` | 6.3.0, 2026-07-08 | Apache-2.0 | 55,849 B | 0 | Single key-value store; no multi-store transactions, no indexes. Cannot implement the atomic multi-store `batch` (contract 10.2). | REJECT (capability) |
| `dexie` | 4.4.7, 2026-10-19 | Apache-2.0 | 3,242,014 B | 0 | Full query layer, schema versioning, live queries, optional cloud sync product. Far more than five key-addressed stores need; tens of KB in the bundle (_not verified_); its versioning model would sit beside the contract's own `db-schema.ts` migrations; its sync add-on is a paid service, which invites scope drift. | REJECT (size, overlap) |
| `localforage` | 1.10.0, 2021-08-18 | Apache-2.0 | 467,670 B | `lie` | Last release four years ago; localStorage/WebSQL fallbacks are obsolete; no transactions across keys. | REJECT (unmaintained, capability) |
| Raw IndexedDB | platform | n/a | 0 | 0 | One module, behind `StorageProvider`, tested in real Chrome (`*.browser.test.ts`) and mirrored by `MemoryProvider` in Node. | **BUILD** (Lead decision, validated) |

**Challenge to the Lead's decision, stated honestly.** `idb` is the only candidate that would clearly improve the code: it is tiny, ISC, maintained and adds no runtime risk beyond a supply-chain entry. The reasons not to adopt it now are policy and scope, not technical: (1) no new npm dependency is approved for Phase 6 and the owner has to approve each one; (2) the provider is a single module, so the boilerplate cost is bounded; (3) `idb` does not solve the ArchFlow-specific parts (revision-checked atomic batch, `onblocked`/`onversionchange` handling, quota mapping, `persist()`), which have to be written either way. **Recommendation:** keep raw IndexedDB; if the browser tests of `indexeddb-provider.ts` show recurring transaction-lifetime bugs, propose `idb` to the owner as a one-line, isolated swap behind the same interface.

### 4.2 JSON diff and patch

| Candidate | Version, release | Licence | Unpacked | Deps | Assessment | Decision |
| --------- | ---------------- | ------- | -------- | ---- | ---------- | -------- |
| `jsondiffpatch` | 0.7.7, 2026-10-29 | MIT | 163,369 B | `@dmsnell/diff-match-patch` | Generic structural diff with array move detection by an object-hash callback and an HTML formatter. The HTML formatter conflicts with the textContent-only UI rule; generic deltas would need translating into "component X renamed" anyway, which `compareArchitectures` already does. | REJECT (semantics, UI rule) |
| `microdiff` | 1.6.0, 2026-08-02 | MIT | 13,888 B | 0 | Very small path-level diff. Arrays are compared by index, so reordering nodes reports spurious changes; no id matching. | REJECT (semantics) |
| `fast-json-patch` | 3.1.3, 2026-12-08 | MIT | 158,616 B | 0 | RFC 6902 generate/apply. Index-based array paths, same problem as microdiff. Release history: dormant from 3.1.1 (2022-03-24) to 3.1.2 (2026-11-21), then 3.1.3 and a 2.2.2 backport within three weeks; the reason was not verified. A revived dormant package deserves provenance review before any adoption. | REJECT (semantics; supply-chain caution) |
| Store patches instead of snapshots | n/a | n/a | n/a | n/a | Would save space but makes restore depend on replaying a chain; one corrupt link loses every later version. Documents are tens of KB and capped at 50 versions per document. | REJECT; full snapshots (contract 6) |
| `compareArchitectures` + small field comparisons | in repo | MIT (project) | 0 | 0 | Id/provenance/label matching, renames, kind-aware. | **REUSE / COMPOSE** |

### 4.3 Migration approach

| Option | Decision | Reason |
| ------ | -------- | ------ |
| IndexedDB `onupgradeneeded` for store/index creation only, keyed by `DB_VERSION` | ADAPT | The only place IndexedDB allows schema (store) changes. Keep it structural; never transform records inside the upgrade transaction with async work. |
| Per-record `schemaVersion` plus pure migration map, applied lazily on read and written back on next save | ADAPT (`migrate.ts` pattern) | Matches the canonical-model approach; testable in Node with `MemoryProvider`; no "migrate the whole database at once" step that can be interrupted by a tab close. |
| Stored `canonical` documents migrated through `parseCanonical` on read | REUSE | Canonical schema evolves independently of workspace records. |
| Migration libraries (umzug, knex migrations, Dexie versioning) | REJECT | Server-side or tied to rejected libraries. |
| Downgrade handling | BUILD (small) | A newer stored `workspace/schemaVersion` than the code knows must open read-only or degraded with a clear message, never rewrite records. Not stated in the contract; see 7.5. |

### 4.4 Future server store (contract section 8; nothing provisioned)

| Option | Licence/cost | Fit | Decision |
| ------ | ------------ | --- | -------- |
| Cloudflare D1 (Free: 10 DBs, 500 MB each, 5 GB total, 5M rows read and 100k rows written per day, 2 MB per row, 7-day Time Travel) | Free tier, account change | Relational per-user tables; one row per version fits the 2 MB row cap. Every sync is a Worker request out of 100k/day shared with AI. | Preferred future option, owner decision |
| Durable Objects, SQLite-backed (Free: 100k requests/day, 13,000 GB-s/day, same row quotas, 5 GB) | Free tier, account change | One object per user or project gives serialized writes and a natural place for real-time collaboration later. More moving parts than D1. | Candidate if collaboration is ever in scope |
| Workers KV (Free: 1,000 writes/day to different keys, 1 write/s per key, 1 GB) | Free tier | Write quota is exhausted by one active autosaving user. | REJECT |
| R2 | _not evaluated_ | Blob store, would only suit bundle backups. | Not needed |
| External PostgreSQL/SQLite hosting (Neon, Supabase, Turso, …) | outside Cloudflare; new vendor, keys, egress | Contradicts the single-account deployment and zero-spending policy. | REJECT |

### 4.5 Authentication (needed only for a server store)

| Option | Cost | Fit | Decision |
| ------ | ---- | --- | -------- |
| None (local-first, per browser profile) | 0 | Phase 6 as contracted; no server data, so no authorization surface. | **ADOPT for Phase 6** |
| Cloudflare Access (Zero Trust Free: $0, 50 users, IdP login, token auth; can be attached to a Worker or its `workers.dev` URL) | 0, but an account change | Good for a private or team deployment; the Worker would read the verified `Cf-Access-Jwt-Assertion` identity. 50-user cap and an Access login wall make it unsuitable for the public site. | Future option for a private deployment, owner decision |
| Self-built auth (passwords, magic links) | needs email sending, secrets, session cookies | Adds cookies (rule change), credential storage and a large attack surface. | REJECT |
| Third-party auth SaaS | free tiers vary; new vendor, cookies, third-party scripts against CSP | Conflicts with CSP and the no-third-party rule. | REJECT |

## 5. Contract-relevant findings for the composing code

### 5.1 Content hash

The contract (sections 0, 4, 10.11) relies on `contentHash` equality to skip duplicate snapshots and on bundle integrity. That makes the canonical serialization part of the correctness boundary, not a detail; see 7.1.

### 5.2 `compareArchitectures` versus `DocDiff`

Read from `compare.ts` (`matchNodes` and the change loop around line 648):

1. **Matching is not id-only.** Nodes are matched by (1) importer provenance, (2) canonical id with the same `kind` and no conflicting references, (3) a unique normalized label with the same kind. So a node whose id changed but whose provenance or label is stable is reported as one "renamed"/"modified" change, not remove + add. That is better for users, but `DocDiff.nodesChanged: { before, after }` must be filled from the matching, not by id lookup.
2. **A kind change on the same id is not a "change".** Step 2 skips id matches whose `kind` differs, so it surfaces as removed + added. The composing code should either accept that (document it) or post-process same-id pairs into `nodesChanged`.
3. **`compareArchitectures` does not look at `scenario`, `story` or `presentation`.** The `scenarioChanged`, `storyChanged`, `presentationChanged` booleans must be computed separately, for example by comparing the hash of each sub-object with the same canonical serializer.

### 5.3 Story is already in the document

`story` (and `presentation`, `scenario`) are fields of the canonical document. Storing the document stores the story. A separate `story` artifact should hold only what is outside the document (for example the `StoryEditor` per-diagram `kept` stories), or be dropped, to avoid two diverging copies.

## 6. Technical debt and risks

| # | Risk | Severity | Mitigation (existing or proposed) |
| - | ---- | -------- | --------------------------------- |
| 1 | `CLAUDE.md` storage rule conflict | High (process) | Already amended in the working tree (contract 10.14); commit with the code. Also update `docs/architecture/WEB_APP.md`/security docs that repeat "no storage" (_not checked file by file_). |
| 2 | Browser eviction. MDN (retrieved 2026-12-15): best-effort data is evicted LRU under storage pressure; Safari with tracking prevention deletes script-written data of an origin with no user interaction in the last seven days of browser use; `navigator.storage.persist()` is auto-granted or denied by Chrome/Edge/Safari from engagement, prompts in Firefox. | High for Safari users | Request `persist()` once and show the result (contract 10.9); make export prominent; show "last exported" per project; never describe local storage as a backup. |
| 3 | Single device, single browser profile | Medium | Explicit bundle export/import (contract 7). Stated as a limitation in the UI and docs. Clearing site data deletes all projects. |
| 4 | No auth model | Low now, blocking later | Correct for local-first: no server data, nothing to authorize. Any server store needs an auth decision first (4.5). |
| 5 | Private windows / blocked storage | Medium | `openWorkspace()` falls back to `MemoryProvider` with `degraded: true` (contract 3); the UI must say that nothing will survive the window. |
| 6 | Multi-tab write races | Medium | Provider-owned revisions, `expectedRevision`, atomic batch, `BroadcastChannel` conflict indicator (contract 10.1, 10.2, 10.10). Needs a two-tab browser test. |
| 7 | Quota | Low (Chrome allows up to 60% of disk per origin) | Map `QuotaExceededError` to `WorkspaceError("quota")`; cap versions at 50 per document; keep simulation event histories out of artifacts (7.4). |
| 8 | Stored data is plaintext on disk | Low | Same trust boundary as downloaded JSON. Assistant chat and requirements may contain whatever the user typed; do not store provider replies beyond the sanitized forms already shown. No encryption at rest is promised. |
| 9 | Imported bundles are untrusted input | Medium | Re-validate every record and canonical document, cap bundle size (use the existing 4 MB file limit for importers or state a separate cap), hash is corruption detection only (contract 10.12). Never use bundle ids without the id regex check (10.3). |
| 10 | AWS licence gate | Blocks deploy, not Phase 6 | `scripts/deploy-web.mjs` refuses to publish while AWS icon redistribution is unapproved (`docs/audits/AWS_LICENSING_DECISION.md`). Phase 6 can be built and tested but not shipped until the owner resolves it. Untouched by this audit. |
| 11 | Canonical schema drift in stored documents | Medium, delayed | Read path through `parseCanonical`/`migrateCanonical` (4.3). Add a stored-document fixture test when the next canonical minor lands. |
| 12 | Bundle size growth | Low | `apps/web` main chunk is 1,420,365 B raw / 448,964 B gzip today; re-measure after the workspace UI lands. |

## 7. Findings for the Lead (requests; contract not edited)

### 7.1 Defect: `canonicalJSON` in `packages/workspace/src/hash.ts` is not injective

The in-progress serializer returns `String(value)` for strings and for object keys, without quotes or escaping:

```ts
if (typeof value === "boolean" || typeof value === "string") {
  return String(value);
}
```

So `{ "a": "1" }` and `{ "a": 1 }` both serialize to `{a:1}`, and `{ "a": "x,b:y" }` equals `{ "a": "x", "b": "y" }`. Two different documents can get the same `contentHash`; version coalescing then skips a real change, and bundle integrity misses some corruptions. It also emits `undefined` members that `JSON.stringify` would drop, so a document that round-trips through IndexedDB or a bundle file can hash differently from its in-memory original. **Fix:** use `JSON.stringify` for every primitive and key (`JSON.stringify(k) + ":" + …`), skip `undefined` object members, and reject non-finite numbers. Add tests for the three collisions above. Owner: Agent P (or V, whoever owns `hash.ts`, which is not in the section 9 table).

### 7.2 `hash.ts` and `ids.ts` are not in the ownership table

Both exist in `packages/workspace/src/` but section 9 lists neither. Please assign them.

### 7.3 Artifact kind `story` duplicates document content

See 5.3. Suggest defining its payload as "per-session story drafts not in the document", or removing the kind.

### 7.4 Simulation artifact payload size

Store the simulation `config` (and optionally `metrics`), not the full `RunResult` event history; runs are deterministic and can be recomputed from config and document. This keeps records small and avoids the quota path.

### 7.5 Newer-schema database opened by older code

Not covered by the contract: if a user opens an older deployment (or a cached tab) against a database already upgraded by a newer one, `indexedDB.open` with a lower version fails with `VersionError`, and records may carry a higher `schemaVersion`. Suggest: map `VersionError` to `degraded` with a "reload to update" message; never write records whose `schemaVersion` is newer than the code's.

### 7.6 Lifecycle items not yet visible in the provider

At the time of reading, `indexeddb-provider.ts` maps `QuotaExceededError` but has no `onblocked`, `onversionchange` or `navigator.storage.persist()` handling (contract 10.9). Presumably still in progress; listed so the acceptance check covers it.

## 8. Decision record

| Area | Decision | New dependency |
| ---- | -------- | -------------- |
| Storage engine | BUILD raw IndexedDB behind `StorageProvider`; `idb` is the documented fallback | no |
| In-memory/test store | BUILD `MemoryProvider` | no |
| Record validation | REUSE `validateCanonical` + Zod mini | no |
| Migrations | ADAPT `migrate.ts` pattern; lazy per-record | no |
| Version diff | REUSE/COMPOSE `compareArchitectures` + sub-object hash checks | no |
| Hashing | REUSE `crypto.subtle` SHA-256 with a corrected canonical serializer | no |
| Export/import | COMPOSE existing download helper + JSON + hash | no |
| Server store | Deferred; D1 preferred, owner decision | no |
| Auth | None for Phase 6; Cloudflare Access for a future private deployment | no |
