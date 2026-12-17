import {
  ARTIFACT_KINDS,
  WORKSPACE_SCHEMA_VERSION,
  metaKeys,
  type ArtifactKind,
  type ArtifactRecord,
  type ArtifactSlotMeta,
} from "./db-schema.ts";
import { assertWritable, requireDocument } from "./documents.ts";
import { canonicalJSON, forbiddenKeyPath } from "./hash.ts";
import { assertId, defaultEnv, isId, type WorkspaceEnv } from "./ids.ts";
import { requireProject } from "./projects.ts";
import {
  WorkspaceError,
  withoutRevision,
  readByIndex,
  readRecord,
  type StorageProvider,
} from "./provider.ts";

/**
 * Typed artifacts (contract 10.6): one record per `(projectId, documentId, kind)`, upserted.
 * Uniqueness across tabs is enforced by a slot record in `meta`
 * (`artifact/<projectId>/<documentId|->/<kind>`) created with `expectedRevision: 0` in the same
 * batch as the artifact, so two tabs cannot both create the same artifact.
 *
 * Payloads are plain JSON (no functions, class instances, non-finite numbers or cycles), at most
 * 512 KB serialized, nested at most 64 levels. Per kind:
 * - `ai-conversation`: `{ messages: Message[] }`, at most 200 messages (oldest dropped by
 *   `appendBounded`).
 * - `ai-proposal`: `{ entries: ProposalEntry[] }`, at most 50 entries: the proposal, its base
 *   version id, approval state and resulting version id.
 * - `simulation`: configuration and summary metrics only (at most 64 KB); run histories, event
 *   traces and timelines are refused (keys `runs`, `history`, `events`, `trace`, `timeline`).
 * - `story`: the story itself lives inside the canonical document (`story`, minor 4) and is not
 *   duplicated; this kind is reserved for presentation settings and refuses `chapters`.
 * - every other kind: any plain JSON object.
 */
export const ARTIFACT_LIMITS = {
  maxBytes: 512 * 1024,
  maxDepth: 64,
  conversationMessages: 200,
  proposalEntries: 50,
  simulationBytes: 64 * 1024,
  messageText: 20_000,
} as const;

export interface ConversationMessage {
  role: "user" | "assistant" | "system";
  text: string;
  at?: string;
}
export interface ConversationPayload {
  messages: ConversationMessage[];
}

export type ProposalState = "pending" | "approved" | "rejected" | "applied";
export interface ProposalEntry {
  id: string;
  proposal: unknown;
  baseVersionId: string | null;
  state: ProposalState;
  resultVersionId: string | null;
  createdAt: string;
  decidedAt?: string | null;
}
export interface ProposalPayload {
  entries: ProposalEntry[];
}

const PROPOSAL_STATES: readonly string[] = ["pending", "approved", "rejected", "applied"];
const ROLES: readonly string[] = ["user", "assistant", "system"];
const SIMULATION_FORBIDDEN = ["runs", "history", "events", "trace", "timeline"];

const invalid = (msg: string): never => {
  throw new WorkspaceError("invalid", `artifact payload: ${msg}`);
};

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function depth(v: unknown, d = 0): number {
  if (d > ARTIFACT_LIMITS.maxDepth) return d;
  if (typeof v !== "object" || v === null) return d;
  let max = d;
  for (const x of Array.isArray(v) ? v : Object.values(v)) {
    max = Math.max(max, depth(x, d + 1));
    if (max > ARTIFACT_LIMITS.maxDepth) break;
  }
  return max;
}

const nullableVersion = (v: unknown, field: string): void => {
  if (v !== null && !isId(v, "v")) invalid(`${field} must be a version id or null`);
};

/** Validate a payload for its kind; returns its serialized size in bytes. */
export function validateArtifactPayload(kind: ArtifactKind, payload: unknown): number {
  if (!(ARTIFACT_KINDS as readonly string[]).includes(kind)) invalid(`unknown kind ${kind}`);
  if (!isObj(payload)) invalid("must be a JSON object");
  if (depth(payload) > ARTIFACT_LIMITS.maxDepth) invalid("nested too deeply");
  const json = canonicalJSON(payload); // throws for anything that is not plain JSON
  // same key rule as import, so every stored artifact can be exported and imported again
  const bad = forbiddenKeyPath(payload);
  if (bad) invalid(`forbidden key at ${bad}`);
  const bytes = new TextEncoder().encode(json).length;
  if (bytes > ARTIFACT_LIMITS.maxBytes) invalid(`larger than ${ARTIFACT_LIMITS.maxBytes} bytes`);
  const p = payload as Record<string, unknown>;
  switch (kind) {
    case "ai-conversation": {
      const m = p.messages;
      if (!Array.isArray(m)) return invalid("messages must be an array");
      if (m.length > ARTIFACT_LIMITS.conversationMessages)
        invalid(`at most ${ARTIFACT_LIMITS.conversationMessages} messages`);
      for (const msg of m) {
        if (!isObj(msg) || !ROLES.includes(msg.role as string)) invalid("message role");
        const text = (msg as Record<string, unknown>).text;
        if (typeof text !== "string" || text.length > ARTIFACT_LIMITS.messageText)
          invalid("message text");
      }
      break;
    }
    case "ai-proposal": {
      const e = p.entries;
      if (!Array.isArray(e)) return invalid("entries must be an array");
      if (e.length > ARTIFACT_LIMITS.proposalEntries)
        invalid(`at most ${ARTIFACT_LIMITS.proposalEntries} entries`);
      for (const entry of e) {
        if (!isObj(entry)) return invalid("entry must be an object");
        if (typeof entry.id !== "string" || entry.id.length === 0 || entry.id.length > 64)
          invalid("entry id");
        if (!PROPOSAL_STATES.includes(entry.state as string)) invalid("entry state");
        nullableVersion(entry.baseVersionId, "baseVersionId");
        nullableVersion(entry.resultVersionId, "resultVersionId");
        if (typeof entry.createdAt !== "string") invalid("entry createdAt");
      }
      break;
    }
    case "simulation":
      if (bytes > ARTIFACT_LIMITS.simulationBytes)
        invalid("simulation artifacts hold configuration and summary metrics only");
      for (const k of SIMULATION_FORBIDDEN)
        if (k in p) invalid(`simulation artifacts do not store "${k}" (run history)`);
      break;
    case "story":
      if ("chapters" in p)
        invalid("the story lives in the canonical document; store presentation settings only");
      break;
    default:
      break;
  }
  return bytes;
}

/** Append to a bounded history, dropping the oldest entries beyond `max`. */
export function appendBounded<T>(list: readonly T[], entry: T, max: number): T[] {
  const next = [...list, entry];
  return next.length > max ? next.slice(next.length - max) : next;
}

export interface PutArtifactInput {
  projectId: string;
  documentId: string | null;
  kind: ArtifactKind;
  payload: unknown;
}

/**
 * Create or replace the artifact for `(projectId, documentId, kind)`. With `expectedRevision`,
 * a concurrent change raises `WorkspaceError("conflict")`; without it the latest write wins for
 * this one record (artifacts are derived state, not the authored document).
 */
export async function putArtifact(
  provider: StorageProvider,
  input: PutArtifactInput,
  options: { expectedRevision?: number } = {},
  env: WorkspaceEnv = defaultEnv,
): Promise<ArtifactRecord> {
  const { projectId, documentId, kind } = input;
  assertId(projectId, "p");
  if (documentId !== null) assertId(documentId, "d");
  validateArtifactPayload(kind, input.payload);
  const project = await requireProject(provider, projectId);
  if (project.status !== "active")
    throw new WorkspaceError("invalid", "the project is archived; unarchive it to edit");
  if (documentId !== null) {
    const doc = await requireDocument(provider, documentId);
    if (doc.projectId !== projectId)
      throw new WorkspaceError("invalid", "document belongs to another project");
  }
  const slotKey = metaKeys.artifactSlot(projectId, documentId, kind);
  for (let attempt = 0; attempt < 4; attempt++) {
    const now = env.now();
    const slot = await provider.get<ArtifactSlotMeta>("meta", slotKey);
    const existing = slot ? await readRecord(provider, "artifacts", slot.artifactId) : undefined;
    if (
      options.expectedRevision !== undefined &&
      (existing?.revision ?? 0) !== options.expectedRevision
    )
      throw new WorkspaceError("conflict", `artifact ${kind} changed`);
    if (slot && existing) {
      const rest = withoutRevision(existing);
      const next: Omit<ArtifactRecord, "revision"> = {
        ...rest,
        schemaVersion: WORKSPACE_SCHEMA_VERSION,
        payload: input.payload,
        updatedAt: now,
      };
      const rev = await provider.put("artifacts", existing.id, next, existing.revision);
      if (rev !== false) return { ...next, revision: rev };
      continue;
    }
    const record: Omit<ArtifactRecord, "revision"> = {
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      id: env.id("a"),
      projectId,
      documentId,
      kind,
      createdAt: now,
      updatedAt: now,
      payload: input.payload,
    };
    const slotValue: Omit<ArtifactSlotMeta, "revision"> = {
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      projectId,
      documentId,
      kind,
      artifactId: record.id,
    };
    const ok = await provider.batch([
      // a stale slot (artifact missing) is replaced; a fresh one must not exist yet
      { store: "meta", key: slotKey, value: slotValue, expectedRevision: slot?.revision ?? 0 },
      { store: "artifacts", key: record.id, value: record, expectedRevision: 0 },
    ]);
    if (ok) return { ...record, revision: 1 };
  }
  throw new WorkspaceError("conflict", `artifact ${kind} keeps changing`);
}

export async function getArtifact(
  provider: StorageProvider,
  projectId: string,
  documentId: string | null,
  kind: ArtifactKind,
): Promise<ArtifactRecord | undefined> {
  assertId(projectId, "p");
  if (documentId !== null) assertId(documentId, "d");
  if (!(ARTIFACT_KINDS as readonly string[]).includes(kind))
    throw new WorkspaceError("invalid", `unknown artifact kind ${kind}`);
  const slot = await provider.get<ArtifactSlotMeta>(
    "meta",
    metaKeys.artifactSlot(projectId, documentId, kind),
  );
  return slot ? readRecord(provider, "artifacts", slot.artifactId) : undefined;
}

/** An artifact by id. With `projectId`, an artifact of another project is reported as absent. */
export async function getArtifactById(
  provider: StorageProvider,
  id: string,
  projectId?: string,
): Promise<ArtifactRecord | undefined> {
  assertId(id, "a");
  if (projectId !== undefined) assertId(projectId, "p");
  const a = await readRecord(provider, "artifacts", id);
  return a && (projectId === undefined || a.projectId === projectId) ? a : undefined;
}

/** Artifacts of a project via the `projectId` index, optionally filtered. */
export async function listArtifacts(
  provider: StorageProvider,
  projectId: string,
  filter: { documentId?: string | null; kind?: ArtifactKind } = {},
): Promise<ArtifactRecord[]> {
  assertId(projectId, "p");
  return (await readByIndex(provider, "artifacts", "projectId", projectId)).filter(
    (a) =>
      (filter.documentId === undefined || a.documentId === filter.documentId) &&
      (filter.kind === undefined || a.kind === filter.kind),
  );
}

/** Delete an artifact and its slot atomically. */
export async function removeArtifact(provider: StorageProvider, id: string): Promise<void> {
  assertId(id, "a");
  const a = await readRecord(provider, "artifacts", id);
  if (!a) return;
  assertWritable(await requireProject(provider, a.projectId));
  const ok = await provider.batch([
    { store: "artifacts", key: id, delete: true, expectedRevision: a.revision },
    { store: "meta", key: metaKeys.artifactSlot(a.projectId, a.documentId, a.kind), delete: true },
  ]);
  if (!ok) throw new WorkspaceError("conflict", `artifact ${id} changed; not deleted`);
}
