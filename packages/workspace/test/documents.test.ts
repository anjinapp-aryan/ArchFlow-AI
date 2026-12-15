import { beforeEach, describe, expect, it } from "vitest";
import { buildAwsFixture } from "@archflow/aws-architecture";
import { MemoryProvider } from "../src/memory-provider.ts";
import { createProject, getProject } from "../src/projects.ts";
import {
  createDocument,
  detectArchitectureType,
  getDocument,
  listDocuments,
  prepareCanonical,
  removeDocument,
  renameDocument,
  saveDocument,
} from "../src/documents.ts";
import { putArtifact } from "../src/artifacts.ts";
import { writeRecovery } from "../src/recovery.ts";
import { WorkspaceError } from "../src/provider.ts";
import { chainDoc, testEnv } from "./test-env.ts";

let p: MemoryProvider;
let env: ReturnType<typeof testEnv>;
let projectId: string;
beforeEach(async () => {
  p = new MemoryProvider();
  env = testEnv();
  projectId = (await createProject(p, { name: "Proj" }, env)).id;
});

const codeOf = async (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => "resolved",
    (e: unknown) => (e instanceof WorkspaceError ? e.code : `other:${String(e)}`),
  );

describe("canonical write gate", () => {
  it("stores the migrated, validated value (schemaMinor upgraded, defaults applied)", () => {
    const doc = chainDoc(2) as unknown as Record<string, unknown>;
    expect(doc.schemaMinor).toBeUndefined();
    const v = prepareCanonical(doc);
    expect(v.schemaMinor).toBe(6);
    expect(v.diagram.edges[0]).toMatchObject({ from: "n0", to: "n1" });
  });

  it("rejects invalid documents with error codes, never throwing raw errors", () => {
    for (const bad of [null, {}, { schema: "archflow/canonical@9" }, { ...chainDoc(), extra: 1 }]) {
      try {
        prepareCanonical(bad);
        throw new Error("accepted");
      } catch (e) {
        expect(e).toBeInstanceOf(WorkspaceError);
        expect((e as WorkspaceError).code).toBe("invalid");
        expect((e as WorkspaceError).message).toMatch(/rejected: [a-z]/);
      }
    }
  });

  it("detects AWS architectures by group kind or node service", () => {
    expect(detectArchitectureType(prepareCanonical(chainDoc()))).toBe("canonical");
    expect(detectArchitectureType(buildAwsFixture("C"))).toBe("aws");
    const svc = prepareCanonical(chainDoc(1));
    svc.diagram.nodes[0]!.service = "aws.lambda";
    expect(detectArchitectureType(svc)).toBe("aws");
  });
});

describe("documents", () => {
  it("create keeps the project's documentCount consistent in the same batch", async () => {
    const d1 = await createDocument(p, projectId, { name: "One", canonical: chainDoc(3) }, env);
    const d2 = await createDocument(
      p,
      projectId,
      { name: "Two", canonical: buildAwsFixture("A") },
      env,
    );
    expect(d1).toMatchObject({
      revision: 1,
      architectureType: "canonical",
      currentVersionId: null,
    });
    expect(d1.sourceSummary).toEqual({ nodeCount: 3, edgeCount: 2 });
    expect(d2.architectureType).toBe("aws");
    expect((await getProject(p, projectId))?.documentCount).toBe(2);
    expect((await listDocuments(p, projectId)).map((d) => d.name)).toEqual(["Two", "One"]);
  });

  it("concurrent creates never lose a count update", async () => {
    await Promise.all(
      Array.from({ length: 3 }, (_, i) =>
        createDocument(p, projectId, { name: `D${i}`, canonical: chainDoc() }, env),
      ),
    );
    expect((await getProject(p, projectId))?.documentCount).toBe(3);
    expect(await listDocuments(p, projectId)).toHaveLength(3);
  });

  it("create rejects invalid canonical, missing projects and bad ids without writing", async () => {
    expect(
      await codeOf(createDocument(p, projectId, { name: "x", canonical: { nope: 1 } }, env)),
    ).toBe("invalid");
    expect(
      await codeOf(
        createDocument(p, "p_" + "0".repeat(22), { name: "x", canonical: chainDoc() }, env),
      ),
    ).toBe("not-found");
    expect(await codeOf(createDocument(p, "bad", { name: "x", canonical: chainDoc() }, env))).toBe(
      "invalid",
    );
    expect(await p.keys("documents")).toEqual([]);
    expect((await getProject(p, projectId))?.documentCount).toBe(0);
  });

  it("save requires the loaded revision; a stale save is a conflict and stores nothing", async () => {
    const d = await createDocument(p, projectId, { name: "Doc", canonical: chainDoc(2) }, env);
    const s1 = await saveDocument(p, d.id, { canonical: chainDoc(4) }, 1, env);
    expect(s1.revision).toBe(2);
    expect(s1.sourceSummary.nodeCount).toBe(4);
    expect(await codeOf(saveDocument(p, d.id, { canonical: chainDoc(9) }, 1, env))).toBe(
      "conflict",
    );
    expect((await getDocument(p, d.id))?.sourceSummary.nodeCount).toBe(4);
    expect(await codeOf(saveDocument(p, d.id, { canonical: { bad: true } }, 2, env))).toBe(
      "invalid",
    );
    expect(await codeOf(saveDocument(p, d.id, { canonical: chainDoc() }, 0, env))).toBe("invalid");
    const s2 = await saveDocument(p, d.id, { canonical: chainDoc(2), name: "Renamed" }, 2, env);
    expect(s2).toMatchObject({ name: "Renamed", revision: 3 });
    expect((await getProject(p, projectId))?.updatedAt).toBe(s2.updatedAt);
  });

  it("two editors saving the same revision: exactly one wins", async () => {
    const d = await createDocument(p, projectId, { name: "Doc", canonical: chainDoc(2) }, env);
    const results = await Promise.all([
      saveDocument(p, d.id, { canonical: chainDoc(3) }, 1, env).then(
        () => "ok",
        (e: WorkspaceError) => e.code,
      ),
      saveDocument(p, d.id, { canonical: chainDoc(4) }, 1, env).then(
        () => "ok",
        (e: WorkspaceError) => e.code,
      ),
    ]);
    expect(results.sort()).toEqual(["conflict", "ok"]);
  });

  it("rename validates the name and checks the revision", async () => {
    const d = await createDocument(p, projectId, { name: "Doc", canonical: chainDoc() }, env);
    expect((await renameDocument(p, d.id, " New ", undefined, env)).name).toBe("New");
    expect(await codeOf(renameDocument(p, d.id, "Again", 1, env))).toBe("conflict");
    expect(await codeOf(renameDocument(p, d.id, "", undefined, env))).toBe("invalid");
  });

  it("remove deletes versions, artifacts and recovery and decrements the count atomically", async () => {
    const d = await createDocument(p, projectId, { name: "Doc", canonical: chainDoc() }, env);
    const other = await createDocument(p, projectId, { name: "Other", canonical: chainDoc() }, env);
    await p.put("versions", env.id("v"), { schemaVersion: 1, projectId, documentId: d.id });
    await putArtifact(
      p,
      { projectId, documentId: d.id, kind: "adrs", payload: { list: [] } },
      {},
      env,
    );
    await putArtifact(
      p,
      { projectId, documentId: other.id, kind: "adrs", payload: { list: [] } },
      {},
      env,
    );
    await writeRecovery(p, d.id, chainDoc(2), {}, env);
    expect(await codeOf(removeDocument(p, d.id, 7, env))).toBe("conflict");
    await removeDocument(p, d.id, undefined, env);
    expect(await getDocument(p, d.id)).toBeUndefined();
    expect(await p.getByIndex("versions", "documentId", d.id)).toEqual([]);
    expect(await p.getByIndex("artifacts", "documentId", d.id)).toEqual([]);
    expect(await p.getByIndex("meta", "documentId", d.id)).toEqual([]);
    expect(await p.getByIndex("artifacts", "documentId", other.id)).toHaveLength(1);
    expect((await getProject(p, projectId))?.documentCount).toBe(1);
  });

  it("500-node document: create, save and load stay fast (timings logged for the report)", async () => {
    const big = chainDoc(500);
    const t0 = performance.now();
    const d = await createDocument(p, projectId, { name: "Big", canonical: big }, env);
    const t1 = performance.now();
    const saved = await saveDocument(p, d.id, { canonical: chainDoc(499) }, d.revision, env);
    const t2 = performance.now();
    const loaded = await getDocument(p, d.id);
    const t3 = performance.now();
    expect(saved.revision).toBe(2);
    expect(loaded?.canonical.diagram.nodes).toHaveLength(499);
    console.log(
      `[workspace timings, Node MemoryProvider, 500 nodes] create ${(t1 - t0).toFixed(1)} ms, ` +
        `save ${(t2 - t1).toFixed(1)} ms, load ${(t3 - t2).toFixed(1)} ms`,
    );
    expect(t2 - t0).toBeLessThan(2000);
  });
});
