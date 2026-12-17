import {
  CANONICAL_SCHEMA_ID,
  CANONICAL_SCHEMA_MAJOR,
  CANONICAL_SCHEMA_MINOR,
  parseCanonical,
} from "@archflow/canonical-model";
import * as z from "zod/mini";
import { ARTIFACT_LIMITS, validateArtifactPayload } from "./artifacts.ts";
import {
  ARTIFACT_KINDS,
  WORKSPACE_SCHEMA_VERSION,
  metaKeys,
  type ArtifactRecord,
  type ArtifactSlotMeta,
  type DocumentRecord,
  type ProjectRecord,
} from "./db-schema.ts";
import { hashCanonical, jsonSafetyIssue, remapStrings } from "./hash.ts";
import { defaultEnv, type WorkspaceEnv } from "./ids.ts";
import { PROJECT_LIMITS } from "./projects.ts";
import {
  WorkspaceError,
  readByIndex,
  readRecord,
  type BatchWrite,
  type StorageProvider,
} from "./provider.ts";
import { VERSION_SOURCES, requireId, type StoredVersion } from "./versions.ts";

/**
 * Project export and import (Phase 6 contract sections 7 and 10.12).
 *
 * A bundle is plain JSON with a SHA-256 over the canonical JSON of its content. The hash detects
 * corruption only; it is not tamper protection, so an import always re-validates the bundle
 * shape (closed schemas, limits), every canonical document and every version hash, and the
 * references between records. Existing records always win: every write uses
 * `expectedRevision: 0`, so an import can never overwrite anything.
 */

export const BUNDLE_SCHEMA = "archflow/project-bundle@1";
/**
 * `maxBytes` must cover what `exportProject` produces for real projects, or a backup cannot be
 * restored: one document at the canonical maximum (500 nodes, 1500 edges) with the default
 * 50-version history exports to about 25 MB of indented JSON (measured in
 * reliability-backup.test.ts). 64 MB keeps a bound on hostile files while covering a few such
 * documents.
 */
export const BUNDLE_LIMITS = {
  maxBytes: 64 * 1024 * 1024,
  maxDocuments: 200,
  maxVersions: 5000,
  maxArtifacts: 2000,
  maxErrors: 50,
  /**
   * Nesting allowed in a bundle: an artifact payload may be nested `ARTIFACT_LIMITS.maxDepth`
   * levels and sits at most 5 levels deep in the bundle (versions[] > version > artifacts >
   * kind > payload), so every artifact that can be stored can be exported and imported again.
   */
  maxDepth: ARTIFACT_LIMITS.maxDepth + 8,
} as const;
const IMPORTED_SUFFIX = " (imported)";

export interface BundleMeta {
  app: "archflow";
  workspaceSchemaVersion: number;
  canonicalSchema: { id: string; major: number; minor: number };
}

export interface ProjectBundle {
  schema: typeof BUNDLE_SCHEMA;
  exportedAt: string;
  meta: BundleMeta;
  project: ProjectRecord;
  documents: DocumentRecord[];
  versions: StoredVersion[];
  artifacts: ArtifactRecord[];
  integrity: { algorithm: "sha256"; contentHash: string };
}

export type ImportMode = "copy" | "merge";

export interface ImportConflict {
  store: "projects" | "documents" | "versions" | "artifacts";
  id: string;
  name?: string;
}

export interface ImportPreview {
  ok: boolean;
  projectId: string | null;
  projectName: string | null;
  documentCount: number;
  versionCount: number;
  artifactCount: number;
  /** Ids that already exist in this workspace (they always win). */
  conflicts: ImportConflict[];
  projectExists: boolean;
  /** Documents a "merge" import would add. */
  mergeableDocumentCount: number;
  errors: string[];
}

// --- schema -----------------------------------------------------------------------------------

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const iso = z.string().check(z.regex(ISO));
const idOf = (prefix: string) =>
  z.string().check(z.regex(new RegExp(`^${prefix}_[0-9A-HJKMNP-TV-Z]{22}$`)));
const hex64 = z.string().check(z.regex(/^[0-9a-f]{64}$/));
const count = z.int().check(z.gte(0));
const revision = z.int().check(z.gte(1));
const text = (min: number, max: number) => z.string().check(z.minLength(min), z.maxLength(max));

const ProjectSchema = z.strictObject({
  schemaVersion: z.literal(1),
  revision,
  id: idOf("p"),
  name: text(1, PROJECT_LIMITS.name),
  description: text(0, PROJECT_LIMITS.description),
  workspace: text(1, PROJECT_LIMITS.workspace),
  owner: z.literal("local"),
  status: z.enum(["active", "archived"]),
  favorite: z.boolean(),
  createdAt: iso,
  updatedAt: iso,
  lastOpenedAt: z.nullable(iso),
  documentCount: count,
});

const DocumentSchema = z.strictObject({
  schemaVersion: z.literal(1),
  revision,
  id: idOf("d"),
  projectId: idOf("p"),
  name: text(1, PROJECT_LIMITS.name),
  architectureType: z.enum(["canonical", "aws"]),
  canonical: z.unknown(),
  sourceSummary: z.strictObject({ nodeCount: count, edgeCount: count }),
  createdAt: iso,
  updatedAt: iso,
  lastOpenedAt: z.nullable(iso),
  currentVersionId: z.nullable(idOf("v")),
});

const VersionSchema = z.strictObject({
  schemaVersion: z.literal(1),
  revision,
  id: idOf("v"),
  projectId: idOf("p"),
  documentId: idOf("d"),
  createdAt: iso,
  summary: text(0, 200),
  source: z.enum(VERSION_SOURCES as [StoredVersion["source"], ...StoredVersion["source"][]]),
  parentVersionId: z.nullable(idOf("v")),
  contentHash: hex64,
  canonical: z.unknown(),
  seq: z.optional(z.int().check(z.gte(1))),
  updatedAt: z.optional(iso),
  author: z.optional(text(0, 120)),
  aiProposalId: z.optional(z.string().check(z.regex(/^[A-Za-z0-9_.:-]{1,64}$/))),
  artifacts: z.optional(
    z.strictObject({ requirements: z.optional(z.unknown()), adrs: z.optional(z.unknown()) }),
  ),
  restore: z.optional(
    z.strictObject({
      role: z.enum(["pre-restore", "result"]),
      restoredFromVersionId: idOf("v"),
      preRestoreVersionId: z.optional(idOf("v")),
    }),
  ),
});

const ArtifactSchema = z.strictObject({
  schemaVersion: z.literal(1),
  revision,
  id: idOf("a"),
  projectId: idOf("p"),
  documentId: z.nullable(idOf("d")),
  kind: z.enum(ARTIFACT_KINDS),
  createdAt: iso,
  updatedAt: iso,
  payload: z.unknown(),
});

const BundleSchema = z.strictObject({
  schema: z.literal(BUNDLE_SCHEMA),
  exportedAt: iso,
  meta: z.strictObject({
    app: z.literal("archflow"),
    workspaceSchemaVersion: z.int().check(z.gte(1)),
    canonicalSchema: z.strictObject({
      id: z.string().check(z.maxLength(64)),
      major: z.int().check(z.gte(1)),
      minor: z.int().check(z.gte(0)),
    }),
  }),
  project: ProjectSchema,
  documents: z.array(DocumentSchema).check(z.maxLength(BUNDLE_LIMITS.maxDocuments)),
  versions: z.array(VersionSchema).check(z.maxLength(BUNDLE_LIMITS.maxVersions)),
  artifacts: z.array(ArtifactSchema).check(z.maxLength(BUNDLE_LIMITS.maxArtifacts)),
  integrity: z.strictObject({ algorithm: z.literal("sha256"), contentHash: hex64 }),
});

// --- serialization ----------------------------------------------------------------------------

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(rec).sort()) if (rec[k] !== undefined) out[k] = sortKeys(rec[k]);
    return out;
  }
  return value;
}

/** Deterministic file text: sorted keys, two-space indentation, trailing newline. */
export function bundleToJson(bundle: ProjectBundle): string {
  return JSON.stringify(sortKeys(bundle), null, 2) + "\n";
}

const bundleContent = (b: Omit<ProjectBundle, "integrity">): Omit<ProjectBundle, "integrity"> => ({
  schema: b.schema,
  exportedAt: b.exportedAt,
  meta: b.meta,
  project: b.project,
  documents: b.documents,
  versions: b.versions,
  artifacts: b.artifacts,
});

/** Records carry no revision coupling to the exporting browser: every revision becomes 1. */
const detach = <T extends { revision: number }>(r: T): T => ({
  ...structuredClone(r),
  revision: 1,
});
const byId = (a: { id: string }, b: { id: string }): number =>
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

// --- export -----------------------------------------------------------------------------------

/** Export a project with its documents, versions and artifacts as a self-checking bundle. */
export async function exportProject(
  provider: StorageProvider,
  projectId: string,
  env: WorkspaceEnv = defaultEnv,
): Promise<ProjectBundle> {
  requireId(projectId, "p", "project");
  const project = await readRecord(provider, "projects", projectId);
  if (!project) throw new WorkspaceError("not-found", "Project not found.");
  const [documents, versions, artifacts] = await Promise.all([
    readByIndex(provider, "documents", "projectId", projectId),
    readByIndex(provider, "versions", "projectId", projectId),
    readByIndex(provider, "artifacts", "projectId", projectId),
  ]);
  const content: Omit<ProjectBundle, "integrity"> = {
    schema: BUNDLE_SCHEMA,
    exportedAt: env.now(),
    meta: {
      app: "archflow",
      workspaceSchemaVersion: WORKSPACE_SCHEMA_VERSION,
      canonicalSchema: {
        id: CANONICAL_SCHEMA_ID,
        major: CANONICAL_SCHEMA_MAJOR,
        minor: CANONICAL_SCHEMA_MINOR,
      },
    },
    project: { ...detach(project), documentCount: documents.length },
    documents: documents.map(detach).sort(byId),
    versions: (versions as StoredVersion[])
      .map(detach)
      .sort(
        (a, b) =>
          (a.documentId < b.documentId ? -1 : a.documentId > b.documentId ? 1 : 0) ||
          (a.seq ?? 0) - (b.seq ?? 0) ||
          (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0) ||
          byId(a, b),
      ),
    artifacts: artifacts.map(detach).sort(byId),
  };
  return {
    ...content,
    integrity: { algorithm: "sha256", contentHash: await hashCanonical(bundleContent(content)) },
  };
}

// --- validation -------------------------------------------------------------------------------

interface Checked {
  bundle: ProjectBundle | null;
  errors: string[];
}

/** Parse (text or value), check shape, limits, integrity, references, documents and hashes. */
async function checkBundle(input: unknown): Promise<Checked> {
  const errors: string[] = [];
  const fail = (msg: string): Checked => ({ bundle: null, errors: [msg] });
  let value: unknown = input;
  if (typeof input === "string") {
    if (new TextEncoder().encode(input).length > BUNDLE_LIMITS.maxBytes) {
      return fail(`The file is larger than ${BUNDLE_LIMITS.maxBytes / 1048576} MB.`);
    }
    try {
      value = JSON.parse(input) as unknown;
    } catch {
      return fail("The file is not valid JSON.");
    }
  }
  const unsafe = jsonSafetyIssue(value, BUNDLE_LIMITS.maxDepth);
  if (unsafe) return fail(`The bundle is not plain JSON data (${unsafe}).`);
  if (new TextEncoder().encode(JSON.stringify(value)).length > BUNDLE_LIMITS.maxBytes) {
    return fail(`The bundle is larger than ${BUNDLE_LIMITS.maxBytes / 1048576} MB.`);
  }
  if (
    value !== null &&
    typeof value === "object" &&
    (value as { schema?: unknown }).schema !== BUNDLE_SCHEMA
  ) {
    return fail(`Not an ArchFlow project bundle (expected schema "${BUNDLE_SCHEMA}").`);
  }
  const parsed = BundleSchema.safeParse(value);
  if (!parsed.success) {
    return {
      bundle: null,
      errors: parsed.error.issues
        .slice(0, BUNDLE_LIMITS.maxErrors)
        .map((i) => `/${i.path.map(String).join("/")}: ${i.message}`),
    };
  }
  const bundle = parsed.data as unknown as ProjectBundle;
  const { meta } = bundle;
  if (meta.workspaceSchemaVersion > WORKSPACE_SCHEMA_VERSION) {
    errors.push("The bundle was written by a newer ArchFlow (workspace schema).");
  }
  if (
    meta.canonicalSchema.major !== CANONICAL_SCHEMA_MAJOR ||
    meta.canonicalSchema.minor > CANONICAL_SCHEMA_MINOR
  ) {
    errors.push("The bundle uses a newer canonical document schema.");
  }
  const actual = await hashCanonical(bundleContent(bundle));
  if (actual !== bundle.integrity.contentHash) {
    errors.push(
      "Integrity check failed: the bundle content does not match its hash (corrupt or modified).",
    );
  }

  const pid = bundle.project.id;
  const seen = new Set<string>();
  const unique = (id: string): void => {
    if (seen.has(id)) errors.push(`Duplicate id ${id}.`);
    seen.add(id);
  };
  unique(pid);
  const docIds = new Set<string>();
  for (const d of bundle.documents) {
    unique(d.id);
    docIds.add(d.id);
    if (d.projectId !== pid) errors.push(`Document ${d.id} belongs to another project.`);
    const r = parseCanonical(d.canonical);
    if (!r.ok)
      errors.push(`Document ${d.id}: invalid canonical document (${r.errors[0]?.code ?? "?"}).`);
  }
  const versionDoc = new Map<string, string>();
  for (const v of bundle.versions) {
    unique(v.id);
    versionDoc.set(v.id, v.documentId);
    if (v.projectId !== pid) errors.push(`Version ${v.id} belongs to another project.`);
    if (!docIds.has(v.documentId)) errors.push(`Version ${v.id} refers to a missing document.`);
    const r = parseCanonical(v.canonical);
    if (!r.ok)
      errors.push(`Version ${v.id}: invalid canonical document (${r.errors[0]?.code ?? "?"}).`);
    else if ((await hashCanonical(r.value)) !== v.contentHash) {
      errors.push(`Version ${v.id}: content hash mismatch.`);
    }
  }
  for (const d of bundle.documents) {
    if (d.currentVersionId !== null && versionDoc.get(d.currentVersionId) !== d.id) {
      errors.push(`Document ${d.id}: current version is not one of its versions.`);
    }
  }
  const slots = new Set<string>();
  for (const a of bundle.artifacts) {
    unique(a.id);
    if (a.projectId !== pid) errors.push(`Artifact ${a.id} belongs to another project.`);
    if (a.documentId !== null && !docIds.has(a.documentId)) {
      errors.push(`Artifact ${a.id} refers to a missing document.`);
    }
    const slot = `${a.documentId ?? "-"}/${a.kind}`;
    if (slots.has(slot))
      errors.push(`Artifact ${a.id}: more than one ${a.kind} artifact for the same owner.`);
    slots.add(slot);
    try {
      validateArtifactPayload(a.kind, a.payload);
    } catch (e) {
      errors.push(`Artifact ${a.id}: ${e instanceof Error ? e.message : "invalid payload"}.`);
    }
  }
  return { bundle, errors: errors.slice(0, BUNDLE_LIMITS.maxErrors) };
}

interface Existing {
  projects: Set<string>;
  documents: Set<string>;
  versions: Set<string>;
  artifacts: Set<string>;
  meta: Set<string>;
}

async function existingKeys(provider: StorageProvider): Promise<Existing> {
  const [projects, documents, versions, artifacts, meta] = await Promise.all(
    (["projects", "documents", "versions", "artifacts", "meta"] as const).map(
      async (s) => new Set(await provider.keys(s)),
    ),
  );
  return {
    projects: projects!,
    documents: documents!,
    versions: versions!,
    artifacts: artifacts!,
    meta: meta!,
  };
}

function findConflicts(bundle: ProjectBundle, ex: Existing): ImportConflict[] {
  const out: ImportConflict[] = [];
  if (ex.projects.has(bundle.project.id)) {
    out.push({ store: "projects", id: bundle.project.id, name: bundle.project.name });
  }
  for (const d of bundle.documents)
    if (ex.documents.has(d.id)) out.push({ store: "documents", id: d.id, name: d.name });
  for (const v of bundle.versions)
    if (ex.versions.has(v.id)) out.push({ store: "versions", id: v.id });
  for (const a of bundle.artifacts)
    if (ex.artifacts.has(a.id)) out.push({ store: "artifacts", id: a.id });
  return out;
}

/** Documents (with their versions and artifacts) a merge can add without touching existing ids. */
function mergeable(bundle: ProjectBundle, ex: Existing): Set<string> {
  const ok = new Set<string>();
  const pid = bundle.project.id;
  for (const d of bundle.documents) {
    const clash =
      ex.documents.has(d.id) ||
      bundle.versions.some((v) => v.documentId === d.id && ex.versions.has(v.id)) ||
      bundle.artifacts.some(
        (a) =>
          a.documentId === d.id &&
          (ex.artifacts.has(a.id) || ex.meta.has(metaKeys.artifactSlot(pid, d.id, a.kind))),
      );
    if (!clash) ok.add(d.id);
  }
  return ok;
}

/** Validate a bundle (file text or parsed value) and describe what an import would do. */
export async function previewImport(
  provider: StorageProvider,
  input: unknown,
): Promise<ImportPreview> {
  const { bundle, errors } = await checkBundle(input);
  if (!bundle) {
    return {
      ok: false,
      projectId: null,
      projectName: null,
      documentCount: 0,
      versionCount: 0,
      artifactCount: 0,
      conflicts: [],
      projectExists: false,
      mergeableDocumentCount: 0,
      errors,
    };
  }
  const ex = await existingKeys(provider);
  return {
    ok: errors.length === 0,
    projectId: bundle.project.id,
    projectName: bundle.project.name,
    documentCount: bundle.documents.length,
    versionCount: bundle.versions.length,
    artifactCount: bundle.artifacts.length,
    conflicts: findConflicts(bundle, ex),
    projectExists: ex.projects.has(bundle.project.id),
    mergeableDocumentCount: mergeable(bundle, ex).size,
    errors,
  };
}

// --- import -----------------------------------------------------------------------------------

const strip = <T extends { revision: number }>(r: T): Omit<T, "revision"> => {
  const out: Partial<T> = { ...r };
  delete out.revision;
  return out as Omit<T, "revision">;
};

/**
 * Import a bundle. `copy`: every record gets a new id (every reference remapped, including
 * version parents, current versions, restore links and ids inside artifact payloads), and the
 * project is named "<name> (imported)". `merge`: original ids; into the existing project when it
 * exists (only documents whose ids, versions, artifacts and artifact slots are all free), else as
 * a new project. One atomic batch; nothing existing is ever overwritten.
 */
export async function importProject(
  provider: StorageProvider,
  input: unknown,
  mode: ImportMode,
  env: WorkspaceEnv = defaultEnv,
): Promise<ProjectRecord> {
  if (mode !== "copy" && mode !== "merge")
    throw new WorkspaceError("invalid", "Unknown import mode.");
  const { bundle, errors } = await checkBundle(input);
  if (!bundle || errors.length > 0) {
    throw new WorkspaceError("invalid", `Import refused: ${errors.slice(0, 3).join(" ")}`);
  }
  const now = env.now();
  const writes: BatchWrite[] = [];
  const ex = await existingKeys(provider);
  let project: Omit<ProjectRecord, "revision">;
  let projectExpected = 0;
  let include: Set<string>;
  const ids = new Map<string, string>();

  if (mode === "copy") {
    include = new Set(bundle.documents.map((d) => d.id));
    ids.set(bundle.project.id, env.id("p"));
    for (const d of bundle.documents) ids.set(d.id, env.id("d"));
    for (const v of bundle.versions) ids.set(v.id, env.id("v"));
    for (const a of bundle.artifacts) ids.set(a.id, env.id("a"));
    const base = bundle.project.name
      .slice(0, PROJECT_LIMITS.name - IMPORTED_SUFFIX.length)
      .trimEnd();
    project = {
      ...strip(bundle.project),
      id: ids.get(bundle.project.id)!,
      name: base + IMPORTED_SUFFIX,
      status: "active",
      createdAt: now,
      updatedAt: now,
      lastOpenedAt: null,
      documentCount: include.size,
    };
  } else {
    include = mergeable(bundle, ex);
    const existing = ex.projects.has(bundle.project.id)
      ? await readRecord(provider, "projects", bundle.project.id)
      : undefined;
    if (existing) {
      if (existing.status !== "active") {
        throw new WorkspaceError(
          "invalid",
          "The project is archived; unarchive it before merging.",
        );
      }
      projectExpected = existing.revision;
      project = {
        ...strip(existing),
        documentCount: existing.documentCount + include.size,
        updatedAt: now,
      };
    } else {
      project = { ...strip(bundle.project), documentCount: include.size };
    }
  }
  const map = (id: string): string => ids.get(id) ?? id;
  const bundleVersions = new Set(bundle.versions.map((v) => v.id));
  // Merge keeps ids. A version link to a version outside the bundle (pruned) stays as a dangling
  // reference, unless that id names an existing local record: an imported file must never point
  // its history at another project's versions.
  const mapNullable = (id: string | null | undefined): string | null =>
    id == null
      ? null
      : mode === "copy"
        ? (ids.get(id) ?? null)
        : bundleVersions.has(id) || !ex.versions.has(id)
          ? id
          : null;
  const pid = project.id;

  if (mode === "merge" && projectExpected !== 0 && include.size === 0) {
    return (await readRecord(provider, "projects", pid))!; // nothing to add
  }
  writes.push({ store: "projects", key: pid, value: project, expectedRevision: projectExpected });

  for (const d of bundle.documents) {
    if (!include.has(d.id)) continue;
    const canonical = parseCanonical(d.canonical);
    if (!canonical.ok) throw new WorkspaceError("invalid", "Invalid canonical document.");
    const doc: Omit<DocumentRecord, "revision"> = {
      ...strip(d),
      id: map(d.id),
      projectId: pid,
      canonical: canonical.value,
      currentVersionId: mapNullable(d.currentVersionId),
      lastOpenedAt: mode === "copy" ? null : d.lastOpenedAt,
    };
    writes.push({ store: "documents", key: doc.id, value: doc, expectedRevision: 0 });
  }
  for (const v of bundle.versions) {
    if (!include.has(v.documentId)) continue;
    const canonical = parseCanonical(v.canonical);
    if (!canonical.ok) throw new WorkspaceError("invalid", "Invalid canonical document.");
    const version: Omit<StoredVersion, "revision"> = {
      ...strip(v),
      id: map(v.id),
      projectId: pid,
      documentId: map(v.documentId),
      parentVersionId: mapNullable(v.parentVersionId),
      canonical: canonical.value,
      contentHash: await hashCanonical(canonical.value),
    };
    delete version.restore;
    const from = v.restore ? mapNullable(v.restore.restoredFromVersionId) : null;
    if (v.restore && from) {
      // A restore link to a version missing from the bundle (pruned) is dropped in a copy.
      const restore: NonNullable<StoredVersion["restore"]> = {
        role: v.restore.role,
        restoredFromVersionId: from,
      };
      const pre = mapNullable(v.restore.preRestoreVersionId);
      if (pre) restore.preRestoreVersionId = pre;
      version.restore = restore;
    }
    writes.push({ store: "versions", key: version.id, value: version, expectedRevision: 0 });
  }
  for (const a of bundle.artifacts) {
    if (a.documentId !== null && !include.has(a.documentId)) continue;
    const documentId = a.documentId === null ? null : map(a.documentId);
    if (mode === "merge" && a.documentId === null) {
      // Project-level artifact: only when its id and its slot are free.
      if (ex.artifacts.has(a.id) || ex.meta.has(metaKeys.artifactSlot(pid, null, a.kind))) continue;
    }
    const artifact: Omit<ArtifactRecord, "revision"> = {
      ...strip(a),
      id: map(a.id),
      projectId: pid,
      documentId,
      payload: mode === "copy" ? remapStrings(a.payload, ids) : a.payload,
    };
    const slot: Omit<ArtifactSlotMeta, "revision"> = {
      schemaVersion: 1,
      projectId: pid,
      documentId,
      kind: a.kind,
      artifactId: artifact.id,
    };
    writes.push(
      { store: "artifacts", key: artifact.id, value: artifact, expectedRevision: 0 },
      {
        store: "meta",
        key: metaKeys.artifactSlot(pid, documentId, a.kind),
        value: slot,
        expectedRevision: 0,
      },
    );
  }
  if (!(await provider.batch(writes))) {
    throw new WorkspaceError("conflict", "Import cancelled: records changed or ids already exist.");
  }
  const stored = await readRecord(provider, "projects", pid);
  if (!stored) throw new WorkspaceError("unavailable", "Imported project could not be read back.");
  return stored;
}
