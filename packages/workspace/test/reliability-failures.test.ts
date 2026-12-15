import { describe, expect, it } from "vitest";
import {
  createAutosave,
  outcomeFromError,
  type Clock,
  type SaveOutcome,
  type SaveStatus,
} from "../src/autosave.ts";
import { STORES } from "../src/db-schema.ts";
import { WorkspaceEvents } from "../src/events.ts";
import { bundleToJson } from "../src/export-import.ts";
import { MemoryProvider } from "../src/memory-provider.ts";
import {
  WorkspaceError,
  type BatchWrite,
  type StorageProvider,
  type WorkspaceErrorCode,
} from "../src/provider.ts";
import { shouldOfferRecovery } from "../src/recovery.ts";
import { openWorkspace, type Workspace } from "../src/workspace.ts";
import { chainDoc, testEnv } from "./test-env.ts";

/**
 * Failure handling: storage errors mid-operation leave state unchanged (atomicity), autosave
 * retry/backoff/conflict against a real workspace, stale revisions, two workspaces writing the
 * same storage concurrently, and recovery snapshots.
 */

async function dump(p: StorageProvider): Promise<string> {
  const out: Record<string, unknown> = {};
  for (const s of STORES) {
    const keys = await p.keys(s);
    const values = await p.getAll(s);
    out[s] = keys.map((k, i) => [k, values[i]]);
  }
  return JSON.stringify(out);
}

const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof WorkspaceError ? e.code : `foreign:${String(e)}`;
  }
};

/**
 * Delegating provider that fails on demand: `failWrites(n, code)` makes the next `n` write calls
 * (put, delete, batch) throw before reaching storage, as a closed or full IndexedDB does.
 */
class FlakyProvider implements StorageProvider {
  readonly kind = "memory" as const;
  private failures = 0;
  private failCode: WorkspaceErrorCode = "unavailable";
  writeCalls = 0;
  constructor(readonly inner: StorageProvider) {}
  failWrites(n: number, c: WorkspaceErrorCode = "unavailable"): void {
    this.failures = n;
    this.failCode = c;
  }
  private gate(): void {
    this.writeCalls++;
    if (this.failures > 0) {
      this.failures--;
      throw new WorkspaceError(this.failCode, `simulated ${this.failCode}`);
    }
  }
  get = <T extends object>(s: never, k: string) => this.inner.get<T>(s, k);
  keys = (s: never, r?: never) => this.inner.keys(s, r);
  getAll = <T extends object>(s: never, r?: never) => this.inner.getAll<T>(s, r);
  getByIndex = <T extends object>(s: never, i: never, v: string) =>
    this.inner.getByIndex<T>(s, i, v);
  async put(s: never, k: string, v: object, e?: number) {
    this.gate();
    return this.inner.put(s, k, v, e);
  }
  async delete(s: never, k: string) {
    this.gate();
    return this.inner.delete(s, k);
  }
  async batch(w: readonly BatchWrite[]) {
    this.gate();
    return this.inner.batch(w);
  }
  async batchRevisions(w: readonly BatchWrite[]) {
    this.gate();
    return this.inner.batchRevisions(w);
  }
  close(): void {
    this.inner.close();
  }
}

const openOn = (provider: StorageProvider, seed = 1) => {
  const env = testEnv(seed);
  return openWorkspace({ provider, env, events: new WorkspaceEvents({ channel: null }) }).then(
    (ws) => ({ ws, env }),
  );
};

/** A project with one document, two versions and an artifact. */
async function seed(ws: Workspace, env: ReturnType<typeof testEnv>) {
  const project = await ws.projects.create({ name: "Reliability" });
  const doc = await ws.documents.create(project.id, { name: "Doc", canonical: chainDoc(10) });
  const s1 = await ws.versions.snapshot({
    projectId: project.id,
    documentId: doc.id,
    canonical: chainDoc(10),
    summary: "one",
    source: "manual-edit",
  });
  env.advance(61_000);
  const s2 = await ws.versions.snapshot({
    projectId: project.id,
    documentId: doc.id,
    canonical: chainDoc(11),
    summary: "two",
    source: "manual-edit",
  });
  await ws.artifacts.put({
    projectId: project.id,
    documentId: doc.id,
    kind: "requirements",
    payload: { requirements: [{ id: "R1" }] },
  });
  return { project, doc: (await ws.documents.get(doc.id))!, v1: s1.version, v2: s2.version };
}

describe("atomicity: a failing provider leaves state unchanged", () => {
  it("quota exceeded inside a multi-record batch writes nothing (memory provider quota)", async () => {
    // measure the seeded size with an unlimited provider, then re-seed identically under a quota
    // that leaves 2 KB of room
    const probe = new MemoryProvider();
    const a = await openOn(probe, 5);
    await seed(a.ws, a.env);
    let size = 0;
    for (const s of STORES) for (const v of await probe.getAll(s)) size += JSON.stringify(v).length;
    const base = new MemoryProvider({ quotaBytes: size + 2048 });
    const { ws, env } = await openOn(base, 5);
    const s = await seed(ws, env);
    const before = await dump(base);

    env.advance(61_000);
    const ops: Array<[string, () => Promise<unknown>]> = [
      [
        "documents.create",
        () => ws.documents.create(s.project.id, { name: "Big", canonical: chainDoc(40) }),
      ],
      [
        "versions.snapshot",
        () =>
          ws.versions.snapshot({
            projectId: s.project.id,
            documentId: s.doc.id,
            canonical: chainDoc(40),
            summary: "big",
            source: "ai-proposal",
          }),
      ],
      ["versions.restore", () => ws.versions.restore(s.doc.id, s.v1.id, s.doc.revision)],
      ["projects.duplicate", () => ws.projects.duplicate(s.project.id, { includeVersions: true })],
      [
        "importProject",
        async () => ws.importProject(bundleToJson(await ws.exportProject(s.project.id)), "copy"),
      ],
      [
        "artifacts.put",
        () =>
          ws.artifacts.put({
            projectId: s.project.id,
            documentId: null,
            kind: "adrs",
            payload: { text: "x".repeat(4096) },
          }),
      ],
      ["recovery.write", () => ws.recovery.write(s.doc.id, chainDoc(40))],
    ];
    for (const [name, op] of ops) {
      expect(await code(op()), name).toBe("quota");
      expect(await dump(base), name).toBe(before);
    }
    // the workspace stays usable after quota errors: a small write still fits
    expect(await code(ws.projects.rename(s.project.id, "Renamed"))).toBe("ok");
    ws.close();
  });

  it("'unavailable' on any write of a multi-step operation leaves state unchanged", async () => {
    const base = new MemoryProvider();
    const flaky = new FlakyProvider(base);
    const { ws, env } = await openOn(flaky, 6);
    const s = await seed(ws, env);
    env.advance(61_000);
    const ops: Array<[string, () => Promise<unknown>]> = [
      [
        "documents.create",
        () => ws.documents.create(s.project.id, { name: "x", canonical: chainDoc(3) }),
      ],
      [
        "documents.save",
        () => ws.documents.save(s.doc.id, { canonical: chainDoc(12) }, s.doc.revision),
      ],
      ["documents.remove", () => ws.documents.remove(s.doc.id)],
      ["versions.restore", () => ws.versions.restore(s.doc.id, s.v1.id, s.doc.revision)],
      ["projects.duplicate", () => ws.projects.duplicate(s.project.id)],
      ["projects.archive", () => ws.projects.archive(s.project.id)],
      [
        "importProject",
        async () => {
          const text = bundleToJson(await ws.exportProject(s.project.id));
          flaky.failWrites(1);
          return ws.importProject(text, "copy");
        },
      ],
    ];
    for (const [name, op] of ops) {
      const before = await dump(base);
      flaky.failWrites(1);
      expect(await code(op()), name).toBe("unavailable");
      expect(await dump(base), name).toBe(before);
      flaky.failWrites(0);
    }
    ws.close();
  });
});

/** Manual clock whose flush also lets real async work (crypto, structuredClone) settle. */
class FakeClock implements Clock {
  now = 0;
  private timers = new Map<number, { at: number; fn: () => void }>();
  private next = 1;
  delays: number[] = [];
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.next++;
    this.delays.push(ms);
    this.timers.set(id, { at: this.now + ms, fn });
    return id;
  }
  clearTimeout(h: unknown): void {
    this.timers.delete(h as number);
  }
  async advance(ms: number): Promise<void> {
    const end = this.now + ms;
    for (;;) {
      await settle();
      const due = [...this.timers.entries()]
        .filter(([, t]) => t.at <= end)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = due[1].at;
      due[1].fn();
    }
    this.now = end;
    await settle();
  }
}
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
};

/** An editor session: autosave over `ws.documents.save` with the revision the editor holds. */
function editor(ws: Workspace, documentId: string, revision: number, clock: FakeClock) {
  const state = { revision, content: chainDoc(10), saves: 0 };
  const statuses: SaveStatus[] = [];
  const ctl = createAutosave({
    clock,
    save: async (): Promise<SaveOutcome> => {
      state.saves++;
      try {
        const d = await ws.documents.save(documentId, { canonical: state.content }, state.revision);
        state.revision = d.revision;
        return { ok: true };
      } catch (e) {
        return outcomeFromError(e);
      }
    },
    recovery: () =>
      ws.recovery
        .write(documentId, state.content, { baseRevision: state.revision })
        .then(() => undefined),
  });
  ctl.onStatus((s) => statuses.push(s));
  const edit = (n: number): void => {
    state.content = chainDoc(n);
    ctl.schedule();
  };
  return { ctl, state, statuses, edit };
}

describe("autosave against a real workspace", () => {
  it("retries transient failures with 1 s, 2 s backoff and then saves", async () => {
    const flaky = new FlakyProvider(new MemoryProvider());
    const { ws, env } = await openOn(flaky, 7);
    const s = await seed(ws, env);
    const clock = new FakeClock();
    const e = editor(ws, s.doc.id, s.doc.revision, clock);
    e.edit(15);
    flaky.failWrites(2);
    await clock.advance(1200 + 1000 + 2000 + 100);
    expect(e.state.saves).toBe(3);
    expect(e.ctl.status()).toBe("saved");
    expect(clock.delays).toEqual(expect.arrayContaining([1200, 1000, 2000]));
    expect((await ws.documents.get(s.doc.id))!.canonical.diagram.nodes.length).toBe(15);
    ws.close();
  });

  it("quota: three retries then 'error' with the quota reason; the stored document is untouched; manual retry recovers", async () => {
    const flaky = new FlakyProvider(new MemoryProvider());
    const { ws, env } = await openOn(flaky, 8);
    const s = await seed(ws, env);
    const clock = new FakeClock();
    const e = editor(ws, s.doc.id, s.doc.revision, clock);
    e.edit(20);
    flaky.failWrites(100, "quota");
    await clock.advance(1200 + 1000 + 2000 + 4000 + 100);
    expect(e.state.saves).toBe(4);
    expect(e.ctl.status()).toBe("error");
    expect(e.ctl.lastFailure()).toBe("quota");
    const stored = (await ws.documents.get(s.doc.id))!;
    expect(stored.revision).toBe(s.doc.revision);
    expect(stored.canonical.diagram.nodes.length).toBe(10); // snapshots do not change content
    flaky.failWrites(0);
    expect(await e.ctl.saveNow()).toEqual({ ok: true });
    expect(e.ctl.status()).toBe("saved");
    expect((await ws.documents.get(s.doc.id))!.canonical.diagram.nodes.length).toBe(20);
    ws.close();
  });

  it("a save from another tab gives 'conflict' with no retry and no overwrite", async () => {
    const base = new MemoryProvider();
    const tabA = await openOn(base, 9);
    const s = await seed(tabA.ws, tabA.env);
    const tabB = await openOn(base, 10);
    const clock = new FakeClock();
    const e = editor(tabA.ws, s.doc.id, s.doc.revision, clock);
    // tab B saves first
    await tabB.ws.documents.save(s.doc.id, { canonical: chainDoc(30) }, s.doc.revision);
    e.edit(16);
    await clock.advance(1200 + 10_000);
    expect(e.state.saves).toBe(1); // no retry on conflict
    expect(e.ctl.status()).toBe("conflict");
    expect(e.ctl.lastFailure()).toBe("conflict");
    // further edits do not auto-save over the other tab's content
    e.edit(17);
    await clock.advance(5000);
    expect(e.state.saves).toBe(1);
    expect(e.ctl.status()).toBe("conflict");
    expect((await tabA.ws.documents.get(s.doc.id))!.canonical.diagram.nodes.length).toBe(30);
    // the recovery snapshot (written while dirty) keeps the user's copy for the conflict dialog
    await clock.advance(30_000);
    const rec = await tabA.ws.recovery.read(s.doc.id);
    expect(rec?.canonical.diagram.nodes.length).toBe(17);
    expect(rec?.baseRevision).toBe(s.doc.revision);
    tabA.ws.close();
  });

  it("edits made during a running save are saved by a trailing save", async () => {
    const { ws, env } = await openOn(new MemoryProvider(), 11);
    const s = await seed(ws, env);
    const clock = new FakeClock();
    const e = editor(ws, s.doc.id, s.doc.revision, clock);
    e.edit(12);
    const first = e.ctl.saveNow();
    e.edit(13); // arrives while the save runs
    await first;
    await clock.advance(1300);
    expect(e.ctl.status()).toBe("saved");
    expect((await ws.documents.get(s.doc.id))!.canonical.diagram.nodes.length).toBe(13);
    ws.close();
  });
});

describe("stale revisions and concurrent writers", () => {
  it("every revision-checked write refuses a stale revision and changes nothing", async () => {
    const base = new MemoryProvider();
    const { ws, env } = await openOn(base, 12);
    const s = await seed(ws, env);
    const stale = s.doc.revision;
    await ws.documents.save(s.doc.id, { canonical: chainDoc(12) }, stale);
    const projectStale = (await ws.projects.get(s.project.id))!.revision;
    await ws.projects.rename(s.project.id, "Moved on");
    const art = (await ws.artifacts.get(s.project.id, s.doc.id, "requirements"))!;
    await ws.artifacts.put({
      projectId: s.project.id,
      documentId: s.doc.id,
      kind: "requirements",
      payload: { requirements: [] },
    });
    const before = await dump(base);
    expect(await code(ws.documents.save(s.doc.id, { canonical: chainDoc(3) }, stale))).toBe(
      "conflict",
    );
    expect(await code(ws.documents.rename(s.doc.id, "x", stale))).toBe("conflict");
    expect(await code(ws.documents.remove(s.doc.id, stale))).toBe("conflict");
    expect(await code(ws.versions.restore(s.doc.id, s.v1.id, stale))).toBe("conflict");
    expect(await code(ws.projects.update(s.project.id, { name: "y" }, projectStale))).toBe(
      "conflict",
    );
    expect(await code(ws.projects.archive(s.project.id, projectStale))).toBe("conflict");
    expect(
      await code(
        ws.artifacts.put(
          {
            projectId: s.project.id,
            documentId: s.doc.id,
            kind: "requirements",
            payload: { requirements: [{ id: "stale" }] },
          },
          { expectedRevision: art.revision },
        ),
      ),
    ).toBe("conflict");
    expect(await dump(base)).toBe(before);
    ws.close();
  });

  it("two workspaces on one storage: exactly one concurrent save wins, counts stay exact", async () => {
    const base = new MemoryProvider();
    const a = await openOn(base, 13);
    const s = await seed(a.ws, a.env);
    const b = await openOn(base, 14);
    const results = await Promise.allSettled([
      a.ws.documents.save(s.doc.id, { canonical: chainDoc(21) }, s.doc.revision),
      b.ws.documents.save(s.doc.id, { canonical: chainDoc(22) }, s.doc.revision),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const failed = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(ok.length).toBe(1);
    expect(failed.length).toBe(1);
    expect((failed[0]!.reason as WorkspaceError).code).toBe("conflict");
    const stored = (await a.ws.documents.get(s.doc.id))!;
    const winner = (ok[0] as PromiseFulfilledResult<{ revision: number }>).value;
    expect(stored.revision).toBe(winner.revision);

    // one create per tab at the same time: both succeed (the count update retries)
    await Promise.all([
      a.ws.documents.create(s.project.id, { name: "A0", canonical: chainDoc(3) }),
      b.ws.documents.create(s.project.id, { name: "B0", canonical: chainDoc(3) }),
    ]);
    expect((await a.ws.projects.get(s.project.id))!.documentCount).toBe(3);
    // eight at once: some may give up with "conflict" after 4 retries (documented limit), but
    // the denormalised count always equals the stored documents (no lost update, no orphan)
    const burst = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        (i % 2 ? a.ws : b.ws).documents.create(s.project.id, {
          name: `burst ${i}`,
          canonical: chainDoc(3),
        }),
      ),
    );
    for (const r of burst)
      if (r.status === "rejected") expect((r.reason as WorkspaceError).code).toBe("conflict");
    const created = burst.filter((r) => r.status === "fulfilled").length;
    expect(created).toBeGreaterThanOrEqual(4);
    const project = (await a.ws.projects.get(s.project.id))!;
    expect(project.documentCount).toBe(3 + created);
    expect((await a.ws.documents.list(s.project.id)).length).toBe(3 + created);

    // concurrent creation of the same artifact slot: one artifact, never two
    const fresh = (await a.ws.documents.list(s.project.id)).find((d) => d.name === "A0")!;
    await Promise.allSettled([
      a.ws.artifacts.put({
        projectId: s.project.id,
        documentId: fresh.id,
        kind: "adrs",
        payload: { by: "a" },
      }),
      b.ws.artifacts.put({
        projectId: s.project.id,
        documentId: fresh.id,
        kind: "adrs",
        payload: { by: "b" },
      }),
    ]);
    expect(
      (await a.ws.artifacts.list(s.project.id, { documentId: fresh.id, kind: "adrs" })).length,
    ).toBe(1);

    // concurrent snapshots of one document: the current pointer always names a stored version
    const doc = (await a.ws.documents.get(fresh.id))!;
    a.env.advance(120_000);
    b.env.advance(120_000);
    await Promise.allSettled([
      a.ws.versions.snapshot({
        projectId: s.project.id,
        documentId: doc.id,
        canonical: chainDoc(4),
        summary: "a",
        source: "manual-edit",
      }),
      b.ws.versions.snapshot({
        projectId: s.project.id,
        documentId: doc.id,
        canonical: chainDoc(5),
        summary: "b",
        source: "ai-proposal",
      }),
    ]);
    const after = (await a.ws.documents.get(doc.id))!;
    const versions = await a.ws.versions.list(doc.id);
    expect(versions.length).toBeGreaterThanOrEqual(1);
    expect(versions.map((v) => v.id)).toContain(after.currentVersionId);
    a.ws.close();
  });
});

describe("recovery snapshots", () => {
  it("round trip: written while dirty, offered when newer and different, cleared after save, removed by cascades", async () => {
    const { ws, env } = await openOn(new MemoryProvider(), 15);
    const s = await seed(ws, env);
    const unsaved = chainDoc(14, "Unsaved work");
    await ws.recovery.write(s.doc.id, unsaved, { baseRevision: s.doc.revision });
    const rec = (await ws.recovery.read(s.doc.id))!;
    expect(rec.canonical).toEqual((await ws.recovery.read(s.doc.id))!.canonical);
    expect(rec.canonical.diagram.name).toBe("Unsaved work");
    expect(rec.baseRevision).toBe(s.doc.revision);
    expect(rec.projectId).toBe(s.project.id);
    const doc = (await ws.documents.get(s.doc.id))!;
    expect(shouldOfferRecovery(rec, doc)).toBe(true);
    // same content as stored: nothing to offer
    const same = await ws.recovery.write(s.doc.id, doc.canonical);
    expect(shouldOfferRecovery(same, doc)).toBe(false);
    // a recovery snapshot older than the stored document is not offered
    const saved = await ws.documents.save(s.doc.id, { canonical: chainDoc(9) }, doc.revision);
    expect(shouldOfferRecovery({ ...rec, savedAt: "2000-01-01T00:00:00.000Z" }, saved)).toBe(false);
    // another document's snapshot is never offered
    expect(shouldOfferRecovery({ ...rec, documentId: "d_AAAAAAAAAAAAAAAAAAAAAA" }, saved)).toBe(
      false,
    );
    await ws.recovery.clear(s.doc.id);
    expect(await ws.recovery.read(s.doc.id)).toBeUndefined();
    // document and project deletion cascade to recovery snapshots
    await ws.recovery.write(s.doc.id, unsaved);
    await ws.documents.remove(s.doc.id);
    expect(await ws.provider.keys("meta", { from: "recovery/", to: "recovery/￿" })).toEqual([]);
    const d2 = await ws.documents.create(s.project.id, { name: "d2", canonical: chainDoc(2) });
    await ws.recovery.write(d2.id, unsaved);
    await ws.projects.archive(s.project.id);
    await ws.projects.remove(s.project.id);
    expect(await ws.provider.keys("meta")).toEqual(["workspace/schemaVersion"]);
    ws.close();
  });

  it("an invalid recovery payload is refused (never stored for later offer)", async () => {
    const { ws, env } = await openOn(new MemoryProvider(), 16);
    const s = await seed(ws, env);
    expect(await code(ws.recovery.write(s.doc.id, { schema: "nope" }))).toBe("invalid");
    expect(await ws.recovery.read(s.doc.id)).toBeUndefined();
    ws.close();
  });
});
