import { isStoreName, type StoreName } from "./db-schema.ts";
import type { BatchWrite, KeyRange, StorageProvider } from "./provider.ts";

/**
 * Change notifications (contract 10.10). Every successful write is reported to local listeners
 * and posted on the `BroadcastChannel` "archflow-workspace" (when the browser has one), so a tab
 * whose open document changed elsewhere can show the conflict indicator. Messages carry only
 * `{ store, key, revision }` (no content) and incoming messages are shape-checked.
 */
export const CHANNEL_NAME = "archflow-workspace";

export interface WorkspaceChange {
  store: StoreName;
  /** Record key, or `*` for a cascade delete (`index` and `value` then say which records). */
  key: string;
  /** Stored revision, or `null` for a delete. */
  revision: number | null;
  cascade?: { index: string; value: string };
  origin: "local" | "remote";
}

export type ChangeListener = (change: WorkspaceChange) => void;

interface ChannelLike {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((ev: MessageEvent) => void) | null;
}

const parseMessage = (data: unknown): Omit<WorkspaceChange, "origin"> | null => {
  if (typeof data !== "object" || data === null) return null;
  const d = data as Record<string, unknown>;
  if (!isStoreName(d.store) || typeof d.key !== "string" || d.key.length > 512) return null;
  if (d.revision !== null && (typeof d.revision !== "number" || !Number.isInteger(d.revision)))
    return null;
  let cascade: WorkspaceChange["cascade"];
  if (d.cascade !== undefined) {
    const c = d.cascade as Record<string, unknown> | null;
    if (!c || typeof c.index !== "string" || typeof c.value !== "string") return null;
    cascade = { index: c.index, value: c.value };
  }
  return {
    store: d.store,
    key: d.key,
    revision: d.revision as number | null,
    ...(cascade ? { cascade } : {}),
  };
};

export class WorkspaceEvents {
  private listeners = new Set<ChangeListener>();
  private channel: ChannelLike | null = null;

  constructor(options: { channel?: ChannelLike | null; channelName?: string } = {}) {
    if (options.channel !== undefined) this.channel = options.channel;
    else {
      const BC = (globalThis as { BroadcastChannel?: new (name: string) => ChannelLike })
        .BroadcastChannel;
      if (BC) {
        try {
          this.channel = new BC(options.channelName ?? CHANNEL_NAME);
        } catch {
          this.channel = null;
        }
      }
    }
    if (this.channel)
      this.channel.onmessage = (ev: MessageEvent) => {
        const c = parseMessage(ev.data);
        if (c) this.dispatch({ ...c, origin: "remote" });
      };
  }

  get crossTab(): boolean {
    return this.channel !== null;
  }

  on(listener: ChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(change: Omit<WorkspaceChange, "origin">): void {
    this.dispatch({ ...change, origin: "local" });
    try {
      this.channel?.postMessage(change);
    } catch {
      // channel closed: local listeners were still told
    }
  }

  private dispatch(change: WorkspaceChange): void {
    for (const l of [...this.listeners]) {
      try {
        l(change);
      } catch {
        // a listener failure must not break storage writes
      }
    }
  }

  close(): void {
    this.listeners.clear();
    if (this.channel) {
      this.channel.onmessage = null;
      this.channel.close();
      this.channel = null;
    }
  }
}

/**
 * Wrap a provider so every successful write emits a change. All workspace modules write through
 * the wrapped provider, so no write path can forget to notify.
 */
export function observeProvider(inner: StorageProvider, events: WorkspaceEvents): StorageProvider {
  const report = (writes: readonly BatchWrite[], revisions?: number[]): void => {
    writes.forEach((w, i) => {
      if ("deleteWhere" in w)
        events.emit({
          store: w.store,
          key: "*",
          revision: null,
          cascade: { index: w.deleteWhere.index, value: w.deleteWhere.value },
        });
      else
        events.emit({
          store: w.store,
          key: w.key,
          revision: "delete" in w ? null : (revisions?.[i] ?? null),
        });
    });
  };
  return {
    kind: inner.kind,
    get: (s, k) => inner.get(s, k),
    keys: (s, r?: KeyRange) => inner.keys(s, r),
    getAll: (s, r?: KeyRange) => inner.getAll(s, r),
    getByIndex: (s, i, v) => inner.getByIndex(s, i, v),
    async put(store, key, value, expectedRevision) {
      const rev = await inner.put(store, key, value, expectedRevision);
      if (rev !== false) events.emit({ store, key, revision: rev });
      return rev;
    },
    async delete(store, key) {
      await inner.delete(store, key);
      events.emit({ store, key, revision: null });
    },
    async batch(writes) {
      const revs = await inner.batchRevisions(writes);
      if (revs !== false) report(writes, revs);
      return revs !== false;
    },
    async batchRevisions(writes) {
      const revs = await inner.batchRevisions(writes);
      if (revs !== false) report(writes, revs);
      return revs;
    },
    close: () => inner.close(),
  } as StorageProvider;
}
