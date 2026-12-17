import { validateCanonical } from "@archflow/canonical-model";
import {
  metaKeys,
  type ArtifactRecord,
  type ArtifactSlotMeta,
  type DocumentRecord,
  type VersionRecord,
  type VersionArtifacts,
  type VersionSource,
} from "./db-schema.ts";
import { prepareCanonical, summarize } from "./documents.ts";
import { hashCanonical, jsonSafetyIssue } from "./hash.ts";
import { defaultEnv, isId, type IdPrefix, type WorkspaceEnv } from "./ids.ts";
import { requireProject } from "./projects.ts";
import {
  WorkspaceError,
  readRecord,
  readByIndex,
  type BatchWrite,
  type StorageProvider,
} from "./provider.ts";

/**
 * Version history (Phase 6 contract sections 6 and 10). A version is an immutable snapshot of a
 * document's canonical content plus, optionally, the requirements and ADR artifacts current at
 * snapshot time, so that those can be compared between versions too.
 *
 * Every multi-record change (new version + document pointer + pruning, restore) is one atomic
 * `batch` with revision checks: either everything is written or nothing is.
 */

export const VERSION_SOURCES: readonly VersionSource[] = [
  "manual-edit",
  "ai-proposal",
  "ai-generate",
  "import",
  "restore",
  "template",
];

/** Versions kept per document; the oldest are pruned beyond it (never the current one or restore anchors). */
export const VERSION_CAP = 50;
/** A snapshot within this window of the latest version, from the same source, updates it in place. */
export const COALESCE_WINDOW_MS = 60_000;
export const MAX_SUMMARY_LENGTH = 200;
export const MAX_AUTHOR_LENGTH = 120;
/** Serialized size limit for each artifact payload captured with a version. */
export const MAX_VERSION_ARTIFACT_BYTES = 512 * 1024;

export type { VersionArtifacts, VersionRestoreInfo } from "./db-schema.ts";

/** The stored version record (alias kept for existing callers; the type lives in db-schema.ts). */
export type StoredVersion = VersionRecord;

export interface SnapshotInput {
  projectId: string;
  documentId: string;
  canonical: unknown;
  summary: string;
  source: VersionSource;
  author?: string;
  aiProposalId?: string;
  artifacts?: VersionArtifacts;
  /** The version this content derives from; default: the document's current version. */
  parentVersionId?: string | null;
  /**
   * `false`: never update the latest version in place, even within the coalescing window (for
   * content that must stay in the history as it is, such as stored content about to be replaced).
   * Duplicates of the latest version are still skipped. Default `true`.
   */
  coalesce?: boolean;
}

export interface SnapshotResult {
  outcome: "created" | "coalesced" | "duplicate";
  version: StoredVersion;
  /** Ids pruned by the cap. */
  pruned: string[];
  /** The document's revision after the snapshot (the snapshot may bump it). */
  documentRevision: number;
}

export interface RestoreResult {
  preRestoreVersionId: string;
  newVersionId: string;
  restoredFromVersionId: string;
  documentRevision: number;
}

export interface VersionOptions {
  /** Clock and id source; injectable for tests. */
  env?: WorkspaceEnv;
  cap?: number;
}

export interface VersionIntegrity {
  versionId: string;
  status: "ok" | "corrupt";
  expectedHash: string;
  actualHash: string;
  canonicalValid: boolean;
}

// --- helpers ----------------------------------------------------------------------------------

export function requireId(value: unknown, prefix: IdPrefix, what: string): string {
  if (!isId(value, prefix)) throw new WorkspaceError("invalid", `Invalid ${what} id.`);
  return value;
}

const nowMs = (env: WorkspaceEnv): number => {
  const ms = Date.parse(env.now());
  if (!Number.isFinite(ms)) throw new WorkspaceError("invalid", "Clock returned an invalid time.");
  return ms;
};

function cleanArtifacts(input: VersionArtifacts | undefined): VersionArtifacts | undefined {
  if (input === undefined) return undefined;
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new WorkspaceError("invalid", "Version artifacts must be an object.");
  }
  const out: VersionArtifacts = {};
  for (const key of Object.keys(input)) {
    if (key !== "requirements" && key !== "adrs") {
      throw new WorkspaceError("invalid", `Unknown version artifact "${key}".`);
    }
    const payload = input[key];
    if (payload === undefined) continue;
    const issue = jsonSafetyIssue(payload);
    if (issue) throw new WorkspaceError("invalid", `Version artifact ${key}: ${issue}.`);
    if (new TextEncoder().encode(JSON.stringify(payload)).length > MAX_VERSION_ARTIFACT_BYTES) {
      throw new WorkspaceError("invalid", `Version artifact ${key} is too large.`);
    }
    out[key] = structuredClone(payload);
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return (
      "{" +
      Object.keys(rec)
        .filter((k) => rec[k] !== undefined)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + stableJson(rec[k]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value) ?? "null";
}

const cut = (text: string, max: number): string =>
  text.length <= max ? text : text.slice(0, max - 1) + "…";

function cleanSummary(summary: unknown): string {
  if (typeof summary !== "string") throw new WorkspaceError("invalid", "Summary must be text.");
  return cut(summary.replace(/\s+/g, " ").trim(), MAX_SUMMARY_LENGTH);
}

const versionOrder = (a: StoredVersion, b: StoredVersion): number =>
  (b.seq ?? 0) - (a.seq ?? 0) ||
  (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0) ||
  (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

async function loadVersions(
  provider: StorageProvider,
  documentId: string,
): Promise<StoredVersion[]> {
  const list = (await readByIndex(
    provider,
    "versions",
    "documentId",
    documentId,
  )) as StoredVersion[];
  return list.sort(versionOrder);
}

async function loadDocument(
  provider: StorageProvider,
  documentId: string,
  projectId?: string,
): Promise<DocumentRecord> {
  const doc = await readRecord(provider, "documents", documentId);
  if (!doc || (projectId !== undefined && doc.projectId !== projectId)) {
    throw new WorkspaceError("not-found", "Document not found.");
  }
  // Archived projects are read-only (as in documents.ts).
  if ((await requireProject(provider, doc.projectId)).status !== "active") {
    throw new WorkspaceError("invalid", "The project is archived; unarchive it to edit.");
  }
  return doc;
}

/** Version ids the latest restore depends on (undo needs them): never pruned. */
function restoreAnchors(versions: readonly StoredVersion[]): string[] {
  const latest = versions.find((v) => v.restore?.role === "result");
  if (!latest?.restore) return [];
  const ids = [latest.id, latest.restore.restoredFromVersionId];
  if (latest.restore.preRestoreVersionId) ids.push(latest.restore.preRestoreVersionId);
  return ids;
}

/** Deletes for the oldest versions beyond `cap`; `all` is newest first and includes new ones. */
function pruneWrites(
  all: readonly StoredVersion[],
  protect: ReadonlySet<string>,
  cap: number,
): { writes: BatchWrite[]; pruned: string[] } {
  let excess = all.length - cap;
  const writes: BatchWrite[] = [];
  const pruned: string[] = [];
  for (let i = all.length - 1; i >= 0 && excess > 0; i--) {
    const v = all[i]!;
    if (protect.has(v.id) || v.revision === 0) continue; // revision 0 = not stored yet
    writes.push({ store: "versions", key: v.id, delete: true, expectedRevision: v.revision });
    pruned.push(v.id);
    excess--;
  }
  return { writes, pruned };
}

function newVersion(
  env: WorkspaceEnv,
  fields: Omit<StoredVersion, "schemaVersion" | "revision" | "id">,
): StoredVersion {
  const v: StoredVersion = { schemaVersion: 1, revision: 0, id: env.id("v"), ...fields };
  for (const key of Object.keys(v) as Array<keyof StoredVersion>) {
    if (v[key] === undefined) delete v[key];
  }
  return v;
}

const forStore = (v: StoredVersion): StoredVersion => ({ ...v, revision: 1 });

// --- public API -------------------------------------------------------------------------------

/**
 * Snapshot a document's content as a version. Skips an exact duplicate of the latest version,
 * coalesces into the latest version when it is younger than 60 s and from the same source
 * (never for restores), prunes beyond the cap, and moves `document.currentVersionId`, all in one
 * atomic batch. A concurrent change raises `WorkspaceError("conflict")` with nothing written.
 */
export async function snapshotVersion(
  provider: StorageProvider,
  input: SnapshotInput,
  opts: VersionOptions = {},
): Promise<SnapshotResult> {
  const projectId = requireId(input.projectId, "p", "project");
  const documentId = requireId(input.documentId, "d", "document");
  if (!VERSION_SOURCES.includes(input.source)) {
    throw new WorkspaceError("invalid", "Unknown version source.");
  }
  const summary = cleanSummary(input.summary);
  if (
    input.author !== undefined &&
    (typeof input.author !== "string" || input.author.length > MAX_AUTHOR_LENGTH)
  ) {
    throw new WorkspaceError("invalid", "Invalid author.");
  }
  if (
    input.aiProposalId !== undefined &&
    (typeof input.aiProposalId !== "string" || !/^[A-Za-z0-9_.:-]{1,64}$/.test(input.aiProposalId))
  ) {
    throw new WorkspaceError("invalid", "Invalid AI proposal id.");
  }
  if (input.parentVersionId != null) requireId(input.parentVersionId, "v", "parent version");
  if (input.coalesce !== undefined && typeof input.coalesce !== "boolean")
    throw new WorkspaceError("invalid", "Invalid coalesce flag.");
  const canonical = prepareCanonical(input.canonical);
  const artifacts = cleanArtifacts(input.artifacts);
  const env = opts.env ?? defaultEnv;
  const now = nowMs(env);
  const cap = Math.max(5, opts.cap ?? VERSION_CAP);

  const doc = await loadDocument(provider, documentId, projectId);
  const contentHash = await hashCanonical(canonical);
  const versions = await loadVersions(provider, documentId);
  // a parent must be a version of this document: never a link into another document or project
  if (input.parentVersionId != null && !versions.some((v) => v.id === input.parentVersionId))
    throw new WorkspaceError("invalid", "The parent version does not belong to this document.");
  const latest = versions[0];
  const artifactsJson = stableJson(artifacts ?? null);

  // The document pointer moves only when it changes; an unchanged pointer keeps the revision.
  const pointTo = (id: string): BatchWrite[] =>
    doc.currentVersionId === id
      ? []
      : [
          {
            store: "documents",
            key: doc.id,
            value: { ...doc, currentVersionId: id },
            expectedRevision: doc.revision,
          },
        ];
  const docRevisionAfter = (writes: BatchWrite[]): number =>
    writes.some((w) => w.store === "documents") ? doc.revision + 1 : doc.revision;

  if (
    latest &&
    latest.contentHash === contentHash &&
    stableJson(latest.artifacts ?? null) === artifactsJson
  ) {
    const writes = pointTo(latest.id);
    if (writes.length > 0 && !(await provider.batch(writes))) {
      throw new WorkspaceError("conflict", "The document changed while saving a version.");
    }
    return {
      outcome: "duplicate",
      version: latest,
      pruned: [],
      documentRevision: docRevisionAfter(writes),
    };
  }

  const nowIso = new Date(now).toISOString();
  const age = latest ? now - Date.parse(latest.createdAt) : Infinity;
  if (
    latest &&
    input.coalesce !== false &&
    input.source !== "restore" &&
    latest.source === input.source &&
    age >= 0 &&
    age < COALESCE_WINDOW_MS
  ) {
    // In place: same id, same parent chain, recomputed hash.
    const updated: StoredVersion = {
      ...latest,
      canonical,
      contentHash,
      summary,
      updatedAt: nowIso,
    };
    delete updated.artifacts;
    if (artifacts) updated.artifacts = artifacts;
    if (input.author !== undefined) updated.author = input.author;
    if (input.aiProposalId !== undefined) updated.aiProposalId = input.aiProposalId;
    const writes: BatchWrite[] = [
      { store: "versions", key: latest.id, value: updated, expectedRevision: latest.revision },
      ...pointTo(latest.id),
    ];
    if (!(await provider.batch(writes))) {
      throw new WorkspaceError("conflict", "The version history changed while saving a version.");
    }
    return {
      outcome: "coalesced",
      version: { ...updated, revision: latest.revision + 1 },
      pruned: [],
      documentRevision: docRevisionAfter(writes),
    };
  }

  const version = newVersion(env, {
    projectId,
    documentId,
    createdAt: nowIso,
    summary,
    source: input.source,
    parentVersionId:
      input.parentVersionId !== undefined ? input.parentVersionId : doc.currentVersionId,
    contentHash,
    canonical,
    seq: (latest?.seq ?? versions.length) + 1,
    author: input.author,
    aiProposalId: input.aiProposalId,
    artifacts,
  });
  const all = [version, ...versions];
  const protect = new Set([version.id, ...restoreAnchors(all)]);
  const prune = pruneWrites(all, protect, cap);
  const docWrites = pointTo(version.id);
  const writes: BatchWrite[] = [
    { store: "versions", key: version.id, value: forStore(version), expectedRevision: 0 },
    ...docWrites,
    ...prune.writes,
  ];
  if (!(await provider.batch(writes))) {
    throw new WorkspaceError("conflict", "The document changed while saving a version.");
  }
  return {
    outcome: "created",
    version: forStore(version),
    pruned: prune.pruned,
    documentRevision: docRevisionAfter(docWrites),
  };
}

/** Versions of a document, newest first. */
export async function listVersions(
  provider: StorageProvider,
  documentId: string,
): Promise<StoredVersion[]> {
  return loadVersions(provider, requireId(documentId, "d", "document"));
}

/**
 * A version by id. With `scope`, a version of another document or project is reported as absent
 * (callers that follow a stored reference pass the owner they expect).
 */
export async function getVersion(
  provider: StorageProvider,
  versionId: string,
  scope: { documentId?: string; projectId?: string } = {},
): Promise<StoredVersion | undefined> {
  if (scope.documentId !== undefined) requireId(scope.documentId, "d", "document");
  if (scope.projectId !== undefined) requireId(scope.projectId, "p", "project");
  const v = (await readRecord(provider, "versions", requireId(versionId, "v", "version"))) as
    StoredVersion | undefined;
  if (!v) return undefined;
  if (scope.documentId !== undefined && v.documentId !== scope.documentId) return undefined;
  if (scope.projectId !== undefined && v.projectId !== scope.projectId) return undefined;
  return v;
}

/** Recompute a version's content hash and re-validate its document. */
export async function verifyVersion(
  provider: StorageProvider,
  versionId: string,
): Promise<VersionIntegrity> {
  const v = await getVersion(provider, versionId);
  if (!v) throw new WorkspaceError("not-found", "Version not found.");
  const actualHash = await hashCanonical(v.canonical);
  const canonicalValid = validateCanonical(v.canonical).ok;
  return {
    versionId: v.id,
    status: actualHash === v.contentHash && canonicalValid ? "ok" : "corrupt",
    expectedHash: v.contentHash,
    actualHash,
    canonicalValid,
  };
}

/** Payload of the per-document `import-metadata` artifact that records restores. */
export interface RestoreMetadataEntry {
  restoredFromVersionId: string;
  preRestoreVersionId: string;
  newVersionId: string;
  restoredAt: string;
}
export const MAX_RESTORE_HISTORY = 20;

/**
 * Writes that upsert the document's `import-metadata` artifact (one per project, document and
 * kind through its `meta/artifact/...` slot) with the latest restore and a bounded history.
 */
async function restoreRecordWrites(
  provider: StorageProvider,
  env: WorkspaceEnv,
  doc: DocumentRecord,
  entry: RestoreMetadataEntry,
): Promise<BatchWrite[]> {
  const slotKey = metaKeys.artifactSlot(doc.projectId, doc.id, "import-metadata");
  const slot = (await readRecord(provider, "meta", slotKey)) as ArtifactSlotMeta | undefined;
  const existing = slot ? await readRecord(provider, "artifacts", slot.artifactId) : undefined;
  const old =
    existing &&
    existing.payload !== null &&
    typeof existing.payload === "object" &&
    !Array.isArray(existing.payload)
      ? (existing.payload as Record<string, unknown>)
      : {};
  const history = Array.isArray(old.restores) ? (old.restores as unknown[]) : [];
  const payload = { ...old, ...entry, restores: [...history, entry].slice(-MAX_RESTORE_HISTORY) };
  const writes: BatchWrite[] = [];
  const artifactId = slot?.artifactId ?? env.id("a");
  if (!slot) {
    const value: ArtifactSlotMeta = {
      schemaVersion: 1,
      revision: 1,
      projectId: doc.projectId,
      documentId: doc.id,
      kind: "import-metadata",
      artifactId,
    };
    writes.push({ store: "meta", key: slotKey, value, expectedRevision: 0 });
  }
  const artifact: ArtifactRecord = existing
    ? { ...existing, payload, updatedAt: entry.restoredAt }
    : {
        schemaVersion: 1,
        revision: 1,
        id: artifactId,
        projectId: doc.projectId,
        documentId: doc.id,
        kind: "import-metadata",
        createdAt: entry.restoredAt,
        updatedAt: entry.restoredAt,
        payload,
      };
  writes.push({
    store: "artifacts",
    key: artifactId,
    value: artifact,
    expectedRevision: existing ? existing.revision : 0,
  });
  return writes;
}

function versionLabel(v: StoredVersion): string {
  const what = v.summary ? `"${cut(v.summary, 80)}"` : "version";
  return `${what} (${v.createdAt})`;
}

/**
 * Restore a version: snapshot the current content first ("Before restore to ..."), then write
 * the restored content to the document as a new version whose parent is the restored one, and
 * record the restore in the document's `import-metadata` artifact, in one atomic batch. A stale
 * `expectedDocRevision` raises `WorkspaceError("conflict")` and nothing is written.
 */
export async function restoreVersion(
  provider: StorageProvider,
  documentId: string,
  versionId: string,
  expectedDocRevision: number,
  opts: VersionOptions = {},
): Promise<RestoreResult> {
  requireId(documentId, "d", "document");
  requireId(versionId, "v", "version");
  if (!Number.isInteger(expectedDocRevision) || expectedDocRevision < 1) {
    throw new WorkspaceError("invalid", "Invalid document revision.");
  }
  const doc = await loadDocument(provider, documentId);
  if (doc.revision !== expectedDocRevision) {
    throw new WorkspaceError("conflict", "The document changed since it was loaded.");
  }
  const versions = await loadVersions(provider, documentId);
  const target = versions.find((v) => v.id === versionId);
  if (!target) throw new WorkspaceError("not-found", "Version not found for this document.");
  const restored = prepareCanonical(target.canonical);
  if ((await hashCanonical(restored)) !== target.contentHash) {
    throw new WorkspaceError("invalid", "The version is corrupt (content hash mismatch).");
  }
  const current = prepareCanonical(doc.canonical);
  const env = opts.env ?? defaultEnv;
  const nowIso = new Date(nowMs(env)).toISOString();
  const cap = Math.max(5, opts.cap ?? VERSION_CAP);
  const latest = versions[0];
  const seq = (latest?.seq ?? versions.length) + 1;

  const pre = newVersion(env, {
    projectId: doc.projectId,
    documentId,
    createdAt: nowIso,
    summary: cut(`Before restore to ${versionLabel(target)}`, MAX_SUMMARY_LENGTH),
    source: "restore",
    parentVersionId: doc.currentVersionId,
    contentHash: await hashCanonical(current),
    canonical: current,
    seq,
    restore: { role: "pre-restore", restoredFromVersionId: target.id },
  });
  const result = newVersion(env, {
    projectId: doc.projectId,
    documentId,
    createdAt: nowIso,
    summary: cut(`Restored ${versionLabel(target)}`, MAX_SUMMARY_LENGTH),
    source: "restore",
    parentVersionId: target.id,
    contentHash: target.contentHash,
    canonical: restored,
    seq: seq + 1,
    artifacts: target.artifacts,
    restore: { role: "result", restoredFromVersionId: target.id, preRestoreVersionId: pre.id },
  });

  const all = [result, pre, ...versions];
  const protect = new Set([result.id, pre.id, ...restoreAnchors(all)]);
  const prune = pruneWrites(all, protect, cap);

  const entry: RestoreMetadataEntry = {
    restoredFromVersionId: target.id,
    preRestoreVersionId: pre.id,
    newVersionId: result.id,
    restoredAt: nowIso,
  };
  const writes: BatchWrite[] = [
    { store: "versions", key: pre.id, value: forStore(pre), expectedRevision: 0 },
    { store: "versions", key: result.id, value: forStore(result), expectedRevision: 0 },
    {
      store: "documents",
      key: doc.id,
      value: {
        ...doc,
        canonical: restored,
        sourceSummary: summarize(restored),
        updatedAt: nowIso,
        currentVersionId: result.id,
      } satisfies DocumentRecord,
      expectedRevision: expectedDocRevision,
    },
    ...(await restoreRecordWrites(provider, env, doc, entry)),
    ...prune.writes,
  ];
  if (!(await provider.batch(writes))) {
    throw new WorkspaceError("conflict", "The document changed while restoring.");
  }
  return {
    preRestoreVersionId: pre.id,
    newVersionId: result.id,
    restoredFromVersionId: target.id,
    documentRevision: expectedDocRevision + 1,
  };
}

/** Undo a restore: restore its pre-restore version the same safe way (current content kept). */
export async function undoRestore(
  provider: StorageProvider,
  documentId: string,
  restoreResult: Pick<RestoreResult, "preRestoreVersionId" | "newVersionId">,
  expectedDocRevision: number,
  opts: VersionOptions = {},
): Promise<RestoreResult> {
  requireId(restoreResult.preRestoreVersionId, "v", "pre-restore version");
  requireId(restoreResult.newVersionId, "v", "restored version");
  const pre = await getVersion(provider, restoreResult.preRestoreVersionId);
  if (!pre || pre.documentId !== documentId || pre.restore?.role !== "pre-restore") {
    throw new WorkspaceError("not-found", "Nothing to undo for this document.");
  }
  return restoreVersion(provider, documentId, pre.id, expectedDocRevision, opts);
}
