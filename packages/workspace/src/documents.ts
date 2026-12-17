import { parseCanonical, type CanonicalDocument } from "@archflow/canonical-model";
import {
  WORKSPACE_SCHEMA_VERSION,
  type ArchitectureType,
  type DocumentRecord,
  type ProjectRecord,
} from "./db-schema.ts";
import { forbiddenKeyPath } from "./hash.ts";
import { assertId, defaultEnv, type WorkspaceEnv } from "./ids.ts";
import { PROJECT_LIMITS, cleanText, requireProject } from "./projects.ts";
import {
  WorkspaceError,
  withoutRevision,
  readByIndex,
  readRecord,
  type BatchWrite,
  type StorageProvider,
} from "./provider.ts";

/**
 * The write gate for canonical documents (contract 10.4): migrate older minors, validate, and
 * return `result.value` (the normalised document). `parseCanonical` never throws; any error
 * raises `WorkspaceError("invalid")` naming the first error codes.
 */
export function prepareCanonical(input: unknown): CanonicalDocument {
  const r = parseCanonical(input);
  if (!r.ok) {
    const codes = r.errors
      .slice(0, 3)
      .map((e) => `${e.code}${e.path ? ` at ${e.path}` : ""}`)
      .join("; ");
    throw new WorkspaceError("invalid", `canonical document rejected: ${codes}`);
  }
  // Node `config` and provenance `attrs` are free-form records: refuse the keys import refuses,
  // so a stored document can always be exported and imported again.
  const bad = forbiddenKeyPath(r.value);
  if (bad)
    throw new WorkspaceError("invalid", `canonical document rejected: forbidden key at ${bad}`);
  return r.value;
}

/** `"aws"` when any group kind or node service is an AWS one, else `"canonical"`. */
export function detectArchitectureType(doc: CanonicalDocument): ArchitectureType {
  const d = doc.diagram;
  if ((d.groups ?? []).some((g) => g.kind?.startsWith("aws.") === true)) return "aws";
  if (d.nodes.some((n) => n.service?.startsWith("aws.") === true)) return "aws";
  return "canonical";
}

export const summarize = (doc: CanonicalDocument): DocumentRecord["sourceSummary"] => ({
  nodeCount: doc.diagram.nodes.length,
  edgeCount: doc.diagram.edges.length,
});

export interface CreateDocumentInput {
  name: string;
  canonical: unknown;
  /** Default: `detectArchitectureType`. */
  architectureType?: ArchitectureType;
}

const PROJECT_RETRIES = 4;

/** Archived projects are read only: every write to them is refused. */
export function assertWritable(p: ProjectRecord): void {
  if (p.status !== "active")
    throw new WorkspaceError("invalid", "the project is archived; unarchive it to edit");
}

const projectWith = (
  p: ProjectRecord,
  change: Partial<ProjectRecord>,
): Omit<ProjectRecord, "revision"> => {
  const rest = withoutRevision(p);
  return { ...rest, ...change, schemaVersion: WORKSPACE_SCHEMA_VERSION };
};

/**
 * Create a document and increment the project's `documentCount` in one atomic batch. A
 * concurrent project change only retries the batch (the count is re-read); it is never lost.
 */
export async function createDocument(
  provider: StorageProvider,
  projectId: string,
  input: CreateDocumentInput,
  env: WorkspaceEnv = defaultEnv,
): Promise<DocumentRecord> {
  assertId(projectId, "p");
  const name = cleanText(input.name, "name", 1, PROJECT_LIMITS.name);
  const canonical = prepareCanonical(input.canonical);
  const architectureType = input.architectureType ?? detectArchitectureType(canonical);
  if (architectureType !== "aws" && architectureType !== "canonical")
    throw new WorkspaceError("invalid", "unknown architecture type");
  const now = env.now();
  const doc: Omit<DocumentRecord, "revision"> = {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    id: env.id("d"),
    projectId,
    name,
    architectureType,
    canonical,
    sourceSummary: summarize(canonical),
    createdAt: now,
    updatedAt: now,
    lastOpenedAt: null,
    currentVersionId: null,
  };
  for (let attempt = 0; attempt < PROJECT_RETRIES; attempt++) {
    const p = await requireProject(provider, projectId);
    assertWritable(p);
    const ok = await provider.batch([
      { store: "documents", key: doc.id, value: doc, expectedRevision: 0 },
      {
        store: "projects",
        key: projectId,
        value: projectWith(p, { documentCount: p.documentCount + 1, updatedAt: now }),
        expectedRevision: p.revision,
      },
    ]);
    if (ok) return { ...doc, revision: 1 };
  }
  throw new WorkspaceError("conflict", `project ${projectId} keeps changing`);
}

export async function getDocument(
  provider: StorageProvider,
  id: string,
): Promise<DocumentRecord | undefined> {
  assertId(id, "d");
  return readRecord(provider, "documents", id);
}

export async function requireDocument(
  provider: StorageProvider,
  id: string,
): Promise<DocumentRecord> {
  const d = await getDocument(provider, id);
  if (!d) throw new WorkspaceError("not-found", `document ${id} not found`);
  return d;
}

/** Documents of a project, most recently updated first. */
export async function listDocuments(
  provider: StorageProvider,
  projectId: string,
): Promise<DocumentRecord[]> {
  assertId(projectId, "p");
  const docs = await readByIndex(provider, "documents", "projectId", projectId);
  return docs.sort((a, b) =>
    a.updatedAt !== b.updatedAt ? (a.updatedAt < b.updatedAt ? 1 : -1) : a.id < b.id ? -1 : 1,
  );
}

export interface SaveDocumentInput {
  canonical: unknown;
  name?: string;
  /** Set by version history (`versions.ts`). */
  currentVersionId?: string | null;
}

/**
 * Save a document with optimistic concurrency: `expectedRevision` is the revision the editor
 * loaded. A different stored revision (another tab saved) raises `WorkspaceError("conflict")`
 * and stores nothing; autosave then shows the conflict and keeps the user's copy.
 */
export async function saveDocument(
  provider: StorageProvider,
  id: string,
  input: SaveDocumentInput,
  expectedRevision: number,
  env: WorkspaceEnv = defaultEnv,
): Promise<DocumentRecord> {
  if (!Number.isInteger(expectedRevision) || expectedRevision < 1)
    throw new WorkspaceError("invalid", "expectedRevision must be a positive integer");
  const canonical = prepareCanonical(input.canonical);
  const name =
    input.name === undefined ? undefined : cleanText(input.name, "name", 1, PROJECT_LIMITS.name);
  if (input.currentVersionId != null) assertId(input.currentVersionId, "v");
  const current = await requireDocument(provider, id);
  if (current.revision !== expectedRevision)
    throw new WorkspaceError("conflict", `document ${id} changed (revision ${current.revision})`);
  const project = await requireProject(provider, current.projectId);
  assertWritable(project);
  const rest = withoutRevision(current);
  const next: Omit<DocumentRecord, "revision"> = {
    ...rest,
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    canonical,
    sourceSummary: summarize(canonical),
    updatedAt: env.now(),
    ...(name !== undefined ? { name } : {}),
    ...(input.currentVersionId !== undefined ? { currentVersionId: input.currentVersionId } : {}),
  };
  const rev = await provider.put("documents", id, next, expectedRevision);
  if (rev === false) throw new WorkspaceError("conflict", `document ${id} changed concurrently`);
  await touchProjectUpdated(provider, current.projectId, next.updatedAt);
  return { ...next, revision: rev };
}

/** Best effort: bump the project's `updatedAt` without ever overwriting a concurrent change. */
async function touchProjectUpdated(
  provider: StorageProvider,
  projectId: string,
  at: string,
): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const p = await readRecord(provider, "projects", projectId);
    if (!p || p.updatedAt >= at) return;
    if (
      (await provider.put("projects", projectId, projectWith(p, { updatedAt: at }), p.revision)) !==
      false
    )
      return;
  }
}

export async function renameDocument(
  provider: StorageProvider,
  id: string,
  name: string,
  expectedRevision?: number,
  env: WorkspaceEnv = defaultEnv,
): Promise<DocumentRecord> {
  const clean = cleanText(name, "name", 1, PROJECT_LIMITS.name);
  const current = await requireDocument(provider, id);
  const expected = expectedRevision ?? current.revision;
  if (current.revision !== expected)
    throw new WorkspaceError("conflict", `document ${id} changed (revision ${current.revision})`);
  assertWritable(await requireProject(provider, current.projectId));
  const rest = withoutRevision(current);
  const next = {
    ...rest,
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    name: clean,
    updatedAt: env.now(),
  } as Omit<DocumentRecord, "revision">;
  const rev = await provider.put("documents", id, next, expected);
  if (rev === false) throw new WorkspaceError("conflict", `document ${id} changed concurrently`);
  return { ...next, revision: rev };
}

/** Writes that delete a document's versions, artifacts, artifact slots and recovery snapshot. */
export const documentCascade = (documentId: string): BatchWrite[] => [
  { store: "versions", deleteWhere: { index: "documentId", value: documentId } },
  { store: "artifacts", deleteWhere: { index: "documentId", value: documentId } },
  { store: "meta", deleteWhere: { index: "documentId", value: documentId } },
];

/**
 * Delete a document with its versions, artifacts and recovery snapshot, and decrement the
 * project's `documentCount`, in one atomic batch.
 */
export async function removeDocument(
  provider: StorageProvider,
  id: string,
  expectedRevision?: number,
  env: WorkspaceEnv = defaultEnv,
): Promise<void> {
  for (let attempt = 0; attempt < PROJECT_RETRIES; attempt++) {
    const doc = await requireDocument(provider, id);
    const expected = expectedRevision ?? doc.revision;
    if (doc.revision !== expected)
      throw new WorkspaceError("conflict", `document ${id} changed (revision ${doc.revision})`);
    const p = await requireProject(provider, doc.projectId);
    assertWritable(p);
    const ok = await provider.batch([
      { store: "documents", key: id, delete: true, expectedRevision: expected },
      ...documentCascade(id),
      {
        store: "projects",
        key: p.id,
        value: projectWith(p, {
          documentCount: Math.max(0, p.documentCount - 1),
          updatedAt: env.now(),
        }),
        expectedRevision: p.revision,
      },
    ]);
    if (ok) return;
  }
  throw new WorkspaceError("conflict", `document ${id} or its project keeps changing`);
}
