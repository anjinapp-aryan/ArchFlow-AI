import { beforeEach, describe, expect, it } from "vitest";
import { MemoryProvider } from "../src/memory-provider.ts";
import {
  archiveProject,
  createProject,
  duplicateProject,
  getProject,
  listProjects,
  listWorkspaceLabels,
  recentProjects,
  removeProject,
  renameProject,
  setFavorite,
  touchOpened,
  unarchiveProject,
  updateProject,
} from "../src/projects.ts";
import { createDocument, listDocuments, removeDocument, saveDocument } from "../src/documents.ts";
import { putArtifact, listArtifacts, getArtifact, removeArtifact } from "../src/artifacts.ts";
import { writeRecovery } from "../src/recovery.ts";
import { metaKeys, type VersionRecord } from "../src/db-schema.ts";
import { restoreVersion, snapshotVersion } from "../src/versions.ts";
import { WorkspaceError } from "../src/provider.ts";
import { chainDoc, testEnv } from "./test-env.ts";

let p: MemoryProvider;
let env: ReturnType<typeof testEnv>;
beforeEach(() => {
  p = new MemoryProvider();
  env = testEnv();
});

const codeOf = async (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => "resolved",
    (e: unknown) => (e instanceof WorkspaceError ? e.code : `other:${String(e)}`),
  );

describe("projects", () => {
  it("create stores a validated record with defaults and revision 1", async () => {
    const pr = await createProject(p, { name: "  Shop  ", description: "Web shop" }, env);
    expect(pr).toMatchObject({
      schemaVersion: 1,
      revision: 1,
      name: "Shop",
      description: "Web shop",
      workspace: "Personal",
      owner: "local",
      status: "active",
      favorite: false,
      lastOpenedAt: null,
      documentCount: 0,
    });
    expect(pr.id).toMatch(/^p_/);
    expect(await getProject(p, pr.id)).toEqual(pr);
  });

  it("rejects invalid names, descriptions, labels and ids", async () => {
    expect(await codeOf(createProject(p, { name: "   " }, env))).toBe("invalid");
    expect(await codeOf(createProject(p, { name: "x".repeat(121) }, env))).toBe("invalid");
    expect(await codeOf(createProject(p, { name: "a\u0000b" }, env))).toBe("invalid");
    expect(await codeOf(createProject(p, { name: "ok", description: "d".repeat(501) }, env))).toBe(
      "invalid",
    );
    expect(await codeOf(createProject(p, { name: "ok", workspace: "" }, env))).toBe("invalid");
    expect(await codeOf(getProject(p, "p_bad"))).toBe("invalid");
    expect(await codeOf(getProject(p, "../etc"))).toBe("invalid");
  });

  it("list filters by status, favorite, workspace and search, and sorts", async () => {
    const a = await createProject(p, { name: "Alpha", description: "payments" }, env);
    const b = await createProject(p, { name: "beta", workspace: "Work", favorite: true }, env);
    const c = await createProject(p, { name: "Gamma" }, env);
    await archiveProject(p, c.id, undefined, env);
    expect((await listProjects(p)).map((x) => x.name)).toEqual(["beta", "Alpha"]); // updated desc
    expect((await listProjects(p, { status: "archived" })).map((x) => x.name)).toEqual(["Gamma"]);
    expect((await listProjects(p, { status: "all", sort: "name" })).map((x) => x.name)).toEqual([
      "Alpha",
      "beta",
      "Gamma",
    ]);
    expect((await listProjects(p, { favorite: true })).map((x) => x.id)).toEqual([b.id]);
    expect((await listProjects(p, { workspace: "Work" })).map((x) => x.id)).toEqual([b.id]);
    expect((await listProjects(p, { search: "PAYM" })).map((x) => x.id)).toEqual([a.id]);
    expect((await listProjects(p, { sort: "created", limit: 1 })).map((x) => x.id)).toEqual([b.id]);
    expect(await listWorkspaceLabels(p)).toEqual(["Personal", "Work"]);
  });

  it("update/rename use optimistic concurrency and never overwrite a concurrent change", async () => {
    const pr = await createProject(p, { name: "One" }, env);
    const renamed = await renameProject(p, pr.id, "Two", pr.revision, env);
    expect(renamed).toMatchObject({ name: "Two", revision: 2 });
    expect(await codeOf(renameProject(p, pr.id, "Stale", pr.revision, env))).toBe("conflict");
    expect((await getProject(p, pr.id))?.name).toBe("Two");
    const fav = await setFavorite(p, pr.id, true, env);
    expect(fav.favorite).toBe(true);
    expect(
      await codeOf(updateProject(p, pr.id, { favorite: "yes" as never }, undefined, env)),
    ).toBe("invalid");
    expect(await codeOf(updateProject(p, "p_" + "0".repeat(22), { name: "x" }))).toBe("not-found");
  });

  it("archive/unarchive toggle status; only archived projects can be removed", async () => {
    const pr = await createProject(p, { name: "Arch" }, env);
    expect(await codeOf(removeProject(p, pr.id))).toBe("invalid");
    const archived = await archiveProject(p, pr.id, undefined, env);
    expect(archived.status).toBe("archived");
    expect(await codeOf(createDocument(p, pr.id, { name: "x", canonical: chainDoc() }, env))).toBe(
      "invalid",
    );
    const back = await unarchiveProject(p, pr.id, undefined, env);
    expect(back.status).toBe("active");
  });

  it("an archived project refuses document delete, artifact delete and recovery writes", async () => {
    const pr = await createProject(p, { name: "Frozen" }, env);
    const doc = await createDocument(p, pr.id, { name: "D", canonical: chainDoc() }, env);
    const art = await putArtifact(
      p,
      { projectId: pr.id, documentId: doc.id, kind: "requirements", payload: { r: 1 } },
      {},
      env,
    );
    await archiveProject(p, pr.id, undefined, env);
    expect(await codeOf(removeDocument(p, doc.id, undefined, env))).toBe("invalid");
    expect(await codeOf(removeArtifact(p, art.id))).toBe("invalid");
    expect(await codeOf(writeRecovery(p, doc.id, chainDoc(), {}, env))).toBe("invalid");
    expect((await listDocuments(p, pr.id)).length).toBe(1);
    expect((await listArtifacts(p, pr.id)).map((a) => a.id)).toEqual([art.id]);
    expect(await p.get("meta", metaKeys.recovery(doc.id))).toBeUndefined();
  });

  it("remove cascades documents, versions, artifacts, recovery, slots and recent entry atomically", async () => {
    const keep = await createProject(p, { name: "Keep" }, env);
    const keepDoc = await createDocument(p, keep.id, { name: "K", canonical: chainDoc() }, env);
    await putArtifact(
      p,
      { projectId: keep.id, documentId: keepDoc.id, kind: "requirements", payload: { r: 1 } },
      {},
      env,
    );

    const pr = await createProject(p, { name: "Gone" }, env);
    const d1 = await createDocument(p, pr.id, { name: "D1", canonical: chainDoc() }, env);
    const d2 = await createDocument(p, pr.id, { name: "D2", canonical: chainDoc(4) }, env);
    await p.put("versions", env.id("v"), { schemaVersion: 1, projectId: pr.id, documentId: d1.id });
    await putArtifact(
      p,
      { projectId: pr.id, documentId: d1.id, kind: "story", payload: { theme: "x" } },
      {},
      env,
    );
    await putArtifact(
      p,
      { projectId: pr.id, documentId: null, kind: "preferences", payload: { a: 1 } },
      {},
      env,
    );
    await writeRecovery(p, d2.id, chainDoc(5), {}, env);
    await touchOpened(p, pr.id, env);
    await touchOpened(p, keep.id, env);

    const archived = await archiveProject(p, pr.id, undefined, env);
    expect(await codeOf(removeProject(p, pr.id, archived.revision - 1))).toBe("conflict");
    await removeProject(p, pr.id);

    expect(await getProject(p, pr.id)).toBeUndefined();
    expect(await p.keys("documents")).toEqual([keepDoc.id]);
    expect(await p.keys("versions")).toEqual([]);
    expect((await p.getAll<{ projectId: string }>("artifacts")).map((a) => a.projectId)).toEqual([
      keep.id,
    ]);
    const meta = await p.keys("meta");
    expect(meta.filter((k) => k.includes(pr.id) || k.includes(d1.id) || k.includes(d2.id))).toEqual(
      [],
    );
    expect(meta).toContain(metaKeys.recent(keep.id));
    expect(meta).toContain(metaKeys.artifactSlot(keep.id, keepDoc.id, "requirements"));
  });

  it("touchOpened sets lastOpenedAt and orders the recent list", async () => {
    const a = await createProject(p, { name: "A" }, env);
    const b = await createProject(p, { name: "B" }, env);
    const c = await createProject(p, { name: "C" }, env);
    await touchOpened(p, a.id, env);
    await touchOpened(p, b.id, env);
    const a2 = await touchOpened(p, a.id, env);
    expect(a2.lastOpenedAt).not.toBeNull();
    expect((await getProject(p, a.id))?.lastOpenedAt).toBe(a2.lastOpenedAt);
    expect((await recentProjects(p)).map((x) => x.name)).toEqual(["A", "B"]);
    await archiveProject(p, b.id, undefined, env);
    expect((await recentProjects(p)).map((x) => x.name)).toEqual(["A"]);
    expect(
      (await recentProjects(p, { includeArchived: true, limit: 1 })).map((x) => x.name),
    ).toEqual(["A"]);
    expect((await listProjects(p, { sort: "lastOpened" })).map((x) => x.name)).toEqual(["A", "C"]);
    void c;
  });

  it("duplicate deep-copies documents and artifacts with new ids and remapped references", async () => {
    const src = await createProject(p, { name: "Src", workspace: "Team", favorite: true }, env);
    const d = await createDocument(p, src.id, { name: "Doc", canonical: chainDoc(3) }, env);
    const v1 = env.id("v");
    const v2 = env.id("v");
    await p.put("versions", v1, {
      schemaVersion: 1,
      id: v1,
      projectId: src.id,
      documentId: d.id,
      parentVersionId: null,
      createdAt: env.now(),
      summary: "s",
      source: "manual-edit",
      contentHash: "h",
      canonical: chainDoc(3),
    });
    await p.put("versions", v2, {
      schemaVersion: 1,
      id: v2,
      projectId: src.id,
      documentId: d.id,
      parentVersionId: v1,
      createdAt: env.now(),
      summary: "s",
      source: "manual-edit",
      contentHash: "h",
      canonical: chainDoc(3),
    });
    const dRec = (await p.get<Record<string, unknown>>("documents", d.id))!;
    await p.put("documents", d.id, { ...dRec, currentVersionId: v2 });
    await putArtifact(
      p,
      {
        projectId: src.id,
        documentId: d.id,
        kind: "ai-proposal",
        payload: {
          entries: [
            {
              id: "x",
              proposal: {},
              baseVersionId: v1,
              state: "applied",
              resultVersionId: v2,
              createdAt: "t",
            },
          ],
        },
      },
      {},
      env,
    );

    const noHist = await duplicateProject(p, src.id, {}, env);
    expect(noHist).toMatchObject({
      name: "Src (copy)",
      workspace: "Team",
      status: "active",
      documentCount: 1,
    });
    const [nd] = await listDocuments(p, noHist.id);
    expect(nd!.id).not.toBe(d.id);
    expect(nd!.currentVersionId).toBeNull();
    expect(nd!.canonical).toEqual(d.canonical);
    expect(await p.getByIndex("versions", "projectId", noHist.id)).toEqual([]);
    const art = await getArtifact(p, noHist.id, nd!.id, "ai-proposal");
    expect(art?.payload).toMatchObject({
      entries: [{ baseVersionId: null, resultVersionId: null }],
    });

    const withHist = await duplicateProject(
      p,
      src.id,
      { includeVersions: true, name: "Fork" },
      env,
    );
    const [hd] = await listDocuments(p, withHist.id);
    const vers = await p.getByIndex<{
      id: string;
      parentVersionId: string | null;
      documentId: string;
    }>("versions", "projectId", withHist.id);
    expect(vers).toHaveLength(2);
    const ids = new Set(vers.map((v) => v.id));
    expect(ids.has(v1) || ids.has(v2)).toBe(false);
    expect(vers.every((v) => v.documentId === hd!.id)).toBe(true);
    expect(ids.has(hd!.currentVersionId!)).toBe(true);
    const child = vers.find((v) => v.parentVersionId !== null)!;
    expect(ids.has(child.parentVersionId!)).toBe(true);
    const art2 = await listArtifacts(p, withHist.id);
    expect(art2).toHaveLength(1);
    const entry = (
      art2[0]!.payload as { entries: Array<{ baseVersionId: string; resultVersionId: string }> }
    ).entries[0]!;
    expect(ids.has(entry.baseVersionId) && ids.has(entry.resultVersionId)).toBe(true);
    // source untouched
    expect((await listArtifacts(p, src.id))[0]!.payload).toMatchObject({
      entries: [{ baseVersionId: v1 }],
    });
  });

  it("duplicate remaps restore links and version ids inside import-metadata payloads", async () => {
    const src = await createProject(p, { name: "Restored" }, env);
    const d = await createDocument(p, src.id, { name: "Doc", canonical: chainDoc(2) }, env);
    const s1 = await snapshotVersion(
      p,
      {
        projectId: src.id,
        documentId: d.id,
        canonical: chainDoc(2),
        summary: "one",
        source: "manual-edit",
      },
      { env },
    );
    env.advance(120_000);
    await createDocument(p, src.id, { name: "Other", canonical: chainDoc(1) }, env);
    const cur = (await p.get<{ revision: number }>("documents", d.id))!;
    await saveDocument(p, d.id, { canonical: chainDoc(5) }, cur.revision, env);
    env.advance(120_000);
    await snapshotVersion(
      p,
      {
        projectId: src.id,
        documentId: d.id,
        canonical: chainDoc(5),
        summary: "two",
        source: "manual-edit",
      },
      { env },
    );
    const rev = (await p.get<{ revision: number }>("documents", d.id))!.revision;
    await restoreVersion(p, d.id, s1.version.id, rev, { env });
    const srcVersionIds = new Set(
      (await p.getByIndex<VersionRecord>("versions", "documentId", d.id)).map((v) => v.id),
    );
    const srcMeta = await getArtifact(p, src.id, d.id, "import-metadata");
    expect(srcMeta).toBeDefined();

    const copy = await duplicateProject(p, src.id, { includeVersions: true }, env);
    const copyDoc = (await listDocuments(p, copy.id)).find((x) => x.name === "Doc")!;
    const copyVersions = await p.getByIndex<VersionRecord>("versions", "documentId", copyDoc.id);
    const copyIds = new Set(copyVersions.map((v) => v.id));
    expect(copyVersions.length).toBe(srcVersionIds.size);
    const restored = copyVersions.filter((v) => v.restore);
    expect(restored.length).toBeGreaterThan(0);
    for (const v of restored) {
      expect(copyIds.has(v.restore!.restoredFromVersionId)).toBe(true);
      if (v.restore!.preRestoreVersionId)
        expect(copyIds.has(v.restore!.preRestoreVersionId)).toBe(true);
    }
    const meta = await getArtifact(p, copy.id, copyDoc.id, "import-metadata");
    const json = JSON.stringify(meta!.payload);
    for (const old of srcVersionIds) expect(json).not.toContain(old);
    expect([...copyIds].some((id) => json.includes(id))).toBe(true);

    // without history, version references are cleared instead of pointing at the source
    const bare = await duplicateProject(p, src.id, {}, env);
    const bareDoc = (await listDocuments(p, bare.id)).find((x) => x.name === "Doc")!;
    const bareJson = JSON.stringify(
      (await getArtifact(p, bare.id, bareDoc.id, "import-metadata"))!.payload,
    );
    for (const old of srcVersionIds) expect(bareJson).not.toContain(old);
  });
});
