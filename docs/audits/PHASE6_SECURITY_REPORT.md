# Phase 6 security report (Agents 6+7: security and data integrity)

Date: 2026-12-15. Scope: `packages/workspace` (local projects, documents, versions, artifacts,
export/import), its integration surface in `apps/web` (read-only review; Agent U owns the files)
and `apps/worker`. Contract: `docs/architecture/PHASE6_CONTRACTS.md` (sections 10 to 12 binding).

**Verdict: PASS WITH LIMITATIONS.** Five defects found in the workspace package were fixed (section
4). No finding blocks release. One request to the UI owner (8 MB file check, section 7).

## 1. Threat model

| Item | Phase 6 reality |
| --- | --- |
| Users | One person per browser profile. No accounts, no sessions, no server identity. |
| Data location | IndexedDB of the site origin (`archflow-workspace`), or memory when IndexedDB is unusable. Nothing is sent to a server. |
| Server | The Worker is a stateless LLM proxy for three `/api/*` endpoints. It stores nothing and knows nothing about projects. |
| Trust boundaries | (1) Project bundle files chosen by the user (untrusted input). (2) Other tabs of the same origin (BroadcastChannel messages, concurrent writes). (3) Data already in storage (could be modified through DevTools or by an older or newer build). (4) AI replies, already re-validated by the existing pipeline before they become canonical documents. |
| Out of scope | An attacker with code execution in the origin (XSS) or with access to the user's OS profile: they can read IndexedDB directly; no client-side measure prevents that. The defence is the existing strict CSP (`script-src 'self'`, no inline script, `connect-src 'self' data:`) and canvas/`textContent` rendering. |

## 2. Authentication, sessions and authorization: honest status

- **They do not exist, and server-side authorization is not applicable today**, because no
  project data exists on any server. There is no endpoint that accepts a project id, so a guessed
  or enumerated project id cannot reach another user's data: other users' data is on their
  devices, never on ours. `apps/worker/src` has no reference to the workspace package, IndexedDB
  or project ids (`apps/worker/package.json` depends only on `@archflow/llm-instructions`).
- **Isolation between users** is the browser's same-origin storage partitioning per profile.
  **Isolation between projects of one user** is enforced in the API (section 3): every list goes
  through the `projectId` / `documentId` index, every cross-reference is checked on write, and
  ids are validated everywhere. This is integrity protection (a bug or a crafted bundle must not
  mix projects), not access control: all projects belong to the same person.
- `ProjectRecord.owner` is always `"local"`. It exists so that a server store can carry a real
  owner later without migrating every reader.

### 2.1 Design (not implemented): server store with D1 and authorization per owner

Owner decision required (zero-spending policy: enabling D1 or Access changes the production
account even on the Free plan). Free-tier figures from `PHASE6_CLOUDFLARE_FREE_LIMITS.md`.

1. **Identity.** Cloudflare Access (Zero Trust Free, 50 users) in front of `/api/projects/*`
   only, so the public site stays open. The Worker verifies the `Cf-Access-Jwt-Assertion` JWT
   (signature against the team's JWKS, `aud`, `exp`) on every request and derives
   `owner = sub`. No passwords, no cookies set by ArchFlow, no third-party script (CSP intact).
   A public multi-user product would need a different IdP decision; Access is for a private or
   team deployment.
2. **Schema (D1).** `projects(id PK, owner, revision, json, updated_at)`,
   `documents(id PK, project_id, owner, revision, json)`, `versions(id PK, project_id,
   document_id, owner, content_hash, json)` (one row per version: the 2 MB row cap fits a
   500-node document at about 0.2 MB), `artifacts(...)`. Every table carries `owner`, indexed.
3. **Authorization rule.** Every statement includes `WHERE owner = ?1` bound to the verified
   identity, including reads by id (`SELECT ... WHERE id = ?2 AND owner = ?1`). A row of another
   owner is reported as 404, never 403, so ids cannot be probed. Writes use
   `UPDATE ... WHERE id = ? AND owner = ? AND revision = ?` (the existing optimistic revision
   contract maps 1:1). Ownership is never taken from the request body.
4. **Validation.** The Worker reuses the same validators the browser uses (`parseCanonical`,
   `validateArtifactPayload`, the bundle schemas in `export-import.ts`), as the AI endpoints
   already reuse the shared handlers. Body caps as for the AI endpoints.
5. **Budget.** 100,000 Worker requests/day are shared with the three AI endpoints; D1 Free allows
   100,000 rows written/day. Sync must therefore be coarse (explicit save or a minutes-long
   interval, never the 1.2 s autosave debounce: one editing user could otherwise issue about
   3,000 writes per hour) and behind its own Workers Rate Limiting binding.
6. **Tests required before enabling.** Cross-owner read/write/delete by id returns 404; missing or
   invalid JWT returns 401 before any query; replayed stale revision returns 409; per-owner rate
   limit.

## 3. Tests (all new, `packages/workspace/test/security-isolation.test.ts`, 16 tests)

| Area | What is proven |
| --- | --- |
| Project isolation | Two seeded projects (documents, versions, a restore, artifacts, recovery). Lists by project/document return only that owner's records; a filter with another project's document returns nothing; `versions.get(id, { documentId \| projectId })` and `artifacts.getById(id, projectId)` hide other owners' records; the artifact slot lookup is keyed by project. |
| Cross-project operations | Restore of another document's version, undo with another document's pre-restore version, snapshot of B's document claiming A's project, artifact for B's document under A's project: all refused (`not-found` / `invalid`) and storage is byte-identical afterwards. |
| Export authorization | Export of A contains none of B's ids or names, no recovery snapshot, no meta records (slots, recent list), and nothing credential-like (`api key`, `secret`, `token`, `password`, `authorization`, `cookie`); only the expected top-level keys. |
| Invalid ids | 18 malformed values (empty, short, long, lower case, non-Crockford letters, spaces, NUL, path traversal, `__proto__`, key prefixes, null, numbers, objects, arrays) against 34 entry points: every call raises `WorkspaceError("invalid")` and nothing is written. Wrong prefixes (a document id as project id) are invalid, not cross-store lookups. |
| Prototype pollution | `__proto__`, `constructor`, `prototype` keys (top level, nested, in arrays) in artifact payloads, version-captured artifacts, canonical free-form records (`config`) on create/save/snapshot/recovery, and in import bundles (text and value) are refused; `Object.prototype` is never modified. A `__proto__` config key is dropped by the canonical schema parser and never stored as an own key. |
| Non-JSON values | Functions, Dates, Maps, Sets, cycles, NaN, Infinity, BigInt, Symbols, RegExps, class instances, arrays/strings/null as payloads: refused, nothing written. Same values inside a canonical document: refused by the schema gate. |
| Oversized input | Payload > 512 KB, 201 conversation messages, simulation run history, nesting depth 80, name > 120, description > 500, blank and control-character names, 501-node document: refused before any write. |
| Malicious bundles | Wrong schema id; tampered content (integrity); re-hashed bundles with a document owned by another local project, a version or artifact pointing at another project's document, a current version from another project, duplicate ids, 201 documents, 5001 versions, a `__proto__` key in the file text, a `constructor` key in a payload, a newer workspace schema: all refused by preview and import, nothing written. |
| Merge into a victim workspace | A crafted bundle whose version parent and restore links name the victim's version ids imports with those links removed; the victim's records are unchanged; a restore of the victim's version through the imported document is refused. |
| Markup (XSS) | Names, descriptions and summaries with `<script>`, `<img onerror>`, `<svg onload>` are stored and exported verbatim as text and searchable; the workspace never interprets or escapes them. The UI sets every such string with `textContent` (reviewed: `apps/web/src/workspace-dialogs.ts`, `workspace-ui.ts`; no `innerHTML`, `insertAdjacentHTML` or inline style in the workspace modules). |
| Migration safety | A database marked by a newer build is refused untouched; a single future-version record is refused on read, update and export without being rewritten; an older record migrates on read; a failing or non-object migration step returns `record.migration_failed` and the input is unchanged. |

## 4. Defects found and fixed (minimal changes in `packages/workspace/src`)

| # | Defect | Fix | Test |
| --- | --- | --- | --- |
| S1 | **Stored data that cannot be restored from its own backup.** Write paths accepted keys that import refuses: artifact payloads with `__proto__` / `constructor` / `prototype`, canonical documents with `constructor` / `prototype` keys in `config` or provenance `attrs`. The export of such a project failed import ("forbidden key"). A `__proto__` own key in a payload would also have replaced the prototype of the copy made by `remapStrings` in duplicate/import (silent data loss). | One rule for all write paths and import: `jsonSafetyIssue` and `FORBIDDEN_JSON_KEYS` moved to `hash.ts`; new `forbiddenKeyPath`, applied in `prepareCanonical` (`documents.ts`) and `validateArtifactPayload` (`artifacts.ts`). | security-isolation: prototype pollution (3 tests) |
| S2 | **Merge import could link history into other projects.** In `merge` mode `parentVersionId` and restore links were kept verbatim even when they named existing local versions outside the bundle. | `export-import.ts`: in merge, a link is kept only when it names a version in the bundle or an id unknown locally (a pruned version, so round trips stay byte-stable); otherwise null. | security-isolation: merge import |
| S3 | **No owner-scoped lookup by id.** `getVersion` / `getArtifactById` return any record by id, so a caller following a stored reference had to re-check ownership itself. | Additive optional `scope` (`{ documentId?, projectId? }`) on `getVersion` and `projectId` on `getArtifactById`; passed through by `Workspace.versions.get` / `artifacts.getById`. Existing callers unchanged. | security-isolation: owner scope |
| S4 | **Migration step failures escaped as raw exceptions** (not `WorkspaceError`) and a step could mutate the record it was given. | `migrateRecord` runs each step on a `structuredClone`, catches exceptions and non-object results as `record.migration_failed`. | security-isolation: migration safety |

Reliability defects (backup size limit, exported objects with `undefined` members) are in
`PHASE6_RELIABILITY_REPORT.md`, section 2.

## 5. Review of other surfaces

- **Worker (`apps/worker`)**: no change in Phase 6 (`git diff HEAD -- apps/worker wrangler.jsonc`
  is empty). No new route, binding or dependency. `npm run worker:build`: 618,797 B,
  143,602 B gzip, identical to the pre-Phase 6 figure. Phase 6 adds zero Worker requests.
- **Network from `apps/web`**: `fetch(` appears only in `analyze-ui.ts` and `assistant-ui.ts`,
  both present at HEAD (the existing `/api/explain` and `/api/assistant` calls). No
  `XMLHttpRequest`, `WebSocket`, `sendBeacon`, `EventSource`, service worker or cookie access was
  added. Export uses a Blob URL download (`workspace-dialogs.ts`, no network). CSP
  `connect-src 'self' data:` would block any third-party request anyway.
- **Cross-tab messages** (`events.ts`): carry `{ store, key, revision }` only, no content; incoming
  messages are shape-checked; a listener failure cannot break a write.
- **Secrets**: the workspace stores no credentials and exports none (no client-side keys exist;
  provider keys stay Worker secrets). The `preferences` artifact kind accepts any plain JSON
  object; the UI must keep it to presentation settings.
- **Ids**: 110 random bits from `crypto.getRandomValues`; unguessability is not a security
  property here (no server), only collision avoidance.

## 6. Limitations

- Integrity hashes detect corruption only; a bundle can be edited and re-hashed. Safety comes from
  full re-validation on import (tested above), not from the hash.
- Artifact payload strings are opaque: after an import, an `ai-proposal` entry may still name a
  version id that does not exist in this project. Restore and undo verify ownership; UI code
  following such ids should use the scoped `versions.get(id, { documentId })`.
- Unscoped `versions.get(id)` / `artifacts.getById(id)` still return any local record by id. This
  is deliberate for a single-user store and documented.
- Recovery snapshots and artifact slots are not part of exports (by design: a backup restores
  saved state, not unsaved editor buffers).
- Anyone with access to the OS profile or script execution in the origin can read all projects;
  IndexedDB is not encrypted at rest by ArchFlow.

## 7. Requests to the Lead

1. `apps/web/src/workspace-ui.ts` hard-codes `MAX_IMPORT_BYTES = 8 MB` and the message "larger than
   8 MB". Please replace it with `BUNDLE_LIMITS.maxBytes` from `@archflow/workspace` (now 64 MB),
   otherwise the UI refuses backups the package can restore (reliability report, R1).
2. Contract text: record `FORBIDDEN_JSON_KEYS` as a write-gate rule (section 10.4) and the optional
   owner scope on `versions.get` / `artifacts.getById` (section 11).
3. `npx tsc --noEmit -p tsconfig.json` currently reports 3 errors, all in
   `apps/web/test/workspace-model.test.ts` (Agent U, a `CanonicalDocument` cast without
   `schemaMinor`); none in the workspace package.
