import type { IndexName, RecordOf, StoreName } from "./db-schema.ts";
import { INDEXES, isStoreName, migrateRecord } from "./db-schema.ts";

export type WorkspaceErrorCode = "unavailable" | "quota" | "conflict" | "not-found" | "invalid";

/** The only error type the workspace throws on purpose. `cause` keeps the underlying error. */
export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;
  constructor(code: WorkspaceErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "WorkspaceError";
    this.code = code;
  }
}

export const isWorkspaceError = (e: unknown, code?: WorkspaceErrorCode): e is WorkspaceError =>
  e instanceof WorkspaceError && (code === undefined || e.code === code);

/** A stored value: a plain object; the provider owns its `revision` field. */
export type StoredRecord = Record<string, unknown> & { revision: number };

/** One write of an atomic batch. */
export type BatchWrite =
  | {
      store: StoreName;
      key: string;
      value: object;
      /** `0` = must not exist yet; any other number must equal the stored revision. */
      expectedRevision?: number;
    }
  | { store: StoreName; key: string; delete: true; expectedRevision?: number }
  | {
      /** Delete every record whose `index` field equals `value` (cascade), in the same transaction. */
      store: StoreName;
      deleteWhere: { index: IndexName; value: string };
    };

/** Inclusive key range. */
export interface KeyRange {
  from?: string;
  to?: string;
}

/**
 * Storage provider (contract sections 3 and 10).
 *
 * - Revisions are owned by the provider: `put` ignores `value.revision`, stores
 *   `currentRevision + 1` (1 for a new key) and returns the stored revision, or `false` when
 *   `expectedRevision` is given and differs from the stored revision (`0` = must not exist).
 * - `batch` is atomic: all writes apply or none do. A conflict on any write returns `false`.
 * - Values are isolated: the caller's object is never stored by reference and reads return
 *   copies.
 * - Store names are fixed (`STORES`); an unknown store raises `WorkspaceError("invalid")`.
 *
 * `getAll` and `getByIndex` extend the minimal section 3 interface so lists are read in one
 * transaction instead of one `get` per key.
 */
export interface StorageProvider {
  readonly kind: "indexeddb" | "memory";
  get<T extends object = StoredRecord>(store: StoreName, key: string): Promise<T | undefined>;
  put(
    store: StoreName,
    key: string,
    value: object,
    expectedRevision?: number,
  ): Promise<number | false>;
  delete(store: StoreName, key: string): Promise<void>;
  /** Keys in lexicographic (UTF-16 code unit) order. */
  keys(store: StoreName, range?: KeyRange): Promise<string[]>;
  /** Values in key order. */
  getAll<T extends object = StoredRecord>(store: StoreName, range?: KeyRange): Promise<T[]>;
  /** Values whose indexed field equals `value`, in key order. */
  getByIndex<T extends object = StoredRecord>(
    store: StoreName,
    index: IndexName,
    value: string,
  ): Promise<T[]>;
  batch(writes: readonly BatchWrite[]): Promise<boolean>;
  /** As `batch`, returning the stored revision of each write (0 for deletes) or `false`. */
  batchRevisions(writes: readonly BatchWrite[]): Promise<number[] | false>;
  close(): void;
}

// ---- helpers shared by both providers -----------------------------------------------------------

export function assertStore(store: unknown): asserts store is StoreName {
  if (!isStoreName(store)) throw new WorkspaceError("invalid", `unknown store ${String(store)}`);
}

export function assertKey(key: unknown): asserts key is string {
  if (typeof key !== "string" || key.length === 0 || key.length > 512)
    throw new WorkspaceError("invalid", "key must be a non-empty string of at most 512 characters");
}

export function assertIndex(store: StoreName, index: unknown): asserts index is IndexName {
  if (!(INDEXES[store] as readonly unknown[]).includes(index))
    throw new WorkspaceError("invalid", `store ${store} has no index ${String(index)}`);
}

export function assertExpected(expected: unknown): void {
  if (expected === undefined) return;
  if (typeof expected !== "number" || !Number.isInteger(expected) || expected < 0)
    throw new WorkspaceError("invalid", "expectedRevision must be a non-negative integer");
}

export function assertPlainObject(value: unknown): asserts value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new WorkspaceError("invalid", "stored values must be plain objects");
}

/** Revision currently stored in `existing` (0 when absent). */
export const revisionOf = (existing: unknown): number =>
  existing !== undefined &&
  existing !== null &&
  typeof (existing as { revision?: unknown }).revision === "number"
    ? (existing as { revision: number }).revision
    : 0;

export const conflicts = (existing: unknown, expected: number | undefined): boolean =>
  expected !== undefined && revisionOf(existing) !== expected;

/** Validate the shape of a batch before any provider starts a transaction. */
export function assertBatch(writes: readonly BatchWrite[]): void {
  if (!Array.isArray(writes)) throw new WorkspaceError("invalid", "batch must be an array");
  for (const w of writes) {
    assertStore(w.store);
    if ("deleteWhere" in w) {
      assertIndex(w.store, w.deleteWhere.index);
      if (typeof w.deleteWhere.value !== "string" || w.deleteWhere.value.length === 0)
        throw new WorkspaceError("invalid", "deleteWhere value must be a non-empty string");
      continue;
    }
    assertKey(w.key);
    assertExpected(w.expectedRevision);
    if (!("delete" in w)) assertPlainObject(w.value);
  }
}

// ---- typed, lazily migrated reads -----------------------------------------------------------------

/**
 * Upgrade a loaded record to the current record version (lazy migration, `db-schema.ts`). A
 * record written by a newer build raises `WorkspaceError("invalid")`: it is refused, never
 * rewritten with fields this build does not know.
 */
export function upgradeRecord<S extends StoreName>(store: S, raw: unknown): RecordOf[S] {
  const m = migrateRecord(store, raw);
  if (!m.ok) throw new WorkspaceError("invalid", m.message);
  return m.record as unknown as RecordOf[S];
}

export async function readRecord<S extends StoreName>(
  provider: StorageProvider,
  store: S,
  key: string,
): Promise<RecordOf[S] | undefined> {
  const raw = await provider.get(store, key);
  return raw === undefined ? undefined : upgradeRecord(store, raw);
}

export async function readByIndex<S extends StoreName>(
  provider: StorageProvider,
  store: S,
  index: IndexName,
  value: string,
): Promise<Array<RecordOf[S]>> {
  return (await provider.getByIndex(store, index, value)).map((r) => upgradeRecord(store, r));
}

export async function readAll<S extends StoreName>(
  provider: StorageProvider,
  store: S,
  range?: KeyRange,
): Promise<Array<RecordOf[S]>> {
  return (await provider.getAll(store, range)).map((r) => upgradeRecord(store, r));
}

/** A copy of a stored record without its provider-owned `revision`. */
export function withoutRevision<T extends { revision: number }>(record: T): Omit<T, "revision"> {
  const out: Partial<T> = { ...record };
  delete out.revision;
  return out as Omit<T, "revision">;
}
