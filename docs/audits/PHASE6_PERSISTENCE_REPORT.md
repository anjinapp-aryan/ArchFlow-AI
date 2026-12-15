# Phase 6 persistence report (Agent P: persistence core and project lifecycle)

Date: 2026-12-15. Scope: contract `docs/architecture/PHASE6_CONTRACTS.md` sections 3 to 5, 10 and
11, for `packages/workspace` (provider, schema, ids, projects, documents, artifacts, recovery,
events, autosave, templates, `openWorkspace`). Version history, compare and export/import are
Agent V's (`docs/audits/PHASE6_VERSION_HISTORY_REPORT.md`).

**Verdict: PASS WITH LIMITATIONS** (limitations below; none blocks the editor integration).

## 1. What replaced the partial implementation

The reviewed partial code was rewritten, not patched. Each listed defect and its fix:

| Defect | Fix |
| --- | --- |
| `ids.ts` produced the same id every time (`Number(BigInt) >>>` lost bits) | 14 bytes from `crypto.getRandomValues`, top 110 bits encoded 5 at a time into 22 Crockford characters (`encodeId`); 10,000-draw uniqueness and bit-exact tests |
| `validateCanonical` treated as throwing | `prepareCanonical` uses `parseCanonical` (migrate + validate, never throws), stores `result.value`, raises `WorkspaceError("invalid")` with the first error codes |
| IndexedDB `put` bumped `value.revision`; memory provider differed | Revisions owned by the provider: stored revision + 1, `value.revision` ignored; one conformance suite runs on both |
| Lost `documentCount` updates | Document create/remove and the count change are one batch guarded by the project revision; benign conflicts retry |
| `listArtifacts` key range never matched | `projectId` / `documentId` indexes; `getByIndex` on both providers |
| `deleteProject` left orphans | `deleteWhere` batch writes: the cascade runs inside the same transaction as the revision check |
| Record types in three files | `db-schema.ts` only |
| Imports without `.ts`, no `cause`, no `index.ts`, no tests, not in the lock file | All fixed |
| `canonicalJSON` (Lead audit): unquoted strings and keys, `undefined` emitted | `JSON.stringify` for primitives and keys, `undefined` members skipped, non-finite numbers, non-plain values and cycles refused; collision tests |

## 2. Design

- **Provider contract** (`provider.ts`): `get`, `put` (returns stored revision or `false`;
  `expectedRevision: 0` = must not exist), `delete`, `keys` (sorted, inclusive ranges), plus
  `getAll`, `getByIndex`, `batch` (atomic, `boolean`), `batchRevisions` (same, returns
  revisions) and `close`. Batch writes: put, `delete: true`, or `deleteWhere: { index, value }`,
  each put/delete with an optional `expectedRevision`. Unknown stores, bad keys, non-object or
  uncloneable values raise `invalid`.
- **MemoryProvider**: copy-on-write staging of the touched tables, swapped in only when every
  write succeeded (all or nothing); `structuredClone` on write and read; optional simulated quota.
- **IndexedDBProvider**: the only module touching `indexedDB`. Out-of-line string keys, field-path
  indexes. Every write is read-check-write inside one `readwrite` transaction; a batch issues its
  requests sequentially (each from the previous success callback) in one transaction over all
  touched stores and calls `abort()` on the first conflict. `QuotaExceededError` maps to `quota`,
  `DataCloneError` to `invalid`, `VersionError` (database upgraded by a newer build) to
  `unavailable` "newer version". `onblocked`, `onversionchange` and `onclose` close the
  connection and report through `onUnavailable`; later calls reject with `unavailable`.
- **Events** (`events.ts`): `observeProvider` wraps the provider so every successful write emits
  `{ store, key, revision }` locally and on `BroadcastChannel("archflow-workspace")` (feature
  detected). Incoming messages are shape-checked; no content crosses tabs.
- **Ids**: `p_`, `d_`, `v_`, `a_` (`w_` reserved) + 22 Crockford characters; `isId` / `assertId`
  on every public entry point; `seededIds` for deterministic tests.
- **Projects**: `owner: "local"` (single-user, local-first; the field lets a future server store
  carry a real owner without changing readers), `workspace` label (default `"Personal"`),
  create, get, list (search over name and description, status, favorite, workspace, sort by
  updated, name, created, lastOpened, limit), update/rename/favorite (validated, optimistic),
  archive/unarchive, remove (archived only, cascade in one batch), `touchOpened` (sets
  `lastOpenedAt` and `meta/recent/<id>`), `recentProjects`, `listWorkspaceLabels`, duplicate.
- **Duplicate**: new ids for project, documents, artifacts and (optionally) versions, in one
  batch. References are remapped: document `currentVersionId`, `parentVersionId`, version
  `restore` links, and every id string inside artifact payloads (`remapStrings`, shared with
  export/import, now in `hash.ts`). Without history, payload references to uncopied versions
  become `null` instead of pointing into the source project.
- **Documents**: create/get/list/save(`expectedRevision`)/rename/remove. `architectureType` is
  `aws` when any group kind or node service starts with `aws.`. Writes to archived projects are
  refused. Save bumps the project's `updatedAt` best effort, never overwriting a concurrent
  project change.
- **Artifacts**: one record per `(projectId, documentId, kind)`, generated `a_` id, uniqueness
  enforced by a `meta/artifact/<project>/<document|->/<kind>` slot written with
  `expectedRevision: 0` in the same batch. Payloads: plain JSON object, at most 512 KB, depth 64.
  `ai-conversation` at most 200 messages; `ai-proposal` at most 50 entries (proposal, base
  version id, state, resulting version id); `simulation` configuration and summary metrics only
  (64 KB, run history keys refused); `story` presentation settings only (the story itself lives
  in the canonical document; `chapters` refused). `appendBounded` trims histories.
- **Recovery**: `meta/recovery/<documentId>` (validated canonical, base revision, projectId and
  documentId for cascades); `shouldOfferRecovery` (newer than the stored document and different).
  Never applied automatically.
- **Autosave** (`createAutosave`): injected clock; 1200 ms debounce; trailing save for edits made
  during a save; transient failures retried 3 times with 1 s, 2 s, 4 s backoff, then `error`;
  `conflict` never retries and edits do not auto-save over it (only `saveNow`); recovery callback
  every 30 s while unsaved; `saveNow` serialises; `lastFailure()` exposes `quota` for the export
  advice; `dispose`.
- **Templates**: built only from existing fixtures: starter (linear-3), microservices order flow
  (order-flow), AWS ALB routing (aws-alb), AWS A-E via `buildAwsFixture` (multi-AZ HA, three-tier,
  serverless, event-driven, containers). Each passes the same migrate + validate gate (and
  `validateAwsHierarchy` with no errors for AWS ones). `createFromTemplate` writes the document
  and a `source: "template"` version.
- **`openWorkspace`**: IndexedDB when it opens, else `MemoryProvider` with `degraded: true` and a
  reason (`indexeddb-unavailable`, `quota`, `newer-schema`, `blocked`); never throws for storage
  reasons. `navigator.storage.persist()` requested once, result in `persisted` (null if unknown).

## 3. Schema and migrations

- Stores: `projects`, `documents` (index `projectId`), `versions` (`projectId`, `documentId`),
  `artifacts` (`projectId`, `documentId`), `meta` (`projectId`, `documentId`; records without the
  field are not indexed). IndexedDB structural version `DB_VERSION = 1`; `onupgradeneeded`
  creates missing stores and indexes only.
- Record format version `WORKSPACE_SCHEMA_VERSION = 1` on every record. `migrateRecord` follows
  `packages/canonical-model/src/migrate.ts`: per-store step registry `n -> n + 1`, applied lazily
  on read (`readRecord`, `readByIndex`, `readAll`); writers always write the current version.
  Future record versions are refused (`invalid`), never rewritten.
- `meta/workspace/schemaVersion` is written on first open and after upgrades; a stored value
  newer than this build makes `openWorkspace` degrade to memory (`newer-schema`) without touching
  the database. A newer IndexedDB structural version (`VersionError`) degrades the same way.
- Canonical documents are stored migrated: an older `schemaMinor` is upgraded by
  `parseCanonical` before validation, so stored documents always declare minor 6.
- `VersionRecord` now carries V's optional fields (`seq`, `updatedAt`, `author`, `aiProposalId`,
  `artifacts`, `restore`), Lead-approved; `StoredVersion` in `versions.ts` is an alias.

## 4. Concurrency

- Single records: optimistic `expectedRevision`; a stale writer gets `conflict` and nothing is
  stored. Tested with 8 concurrent writers (exactly one wins) on both providers.
- Multi-record changes are one atomic batch with per-write revision checks: document + project
  count, delete cascades, artifact + slot, duplicate. Conflicts on denormalised fields (count,
  `lastOpenedAt`) retry up to 4 times; conflicts on user content surface to the caller.
- Cross-tab: writes in one tab reach other tabs' `onChange` as `origin: "remote"` (tested in
  Chrome); the UI shows the conflict indicator and never reloads or overwrites silently.

## 5. Measured timings (500-node document)

| Environment | create (validate + batch) | save (validate + put) | load |
| --- | --- | --- | --- |
| Node 22, MemoryProvider (`documents.test.ts`) | 5.0 ms | 4.3 ms | 0.5 ms |
| Headless Chrome, real IndexedDB (`indexeddb.browser.test.ts`) | 9.2 ms | 4.8 ms | 0.6 ms |

Single runs on the development machine (Windows 11); indicative, not a benchmark.

## 6. Tests

- `npx vitest run --project unit` on the nine P test files: `Test Files 9 passed (9)`,
  `Tests 108 passed (108)`. The whole package including V's tests: `Test Files 12 passed (12)`,
  `Tests 142 passed (142)`.
- `npx vitest run --project browser packages/workspace/test/indexeddb.browser.test.ts`:
  `Test Files 1 passed (1)`, `Tests 5 passed (5)` (run 5 times, stable): the 15-case conformance
  suite on real IndexedDB, reload persistence (close, reload page, reopen, read back, then
  cascade delete leaves only `workspace/schemaVersion`), `versionchange` close + newer-database
  degradation without data loss, BroadcastChannel delivery, no `eval` in the bundle. The page is
  served from a loopback HTTP server started by the test (IndexedDB needs a real origin).
- The conformance suite (`test/provider-conformance.ts`) found one real IndexedDB bug during
  this work (an inverted key range threw instead of returning nothing); fixed.

## 7. Limitations

- Storage is per browser profile; no sync, no server store, no multi-user authorization
  (contract section 8). `owner` is always `"local"`.
- Degraded mode (private windows, blocked or newer database) keeps data in memory only; the UI
  must say so (`degraded`, `degradedReason`).
- Quota mapping is tested with the memory provider's simulated quota; a real
  `QuotaExceededError` from Chrome was not provoked in the browser test.
- An artifact or version write checks that its project exists in one transaction and writes in
  the next. If another tab deletes the (already archived) project between those two steps, that
  one record can outlive the cascade as an orphan. Archived projects refuse artifact writes, so
  this needs an edit racing a delete across tabs; not observed in tests. Document creation is
  not affected (its batch carries the project revision).
- `onblocked` during open rejects (degrades) rather than waiting for the older tab to close.
- Templates do not include Kubernetes: no canonical Kubernetes fixture exists, and building one
  would need `@archflow/diagram-importers` (dagre, yaml) in the workspace bundle; ECS/Fargate
  covers containers.

## 8. Requests to the Lead

1. `npm ci` / `npm install` is needed once to link `node_modules/@archflow/workspace` (only the
   lock file was updated, offline) before `apps/web` can import the package.
2. Section 3 of the contract lists a minimal `StorageProvider`; the implementation adds
   `getAll`, `getByIndex`, `batchRevisions`, `close`, `deleteWhere` batch writes and a `kind`
   field. Please record these in the contract.
3. Small edits outside P's files: `versions.ts` (types moved to `db-schema.ts`, `StoredVersion`
   alias, `VersionSource` imported) and `export-import.ts` (`remapStrings` moved to `hash.ts`
   to break an import cycle). Test helpers `test/test-env.ts` and `test/provider-conformance.ts`
   are new files.
