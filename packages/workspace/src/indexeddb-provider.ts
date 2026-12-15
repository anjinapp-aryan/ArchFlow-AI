import {
  DB_NAME,
  DB_VERSION,
  INDEXES,
  STORES,
  type IndexName,
  type StoreName,
} from "./db-schema.ts";
import {
  WorkspaceError,
  assertBatch,
  assertIndex,
  assertKey,
  assertStore,
  conflicts,
  revisionOf,
  type BatchWrite,
  type KeyRange,
  type StorageProvider,
  type StoredRecord,
} from "./provider.ts";

/**
 * IndexedDB provider. The only module that touches `indexedDB` (contract section 3).
 *
 * Layout: one object store per `STORES` entry with out-of-line string keys (the key is not part of
 * the value), plus the `INDEXES` (field-path indexes; records without the field are simply not
 * indexed). Every write is read-check-write inside one `readwrite` transaction, so the revision
 * check and the write cannot interleave with another tab. A batch runs its writes sequentially in
 * one transaction over all touched stores and aborts the transaction on the first conflict.
 *
 * Lifecycle (contract 10.9): `onblocked` (another tab holds an older version open) and
 * `onversionchange` (another tab wants to upgrade) close the connection and report
 * `unavailable` through `onUnavailable`; every later call rejects with
 * `WorkspaceError("unavailable")`. `QuotaExceededError` maps to `WorkspaceError("quota")`.
 */
export interface IndexedDBProviderOptions {
  name?: string;
  /** Injected factory (tests); defaults to `globalThis.indexedDB`. */
  factory?: IDBFactory;
  /** Called once when the connection becomes unusable (blocked, version change, closed by UA). */
  onUnavailable?: (reason: "blocked" | "versionchange" | "closed") => void;
}

const mapError = (err: unknown, what: string): WorkspaceError => {
  if (err instanceof WorkspaceError) return err;
  const name = (err as { name?: unknown } | null)?.name;
  if (name === "QuotaExceededError")
    return new WorkspaceError("quota", `storage quota exceeded (${what})`, { cause: err });
  if (name === "DataCloneError")
    return new WorkspaceError("invalid", `value cannot be stored (${what})`, { cause: err });
  const msg = (err as { message?: unknown } | null)?.message;
  return new WorkspaceError(
    "unavailable",
    `IndexedDB ${what} failed${typeof msg === "string" && msg ? `: ${msg}` : ""}`,
    { cause: err },
  );
};

/** An inverted range matches nothing (IDBKeyRange.bound would throw). */
const isEmptyRange = (range?: KeyRange): boolean =>
  range?.from !== undefined && range.to !== undefined && range.from > range.to;

const toRange = (range?: KeyRange): IDBKeyRange | undefined => {
  if (!range) return undefined;
  const { from, to } = range;
  if (from !== undefined && to !== undefined) {
    return IDBKeyRange.bound(from, to);
  }
  if (from !== undefined) return IDBKeyRange.lowerBound(from);
  if (to !== undefined) return IDBKeyRange.upperBound(to);
  return undefined;
};

export class IndexedDBProvider implements StorageProvider {
  readonly kind = "indexeddb" as const;
  private unavailable: string | null = null;

  private constructor(
    private readonly db: IDBDatabase,
    private readonly onUnavailable?: IndexedDBProviderOptions["onUnavailable"],
  ) {
    db.onversionchange = () => this.markUnavailable("versionchange");
    db.onclose = () => this.markUnavailable("closed");
  }

  /** Open (and create or upgrade) the database. Rejects with `WorkspaceError`. */
  static open(options: IndexedDBProviderOptions = {}): Promise<IndexedDBProvider> {
    const factory = options.factory ?? (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    if (!factory)
      return Promise.reject(new WorkspaceError("unavailable", "IndexedDB is not available"));
    return new Promise((resolve, reject) => {
      let req: IDBOpenDBRequest;
      try {
        req = factory.open(options.name ?? DB_NAME, DB_VERSION);
      } catch (err) {
        reject(mapError(err, "open")); // e.g. SecurityError in opaque origins
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        const tx = req.transaction!;
        for (const name of STORES) {
          const store = db.objectStoreNames.contains(name)
            ? tx.objectStore(name)
            : db.createObjectStore(name);
          for (const index of INDEXES[name])
            if (!store.indexNames.contains(index))
              store.createIndex(index, index, { unique: false });
        }
      };
      req.onblocked = () => {
        options.onUnavailable?.("blocked");
        reject(new WorkspaceError("unavailable", "the workspace is open in an older tab"));
      };
      req.onerror = () => {
        // VersionError: the database was upgraded by a newer build. Never delete or downgrade it;
        // report unavailable so the app degrades to memory storage.
        if (req.error?.name === "VersionError")
          reject(
            new WorkspaceError(
              "unavailable",
              "the workspace was created by a newer version of ArchFlow",
              { cause: req.error },
            ),
          );
        else reject(mapError(req.error, "open"));
      };
      req.onsuccess = () => resolve(new IndexedDBProvider(req.result, options.onUnavailable));
    });
  }

  /** Delete a database (tests). Resolves once every connection has closed. */
  static deleteDatabase(name: string, factory?: IDBFactory): Promise<void> {
    const f = factory ?? (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    if (!f) return Promise.reject(new WorkspaceError("unavailable", "IndexedDB is not available"));
    return new Promise((resolve, reject) => {
      const req = f.deleteDatabase(name);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(mapError(req.error, "deleteDatabase"));
      // `blocked` only means a connection is still finishing; success follows once it closes.
    });
  }

  private markUnavailable(reason: "blocked" | "versionchange" | "closed"): void {
    if (this.unavailable) return;
    this.unavailable = reason;
    try {
      this.db.close();
    } catch {
      // already closed
    }
    this.onUnavailable?.(reason);
  }

  private tx(stores: StoreName | StoreName[], mode: IDBTransactionMode): IDBTransaction {
    if (this.unavailable)
      throw new WorkspaceError("unavailable", `storage is unavailable (${this.unavailable})`);
    try {
      return this.db.transaction(stores, mode);
    } catch (err) {
      throw mapError(err, "transaction");
    }
  }

  /** Run a read request in its own transaction. */
  private read<R>(
    store: StoreName,
    make: (s: IDBObjectStore) => IDBRequest,
    map: (r: unknown) => R,
  ): Promise<R> {
    return new Promise((resolve, reject) => {
      let req: IDBRequest;
      try {
        req = make(this.tx(store, "readonly").objectStore(store));
      } catch (err) {
        reject(mapError(err, "read"));
        return;
      }
      req.onsuccess = () => resolve(map(req.result));
      req.onerror = () => reject(mapError(req.error, "read"));
    });
  }

  async get<T extends object = StoredRecord>(
    store: StoreName,
    key: string,
  ): Promise<T | undefined> {
    assertStore(store);
    assertKey(key);
    return this.read(
      store,
      (s) => s.get(key),
      (r) => r as T | undefined,
    );
  }

  async put(
    store: StoreName,
    key: string,
    value: object,
    expectedRevision?: number,
  ): Promise<number | false> {
    const r = await this.run([{ store, key, value, expectedRevision }]);
    return r === false ? false : r[0]!;
  }

  async delete(store: StoreName, key: string): Promise<void> {
    await this.run([{ store, key, delete: true }]);
  }

  async keys(store: StoreName, range?: KeyRange): Promise<string[]> {
    assertStore(store);
    if (isEmptyRange(range)) return [];
    return this.read(
      store,
      (s) => s.getAllKeys(toRange(range)),
      (r) => (r as IDBValidKey[]).map(String),
    );
  }

  async getAll<T extends object = StoredRecord>(store: StoreName, range?: KeyRange): Promise<T[]> {
    assertStore(store);
    if (isEmptyRange(range)) return [];
    return this.read(
      store,
      (s) => s.getAll(toRange(range)),
      (r) => r as T[],
    );
  }

  async getByIndex<T extends object = StoredRecord>(
    store: StoreName,
    index: IndexName,
    value: string,
  ): Promise<T[]> {
    assertStore(store);
    assertIndex(store, index);
    return this.read(
      store,
      (s) => s.index(index).getAll(IDBKeyRange.only(value)),
      (r) => r as T[],
    );
  }

  async batch(writes: readonly BatchWrite[]): Promise<boolean> {
    return (await this.run(writes)) !== false;
  }

  batchRevisions(writes: readonly BatchWrite[]): Promise<number[] | false> {
    return this.run(writes);
  }

  close(): void {
    if (this.unavailable) return;
    this.unavailable = "closed";
    this.db.close();
  }

  /**
   * One readwrite transaction; writes applied strictly in order (each request is issued from the
   * previous one's success callback), so repeated keys see the earlier write. A conflict aborts
   * the transaction (nothing is applied) and resolves `false`.
   */
  private run(writes: readonly BatchWrite[]): Promise<number[] | false> {
    assertBatch(writes);
    if (writes.length === 0) return Promise.resolve([]);
    const stores = [...new Set(writes.map((w) => w.store))];
    return new Promise((resolve, reject) => {
      let tx: IDBTransaction;
      try {
        tx = this.tx(stores, "readwrite");
      } catch (err) {
        reject(mapError(err, "batch"));
        return;
      }
      const revisions: number[] = [];
      let conflict = false;
      let failure: WorkspaceError | null = null;
      const abort = (err?: WorkspaceError): void => {
        if (err) failure = err;
        else conflict = true;
        try {
          tx.abort();
        } catch {
          // already finishing
        }
      };
      tx.oncomplete = () => resolve(revisions);
      tx.onabort = () => {
        if (conflict) resolve(false);
        else reject(failure ?? mapError(tx.error, "batch"));
      };
      tx.onerror = (ev) => {
        // A failed request aborts the transaction; `onabort` reports it. Keep the first error.
        if (!failure && !conflict)
          failure = mapError(tx.error ?? (ev.target as IDBRequest).error, "batch");
      };

      const step = (i: number): void => {
        if (i >= writes.length) return; // transaction completes on its own
        const w = writes[i]!;
        try {
          const s = tx.objectStore(w.store);
          if ("deleteWhere" in w) {
            const cur = s
              .index(w.deleteWhere.index)
              .openKeyCursor(IDBKeyRange.only(w.deleteWhere.value));
            cur.onsuccess = () => {
              const c = cur.result;
              if (c) {
                s.delete(c.primaryKey);
                c.continue();
              } else {
                revisions.push(0);
                step(i + 1);
              }
            };
            return;
          }
          const getReq = s.get(w.key);
          getReq.onsuccess = () => {
            const existing = getReq.result as unknown;
            if (conflicts(existing, w.expectedRevision)) {
              abort();
              return;
            }
            try {
              if ("delete" in w) {
                s.delete(w.key).onsuccess = () => {
                  revisions.push(0);
                  step(i + 1);
                };
                return;
              }
              const next = revisionOf(existing) + 1;
              const rec = { ...(w.value as Record<string, unknown>), revision: next };
              s.put(rec, w.key).onsuccess = () => {
                revisions.push(next);
                step(i + 1);
              };
            } catch (err) {
              abort(mapError(err, "batch")); // DataCloneError is thrown synchronously
            }
          };
        } catch (err) {
          abort(mapError(err, "batch"));
        }
      };
      step(0);
    });
  }
}
