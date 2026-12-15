import type { CanonicalDocument } from "@archflow/canonical-model";
import {
  getArtifact,
  getArtifactById,
  listArtifacts,
  putArtifact,
  removeArtifact,
  type PutArtifactInput,
} from "./artifacts.ts";
import {
  WORKSPACE_SCHEMA_VERSION,
  checkSchemaVersion,
  metaKeys,
  type ArtifactKind,
  type SchemaVersionMeta,
} from "./db-schema.ts";
import {
  createDocument,
  getDocument,
  listDocuments,
  removeDocument,
  renameDocument,
  saveDocument,
  type CreateDocumentInput,
  type SaveDocumentInput,
} from "./documents.ts";
import { WorkspaceEvents, observeProvider, type ChangeListener } from "./events.ts";
import { exportProject, importProject, previewImport, type ImportMode } from "./export-import.ts";
import { defaultEnv, type WorkspaceEnv } from "./ids.ts";
import { IndexedDBProvider } from "./indexeddb-provider.ts";
import { MemoryProvider } from "./memory-provider.ts";
import {
  archiveProject,
  createProject,
  duplicateProject,
  getProject,
  listProjects,
  listWorkspaceLabels,
  recentProjects,
  removeProject,
  setFavorite,
  touchOpened,
  unarchiveProject,
  updateProject,
  type CreateProjectInput,
  type DuplicateProjectOptions,
  type ListProjectsOptions,
  type ProjectPatch,
} from "./projects.ts";
import { WorkspaceError, type StorageProvider } from "./provider.ts";
import { clearRecovery, readRecovery, writeRecovery } from "./recovery.ts";
import { compareVersions } from "./compare.ts";
import {
  getVersion,
  listVersions,
  restoreVersion,
  snapshotVersion,
  undoRestore,
  verifyVersion,
  type SnapshotInput,
  type VersionOptions,
} from "./versions.ts";

export type DegradedReason =
  "indexeddb-unavailable" | "quota" | "newer-schema" | "blocked" | "explicit-memory";

export interface OpenWorkspaceOptions {
  /** Use this provider (tests, or a caller that opened one itself). */
  provider?: StorageProvider;
  /** IndexedDB database name (tests). */
  dbName?: string;
  env?: WorkspaceEnv;
  /** Ask `navigator.storage.persist()` once (default true when IndexedDB is used). */
  requestPersistence?: boolean;
  /** Override the change channel (tests); `null` disables cross-tab messages. */
  events?: WorkspaceEvents;
  /** Called when storage becomes unusable later (another tab upgraded or deleted the DB). */
  onUnavailable?: (reason: string) => void;
}

type Bound<F> = F extends (p: StorageProvider, ...args: infer A) => infer R
  ? (...args: A) => R
  : never;

export interface Workspace {
  /** The provider every module writes through (it emits change events). */
  provider: StorageProvider;
  /** True when data lives in memory only (lost on reload); the UI must say so. */
  degraded: boolean;
  degradedReason: DegradedReason | null;
  /** `navigator.storage.persisted()` after a best-effort `persist()`; null if unknown. */
  persisted: boolean | null;
  env: WorkspaceEnv;
  projects: {
    create(input: CreateProjectInput): ReturnType<typeof createProject>;
    get: Bound<typeof getProject>;
    list(options?: ListProjectsOptions): ReturnType<typeof listProjects>;
    update(
      id: string,
      patch: ProjectPatch,
      expectedRevision?: number,
    ): ReturnType<typeof updateProject>;
    rename(id: string, name: string, expectedRevision?: number): ReturnType<typeof updateProject>;
    setFavorite(id: string, favorite: boolean): ReturnType<typeof updateProject>;
    duplicate(id: string, options?: DuplicateProjectOptions): ReturnType<typeof duplicateProject>;
    archive(id: string, expectedRevision?: number): ReturnType<typeof archiveProject>;
    unarchive(id: string, expectedRevision?: number): ReturnType<typeof unarchiveProject>;
    remove(id: string, expectedRevision?: number): ReturnType<typeof removeProject>;
    touchOpened(id: string): ReturnType<typeof touchOpened>;
    recent(options?: Parameters<typeof recentProjects>[1]): ReturnType<typeof recentProjects>;
    workspaces(): ReturnType<typeof listWorkspaceLabels>;
  };
  documents: {
    create(projectId: string, input: CreateDocumentInput): ReturnType<typeof createDocument>;
    get: Bound<typeof getDocument>;
    list: Bound<typeof listDocuments>;
    save(
      id: string,
      input: SaveDocumentInput,
      expectedRevision: number,
    ): ReturnType<typeof saveDocument>;
    rename(id: string, name: string, expectedRevision?: number): ReturnType<typeof renameDocument>;
    remove(id: string, expectedRevision?: number): ReturnType<typeof removeDocument>;
  };
  versions: {
    snapshot(input: SnapshotInput, opts?: VersionOptions): ReturnType<typeof snapshotVersion>;
    list: Bound<typeof listVersions>;
    get: Bound<typeof getVersion>;
    compare: typeof compareVersions;
    restore(
      documentId: string,
      versionId: string,
      expectedDocRevision: number,
    ): ReturnType<typeof restoreVersion>;
    undoRestore(
      documentId: string,
      restoreResult: Parameters<typeof undoRestore>[2],
      expectedDocRevision: number,
    ): ReturnType<typeof undoRestore>;
    verify: Bound<typeof verifyVersion>;
  };
  artifacts: {
    put(
      input: PutArtifactInput,
      options?: { expectedRevision?: number },
    ): ReturnType<typeof putArtifact>;
    get(
      projectId: string,
      documentId: string | null,
      kind: ArtifactKind,
    ): ReturnType<typeof getArtifact>;
    getById: Bound<typeof getArtifactById>;
    list: Bound<typeof listArtifacts>;
    remove: Bound<typeof removeArtifact>;
  };
  exportProject(projectId: string): ReturnType<typeof exportProject>;
  previewImport(bundle: unknown): ReturnType<typeof previewImport>;
  importProject(bundle: unknown, mode: ImportMode): ReturnType<typeof importProject>;
  recovery: {
    write(
      documentId: string,
      canonical: CanonicalDocument | unknown,
      options?: { baseRevision?: number | null },
    ): ReturnType<typeof writeRecovery>;
    read: Bound<typeof readRecovery>;
    clear: Bound<typeof clearRecovery>;
  };
  /** Local writes and writes from other tabs (BroadcastChannel). */
  onChange(listener: ChangeListener): () => void;
  /** True when other tabs' changes are reported (BroadcastChannel available). */
  crossTab: boolean;
  close(): void;
}

/** Best effort: request persistent storage once and report the result; null if unsupported. */
async function requestPersistence(): Promise<boolean | null> {
  const storage = (globalThis as { navigator?: { storage?: StorageManager } }).navigator?.storage;
  if (!storage?.persisted) return null;
  try {
    if (await storage.persisted()) return true;
    return storage.persist ? await storage.persist() : false;
  } catch {
    return null;
  }
}

/**
 * Check `meta/workspace/schemaVersion`: refuse a database written by a newer build (never
 * modify it), and record the current version on first use or after an upgrade. Record-level
 * migration is lazy (`migrateRecord` on read).
 */
async function ensureSchema(provider: StorageProvider): Promise<"ok" | "newer"> {
  const meta = await provider.get<SchemaVersionMeta>("meta", metaKeys.schemaVersion);
  const check = checkSchemaVersion(meta ? meta.value : null);
  if (!check.ok) return "newer";
  if (check.upgrade) {
    const value: Omit<SchemaVersionMeta, "revision"> = {
      schemaVersion: 1,
      value: WORKSPACE_SCHEMA_VERSION,
    };
    // a concurrent tab doing the same is harmless: both write the same value
    await provider.put("meta", metaKeys.schemaVersion, value, meta?.revision ?? 0);
  }
  return "ok";
}

/**
 * Open the local workspace: IndexedDB when it works, otherwise an in-memory provider with
 * `degraded: true` (private windows, blocked storage, a database from a newer build). Never
 * throws for storage reasons, so the editor always gets a workspace.
 */
export async function openWorkspace(options: OpenWorkspaceOptions = {}): Promise<Workspace> {
  const env = options.env ?? defaultEnv;
  let base: StorageProvider;
  let degradedReason: DegradedReason | null = null;
  if (options.provider) {
    base = options.provider;
    if (base.kind === "memory") degradedReason = "explicit-memory";
  } else {
    try {
      base = await IndexedDBProvider.open({
        ...(options.dbName !== undefined ? { name: options.dbName } : {}),
        onUnavailable: (r) => options.onUnavailable?.(r),
      });
    } catch (err) {
      base = new MemoryProvider();
      degradedReason =
        err instanceof WorkspaceError && err.code === "quota"
          ? "quota"
          : err instanceof WorkspaceError && /newer version/.test(err.message)
            ? "newer-schema"
            : err instanceof WorkspaceError && /older tab/.test(err.message)
              ? "blocked"
              : "indexeddb-unavailable";
    }
  }
  try {
    if ((await ensureSchema(base)) === "newer") {
      if (options.provider) throw new WorkspaceError("invalid", "workspace schema is newer");
      base.close();
      base = new MemoryProvider();
      degradedReason = "newer-schema";
    }
  } catch (err) {
    if (options.provider) throw err;
    base.close();
    base = new MemoryProvider();
    degradedReason = "indexeddb-unavailable";
  }
  const persisted =
    base.kind === "indexeddb" && options.requestPersistence !== false
      ? await requestPersistence()
      : null;

  const events = options.events ?? new WorkspaceEvents();
  const provider = observeProvider(base, events);
  const p = provider;
  const vopts = (o?: VersionOptions): VersionOptions => ({ env, ...o });

  return {
    provider,
    degraded: base.kind === "memory",
    degradedReason,
    persisted,
    env,
    projects: {
      create: (input) => createProject(p, input, env),
      get: (id) => getProject(p, id),
      list: (o) => listProjects(p, o),
      update: (id, patch, rev) => updateProject(p, id, patch, rev, env),
      rename: (id, name, rev) => updateProject(p, id, { name }, rev, env),
      setFavorite: (id, fav) => setFavorite(p, id, fav, env),
      duplicate: (id, o) => duplicateProject(p, id, o, env),
      archive: (id, rev) => archiveProject(p, id, rev, env),
      unarchive: (id, rev) => unarchiveProject(p, id, rev, env),
      remove: (id, rev) => removeProject(p, id, rev),
      touchOpened: (id) => touchOpened(p, id, env),
      recent: (o) => recentProjects(p, o),
      workspaces: () => listWorkspaceLabels(p),
    },
    documents: {
      create: (projectId, input) => createDocument(p, projectId, input, env),
      get: (id) => getDocument(p, id),
      list: (projectId) => listDocuments(p, projectId),
      save: (id, input, rev) => saveDocument(p, id, input, rev, env),
      rename: (id, name, rev) => renameDocument(p, id, name, rev, env),
      remove: (id, rev) => removeDocument(p, id, rev, env),
    },
    versions: {
      snapshot: (input, o) => snapshotVersion(p, input, vopts(o)),
      list: (documentId) => listVersions(p, documentId),
      get: (versionId, scope) => getVersion(p, versionId, scope),
      compare: compareVersions,
      restore: (documentId, versionId, rev) =>
        restoreVersion(p, documentId, versionId, rev, vopts()),
      undoRestore: (documentId, result, rev) => undoRestore(p, documentId, result, rev, vopts()),
      verify: (versionId) => verifyVersion(p, versionId),
    },
    artifacts: {
      put: (input, o) => putArtifact(p, input, o, env),
      get: (projectId, documentId, kind) => getArtifact(p, projectId, documentId, kind),
      getById: (id, projectId) => getArtifactById(p, id, projectId),
      list: (projectId, filter) => listArtifacts(p, projectId, filter),
      remove: (id) => removeArtifact(p, id),
    },
    exportProject: (projectId) => exportProject(p, projectId, env),
    previewImport: (bundle) => previewImport(p, bundle),
    importProject: (bundle, mode) => importProject(p, bundle, mode, env),
    recovery: {
      write: (documentId, canonical, o) => writeRecovery(p, documentId, canonical, o, env),
      read: (documentId) => readRecovery(p, documentId),
      clear: (documentId) => clearRecovery(p, documentId),
    },
    onChange: (listener) => events.on(listener),
    crossTab: events.crossTab,
    close: () => {
      events.close();
      base.close();
    },
  };
}
