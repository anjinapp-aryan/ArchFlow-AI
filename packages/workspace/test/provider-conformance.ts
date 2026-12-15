import type { StorageProvider } from "../src/provider.ts";
import { WorkspaceError } from "../src/provider.ts";

/**
 * Provider conformance suite (contract sections 3 and 10), framework-free so the same cases run
 * against MemoryProvider in Node (`provider.test.ts`) and against real IndexedDB in headless
 * Chrome (`indexeddb.browser.test.ts`, bundled with esbuild). Each case gets a fresh, empty
 * provider.
 */
export interface ConformanceCase {
  name: string;
  run(p: StorageProvider): Promise<void>;
}

function check(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const same = (a: unknown, b: unknown, msg: string): void =>
  check(
    JSON.stringify(a) === JSON.stringify(b),
    `${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`,
  );

async function rejects(p: Promise<unknown>, code: string, msg: string): Promise<void> {
  try {
    await p;
  } catch (e) {
    check(e instanceof WorkspaceError && e.code === code, `${msg}: wrong error ${String(e)}`);
    return;
  }
  throw new Error(`${msg}: did not reject`);
}

export const CONFORMANCE_CASES: ConformanceCase[] = [
  {
    name: "put creates revision 1 and ignores value.revision",
    async run(p) {
      same(await p.put("projects", "k1", { a: 1, revision: 99 }), 1, "first put");
      same(await p.get("projects", "k1"), { a: 1, revision: 1 }, "stored");
      same(await p.put("projects", "k1", { a: 2, revision: 7 }), 2, "second put");
      same((await p.get<{ revision: number }>("projects", "k1"))?.revision, 2, "revision");
    },
  },
  {
    name: "expectedRevision: 0 means must not exist; mismatch returns false and keeps data",
    async run(p) {
      same(await p.put("projects", "k", { v: 1 }, 0), 1, "create");
      same(await p.put("projects", "k", { v: 2 }, 0), false, "create twice");
      same(await p.put("projects", "k", { v: 3 }, 5), false, "stale");
      same(await p.put("projects", "k", { v: 4 }, 1), 2, "matching");
      same(await p.get("projects", "k"), { v: 4, revision: 2 }, "kept");
      same(await p.put("projects", "missing", { v: 1 }, 3), false, "expected on missing key");
      same(await p.get("projects", "missing"), undefined, "missing not created");
    },
  },
  {
    name: "values are isolated from the caller (no shared references)",
    async run(p) {
      const v = { nested: { list: [1, 2] } };
      await p.put("documents", "d", v);
      v.nested.list.push(3);
      const r1 = await p.get<{ nested: { list: number[] } }>("documents", "d");
      same(r1?.nested.list, [1, 2], "write isolation");
      r1!.nested.list.push(9);
      const r2 = await p.get<{ nested: { list: number[] } }>("documents", "d");
      same(r2?.nested.list, [1, 2], "read isolation");
    },
  },
  {
    name: "stores are separate namespaces",
    async run(p) {
      await p.put("projects", "same", { s: "projects" });
      await p.put("documents", "same", { s: "documents" });
      same((await p.get<{ s: string }>("projects", "same"))?.s, "projects", "projects");
      same((await p.get<{ s: string }>("documents", "same"))?.s, "documents", "documents");
      same(await p.keys("versions"), [], "versions empty");
    },
  },
  {
    name: "unknown stores, empty keys and non-object values are invalid",
    async run(p) {
      await rejects(p.put("nope" as never, "k", {}), "invalid", "unknown store");
      await rejects(p.get("nope" as never, "k"), "invalid", "unknown store get");
      await rejects(p.put("meta", "", {}), "invalid", "empty key");
      await rejects(p.put("meta", "k", [1] as unknown as object), "invalid", "array value");
      await rejects(p.put("meta", "k", { f: () => 1 }), "invalid", "function value");
      await rejects(p.put("meta", "k", {}, -1), "invalid", "negative expected");
      same(await p.keys("meta"), [], "nothing stored");
    },
  },
  {
    name: "keys are sorted and ranges are inclusive",
    async run(p) {
      for (const k of ["b/2", "a/1", "b/1", "c", "b/10", "recent/x"]) await p.put("meta", k, { k });
      same(await p.keys("meta"), ["a/1", "b/1", "b/10", "b/2", "c", "recent/x"], "all");
      same(await p.keys("meta", { from: "b/", to: "b/￿" }), ["b/1", "b/10", "b/2"], "prefix");
      same(await p.keys("meta", { from: "b/10" }), ["b/10", "b/2", "c", "recent/x"], "from");
      same(await p.keys("meta", { to: "b/1" }), ["a/1", "b/1"], "to inclusive");
      same(await p.keys("meta", { from: "z", to: "a" }), [], "inverted range");
      same(
        (await p.getAll<{ k: string }>("meta", { from: "b/", to: "b/￿" })).map((r) => r.k),
        ["b/1", "b/10", "b/2"],
        "getAll range",
      );
    },
  },
  {
    name: "getByIndex returns only matching records",
    async run(p) {
      await p.put("documents", "d1", { projectId: "p1", n: 1 });
      await p.put("documents", "d2", { projectId: "p2", n: 2 });
      await p.put("documents", "d3", { projectId: "p1", n: 3 });
      await p.put("documents", "d4", { n: 4 }); // no indexed field
      same(
        (await p.getByIndex<{ n: number }>("documents", "projectId", "p1")).map((r) => r.n),
        [1, 3],
        "p1",
      );
      same(await p.getByIndex("documents", "projectId", "zz"), [], "none");
      await rejects(p.getByIndex("projects", "projectId", "p1"), "invalid", "no such index");
    },
  },
  {
    name: "delete removes a key and is idempotent",
    async run(p) {
      await p.put("artifacts", "a", { x: 1 });
      await p.delete("artifacts", "a");
      await p.delete("artifacts", "a");
      same(await p.get("artifacts", "a"), undefined, "deleted");
      same(await p.put("artifacts", "a", { x: 2 }, 0), 1, "recreated from revision 1");
    },
  },
  {
    name: "batch applies puts and deletes atomically and bumps revisions like put",
    async run(p) {
      await p.put("projects", "p", { n: 0 });
      await p.put("documents", "gone", { x: 1 });
      const ok = await p.batch([
        { store: "projects", key: "p", value: { n: 1 }, expectedRevision: 1 },
        { store: "documents", key: "d", value: { projectId: "p" }, expectedRevision: 0 },
        { store: "documents", key: "gone", delete: true, expectedRevision: 1 },
      ]);
      same(ok, true, "batch ok");
      same(await p.get("projects", "p"), { n: 1, revision: 2 }, "project bumped");
      same(await p.get("documents", "d"), { projectId: "p", revision: 1 }, "doc created");
      same(await p.get("documents", "gone"), undefined, "deleted");
      same(
        await p.batchRevisions([
          { store: "projects", key: "p", value: { n: 2 } },
          { store: "documents", key: "d", delete: true },
        ]),
        [3, 0],
        "batchRevisions",
      );
    },
  },
  {
    name: "a conflict anywhere in a batch applies nothing",
    async run(p) {
      await p.put("projects", "p", { n: 0 });
      await p.put("documents", "d", { v: "old" });
      const ok = await p.batch([
        { store: "documents", key: "d", value: { v: "new" } },
        { store: "documents", key: "x", value: { v: 1 }, expectedRevision: 0 },
        { store: "projects", key: "p", value: { n: 1 }, expectedRevision: 42 },
      ]);
      same(ok, false, "batch conflict");
      same(await p.get("documents", "d"), { v: "old", revision: 1 }, "d untouched");
      same(await p.get("documents", "x"), undefined, "x not created");
      same(await p.get("projects", "p"), { n: 0, revision: 1 }, "p untouched");
      const del = await p.batch([
        { store: "documents", key: "d", delete: true },
        { store: "documents", key: "d2", delete: true, expectedRevision: 3 },
      ]);
      same(del, false, "delete conflict");
      same((await p.get<{ v: string }>("documents", "d"))?.v, "old", "delete rolled back");
    },
  },
  {
    name: "an invalid write in a batch applies nothing",
    async run(p) {
      await p.put("documents", "d", { v: "old" });
      await rejects(
        p.batch([
          { store: "documents", key: "d", value: { v: "new" } },
          { store: "documents", key: "bad", value: { f: () => 0 } },
        ]),
        "invalid",
        "uncloneable value",
      );
      same((await p.get<{ v: string }>("documents", "d"))?.v, "old", "rolled back");
      same(await p.get("documents", "bad"), undefined, "nothing stored");
    },
  },
  {
    name: "batch writes to the same key apply in order",
    async run(p) {
      same(
        await p.batchRevisions([
          { store: "meta", key: "k", value: { v: 1 }, expectedRevision: 0 },
          { store: "meta", key: "k", value: { v: 2 }, expectedRevision: 1 },
        ]),
        [1, 2],
        "sequential",
      );
      same(await p.get("meta", "k"), { v: 2, revision: 2 }, "final");
    },
  },
  {
    name: "deleteWhere cascades by index inside the batch",
    async run(p) {
      await p.put("projects", "p1", { n: 1 });
      await p.put("documents", "d1", { projectId: "p1" });
      await p.put("documents", "d2", { projectId: "p2" });
      await p.put("versions", "v1", { projectId: "p1", documentId: "d1" });
      await p.put("meta", "recovery/d1", { projectId: "p1", documentId: "d1" });
      await p.put("meta", "workspace/schemaVersion", { value: 1 });
      const ok = await p.batch([
        { store: "projects", key: "p1", delete: true, expectedRevision: 1 },
        { store: "documents", deleteWhere: { index: "projectId", value: "p1" } },
        { store: "versions", deleteWhere: { index: "projectId", value: "p1" } },
        { store: "meta", deleteWhere: { index: "projectId", value: "p1" } },
      ]);
      same(ok, true, "cascade ok");
      same(await p.keys("documents"), ["d2"], "documents");
      same(await p.keys("versions"), [], "versions");
      same(await p.keys("meta"), ["workspace/schemaVersion"], "meta");
      // a conflicting cascade deletes nothing
      await p.put("projects", "p2", { n: 1 });
      const bad = await p.batch([
        { store: "documents", deleteWhere: { index: "projectId", value: "p2" } },
        { store: "projects", key: "p2", delete: true, expectedRevision: 9 },
      ]);
      same(bad, false, "conflict");
      same(await p.keys("documents"), ["d2"], "cascade rolled back");
    },
  },
  {
    name: "concurrent optimistic writers: exactly one wins",
    async run(p) {
      await p.put("documents", "d", { v: 0 });
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => p.put("documents", "d", { v: i + 1 }, 1)),
      );
      same(results.filter((r) => r === 2).length, 1, "one winner");
      same(results.filter((r) => r === false).length, 7, "seven conflicts");
      same((await p.get<{ revision: number }>("documents", "d"))?.revision, 2, "revision 2");
    },
  },
  {
    name: "empty batch succeeds",
    async run(p) {
      same(await p.batch([]), true, "empty");
    },
  },
];
