# Phase 6 shared contracts (Lead-owned)

Status: authoritative for Phase 6. Agents implement against these contracts; changes need Lead
approval. Written before parallel implementation, per the Phase 6 mission.

## 0. Reuse audit verdict (Lead-approved)

REUSE: `compareArchitectures` (`packages/architecture-intelligence/src/compare.ts`) for version
diffs; `crypto.subtle.digest("SHA-256")` for content hashes; `Migration` pattern from
`packages/canonical-model/src/migrate.ts` as the model for workspace schema migrations.
ADAPT: canonical zod validation (`validateCanonical`) as the write gate for stored documents.
COMPOSE: JSON serialization + content-hash integrity as in `apps/web/build.mjs`.
BUILD: raw IndexedDB provider. **No new npm dependencies** (Dexie, jsondiffpatch, fast-json-patch,
microdiff all rejected; audit in `docs/audits/PHASE6_ARCHITECTURE_AND_REUSE_AUDIT.md`).

## 1. Scope decision: local-first persistence

The repository has no database. The Worker is a stateless LLM proxy (`apps/worker/src/worker.ts`);
the only durable browser state is `localStorage` preferences (`apps/web/src/main.ts` prefs).

Decision: **Phase 6 persistence is browser-local (IndexedDB), behind a provider abstraction.**

Why:

- Zero spending and zero infrastructure change (policy A). IndexedDB needs no Cloudflare binding,
  no account, no migration against production.
- No server-side project store exists, so there is no server-side authorization surface to get
  wrong. Project isolation is per browser profile; portability is explicit export/import.
- A server-backed store (Cloudflare D1 free tier) would need new bindings, an authentication model
  that does not exist, and owner authorization. It is designed as a follow-up (section 8), not
  implemented here. This limitation is stated, not hidden.

## 2. New package: `@archflow/workspace` (`packages/workspace/`)

Single owner of storage, projects, versions, autosave. No other package touches IndexedDB.

```
packages/workspace/src/
  provider.ts        StorageProvider interface (below)
  memory-provider.ts in-memory provider (tests, private-mode fallback)
  indexeddb-provider.ts IndexedDB provider (default, window context)
  db-schema.ts       record types, schema versions, migrations
  projects.ts        project CRUD, metadata, search, duplicate, archive
  documents.ts       document records per project
  versions.ts        snapshots, compare, restore metadata
  artifacts.ts       typed save/load of assistant/story/simulation artifacts
  autosave.ts        debounced autosave controller with status
  export-import.ts   project bundle export/import with validation
  compare.ts         canonical document structural diff
  index.ts           public API (barrel)
```

## 3. StorageProvider contract

```ts
export interface StorageProvider {
  /** All access is namespaced by store; providers must never cross stores. */
  get<T>(store: string, key: string): Promise<T | undefined>;
  /**
   * Put with optimistic concurrency: fails (returns false) when expectedRevision is given and the
   * stored record's revision differs. Writers bump revision themselves.
   */
  put<T extends { revision?: number }>(
    store: string,
    key: string,
    value: T,
    expectedRevision?: number,
  ): Promise<boolean>;
  delete(store: string, key: string): Promise<void>;
  /** Keys only, in lexicographic order; ranges keep list UIs cheap. */
  keys(store: string, range?: { from?: string; to?: string }): Promise<string[]>;
  /** Atomically apply independent writes; provider best-effort within one transaction. */
  batch(writes: Array<{ store: string; key: string; value: unknown }>): Promise<void>;
}
```

- Stores (fixed names, versioned by `db-schema.ts`): `projects`, `documents`, `versions`,
  `artifacts`, `meta`.
- `indexeddb-provider.ts` is the only module allowed to touch `indexedDB`.
- Availability detection: `openWorkspace()` returns a working provider or a `MemoryProvider` +
  `degraded: true` flag. Private windows and storage-quota errors must degrade, never throw into
  the editor.

## 4. Record contracts (all records carry `schemaVersion`, `revision`, timestamps)

```ts
export interface ProjectRecord {
  schemaVersion: 1;
  revision: number;
  id: string;            // "p_" + 22 chars base32 Crockford, crypto.randomUUID-derived
  name: string;          // 1..120 chars, trimmed
  description: string;   // <= 500 chars
  status: "active" | "archived";
  favorite: boolean;
  createdAt: string;     // ISO 8601 UTC
  updatedAt: string;
  lastOpenedAt: string | null;
  documentCount: number; // denormalized, maintained by documents.ts
}

export interface DocumentRecord {
  schemaVersion: 1;
  revision: number;
  id: string;            // "d_" ...
  projectId: string;
  name: string;
  architectureType: "canonical" | "aws";   // pipeline kind at creation
  canonical: CanonicalDocument;            // the authored document (validated before store)
  sourceSummary: { nodeCount: number; edgeCount: number };
  createdAt: string;
  updatedAt: string;
  lastOpenedAt: string | null;
  currentVersionId: string | null;
}

export interface VersionRecord {
  schemaVersion: 1;
  revision: number;
  id: string;            // "v_" ...
  projectId: string;
  documentId: string;
  createdAt: string;
  summary: string;       // human change summary, <= 200 chars
  source: "manual-edit" | "ai-proposal" | "ai-generate" | "import" | "restore" | "template";
  parentVersionId: string | null;
  contentHash: string;   // SHA-256 (crypto.subtle) of canonical JSON of `canonical`
  canonical: CanonicalDocument;
}

export interface ArtifactRecord {
  schemaVersion: 1;
  revision: number;
  id: string;            // "a_" ...
  projectId: string;
  documentId: string | null;
  kind:
    | "assistant-state"
    | "story"
    | "simulation"
    | "requirements"
    | "adrs"
    | "alternatives"
    | "ai-conversation"
    | "import-metadata"
    | "preferences";
  updatedAt: string;
  payload: unknown;      // validated per kind before store
}
```

Rules:

- Every write path validates the canonical document with `validateCanonical` before store.
- `revision` starts at 1; writers load-modify-`put(..., expectedRevision)`; on `false` the caller
  surfaces a conflict (autosave keeps the user's copy and shows the conflict indicator; it never
  overwrites silently).
- `meta` store holds `workspace/schemaVersion` and one `meta/recent/<projectId>` ordering entry.

## 5. Autosave contract (`autosave.ts`)

```ts
export interface AutosaveController {
  schedule(): void;                       // debounce 1200 ms after last edit
  saveNow(): Promise<SaveOutcome>;        // explicit save
  status(): SaveStatus;                   // "idle"|"dirty"|"saving"|"saved"|"error"|"conflict"
  onStatus(listener: (s: SaveStatus) => void): () => void;
}
export type SaveOutcome = { ok: true } | { ok: false; reason: "conflict" | "quota" | "unavailable" };
```

- Debounce 1200 ms; trailing save guaranteed; `beforeunload` flush attempt (best effort, no
  async- guaranteed write — recovery snapshot covers the gap).
- Recovery: a `meta/recovery/<documentId>` snapshot is written every 30 s while dirty; on load, a
  newer recovery snapshot than the stored document is offered to the user (never auto-applied).
- Failure retry: exponential backoff, max 3 automatic retries, then `error` status; a manual
  retry button. Quota errors surface a message with export advice.

## 6. Version history contract (`versions.ts`, `compare.ts`)

- Snapshot triggers: first save of a document (initial version), explicit "Save version", editor
  apply of an AI proposal, document restore, template creation. Coalescing: a new snapshot is
  skipped when `contentHash` equals the latest version's hash (no duplicate snapshots) or when the
  latest version is < 60 s old AND from the same `source` (then the latest is updated in place).
- Cap: 50 versions per document, oldest pruned beyond the cap (configurable constant).
- Compare returns:

```ts
export interface DocDiff {
  nodesAdded: Node[]; nodesRemoved: Node[]; nodesChanged: Array<{ before: Node; after: Node }>;
  edgesAdded: Edge[]; edgesRemoved: Edge[]; edgesChanged: Array<{ before: Edge; after: Edge }>;
  groupsAdded: Group[]; groupsRemoved: Group[]; groupsChanged: Array<{ before: Group; after: Group }>;
  scenarioChanged: boolean; storyChanged: boolean; presentationChanged: boolean;
}
```

  Implemented in `compare.ts` by composing the existing `compareArchitectures` engine in
  `packages/architecture-intelligence/src/compare.ts` (reuse audit verdict: no new diff dependency;
  the semantic, id-based diff already exists and is maintained). No dependency on render state.
- Restore: creates a new version (`source: "restore"`) containing the current content FIRST
  (current state preserved, never silently replaced), then writes the restored content as the new
  document state; undo restore = restore the just-created "pre-restore" version. Restoration is
  recorded via `parentVersionId` chain and an artifact record (`import-metadata` kind with
  `restoredFromVersionId`).

## 7. Project export/import contract (`export-import.ts`)

```ts
export interface ProjectBundle {
  schema: "archflow/project-bundle@1";
  exportedAt: string;
  project: ProjectRecord;                 // without revision coupling
  documents: DocumentRecord[];
  versions: VersionRecord[];
  artifacts: ArtifactRecord[];
  integrity: { algorithm: "sha256"; contentHash: string };  // hash of the canonical JSON above
}
```

- Import: validate schema id, re-validate every canonical document, verify `contentHash`, then
  show a preview (project name, document count, version count, conflicts with existing ids).
- Conflicts: existing ids always win; the import offers "import as copy" (new ids, name + " (imported)") or "merge documents" (only non-conflicting documents). No silent overwrite.

## 8. Non-goals / owner decisions (documented, not implemented)

- Server-side persistence (D1), cross-device sync, multi-user authorization: requires Cloudflare
  bindings, an auth model and owner provisioning. Designed sketch only; no code.
- Real-time collaboration: out of scope.
- Production migrations: none exist; the workspace schema migrates lazily per browser on open.

## 9. File ownership (parallel work)

| Area | Owner | Files |
| --- | --- | --- |
| Contracts, integration, acceptance | Lead | `docs/architecture/PHASE6_*`, `apps/web/src/main.ts`, `apps/web/index.html` |
| Workspace package core | Agent P | `packages/workspace/src/{provider,memory-provider,indexeddb-provider,db-schema,projects,documents,artifacts,autosave}.ts` + unit tests |
| Versions + compare + export/import | Agent V | `packages/workspace/src/{versions,compare,export-import}.ts` + unit tests |
| Web UI integration | Agent U | `apps/web/src/workspace-*.ts` (new modules), additions to `main.ts`/`index.html` coordinated by Lead |
| Reliability, security, QA | Agent Q | reviews + `docs/audits/PHASE6_SECURITY_REPORT.md`, `PHASE6_RELIABILITY_REPORT.md` |

## 10. Lead review corrections (2026-12-15) — these override sections 3 to 7 where they differ

A review of the first partial implementation found defects that came from ambiguity in this
contract. The rules below are binding.

1. **Revisions are owned by the provider.** `put` ignores `value.revision`, stores
   `currentRevision + 1` (1 for a new key) and returns the stored revision number, or `false` on a
   conflict. Signature: `put(store, key, value, expectedRevision?): Promise<number | false>`.
   `expectedRevision: 0` means "must not exist yet". Callers never compute revisions.
2. **`batch` is atomic** (one IndexedDB transaction; the memory provider applies all or nothing).
   Each write may carry `expectedRevision`; a conflict on any write aborts the whole batch and it
   returns `false`; success returns `true`. Revisions are bumped exactly as `put` does. Multi-record
   changes (document + project count, restore, delete cascade, import) must use one `batch`.
   `batch` writes may also be deletes: `{ store, key, delete: true }`.
3. **IDs**: `prefix + "_" + 22` Crockford base32 characters from 110 bits of
   `crypto.getRandomValues`. Ids are validated on every public entry point with
   `/^[pdvaw]_[0-9A-HJKMNP-TV-Z]{22}$/`; invalid ids raise `WorkspaceError("invalid")`.
4. **Validation**: `validateCanonical` never throws. Store only when `result.ok`; store
   `result.value`. Errors raise `WorkspaceError("invalid")` with the first error codes.
5. **Delete cascade**: deleting a project deletes its documents, versions, artifacts and recovery
   snapshots in one batch. Deletion of an active project requires it to be archived first (UI asks
   for confirmation by typing the name).
6. **Artifact ids** are generated ids (`a_…`); artifacts are listed via the `projectId` index (memory
   provider: filter). One artifact per `(projectId, documentId, kind)` is upserted, not appended,
   except `ai-conversation` and `ai-proposal` histories, which hold bounded arrays in their payload.
   Add artifact kind `"ai-proposal"` (proposal, base version id, approval state, resulting version
   id).
7. **Single source of record types**: `db-schema.ts`. Other modules import from it.
8. **Imports use `.ts` extensions**, as in every other package.
9. **IndexedDB lifecycle**: handle `onblocked` and `onversionchange` (close and report
   `unavailable`), request `navigator.storage.persist()` once (best effort, result reported in the
   UI), and map `QuotaExceededError` to `WorkspaceError("quota")`.
10. **Cross-tab safety**: writes post `{ store, key, revision }` on a `BroadcastChannel`
    ("archflow-workspace"); an open document that changes in another tab shows the conflict
    indicator and is never silently reloaded or overwritten.
11. **Version coalescing** recomputes `contentHash` on every in-place update. `parentVersionId`
    chains stay intact.
12. **Bundle integrity** detects corruption only; it is not tamper protection. Import always
    re-validates every record and document.
13. **Workspaces**: projects carry an optional `workspace: string` label (default `"Personal"`),
    used to group and filter the dashboard. Separate workspace records are not justified for a
    single-user local store.
14. **Storage rule**: `CLAUDE.md` forbade storage after page load. Phase 6 explicitly requires
    persistence, so the rule is amended to allow local IndexedDB (and the existing preference
    `localStorage`) holding only the user's own projects. Still no network, cookies or analytics.

## 11. Public API (`packages/workspace/src/index.ts`)

```ts
openWorkspace(opts?: { provider?: StorageProvider }): Promise<Workspace>
interface Workspace {
  provider: StorageProvider; degraded: boolean; persisted: boolean | null;
  projects: { create, get, list, update, duplicate, archive, unarchive, remove, touchOpened };
  documents: { create, get, list, save /* expectedRevision */, rename, remove };
  versions: { snapshot, list, get, compare, restore, undoRestore, verify };
  artifacts: { put, get, list, remove };
  exportProject(id): Promise<ProjectBundle>; previewImport(bundle): Promise<ImportPreview>;
  importProject(bundle, mode: "copy" | "merge"): Promise<ProjectRecord>;
  recovery: { write(documentId, canonical), read(documentId), clear(documentId) };
  onChange(listener): () => void;   // BroadcastChannel + local writes
  close(): void;
}
createAutosave(opts: { save: () => Promise<SaveOutcome>; debounceMs?: number; retries?: number;
  recovery?: () => Promise<void>; clock?: Clock }): AutosaveController
TEMPLATES: TemplateInfo[]; createFromTemplate(ws, projectId, templateId): Promise<DocumentRecord>
```

## 12. Accepted implementation additions (Lead, 2026-12-15)

- Provider: `getAll`, `getByIndex`, `batchRevisions`, `close`, `kind`, and batch writes
  `{ store, deleteWhere: { index, value } }` so a project delete cascades inside one transaction.
- `meta` store has `projectId` and `documentId` indexes; artifacts carry `createdAt`; the record
  `meta/artifact/<project>/<doc>/<kind>` enforces one artifact per slot across tabs.
- Change events for index deletes use `key: "*"` with the index and value.
- `VersionRecord` optional fields: `seq`, `updatedAt`, `author`, `aiProposalId`,
  `artifacts { requirements?, adrs? }`, `restore { role, restoredFromVersionId, preRestoreVersionId? }`.
- `snapshotVersion` returns `documentRevision`; callers (autosave) adopt it.
- `ImportPreview`: `{ ok, projectId, projectName, documentCount, versionCount, artifactCount,
  conflicts, projectExists, mergeableDocumentCount, errors }`.
- `story` artifacts never hold chapters (the story lives in the canonical document); `simulation`
  artifacts hold config and summary metrics only (64 KB cap).
- Every save path (documents' free-form fields, artifacts) and import share one forbidden-key rule:
  `__proto__`, `constructor` and `prototype` are refused with `WorkspaceError("invalid")`.
- `versions.get` and `artifacts.getById` take an optional owner filter (`projectId`,
  `documentId`); a record of another owner reads as not found.
- Project bundle import limit: `BUNDLE_LIMITS.maxBytes` = 64 MB (a 500-node document with 50
  versions exports about 12 MB).
