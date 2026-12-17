# Phase 6 reliability and performance report (Agents 6+7)

Date: 2026-12-15. Scope: `packages/workspace` failure handling, atomicity, concurrency, autosave,
recovery, performance and storage size, backup and restore, the Kubernetes template, and the
Cloudflare impact of Phase 6. Security is in `PHASE6_SECURITY_REPORT.md`.

**Verdict: PASS WITH LIMITATIONS.** Two reliability defects were found and fixed (section 2). Request R1
(the UI's old 8 MB import limit) was resolved during integration: the UI now uses
`BUNDLE_LIMITS.maxBytes` (64 MB).

## 1. Environment

Windows 11 Pro, Node v24.23.0, headless Chrome 158.0.8127.109 (puppeteer-core via `@archflow/qa`),
development machine. Single runs (medians of 3 for repeatable reads); indicative, not a
benchmark. Numbers are printed by the tests and copied here.

## 2. Defects found and fixed

| # | Defect | Fix | Test |
| --- | --- | --- | --- |
| R1 | **Backups larger than the import limit.** Import refused bundles over 8 MB, but one 500-node document with the default 50-version history exports 12.2 MB, and the largest storable document (500 nodes, 1500 edges) with 50 versions exports 24.3 MB. Such a project could be exported but never restored. | `BUNDLE_LIMITS.maxBytes` raised to 64 MB, messages derived from the constant (`export-import.ts`); V's limit test updated to 64 MB. | `reliability-backup.test.ts`: max document x 50 versions exports 24.3 MB and imports |
| R2 | **An exported object could not be previewed.** Stored documents may carry `undefined` members (editor objects; IndexedDB keeps them). `exportProject` returned them and `previewImport(bundleObject)` refused the bundle as "not plain JSON" although the same bundle as text imported fine. | `jsonSafetyIssue` (`hash.ts`) treats an `undefined` object member as absent, as `JSON.stringify` and `canonicalJSON` already do. | `reliability-backup.test.ts`: undefined members |

The security fixes (S1 to S4) also protect integrity: S1 guarantees that whatever can be stored can
be exported and imported again.

## 3. Failure handling (tests)

`packages/workspace/test/reliability-failures.test.ts` (10 tests):

- **Atomicity under quota.** The memory provider's simulated quota (checked after all writes of a
  batch are staged, as an IndexedDB transaction aborts on `QuotaExceededError`) with 2 KB of room:
  document create, snapshot, restore, duplicate with versions, import, artifact put and recovery
  write each raise `quota` and leave storage byte-identical. A small write still succeeds
  afterwards (the workspace stays usable).
- **Atomicity under `unavailable`.** A provider that fails the next write call: document create,
  save, remove, restore, duplicate, archive and import raise `unavailable` with storage unchanged.
- **Real IndexedDB**: a three-store batch whose third write conflicts rolls back the first two
  (`perf-indexeddb.browser.test.ts`), in addition to P's 15-case conformance suite on IndexedDB.
- **Autosave against a real workspace** (fake clock, real `documents.save`): two transient
  failures are retried after 1 s and 2 s and then saved; persistent `quota` gives 4 attempts
  (1 + 3 retries), status `error`, `lastFailure() === "quota"`, the stored document untouched, and
  a manual `saveNow()` recovers; a save from another tab gives `conflict` with no retry, later
  edits never auto-save over the other tab's content, and the 30 s recovery snapshot keeps the
  user's copy with its base revision; edits during a running save are saved by a trailing save.
- **Stale revisions**: document save, rename, remove, restore, project update, archive and
  artifact put with a stale revision raise `conflict` and change nothing.
- **Two workspaces on one storage** (two tabs): of two concurrent saves exactly one wins; one
  create per tab both succeed with an exact `documentCount`; an 8-way burst may make some creates
  give up with `conflict` after 4 retries, but the count always equals the stored documents;
  concurrent creation of one artifact slot yields one artifact; concurrent snapshots leave the
  current-version pointer on a stored version.
- **Recovery round trip**: written while dirty, offered only when newer and different, never for
  another document, cleared explicitly, removed by document and project cascades; an invalid
  recovery payload is refused.
- **Network interruption** does not apply to project storage (local IndexedDB, no request). AI
  endpoint failures are handled by the existing provider failover and timeouts, covered by
  `packages/llm-instructions/test/assistant.test.ts` ("fails over on provider errors", "times out
  when every provider hangs", "all providers down is 502 llm.unavailable without secrets") and
  `explain-security.test.ts` ("a hanging provider times out, the next one answers", "all providers
  hanging gives 504 ..."). An AI failure never touches stored projects: a proposal becomes a
  version only after the user applies it.

## 4. Performance

The canonical schema caps a document at 500 nodes and 1500 edges (`LIMITS`,
`packages/canonical-model/src/schema.ts`). **A 2000-node document cannot be stored**: the write
gate refuses it in about 1 ms (`schema.too_big`) and nothing is written. The third row is therefore
the largest storable document, 500 nodes + 1500 edges (2000 elements). Each row: create, save,
load, snapshot, compare two versions, export (with `bundleToJson`), import preview (text), import as
copy. Sizes in bytes (UTF-8, canonical JSON for a version record; indented JSON for the bundle with
one document and two versions).

Node, MemoryProvider (`perf-workspace.test.ts`), ms:

| nodes / edges | create | save | load | snapshot | compare | export | preview | import | version bytes | bundle bytes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 50 / 49 | 0.5 | 0.4 | 0.1 | 0.9 | 0.7 | 1 | 1.5 | 2.1 | 10,197 | 73,109 |
| 500 / 499 | 3.1 | 3.3 | 0.5 | 5.9 | 5.4 | 8.6 | 14.4 | 19.9 | 101,515 | 719,666 |
| 500 / 1500 | 5.7 | 5.5 | 0.9 | 10.4 | 16.7 | 19.3 | 29 | 41.5 | 222,695 | 1,497,621 |

Headless Chrome, real IndexedDB (`perf-indexeddb.browser.test.ts`), ms:

| nodes / edges | create | save | load | snapshot | compare | export | preview | import | version bytes | bundle bytes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 50 / 49 | 1 | 1.1 | 0.1 | 1.6 | 0.6 | 1 | 2 | 3 | 10,197 | 73,109 |
| 500 / 499 | 3.5 | 4.6 | 0.4 | 5.7 | 4.6 | 7.6 | 11.4 | 23.9 | 101,515 | 719,666 |
| 500 / 1500 | 5.8 | 6.9 | 0.6 | 9.9 | 7.4 | 14.3 | 22.5 | 35.6 | 222,695 | 1,497,621 |

50 versions of a 500-node document (each outside the 60 s coalescing window), then list, verify
every version, one restore, export and import as copy:

| Environment | snapshot mean / max | 50 snapshots | list | verify all 50 | restore | export | import | bundle | stored versions |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Node, MemoryProvider | 16 / 30.6 ms | 799 ms | 22.6 ms | 156 ms | 36.5 ms | 148 ms | 378 ms | 12.2 MB | 5.07 MB |
| Chrome, IndexedDB | 13.8 / 26.1 ms | 688 ms | 16.9 ms | 143 ms | 26.9 ms | 117 ms | 355 ms | 12.2 MB | 5.07 MB |

- **Snapshot storage per version** is one full copy of the canonical document: about 10 KB at 50
  nodes, 100 KB at 500 nodes, 220 KB at the 500 + 1500 maximum. At the 50-version cap one document
  holds at most about 5 MB (500-node chain) to 11 MB (maximum) of versions as JSON. Chrome stores
  it compressed: `navigator.storage.estimate().usage` was 4.6 MB for the two copies (original plus
  imported) of the 50-version project, about 10 MB of JSON.
- **Snapshot cost grows with history**: every snapshot reads all versions of the document for
  duplicate detection, coalescing and pruning (V's documented limitation). At the cap this is
  still under 31 ms per snapshot.
- **Memory**: in Node the heap grew from 37 MB to 91 MB while the size run kept every project of
  the run in memory (MemoryProvider). In the browser, IndexedDB holds the data and the page holds
  the open document only; the peak is during export/import of a large bundle (the JSON text, its
  parsed value and the records at once: an estimated 3 to 4 times the file size, not measured, so roughly 100 MB for a
  24 MB bundle). The 64 MB file limit bounds this.
- Regression bounds in the Node test are about 10x the measured values (order-of-magnitude
  regressions only). Autosave cost per save (validate + put) is 3 to 7 ms at 500 nodes, far below
  the 1.2 s debounce.

## 5. Kubernetes template

- No canonical Kubernetes template existed (P's limitation). Added
  `packages/workspace/templates/kubernetes-shop.canonical.json`, generated once by the existing
  importer (`importKubernetes` from `@archflow/diagram-importers`) from
  `fixtures/infra/kubernetes/medium.yaml` with `diagramId: "kubernetes-shop"` and
  `name: "Kubernetes shop services"`, then formatted with Prettier. 12 nodes, 11 edges, 2
  namespace groups; valid canonical minor 6; architecture type `canonical`.
- The fixture contains a Secret with a literal value; the importer redacts it and the template
  contains no secret (asserted).
- Registered in `templates.ts` as `kubernetes-shop` (category `containers`). The importer is not
  part of the workspace runtime: only the JSON is imported. `templates.test.ts` regenerates the
  document with the importer and asserts the committed file is identical, and creates a document
  from the template (12 nodes, 11 edges, one `template` version).

## 6. Cloudflare impact

- Phase 6 adds **zero Worker requests and zero bindings**: storage, autosave, recovery, cross-tab
  events and export/import all run in the browser. `apps/worker` and `wrangler.jsonc` are
  unchanged (`git diff HEAD` empty); the only bindings remain `ASSETS` and the two rate limiters.
- Measured now (interim; **the final numbers come from the Lead's final build** after Agent U
  finishes):
  - `npm run worker:build`: `apps/worker/dist/index.js` 618,797 B (143,602 B gzip), unchanged.
  - `npm run web:build`: 38 files, 2,503,707 B in `apps/web/dist`; largest
    `assets/app-e9b06aa45d.js` 1,144,464 B (357,011 B gzip); other chunks 375,849 (engine),
    329,484, 267,571, 83,121 and 23,728 B. All far under the 25 MiB per-file and 20,000-file
    limits.

## 7. Backup and recovery strategy (zero spending)

There is **no automated backup**. Project data lives only in the browser profile; clearing site
data, a lost device or a browser reset loses every project not exported. ArchFlow cannot recover
it: no server copy exists. The UI must say so (degraded mode already does for memory storage).

### Operational procedure

1. **Back up**: open the project, "Export project". The file
   (`archflow/project-bundle@1`, deterministic JSON, sorted keys) contains the project, its
   documents, every stored version and the artifacts, with a SHA-256 integrity hash. Store it
   outside the browser (file system, the user's own backup or version control).
2. **Verify before relying on it**: in the version history, `verify` recomputes each version's hash
   and re-validates its document (`status: "ok" | "corrupt"`). A corrupted version is also flagged
   by the import preview of its backup ("content hash mismatch").
3. **Restore**: "Import project" and choose the file. The preview shows project name, document,
   version and artifact counts, conflicts with existing ids and validation errors; nothing is
   written until the user confirms.
   - Empty profile or project missing: import as **merge** restores the original ids.
   - Project still present: **merge** adds only documents whose ids are all free (never
     overwrites); **copy** imports everything under new ids as "<name> (imported)".
4. **Check after restore**: open the documents, verify a few versions, then continue editing.
5. **Retention guidance**: export after significant changes and before clearing browser data,
   switching devices or upgrading the browser profile; keep at least the last few exports (each
   is self-contained). Versions beyond 50 per document are pruned in the browser, so an older
   export is the only copy of pruned history. Per-file size is bounded by 64 MB
   (`BUNDLE_LIMITS.maxBytes`), enough for several documents at the canonical maximum with full
   history.
6. **Persistence**: the app requests `navigator.storage.persist()` once; when the browser denies
   it, storage may be evicted under pressure, which makes regular exports more important.

The procedure is exercised end to end by `reliability-backup.test.ts` (export, empty profile,
preview, merge import with original ids, verify all versions, continue editing; re-import reports
conflicts and adds nothing).

## 8. Limitations

- Real `QuotaExceededError` from Chrome is not provoked; quota handling is tested with the memory
  provider's simulated quota and the IndexedDB error mapping.
- Document creation retries the project count update 4 times; a burst of more than about four
  simultaneous creates in one project (not a realistic user action) can return `conflict` for some
  of them. Data stays consistent.
- `beforeunload` flushing is best effort; the 30 s recovery snapshot bounds the loss to the last
  30 s of edits on a crash.
- Timings are single-machine measurements.
- A single record of a newer format makes list calls fail (`invalid`). It can only exist when a
  newer build wrote to the database, which `openWorkspace` detects first and then degrades to
  memory without touching the data.

## 9. Test results

```
npx vitest run --project unit packages/workspace
 Test Files  16 passed (16)
      Tests  176 passed (176)

npx vitest run --project browser packages/workspace
 Test Files  2 passed (2)
      Tests  8 passed (8)
```

New in this work: `security-isolation.test.ts` (16), `reliability-failures.test.ts` (10),
`reliability-backup.test.ts` (4), `perf-workspace.test.ts` (2), `perf-indexeddb.browser.test.ts`
(3), one template test in `templates.test.ts`, and the shared `perf-harness.ts`.
`npx tsc --noEmit -p tsconfig.json`: no errors in `packages/workspace` (3 errors remain in Agent U's
`apps/web/test/workspace-model.test.ts`). `eslint` and `prettier --check` are clean on
`packages/workspace`.

## 10. Requests to the Lead

- **R1**: `apps/web/src/workspace-ui.ts` (`MAX_IMPORT_BYTES = 8 MB`) must use
  `BUNDLE_LIMITS.maxBytes` from `@archflow/workspace`, or the UI refuses restorable backups.
- Re-measure `npm run web:build` after Agent U's integration and record the final sizes.
- Optional: show storage usage (`navigator.storage.estimate()`) and a "last exported" date per
  project in the dashboard to make the backup gap visible.
