import type { CanonicalDocument } from "@archflow/canonical-model";

/**
 * Single source of the workspace record types, store layout and record schema versions
 * (contract section 10.7). Every other module imports its types from here.
 *
 * Two version numbers exist and must not be confused:
 * - `DB_VERSION` is the IndexedDB structural version (object stores and indexes). It changes only
 *   when a store or index is added; `indexeddb-provider.ts` upgrades the structure in
 *   `onupgradeneeded`.
 * - `WORKSPACE_SCHEMA_VERSION` is the record format version. Each record carries
 *   `schemaVersion`; old records are migrated lazily when read (`migrateRecord`), never in bulk.
 *   The meta key `workspace/schemaVersion` records the newest version that wrote to this
 *   database, so an older build refuses (instead of corrupting) a database written by a newer one.
 */

export const STORES = ["projects", "documents", "versions", "artifacts", "meta"] as const;
export type StoreName = (typeof STORES)[number];

export const isStoreName = (s: unknown): s is StoreName =>
  typeof s === "string" && (STORES as readonly string[]).includes(s);

export const DB_NAME = "archflow-workspace";
export const DB_VERSION = 1;

/** Secondary indexes. The index name is also the record field it indexes. */
export const INDEXES: Readonly<Record<StoreName, readonly IndexName[]>> = {
  projects: [],
  documents: ["projectId"],
  versions: ["projectId", "documentId"],
  artifacts: ["projectId", "documentId"],
  meta: ["projectId", "documentId"],
};
export type IndexName = "projectId" | "documentId";

export const WORKSPACE_SCHEMA_VERSION = 1;
export const META_SCHEMA_VERSION_KEY = "workspace/schemaVersion";

/** Meta key helpers (store `meta`). */
export const metaKeys = {
  schemaVersion: META_SCHEMA_VERSION_KEY,
  recent: (projectId: string) => `recent/${projectId}`,
  recentPrefix: "recent/",
  recovery: (documentId: string) => `recovery/${documentId}`,
  artifactSlot: (projectId: string, documentId: string | null, kind: ArtifactKind) =>
    `artifact/${projectId}/${documentId ?? "-"}/${kind}`,
} as const;

/** Inclusive key range covering every key that starts with `prefix`. */
export const prefixRange = (prefix: string): { from: string; to: string } => ({
  from: prefix,
  to: prefix + "￿",
});

// ---- records ------------------------------------------------------------------------------------

/**
 * Projects belong to the local browser profile. `owner` is always `"local"`: Phase 6 storage is
 * single-user and local-first (contract section 1); the field exists so that a future server
 * store can carry a real owner without a record migration of every reader.
 */
export interface ProjectRecord {
  schemaVersion: 1;
  revision: number;
  id: string; // "p_" + 22 Crockford base32 characters
  name: string; // 1..120 chars, trimmed
  description: string; // <= 500 chars
  /** Dashboard grouping label (contract 10.13), default "Personal". 1..60 chars. */
  workspace: string;
  owner: "local";
  status: "active" | "archived";
  favorite: boolean;
  createdAt: string; // ISO 8601 UTC
  updatedAt: string;
  lastOpenedAt: string | null;
  documentCount: number; // denormalized, maintained by documents.ts in the same batch
}

export type ArchitectureType = "canonical" | "aws";

export interface DocumentRecord {
  schemaVersion: 1;
  revision: number;
  id: string; // "d_" ...
  projectId: string;
  name: string;
  architectureType: ArchitectureType;
  /** Migrated and validated (`parseCanonical(...).value`) before every store. */
  canonical: CanonicalDocument;
  sourceSummary: { nodeCount: number; edgeCount: number };
  createdAt: string;
  updatedAt: string;
  lastOpenedAt: string | null;
  currentVersionId: string | null;
}

export type VersionSource =
  "manual-edit" | "ai-proposal" | "ai-generate" | "import" | "restore" | "template";

/** Requirements and ADR payloads captured with a version (as stored in their artifact records). */
export interface VersionArtifacts {
  requirements?: unknown;
  adrs?: unknown;
}

/** Restore bookkeeping carried by the two versions a restore writes. */
export interface VersionRestoreInfo {
  role: "pre-restore" | "result";
  restoredFromVersionId: string;
  preRestoreVersionId?: string;
}

export interface VersionRecord {
  schemaVersion: 1;
  revision: number;
  id: string; // "v_" ...
  projectId: string;
  documentId: string;
  createdAt: string;
  summary: string; // <= 200 chars
  source: VersionSource;
  parentVersionId: string | null;
  contentHash: string; // SHA-256 hex of canonicalJSON(canonical)
  canonical: CanonicalDocument;
  // Optional fields written by versions.ts (Lead-approved 2026-12-15):
  /** Per-document sequence number: orders versions written in the same millisecond. */
  seq?: number;
  /** Last in-place update by coalescing; `createdAt` stays the start of the window. */
  updatedAt?: string;
  author?: string;
  aiProposalId?: string;
  artifacts?: VersionArtifacts;
  restore?: VersionRestoreInfo;
}

export const ARTIFACT_KINDS = [
  "assistant-state",
  "story",
  "simulation",
  "requirements",
  "adrs",
  "alternatives",
  "ai-conversation",
  "ai-proposal",
  "import-metadata",
  "preferences",
] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export interface ArtifactRecord {
  schemaVersion: 1;
  revision: number;
  id: string; // "a_" ...
  projectId: string;
  documentId: string | null;
  kind: ArtifactKind;
  createdAt: string;
  updatedAt: string;
  payload: unknown; // validated per kind before store (artifacts.ts)
}

/** `meta/workspace/schemaVersion`. */
export interface SchemaVersionMeta {
  schemaVersion: 1;
  revision: number;
  value: number;
}

/** `meta/recent/<projectId>`: one ordering entry per opened project. */
export interface RecentMeta {
  schemaVersion: 1;
  revision: number;
  projectId: string;
  openedAt: string;
}

/** `meta/recovery/<documentId>`: unsaved editor state; offered to the user, never auto-applied. */
export interface RecoverySnapshot {
  schemaVersion: 1;
  revision: number;
  projectId: string;
  documentId: string;
  savedAt: string;
  /** Revision of the stored document the edits were based on. */
  baseRevision: number | null;
  canonical: CanonicalDocument;
}

/** `meta/artifact/<projectId>/<documentId|->/<kind>`: uniqueness slot of an upserted artifact. */
export interface ArtifactSlotMeta {
  schemaVersion: 1;
  revision: number;
  projectId: string;
  documentId: string | null;
  kind: ArtifactKind;
  artifactId: string;
}

/** Store -> record type, for typed reads. */
export interface RecordOf {
  projects: ProjectRecord;
  documents: DocumentRecord;
  versions: VersionRecord;
  artifacts: ArtifactRecord;
  meta: SchemaVersionMeta | RecentMeta | RecoverySnapshot | ArtifactSlotMeta;
}

// ---- record migrations (lazy, per record) --------------------------------------------------------

/**
 * A record migration is a pure function from the raw record of version N to version N + 1,
 * modeled on `packages/canonical-model/src/migrate.ts`. `RECORD_MIGRATIONS[store][n]` upgrades
 * `n` to `n + 1`. Empty until a second record version exists; the framework is exercised by tests
 * through the `registry` parameter.
 */
export type RecordMigration = (record: Record<string, unknown>) => Record<string, unknown>;
export type RecordMigrationRegistry = Readonly<
  Partial<Record<StoreName, Readonly<Record<number, RecordMigration>>>>
>;

export const RECORD_MIGRATIONS: RecordMigrationRegistry = {};

export type RecordMigrationResult =
  | { ok: true; record: Record<string, unknown>; migrated: boolean }
  | {
      ok: false;
      code:
        | "record.unrecognized"
        | "record.newer_than_supported"
        | "record.no_migration"
        | "record.migration_failed";
      message: string;
    };

export function migrateRecord(
  store: StoreName,
  input: unknown,
  registry: RecordMigrationRegistry = RECORD_MIGRATIONS,
  current: number = WORKSPACE_SCHEMA_VERSION,
): RecordMigrationResult {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return { ok: false, code: "record.unrecognized", message: `${store}: record is not an object` };
  let rec = input as Record<string, unknown>;
  const v = rec.schemaVersion;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1)
    return { ok: false, code: "record.unrecognized", message: `${store}: missing schemaVersion` };
  if (v > current)
    return {
      ok: false,
      code: "record.newer_than_supported",
      message: `${store}: record version ${v} is newer than supported ${current}`,
    };
  let migrated = false;
  for (let n = v; n < current; n++) {
    const step = registry[store]?.[n];
    if (!step)
      return {
        ok: false,
        code: "record.no_migration",
        message: `${store}: no migration from ${n} to ${n + 1}`,
      };
    // A failing step is reported like any other refusal; the stored record is never touched
    // (migration runs on a copy, on read).
    let next: unknown;
    try {
      next = step(structuredClone(rec));
    } catch (err) {
      return {
        ok: false,
        code: "record.migration_failed",
        message: `${store}: migration from ${n} to ${n + 1} failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (typeof next !== "object" || next === null || Array.isArray(next))
      return {
        ok: false,
        code: "record.migration_failed",
        message: `${store}: migration from ${n} to ${n + 1} returned no record`,
      };
    rec = { ...(next as Record<string, unknown>), schemaVersion: n + 1 };
    migrated = true;
  }
  return { ok: true, record: rec, migrated };
}

/** Database-level check of `meta/workspace/schemaVersion`. */
export type SchemaCheck =
  | { ok: true; stored: number | null; current: number; upgrade: boolean }
  | { ok: false; stored: number; current: number };

export function checkSchemaVersion(
  stored: number | null,
  current: number = WORKSPACE_SCHEMA_VERSION,
): SchemaCheck {
  if (stored !== null && stored > current) return { ok: false, stored, current };
  return { ok: true, stored, current, upgrade: stored === null || stored < current };
}
