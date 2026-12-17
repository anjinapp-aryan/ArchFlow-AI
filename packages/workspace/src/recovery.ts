import {
  WORKSPACE_SCHEMA_VERSION,
  metaKeys,
  type DocumentRecord,
  type RecoverySnapshot,
} from "./db-schema.ts";
import { assertWritable, prepareCanonical, requireDocument } from "./documents.ts";
import { requireProject } from "./projects.ts";
import { canonicalJSON } from "./hash.ts";
import { assertId, defaultEnv, type WorkspaceEnv } from "./ids.ts";
import { upgradeRecord, type StorageProvider } from "./provider.ts";

/**
 * Recovery snapshots (contract section 5): `meta/recovery/<documentId>` holds the editor's
 * unsaved state, written every 30 s while dirty. A snapshot is only ever offered to the user
 * (`shouldOfferRecovery`); it is never applied automatically. Saving the document clears it.
 */
export async function writeRecovery(
  provider: StorageProvider,
  documentId: string,
  canonical: unknown,
  options: { baseRevision?: number | null } = {},
  env: WorkspaceEnv = defaultEnv,
): Promise<RecoverySnapshot> {
  assertId(documentId, "d");
  const value = prepareCanonical(canonical);
  const doc = await requireDocument(provider, documentId);
  assertWritable(await requireProject(provider, doc.projectId));
  const snap: Omit<RecoverySnapshot, "revision"> = {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    projectId: doc.projectId,
    documentId,
    savedAt: env.now(),
    baseRevision: options.baseRevision ?? doc.revision,
    canonical: value,
  };
  const rev = await provider.put("meta", metaKeys.recovery(documentId), snap);
  return { ...snap, revision: rev === false ? 0 : rev };
}

export async function readRecovery(
  provider: StorageProvider,
  documentId: string,
): Promise<RecoverySnapshot | undefined> {
  assertId(documentId, "d");
  const raw = await provider.get("meta", metaKeys.recovery(documentId));
  return raw === undefined ? undefined : (upgradeRecord("meta", raw) as RecoverySnapshot);
}

export async function clearRecovery(provider: StorageProvider, documentId: string): Promise<void> {
  assertId(documentId, "d");
  await provider.delete("meta", metaKeys.recovery(documentId));
}

/**
 * True when the snapshot is newer than the stored document and differs from it: the UI then
 * offers "Restore unsaved changes" (or discard). Never applied without the user's choice.
 */
export function shouldOfferRecovery(
  snapshot: RecoverySnapshot | undefined,
  doc: DocumentRecord,
): boolean {
  if (!snapshot || snapshot.documentId !== doc.id) return false;
  if (snapshot.savedAt <= doc.updatedAt) return false;
  return canonicalJSON(snapshot.canonical) !== canonicalJSON(doc.canonical);
}
