import { STORES, type IndexName, type StoreName } from "./db-schema.ts";
import {
  WorkspaceError,
  assertBatch,
  assertExpected,
  assertIndex,
  assertKey,
  assertPlainObject,
  assertStore,
  conflicts,
  revisionOf,
  type BatchWrite,
  type KeyRange,
  type StorageProvider,
  type StoredRecord,
} from "./provider.ts";

export interface MemoryProviderOptions {
  /**
   * Simulated quota in bytes (UTF-16 length of the JSON of all stored values). Unset = unlimited.
   * A write that would exceed it raises `WorkspaceError("quota")`, as IndexedDB does.
   */
  quotaBytes?: number;
}

const clone = <T>(v: T): T => {
  try {
    return structuredClone(v);
  } catch (err) {
    throw new WorkspaceError("invalid", "value cannot be cloned for storage", { cause: err });
  }
};

const inRange = (key: string, range?: KeyRange): boolean =>
  (range?.from === undefined || key >= range.from) && (range?.to === undefined || key <= range.to);

const byKey = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * In-memory provider for tests and for browsers without usable IndexedDB (degraded mode: data is
 * lost on reload, and the UI says so). Same semantics as the IndexedDB provider: provider-owned
 * revisions, all-or-nothing batches, structuredClone isolation in both directions.
 */
export class MemoryProvider implements StorageProvider {
  readonly kind = "memory" as const;
  private data = new Map<StoreName, Map<string, StoredRecord>>(
    STORES.map((s) => [s, new Map<string, StoredRecord>()]),
  );
  private closed = false;
  private readonly quotaBytes: number | undefined;

  constructor(options: MemoryProviderOptions = {}) {
    this.quotaBytes = options.quotaBytes;
  }

  private table(store: StoreName): Map<string, StoredRecord> {
    if (this.closed) throw new WorkspaceError("unavailable", "storage provider is closed");
    assertStore(store);
    return this.data.get(store)!;
  }

  private checkQuota(next: Map<StoreName, Map<string, StoredRecord>>): void {
    if (this.quotaBytes === undefined) return;
    let size = 0;
    for (const t of next.values()) for (const v of t.values()) size += JSON.stringify(v).length;
    if (size > this.quotaBytes) {
      const cause = new Error("simulated QuotaExceededError");
      cause.name = "QuotaExceededError";
      throw new WorkspaceError("quota", "storage quota exceeded", { cause });
    }
  }

  async get<T extends object = StoredRecord>(
    store: StoreName,
    key: string,
  ): Promise<T | undefined> {
    assertKey(key);
    const v = this.table(store).get(key);
    return v === undefined ? undefined : (clone(v) as unknown as T);
  }

  async put(
    store: StoreName,
    key: string,
    value: object,
    expectedRevision?: number,
  ): Promise<number | false> {
    const result = this.applyBatch([{ store, key, value, expectedRevision }]);
    return result === false ? false : result[0]!;
  }

  async delete(store: StoreName, key: string): Promise<void> {
    assertKey(key);
    this.table(store).delete(key);
  }

  async keys(store: StoreName, range?: KeyRange): Promise<string[]> {
    return [...this.table(store).keys()].filter((k) => inRange(k, range)).sort(byKey);
  }

  async getAll<T extends object = StoredRecord>(store: StoreName, range?: KeyRange): Promise<T[]> {
    const t = this.table(store);
    return (await this.keys(store, range)).map((k) => clone(t.get(k)) as unknown as T);
  }

  async getByIndex<T extends object = StoredRecord>(
    store: StoreName,
    index: IndexName,
    value: string,
  ): Promise<T[]> {
    const t = this.table(store);
    assertIndex(store, index);
    return [...t.keys()]
      .sort(byKey)
      .filter((k) => t.get(k)![index] === value)
      .map((k) => clone(t.get(k)) as unknown as T);
  }

  async batch(writes: readonly BatchWrite[]): Promise<boolean> {
    return this.applyBatch(writes) !== false;
  }

  async batchRevisions(writes: readonly BatchWrite[]): Promise<number[] | false> {
    return this.applyBatch(writes);
  }

  close(): void {
    this.closed = true;
  }

  /** All or nothing: writes go to a copy of the touched tables, swapped in only on success. */
  private applyBatch(writes: readonly BatchWrite[]): number[] | false {
    if (this.closed) throw new WorkspaceError("unavailable", "storage provider is closed");
    assertBatch(writes);
    const staged = new Map(this.data);
    const touched = new Set<StoreName>();
    const revisions: number[] = [];
    const tableFor = (s: StoreName): Map<string, StoredRecord> => {
      if (!touched.has(s)) {
        staged.set(s, new Map(this.data.get(s)!));
        touched.add(s);
      }
      return staged.get(s)!;
    };
    for (const w of writes) {
      const t = tableFor(w.store);
      if ("deleteWhere" in w) {
        for (const [k, v] of [...t])
          if (v[w.deleteWhere.index] === w.deleteWhere.value) t.delete(k);
        revisions.push(0);
        continue;
      }
      assertExpected(w.expectedRevision);
      const existing = t.get(w.key);
      if (conflicts(existing, w.expectedRevision)) return false;
      if ("delete" in w) {
        t.delete(w.key);
        revisions.push(0);
        continue;
      }
      assertPlainObject(w.value);
      const rec = clone(w.value) as StoredRecord;
      rec.revision = revisionOf(existing) + 1;
      t.set(w.key, rec);
      revisions.push(rec.revision);
    }
    this.checkQuota(staged);
    for (const s of touched) this.data.set(s, staged.get(s)!);
    return revisions;
  }
}
