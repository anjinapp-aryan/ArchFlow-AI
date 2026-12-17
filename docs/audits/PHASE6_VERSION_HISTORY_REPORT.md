# Phase 6: version history, comparison, export/import report (Agent V)

Status: implemented and unit tested. Scope: `packages/workspace/src/{versions,compare,export-import}.ts`
and `packages/workspace/test/{versions,compare,export-import}.test.ts`, against
`docs/architecture/PHASE6_CONTRACTS.md` sections 6, 7, 10 and 11.

## Design

### Versions (`versions.ts`)

- `snapshotVersion(provider, input, { env?, cap? })` validates ids (contract 10.3), the summary
  (whitespace collapsed, at most 200 characters), the source, the author (at most 120), the AI
  proposal id, and the canonical document through `prepareCanonical` (migrate and validate; the
  normalised value is stored). The content hash is `hashCanonical` (SHA-256 of canonical JSON).
  The outcome is one of three:
  - `duplicate`: same hash and same captured artifacts as the latest version. Nothing is written,
    except the document pointer when it is not on the latest version already.
  - `coalesced`: the latest version is less than 60 s old (measured from its `createdAt`, so the
    window is fixed and an editing session cannot extend it forever) and has the same source.
    Restores never coalesce. The version is updated in place: same id, same `parentVersionId`,
    recomputed `contentHash`, new `updatedAt` (contract 10.11).
  - `created`: a new version. Its parent is the document's current version (the source version)
    unless the caller gives one. It carries a per-document `seq`, so versions written in the
    same millisecond (restore) still order deterministically.
  Pruning to the cap (50, configurable, at least 5) deletes the oldest versions. It never
  deletes the new version, the current version, or the anchors of the latest restore (the result
  version, the restored-from version and the pre-restore version), so undo always works. The new
  version, the document's `currentVersionId` and the pruning deletes go in one atomic `batch`,
  with revision checks on every write. A concurrent change raises `WorkspaceError("conflict")`
  and nothing is written. The result includes `documentRevision`, because moving the pointer
  bumps the document's revision.
- Optional fields added to the version record (`VersionExtras`): `seq`, `updatedAt`, `author`,
  `aiProposalId`, `artifacts: { requirements?, adrs? }` (payloads captured at snapshot time,
  plain JSON, at most 512 KB each) and `restore: { role, restoredFromVersionId,
  preRestoreVersionId? }`.
- `listVersions` (newest first, through the `documentId` index), `getVersion`, and
  `verifyVersion`, which recomputes the hash, re-validates the document, and reports `ok` or
  `corrupt`.
- `restoreVersion(provider, documentId, versionId, expectedDocRevision)` checks the revision
  first and refuses a corrupt target. It then builds two versions: a pre-restore snapshot of the
  current document content (source `restore`, summary "Before restore to …") and the restored
  version (source `restore`, parent = the restored version). One atomic batch writes both
  versions (`expectedRevision: 0`), the document (`expectedRevision: expectedDocRevision`, with
  the restored content, the source summary and the current pointer), the per-document
  `import-metadata` artifact and its slot (holding `restoredFromVersionId`,
  `preRestoreVersionId`, `newVersionId`, `restoredAt` and a history bounded to 20), and any
  pruning deletes. Archived projects are read-only, as in `documents.ts`.
- `undoRestore` checks that the given pre-restore version belongs to the document, then restores
  it the same way. The restored content is snapshotted again first, so an undo loses nothing
  either.

### Compare (`compare.ts`)

- `compareDocuments(before, after)` returns the contract `DocDiff`: nodes, edges and groups
  added, removed and changed (with the changed `fields`), plus the scenario, story and
  presentation flags. It adds these fields:
  - `diagramChanged`: name, description or background changed.
  - `hierarchy`: node `groupId` moves and group `parentId` moves.
  - `layoutOnly`: elements whose only differences are layout.
  - `semantic`: the unchanged result of the existing `compareArchitectures`, which matches by
    provenance, id, label and structure.
  - `identical`.
  Pairing in the lists is by canonical id, because versions of one document keep their ids.
  Layout never counts as a change: node `x/y/w/h`; edge waypoints, curve, anchors, label
  placement and routing; group `frame`. Both inputs are normalised (schema defaults) first, so an
  omitted default is not reported as a change.
- `compareArtifacts(before, after)` works on requirements (`{ requirements: [...] }`), ADR
  (`{ adrs: [...] }`) and plain-array payloads. Entries are paired by `id`, then by title
  (case and whitespace insensitive), so a renumbered ADR shows as one change, not as a removal
  plus an addition. It returns added, removed, changed (with fields) and the unchanged count.
- `compareVersions(a, b)` returns the `DocDiff` plus `before` and `after` headers, and the
  requirements and ADR diffs of the artifacts captured with each version.

### Export and import (`export-import.ts`)

- `exportProject` returns `archflow/project-bundle@1`. Its `meta` records the app, the workspace
  `schemaVersion` and the canonical schema id, major and minor. It also contains the project, the
  documents, versions and artifacts (read through the `projectId` index, in a deterministic
  order), and `integrity.contentHash`, a SHA-256 over the canonical JSON of everything else.
  Every revision is exported as 1 (no revision coupling). `bundleToJson` writes deterministic
  text: sorted keys, 2-space indentation, trailing newline.
- `previewImport(provider, textOrValue)` checks, in this order:
  1. Size limit of 64 MB (`BUNDLE_LIMITS.maxBytes`; raised from the original 8 MB, see the
     reliability report, R1).
  2. Plain JSON only: no `__proto__`/`constructor`/`prototype` keys, functions, Dates, class
     instances or non-finite numbers, and at most 64 levels deep.
  3. The schema id.
  4. Closed Zod-mini schemas (`strictObject` everywhere): id formats, ISO timestamps, text
     limits, at most 200 documents, 5000 versions and 2000 artifacts.
  5. Schema versions newer than this build are refused.
  6. The integrity hash.
  7. Duplicate ids and every cross-reference (project ownership, version→document, current
     version belongs to its document, artifact→document, one artifact per slot).
  8. Every canonical document and every version, through `parseCanonical`, plus each version's
     content hash.
  9. Every artifact payload, through `validateArtifactPayload` (P).
  The preview returns project id and name, counts, `conflicts` (existing ids), `projectExists`,
  `mergeableDocumentCount` and `errors`.
- `importProject(provider, bundle, "copy" | "merge")` runs the full validation again. Every write
  uses `expectedRevision: 0`, and the whole import is one atomic batch, so it never overwrites
  anything.
  - `copy` gives every record a new id. Every reference is remapped: document `projectId` and
    `currentVersionId`, version `documentId`, `parentVersionId` and restore links, artifact
    `documentId`, and any string equal to an old id inside artifact payloads (restore metadata,
    proposal version ids). The project is renamed to "<name> (imported)" (fitted to 120
    characters), and artifact slots are created.
  - `merge` keeps the original ids. When the project does not exist yet, the bundle becomes a
    new project, which gives a byte-stable round trip. When it exists, only documents whose own
    id, version ids, artifact ids and artifact slots are all free are added, the project's
    `documentCount` is updated under a revision check, and project-level artifacts are added only
    when their slot is free.

## Tests

Commands (output lines copied exactly):

```
npx vitest run packages/workspace/test/versions.test.ts packages/workspace/test/compare.test.ts packages/workspace/test/export-import.test.ts
 Test Files  3 passed (3)
      Tests  34 passed (34)

npx vitest run --project unit packages/workspace      (with Agent P's tests)
 Test Files  8 passed (8)
      Tests  104 passed (104)
```

`npx tsc --noEmit -p tsconfig.json` reports 0 errors. `eslint` and `prettier --check` are
clean on the six files.

Coverage:

- versions.test.ts (12):
  - snapshot integrity and the current pointer;
  - corruption detection;
  - duplicate skip;
  - coalescing (hash recomputed, parent chain kept, different source and expired window create
    new versions);
  - cap and pruning with restore anchors kept (cap 5) and the default cap of 50;
  - artifacts captured, with invalid artifacts refused;
  - invalid input: canonical, source, ids, project mismatch, archived project;
  - restore and undo (content, parents, summaries, ordering, `import-metadata` record and
    history);
  - stale revision conflict for restore and undo, with byte-identical storage afterwards;
  - unrelated project untouched;
  - corrupt target, foreign version and invalid undo target refused.
- compare.test.ts (11):
  - identical documents;
  - component add, remove and property change (label, config);
  - connection change (endpoint, stroke, new edge);
  - hierarchy moves (node into another group, node out of a group, group to a new parent);
  - layout-only changes counted but not listed;
  - scenario, story, presentation and diagram flags;
  - inputs not mutated;
  - requirements diff by id;
  - ADR diff with renumbered-by-title pairing;
  - missing payloads;
  - `compareVersions` over stored versions with captured requirements and ADRs.
- export-import.test.ts (11):
  - export metadata, integrity and determinism;
  - bad and unknown ids;
  - byte-stable round trip through a fresh workspace (export, `bundleToJson`, import, export:
    identical text);
  - a changed byte fails the integrity check, and nothing is written;
  - errors found behind a recomputed hash: version hash, canonical, references, duplicate ids,
    newer schema, artifact payload rules;
  - malformed bundles: bad JSON, wrong schema, null, array, unknown keys, bad id, `__proto__`,
    Date, NaN, function, more than the size limit, more than 200 documents; `Object.prototype` is not
    polluted;
  - conflict preview, and a merge that adds only the new document and never overwrites;
  - copy remapping, with no old id left in any copied record, every reference resolving, the
    original untouched, and repeated copies;
  - name truncation;
  - merge skips a document whose version id is taken;
  - unknown mode.

## Browser weight

`compare.ts` imports `@archflow/architecture-intelligence`. `apps/web` already depends on and
bundles it (Analyze and Assistant tabs), together with its `diagram-importers` and
`aws-architecture` dependencies, so the web bundle gains no new module. `zod/mini` is already in
the bundle through `canonical-model`.

## Limitations

- Integrity detects corruption only; it is not tamper protection (contract 10.12). Import
  safety comes from the full re-validation.
- `snapshotVersion` bumps the document revision whenever it moves `currentVersionId`. Callers
  (autosave, Agent U) must adopt the returned `documentRevision`, or their next save reports a
  false conflict.
- Every snapshot reads all versions of the document (at most 50 plus anchors, with full
  canonical content). This is fine at the cap, but it is not free.
- A pruned version can leave a dangling `parentVersionId` (or restore link) on a newer version.
  The UI should show "pruned" for it. In a copy import, such links become `null` or are dropped.
- A restore always writes a pre-restore snapshot, even when the current content equals the
  latest version, as the contract wording requires. Each restore therefore adds two versions.
- The `import-metadata` payload that a restore writes goes into the batch directly. It is not
  passed through `validateArtifactPayload`: it is a small plain object, and its history is
  bounded to 20 entries.
- A merge never updates documents that already exist in the target. A newer copy of a document
  is skipped and listed under `conflicts`; "import as copy" is the way to keep both.
- `compareDocuments` treats edge `routing` as layout. It reports `stroke` and `arrowHead` changes
  because they are visible, which is stricter than `compareArchitectures` (that function treats
  both as styling). The `semantic` field keeps the engine's view.
- A 5000-version import in a single real IndexedDB transaction is not tested here (unit tests use
  the memory provider). The IndexedDB batch semantics are covered by Agent P's provider
  conformance tests.

## Requests to the Lead

1. `db-schema.ts`: add the optional `VersionExtras` fields (`seq`, `updatedAt`, `author`,
   `aiProposalId`, `artifacts`, `restore`) to `VersionRecord`. Until then they are typed in
   `versions.ts` as `StoredVersion`.
2. `packages/workspace/package.json`: `export-import.ts` imports `zod/mini` directly. I added
   `"zod": "4.6.7"`, but the current file (rewritten by Agent P) no longer lists it. It resolves
   through hoisting today, but it should be declared. `package-lock.json` also needs updating for
   the new workspace package (no new external dependency).
3. Contract text: `ProjectBundle` has gained `meta`. `DocDiff` has gained `fields`,
   `diagramChanged`, `hierarchy`, `layoutOnly`, `semantic` and `identical`. `ImportPreview` is
   `{ ok, projectId, projectName, documentCount, versionCount, artifactCount, conflicts,
   projectExists, mergeableDocumentCount, errors }`. `snapshot` returns `{ outcome, version,
   pruned, documentRevision }`.
4. (Resolved during integration: `duplicateProject` now remaps `restore` links and version ids
   in payloads.) Original request: `duplicateProject` with versions does not remap `restore` links or the version ids
   inside `import-metadata` payloads (it remaps only `ai-proposal` entries). A copy keeps
   pointers to the source project's versions.

## Verdict

The version history, comparison and export/import are complete for the contract scope. Every
multi-record change is atomic and revision-checked, an import can never overwrite existing data,
and all 34 tests for this scope pass alongside Agent P's suite (104 in total). Ready for Lead
integration once requests 1 and 2 are handled.
