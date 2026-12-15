import {
  WORKSPACE_SCHEMA_VERSION,
  metaKeys,
  prefixRange,
  type ArtifactRecord,
  type ArtifactSlotMeta,
  type DocumentRecord,
  type ProjectRecord,
  type RecentMeta,
  type VersionRecord,
} from "./db-schema.ts";
import { remapStrings } from "./hash.ts";
import { assertId, defaultEnv, type WorkspaceEnv } from "./ids.ts";
import {
  WorkspaceError,
  withoutRevision,
  readAll,
  readByIndex,
  readRecord,
  type BatchWrite,
  type StorageProvider,
} from "./provider.ts";

export const PROJECT_LIMITS = {
  name: 120,
  description: 500,
  workspace: 60,
  recent: 20,
} as const;
export const DEFAULT_WORKSPACE_LABEL = "Personal";

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** Trim and check a user-visible text field. Throws `WorkspaceError("invalid")`. */
export function cleanText(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== "string") throw new WorkspaceError("invalid", `${field} must be a string`);
  const v = value.trim();
  if (v.length < min || v.length > max)
    throw new WorkspaceError("invalid", `${field} must be ${min}..${max} characters`);
  if (CONTROL.test(v)) throw new WorkspaceError("invalid", `${field} contains control characters`);
  return v;
}

export interface CreateProjectInput {
  name: string;
  description?: string;
  workspace?: string;
  favorite?: boolean;
}

export type ProjectSort = "updated" | "name" | "lastOpened" | "created";

export interface ListProjectsOptions {
  /** Case-insensitive substring of name or description. */
  search?: string;
  /** Default `"active"`. */
  status?: "active" | "archived" | "all";
  favorite?: boolean;
  workspace?: string;
  /** Default `"updated"` (newest first); `"name"` is ascending. */
  sort?: ProjectSort;
  limit?: number;
}

export interface ProjectPatch {
  name?: string;
  description?: string;
  workspace?: string;
  favorite?: boolean;
}

export async function getProject(
  provider: StorageProvider,
  id: string,
): Promise<ProjectRecord | undefined> {
  assertId(id, "p");
  return readRecord(provider, "projects", id);
}

export async function requireProject(
  provider: StorageProvider,
  id: string,
): Promise<ProjectRecord> {
  const p = await getProject(provider, id);
  if (!p) throw new WorkspaceError("not-found", `project ${id} not found`);
  return p;
}

export async function createProject(
  provider: StorageProvider,
  input: CreateProjectInput,
  env: WorkspaceEnv = defaultEnv,
): Promise<ProjectRecord> {
  const now = env.now();
  const record: Omit<ProjectRecord, "revision"> = {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    id: env.id("p"),
    name: cleanText(input.name, "name", 1, PROJECT_LIMITS.name),
    description: cleanText(input.description ?? "", "description", 0, PROJECT_LIMITS.description),
    workspace: cleanText(
      input.workspace ?? DEFAULT_WORKSPACE_LABEL,
      "workspace",
      1,
      PROJECT_LIMITS.workspace,
    ),
    owner: "local",
    status: "active",
    favorite: input.favorite === true,
    createdAt: now,
    updatedAt: now,
    lastOpenedAt: null,
    documentCount: 0,
  };
  const rev = await provider.put("projects", record.id, record, 0);
  if (rev === false) throw new WorkspaceError("conflict", "project id already exists");
  return { ...record, revision: rev };
}

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export async function listProjects(
  provider: StorageProvider,
  options: ListProjectsOptions = {},
): Promise<ProjectRecord[]> {
  const status = options.status ?? "active";
  const q = options.search?.trim().toLowerCase() ?? "";
  let list = (await readAll(provider, "projects")).filter(
    (p) =>
      (status === "all" || p.status === status) &&
      (options.favorite === undefined || p.favorite === options.favorite) &&
      (options.workspace === undefined || p.workspace === options.workspace) &&
      (q === "" || p.name.toLowerCase().includes(q) || p.description.toLowerCase().includes(q)),
  );
  const sort = options.sort ?? "updated";
  list.sort((a, b) => {
    switch (sort) {
      case "name":
        return byString(a.name.toLowerCase(), b.name.toLowerCase()) || byString(a.id, b.id);
      case "created":
        return byString(b.createdAt, a.createdAt) || byString(a.id, b.id);
      case "lastOpened":
        return byString(b.lastOpenedAt ?? "", a.lastOpenedAt ?? "") || byString(a.id, b.id);
      default:
        return byString(b.updatedAt, a.updatedAt) || byString(a.id, b.id);
    }
  });
  if (options.limit !== undefined) list = list.slice(0, Math.max(0, options.limit));
  return list;
}

/** Distinct workspace labels, sorted. */
export async function listWorkspaceLabels(provider: StorageProvider): Promise<string[]> {
  const labels = new Set((await readAll(provider, "projects")).map((p) => p.workspace));
  return [...labels].sort(byString);
}

/**
 * Load-modify-put with optimistic concurrency. `expectedRevision` (the revision the caller's UI
 * showed) defaults to the revision just loaded. A concurrent change raises
 * `WorkspaceError("conflict")`; nothing is overwritten.
 */
async function mutateProject(
  provider: StorageProvider,
  id: string,
  change: (p: ProjectRecord) => Omit<ProjectRecord, "revision">,
  expectedRevision: number | undefined,
  env: WorkspaceEnv,
  touch = true,
): Promise<ProjectRecord> {
  const current = await requireProject(provider, id);
  if (expectedRevision !== undefined && current.revision !== expectedRevision)
    throw new WorkspaceError("conflict", `project ${id} changed (revision ${current.revision})`);
  const rest = withoutRevision(current);
  const next = { ...change(current), ...(touch ? { updatedAt: env.now() } : {}) };
  const merged = { ...rest, ...next, schemaVersion: WORKSPACE_SCHEMA_VERSION } as Omit<
    ProjectRecord,
    "revision"
  >;
  const rev = await provider.put("projects", id, merged, current.revision);
  if (rev === false) throw new WorkspaceError("conflict", `project ${id} changed concurrently`);
  return { ...merged, revision: rev };
}

export async function updateProject(
  provider: StorageProvider,
  id: string,
  patch: ProjectPatch,
  expectedRevision?: number,
  env: WorkspaceEnv = defaultEnv,
): Promise<ProjectRecord> {
  const clean: Partial<ProjectRecord> = {};
  if (patch.name !== undefined) clean.name = cleanText(patch.name, "name", 1, PROJECT_LIMITS.name);
  if (patch.description !== undefined)
    clean.description = cleanText(patch.description, "description", 0, PROJECT_LIMITS.description);
  if (patch.workspace !== undefined)
    clean.workspace = cleanText(patch.workspace, "workspace", 1, PROJECT_LIMITS.workspace);
  if (patch.favorite !== undefined) {
    if (typeof patch.favorite !== "boolean")
      throw new WorkspaceError("invalid", "favorite must be a boolean");
    clean.favorite = patch.favorite;
  }
  return mutateProject(provider, id, (p) => ({ ...p, ...clean }), expectedRevision, env);
}

export const renameProject = (
  provider: StorageProvider,
  id: string,
  name: string,
  expectedRevision?: number,
  env: WorkspaceEnv = defaultEnv,
): Promise<ProjectRecord> => updateProject(provider, id, { name }, expectedRevision, env);

export const setFavorite = (
  provider: StorageProvider,
  id: string,
  favorite: boolean,
  env: WorkspaceEnv = defaultEnv,
): Promise<ProjectRecord> => updateProject(provider, id, { favorite }, undefined, env);

export const archiveProject = (
  provider: StorageProvider,
  id: string,
  expectedRevision?: number,
  env: WorkspaceEnv = defaultEnv,
): Promise<ProjectRecord> =>
  mutateProject(provider, id, (p) => ({ ...p, status: "archived" }), expectedRevision, env);

export const unarchiveProject = (
  provider: StorageProvider,
  id: string,
  expectedRevision?: number,
  env: WorkspaceEnv = defaultEnv,
): Promise<ProjectRecord> =>
  mutateProject(provider, id, (p) => ({ ...p, status: "active" }), expectedRevision, env);

/** Writes that delete every record of a project (one atomic batch, contract 10.5). */
export const projectCascade = (projectId: string): BatchWrite[] => [
  { store: "documents", deleteWhere: { index: "projectId", value: projectId } },
  { store: "versions", deleteWhere: { index: "projectId", value: projectId } },
  { store: "artifacts", deleteWhere: { index: "projectId", value: projectId } },
  // recovery snapshots, artifact slots and the recent entry all carry projectId
  { store: "meta", deleteWhere: { index: "projectId", value: projectId } },
];

/**
 * Permanently delete a project with its documents, versions, artifacts, recovery snapshots and
 * recent entry, in one atomic batch. Only an archived project can be deleted (the UI also asks
 * for the name to be typed). The cascade runs inside the same transaction as the revision check,
 * so a record written by another tab cannot be left behind as an orphan.
 */
export async function removeProject(
  provider: StorageProvider,
  id: string,
  expectedRevision?: number,
): Promise<void> {
  const p = await requireProject(provider, id);
  if (p.status !== "archived")
    throw new WorkspaceError("invalid", "archive the project before deleting it");
  const ok = await provider.batch([
    { store: "projects", key: id, delete: true, expectedRevision: expectedRevision ?? p.revision },
    ...projectCascade(id),
  ]);
  if (!ok) throw new WorkspaceError("conflict", `project ${id} changed; deletion cancelled`);
}

/**
 * Record that a project was opened: `lastOpenedAt` and the recent-list entry. Retries a few times
 * on concurrent project edits (only `lastOpenedAt` changes, so a retry cannot lose user data).
 */
export async function touchOpened(
  provider: StorageProvider,
  id: string,
  env: WorkspaceEnv = defaultEnv,
): Promise<ProjectRecord> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const p = await requireProject(provider, id);
    const openedAt = env.now();
    const { revision, ...rest } = p;
    const next = { ...rest, schemaVersion: WORKSPACE_SCHEMA_VERSION, lastOpenedAt: openedAt };
    const recent: Omit<RecentMeta, "revision"> = {
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      projectId: id,
      openedAt,
    };
    const ok = await provider.batch([
      { store: "projects", key: id, value: next, expectedRevision: revision },
      { store: "meta", key: metaKeys.recent(id), value: recent },
    ]);
    if (ok) return { ...next, revision: revision + 1 } as ProjectRecord;
  }
  throw new WorkspaceError("conflict", `project ${id} keeps changing`);
}

/** Recently opened projects, newest first (archived ones excluded unless asked). */
export async function recentProjects(
  provider: StorageProvider,
  options: { limit?: number; includeArchived?: boolean } = {},
): Promise<ProjectRecord[]> {
  const entries = (await provider.getAll<RecentMeta>("meta", prefixRange(metaKeys.recentPrefix)))
    .slice()
    .sort((a, b) => byString(b.openedAt, a.openedAt));
  const out: ProjectRecord[] = [];
  for (const e of entries) {
    if (out.length >= (options.limit ?? PROJECT_LIMITS.recent)) break;
    const p = await readRecord(provider, "projects", e.projectId);
    if (p && (options.includeArchived || p.status === "active")) out.push(p);
  }
  return out;
}

export interface DuplicateProjectOptions {
  name?: string;
  /** Copy version history too (default false: the copy starts with no history). */
  includeVersions?: boolean;
}

/**
 * Deep copy of a project: documents and artifacts (and optionally versions) get new ids; every
 * internal reference (document ids, version parents, current version, artifact slots, proposal
 * version ids) is remapped. Written in one atomic batch.
 */
export async function duplicateProject(
  provider: StorageProvider,
  id: string,
  options: DuplicateProjectOptions = {},
  env: WorkspaceEnv = defaultEnv,
): Promise<ProjectRecord> {
  const src = await requireProject(provider, id);
  const [docs, allVersions, artifacts] = await Promise.all([
    readByIndex(provider, "documents", "projectId", id),
    readByIndex(provider, "versions", "projectId", id),
    readByIndex(provider, "artifacts", "projectId", id),
  ]);
  const versions: VersionRecord[] = options.includeVersions ? allVersions : [];
  const droppedVersions = new Set(options.includeVersions ? [] : allVersions.map((v) => v.id));
  const now = env.now();
  const pid = env.id("p");
  const docIds = new Map(docs.map((d) => [d.id, env.id("d")]));
  const verIds = new Map(versions.map((v) => [v.id, env.id("v")]));
  const mapVer = (v: string | null | undefined): string | null =>
    v ? (verIds.get(v) ?? null) : null;
  // every id a payload may reference: project, documents, versions (when copied)
  const idMap = new Map<string, string>([[id, pid], ...docIds, ...verIds]);
  const remapPayload = (payload: unknown): unknown =>
    nullifyStrings(remapStrings(payload, idMap), droppedVersions);
  const strip = <T extends { revision: number }>(r: T): Omit<T, "revision"> => {
    const rest = withoutRevision(r);
    return rest;
  };

  const project: Omit<ProjectRecord, "revision"> = {
    ...strip(src),
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    id: pid,
    name: cleanText(
      options.name ?? `${src.name} (copy)`.slice(0, PROJECT_LIMITS.name),
      "name",
      1,
      PROJECT_LIMITS.name,
    ),
    status: "active",
    createdAt: now,
    updatedAt: now,
    lastOpenedAt: null,
    documentCount: docs.length,
  };
  const writes: BatchWrite[] = [
    { store: "projects", key: pid, value: project, expectedRevision: 0 },
  ];
  for (const d of docs) {
    const nd: Omit<DocumentRecord, "revision"> = {
      ...strip(d),
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      id: docIds.get(d.id)!,
      projectId: pid,
      currentVersionId: mapVer(d.currentVersionId),
      lastOpenedAt: null,
    };
    writes.push({ store: "documents", key: nd.id, value: nd, expectedRevision: 0 });
  }
  for (const v of versions) {
    const nv: Omit<VersionRecord, "revision"> = {
      ...strip(v),
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      id: verIds.get(v.id)!,
      projectId: pid,
      documentId: docIds.get(v.documentId) ?? v.documentId,
      parentVersionId: mapVer(v.parentVersionId),
    };
    delete nv.restore;
    const from = mapVer(v.restore?.restoredFromVersionId);
    if (v.restore && from) {
      const pre = mapVer(v.restore.preRestoreVersionId);
      nv.restore = {
        role: v.restore.role,
        restoredFromVersionId: from,
        ...(pre ? { preRestoreVersionId: pre } : {}),
      };
    }
    if (!docIds.has(v.documentId)) continue; // orphan version: not copied
    writes.push({ store: "versions", key: nv.id, value: nv, expectedRevision: 0 });
  }
  for (const a of artifacts) {
    if (a.documentId !== null && !docIds.has(a.documentId)) continue;
    const documentId = a.documentId === null ? null : docIds.get(a.documentId)!;
    const na: Omit<ArtifactRecord, "revision"> = {
      ...strip(a),
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      id: env.id("a"),
      projectId: pid,
      documentId,
      createdAt: now,
      updatedAt: now,
      payload: remapPayload(a.payload),
    };
    const slot: Omit<ArtifactSlotMeta, "revision"> = {
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      projectId: pid,
      documentId,
      kind: a.kind,
      artifactId: na.id,
    };
    writes.push(
      { store: "artifacts", key: na.id, value: na, expectedRevision: 0 },
      {
        store: "meta",
        key: metaKeys.artifactSlot(pid, documentId, a.kind),
        value: slot,
        expectedRevision: 0,
      },
    );
  }
  if (!(await provider.batch(writes)))
    throw new WorkspaceError("conflict", "duplicate failed: id collision");
  return { ...project, revision: 1 };
}

/** Replace strings in `drop` (ids of versions that were not copied) by null. */
function nullifyStrings(value: unknown, drop: ReadonlySet<string>): unknown {
  if (drop.size === 0) return value;
  if (typeof value === "string") return drop.has(value) ? null : value;
  if (Array.isArray(value)) return value.map((v) => nullifyStrings(v, drop));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = nullifyStrings(v, drop);
    return out;
  }
  return value;
}
