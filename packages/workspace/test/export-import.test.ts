import { describe, expect, it } from "vitest";
import type { CanonicalDocument } from "@archflow/canonical-model";
import { putArtifact } from "../src/artifacts.ts";
import { createDocument, getDocument, saveDocument } from "../src/documents.ts";
import {
  BUNDLE_LIMITS,
  bundleToJson,
  exportProject,
  importProject,
  previewImport,
  type ProjectBundle,
} from "../src/export-import.ts";
import { hashCanonical } from "../src/hash.ts";
import { seededIds, type WorkspaceEnv } from "../src/ids.ts";
import { MemoryProvider } from "../src/memory-provider.ts";
import { WorkspaceError } from "../src/provider.ts";
import { createProject, getProject } from "../src/projects.ts";
import { restoreVersion, snapshotVersion, type StoredVersion } from "../src/versions.ts";

const T0 = Date.parse("2026-12-15T10:00:00.000Z");

function testEnv(seed: number): WorkspaceEnv & { advance(ms: number): void } {
  let t = T0;
  return {
    now: () => new Date(t).toISOString(),
    id: seededIds(seed),
    advance(ms: number) {
      t += ms;
    },
  };
}

function canonical(labels: string[]): CanonicalDocument {
  return {
    schema: "archflow/canonical@1",
    diagram: {
      id: "diagram",
      name: "Shop",
      nodes: labels.map((label, i) => ({ id: `n${i}`, label, x: i * 200, y: 0, w: 120, h: 60 })),
      edges: labels.slice(1).map((_, i) => ({ id: `e${i}`, from: `n${i}`, to: `n${i + 1}` })),
    },
  } as CanonicalDocument;
}

/** A project with two documents, version history (including a restore) and artifacts. */
async function populated(seed = 1) {
  const env = testEnv(seed);
  const provider = new MemoryProvider();
  const project = await createProject(provider, { name: "Shop", description: "demo" }, env);
  const docs = [];
  for (const name of ["Main", "Payments"]) {
    const doc = await createDocument(
      provider,
      project.id,
      { name, canonical: canonical([name]) },
      env,
    );
    let rev = doc.revision;
    for (const labels of [[name], [name, "B"], [name, "B", "C"]]) {
      env.advance(61_000);
      const saved = await saveDocument(
        provider,
        doc.id,
        { canonical: canonical(labels) },
        rev,
        env,
      );
      const s = await snapshotVersion(
        provider,
        {
          projectId: project.id,
          documentId: doc.id,
          canonical: canonical(labels),
          summary: labels.join(" "),
          source: "manual-edit",
          artifacts: {
            requirements: { requirements: [{ id: "REQ-001", description: labels.join() }] },
          },
        },
        { env },
      );
      rev = s.documentRevision;
      expect(saved.id).toBe(doc.id);
    }
    docs.push(doc);
  }
  const first = (
    await provider.getByIndex<StoredVersion>("versions", "documentId", docs[0]!.id)
  ).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))[0]!;
  const d0 = (await getDocument(provider, docs[0]!.id))!;
  env.advance(1_000);
  await restoreVersion(provider, d0.id, first.id, d0.revision, { env });
  await putArtifact(
    provider,
    {
      projectId: project.id,
      documentId: docs[0]!.id,
      kind: "adrs",
      payload: { adrs: [{ id: "ADR-001", title: "DB" }] },
    },
    {},
    env,
  );
  await putArtifact(
    provider,
    { projectId: project.id, documentId: null, kind: "preferences", payload: { theme: "dark" } },
    {},
    env,
  );
  return { env, provider, project, docs };
}

async function expectCode(p: Promise<unknown>, code: WorkspaceError["code"]): Promise<void> {
  await expect(p).rejects.toBeInstanceOf(WorkspaceError);
  await expect(p).rejects.toMatchObject({ code });
}

/** Rewrite a bundle and fix up its integrity hash (to test the checks behind the hash). */
async function rehash(bundle: ProjectBundle): Promise<ProjectBundle> {
  const content: Partial<ProjectBundle> = { ...bundle };
  delete content.integrity;
  return {
    ...bundle,
    integrity: { algorithm: "sha256", contentHash: await hashCanonical(content) },
  };
}

describe("exportProject", () => {
  it("exports every record with schema metadata and a verifiable integrity hash", async () => {
    const { provider, project, env } = await populated();
    const b = await exportProject(provider, project.id, env);
    expect(b.schema).toBe("archflow/project-bundle@1");
    expect(b.meta).toEqual({
      app: "archflow",
      workspaceSchemaVersion: 1,
      canonicalSchema: { id: "archflow/canonical@1", major: 1, minor: expect.any(Number) },
    });
    expect(b.documents).toHaveLength(2);
    expect(b.versions).toHaveLength(8); // 3 + 3 + pre-restore + restore result
    expect(b.artifacts.map((a) => a.kind).sort()).toEqual([
      "adrs",
      "import-metadata",
      "preferences",
    ]);
    expect(
      [b.project, ...b.documents, ...b.versions, ...b.artifacts].every((r) => r.revision === 1),
    ).toBe(true);
    const { integrity, ...content } = b;
    expect(integrity.contentHash).toBe(await hashCanonical(content));
    // deterministic
    expect(bundleToJson(await exportProject(provider, project.id, env))).toBe(bundleToJson(b));
  });

  it("rejects bad and unknown ids", async () => {
    const provider = new MemoryProvider();
    await expectCode(exportProject(provider, "p_nope"), "invalid");
    await expectCode(exportProject(provider, "p_0000000000000000000000"), "not-found");
  });
});

describe("previewImport / importProject", () => {
  it("round-trips byte-stably through a fresh workspace (merge = original ids)", async () => {
    const { provider, project, env } = await populated();
    const text = bundleToJson(await exportProject(provider, project.id, env));
    const target = new MemoryProvider();
    const preview = await previewImport(target, text);
    expect(preview).toMatchObject({
      ok: true,
      projectId: project.id,
      projectName: "Shop",
      documentCount: 2,
      versionCount: 8,
      artifactCount: 3,
      conflicts: [],
      projectExists: false,
      mergeableDocumentCount: 2,
      errors: [],
    });
    const imported = await importProject(target, text, "merge", env);
    expect(imported.id).toBe(project.id);
    expect(imported.documentCount).toBe(2);
    expect(bundleToJson(await exportProject(target, project.id, env))).toBe(text);
    // and the file text itself is a fixed point of parse + serialize
    expect(bundleToJson(JSON.parse(text) as ProjectBundle)).toBe(text);
  });

  it("detects corruption: a changed byte fails the integrity check and nothing is written", async () => {
    const { provider, project, env } = await populated();
    const text = bundleToJson(await exportProject(provider, project.id, env));
    const tampered = text.replace('"name": "Payments"', '"name": "Payment5"');
    expect(tampered).not.toBe(text);
    const target = new MemoryProvider();
    const p = await previewImport(target, tampered);
    expect(p.ok).toBe(false);
    expect(p.errors.join()).toMatch(/Integrity check failed/);
    await expectCode(importProject(target, tampered, "copy"), "invalid");
    expect(await target.keys("projects")).toEqual([]);
  });

  it("re-validates behind the hash: version hashes, canonical documents and references", async () => {
    const { provider, project, env } = await populated();
    const good = await exportProject(provider, project.id, env);
    const target = new MemoryProvider();

    const badHash = structuredClone(good);
    badHash.versions[0]!.canonical.diagram.name = "edited";
    expect((await previewImport(target, await rehash(badHash))).errors.join()).toMatch(
      /content hash mismatch/,
    );

    const badDoc = structuredClone(good);
    (badDoc.documents[0]!.canonical as unknown as { diagram: { nodes: unknown } }).diagram.nodes =
      "x";
    expect((await previewImport(target, await rehash(badDoc))).errors.join()).toMatch(
      /invalid canonical document/,
    );

    const badRef = structuredClone(good);
    badRef.versions[0]!.documentId = "d_0000000000000000000000";
    badRef.artifacts[0]!.projectId = "p_0000000000000000000000";
    const errs = (await previewImport(target, await rehash(badRef))).errors.join();
    expect(errs).toMatch(/refers to a missing document/);
    expect(errs).toMatch(/belongs to another project/);

    const dup = structuredClone(good);
    dup.documents[1]!.id = dup.documents[0]!.id;
    expect((await previewImport(target, await rehash(dup))).errors.join()).toMatch(/Duplicate id/);

    const newer = structuredClone(good);
    newer.meta.canonicalSchema.minor = 99;
    expect((await previewImport(target, await rehash(newer))).errors.join()).toMatch(
      /newer canonical/,
    );

    const badPayload = structuredClone(good);
    const sim = badPayload.artifacts.find((a) => a.kind === "preferences")!;
    sim.kind = "simulation";
    sim.payload = { runs: [] };
    expect((await previewImport(target, await rehash(badPayload))).ok).toBe(false);
    expect(await target.keys("projects")).toEqual([]);
  });

  it("rejects malformed bundles", async () => {
    const { provider, project, env } = await populated();
    const good = await exportProject(provider, project.id, env);
    const target = new MemoryProvider();
    const errorsOf = async (input: unknown) => {
      const p = await previewImport(target, input);
      expect(p.ok).toBe(false);
      await expectCode(importProject(target, input, "copy"), "invalid");
      return p.errors.join(" ");
    };
    expect(await errorsOf("{not json")).toMatch(/not valid JSON/);
    expect(await errorsOf({ ...good, schema: "other@1" })).toMatch(
      /Not an ArchFlow project bundle/,
    );
    expect(await errorsOf(null)).not.toBe("");
    expect(await errorsOf([])).not.toBe("");
    expect(await errorsOf({ ...good, extra: 1 })).not.toBe("");
    expect(await errorsOf({ ...good, project: { ...good.project, evil: true } })).not.toBe("");
    expect(
      await errorsOf({ ...good, documents: [{ ...good.documents[0], id: "d_short" }] }),
    ).not.toBe("");
    expect(
      await errorsOf('{"schema":"archflow/project-bundle@1","__proto__":{"polluted":1}}'),
    ).toMatch(/forbidden key/);
    expect(await errorsOf({ ...good, exportedAt: new Date() })).toMatch(/not a plain object/);
    expect(
      await errorsOf({ ...good, project: { ...good.project, documentCount: Number.NaN } }),
    ).toMatch(/non-finite/);
    expect(await errorsOf({ ...good, fn: () => 1 })).toMatch(/not JSON/);
    expect(await errorsOf("x".repeat(BUNDLE_LIMITS.maxBytes + 1))).toMatch(/larger than 64 MB/);
    const many = { ...good, documents: Array.from({ length: 201 }, () => good.documents[0]) };
    expect(await errorsOf(many)).not.toBe("");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("previews id conflicts; merge adds only non-conflicting documents and never overwrites", async () => {
    const { provider, project, env, docs } = await populated();
    const firstExport = await exportProject(provider, project.id, env);
    const target = new MemoryProvider();
    await importProject(target, firstExport, "merge", env);
    const before = JSON.stringify(await target.getAll("documents"));

    // the source project gets a third document; the target already has the first two
    env.advance(61_000);
    const third = await createDocument(
      provider,
      project.id,
      { name: "Search", canonical: canonical(["S"]) },
      env,
    );
    await snapshotVersion(
      provider,
      {
        projectId: project.id,
        documentId: third.id,
        canonical: canonical(["S"]),
        summary: "s",
        source: "import",
      },
      { env },
    );
    // and an edit to an existing one, which must not overwrite the target's copy
    const d1 = (await getDocument(provider, docs[1]!.id))!;
    await saveDocument(provider, d1.id, { canonical: canonical(["Changed"]) }, d1.revision, env);
    const second = await exportProject(provider, project.id, env);

    const preview = await previewImport(target, second);
    expect(preview.ok).toBe(true);
    expect(preview.projectExists).toBe(true);
    expect(preview.mergeableDocumentCount).toBe(1);
    expect(
      preview.conflicts
        .filter((c) => c.store === "documents")
        .map((c) => c.name)
        .sort(),
    ).toEqual(["Main", "Payments"]);
    expect(preview.conflicts.some((c) => c.store === "projects")).toBe(true);

    const merged = await importProject(target, second, "merge", env);
    expect(merged.documentCount).toBe(3);
    expect(await getDocument(target, third.id)).toBeDefined();
    const afterDocs = (await target.getAll<{ id: string }>("documents")).filter(
      (d) => d.id !== third.id,
    );
    expect(JSON.stringify(afterDocs)).toBe(before);
    expect((await target.getByIndex("versions", "documentId", third.id)).length).toBe(1);

    // nothing left to merge: the project is returned unchanged
    const again = await importProject(target, second, "merge", env);
    expect(again).toEqual(await getProject(target, project.id));
    expect(again.documentCount).toBe(3);
  });

  it("copy gives every record a new id and remaps every reference", async () => {
    const { provider, project, env } = await populated();
    const bundle = await exportProject(provider, project.id, env);
    const before = JSON.stringify(
      await Promise.all(
        (["projects", "documents", "versions", "artifacts"] as const).map((s) =>
          provider.getAll(s),
        ),
      ),
    );
    const preview = await previewImport(provider, bundle);
    expect(preview.conflicts.length).toBe(1 + 2 + 8 + 3);

    const copy = await importProject(provider, bundle, "copy", env);
    expect(copy.id).not.toBe(project.id);
    expect(copy.name).toBe("Shop (imported)");
    expect(copy.documentCount).toBe(2);
    // the original is untouched
    expect(
      JSON.stringify(
        await Promise.all(
          (["projects", "documents", "versions", "artifacts"] as const).map(async (s) =>
            (await provider.getAll<{ id: string; projectId?: string }>(s)).filter(
              (r) => r.id !== copy.id && r.projectId !== copy.id,
            ),
          ),
        ),
      ),
    ).toBe(before);

    const docs = await provider.getByIndex<{ id: string; currentVersionId: string | null }>(
      "documents",
      "projectId",
      copy.id,
    );
    const versions = await provider.getByIndex<StoredVersion>("versions", "projectId", copy.id);
    const artifacts = await provider.getByIndex<{
      id: string;
      documentId: string | null;
      kind: string;
      payload: unknown;
    }>("artifacts", "projectId", copy.id);
    expect(docs).toHaveLength(2);
    expect(versions).toHaveLength(8);
    expect(artifacts).toHaveLength(3);
    const oldIds = [
      bundle.project.id,
      ...bundle.documents.map((d) => d.id),
      ...bundle.versions.map((v) => v.id),
      ...bundle.artifacts.map((a) => a.id),
    ];
    const copied = JSON.stringify([docs, versions, artifacts]);
    for (const id of oldIds) expect(copied).not.toContain(id);

    const docIds = new Set(docs.map((d) => d.id));
    const versionIds = new Set(versions.map((v) => v.id));
    for (const d of docs) expect(versionIds.has(d.currentVersionId!)).toBe(true);
    for (const v of versions) {
      expect(docIds.has(v.documentId)).toBe(true);
      if (v.parentVersionId !== null) expect(versionIds.has(v.parentVersionId)).toBe(true);
      if (v.restore) {
        expect(versionIds.has(v.restore.restoredFromVersionId)).toBe(true);
        if (v.restore.preRestoreVersionId)
          expect(versionIds.has(v.restore.preRestoreVersionId)).toBe(true);
      }
    }
    const meta = artifacts.find((a) => a.kind === "import-metadata")!;
    const payload = meta.payload as {
      preRestoreVersionId: string;
      newVersionId: string;
      restoredFromVersionId: string;
    };
    for (const id of [
      payload.preRestoreVersionId,
      payload.newVersionId,
      payload.restoredFromVersionId,
    ]) {
      expect(versionIds.has(id)).toBe(true);
    }
    for (const a of artifacts)
      if (a.documentId !== null) expect(docIds.has(a.documentId)).toBe(true);
    // slots exist for the copies, so upserts find them
    expect((await provider.getByIndex("meta", "projectId", copy.id)).length).toBe(3);

    // a second copy works too (fresh ids every time)
    const copy2 = await importProject(provider, bundle, "copy", env);
    expect(copy2.id).not.toBe(copy.id);
  });

  it("keeps copied names within 120 characters", async () => {
    const env = testEnv(3);
    const provider = new MemoryProvider();
    const p = await createProject(provider, { name: "N".repeat(120) }, env);
    const copy = await importProject(
      provider,
      await exportProject(provider, p.id, env),
      "copy",
      env,
    );
    expect(copy.name).toHaveLength(120);
    expect(copy.name.endsWith(" (imported)")).toBe(true);
  });

  it("merge skips a document whose version id is already taken elsewhere", async () => {
    const { provider, project, env } = await populated();
    const bundle = await exportProject(provider, project.id, env);
    const target = new MemoryProvider();
    const victim = bundle.versions.find((v) => v.documentId === bundle.documents[1]!.id)!;
    const sentinel = { schemaVersion: 1, id: victim.id, projectId: "p_X", documentId: "d_X" };
    await target.put("versions", victim.id, sentinel, 0);
    const preview = await previewImport(target, bundle);
    expect(preview.conflicts).toEqual([{ store: "versions", id: victim.id }]);
    expect(preview.mergeableDocumentCount).toBe(1);
    const p = await importProject(target, bundle, "merge", env);
    expect(p.documentCount).toBe(1);
    expect(await target.get("versions", victim.id)).toEqual({ ...sentinel, revision: 1 });
    expect(await getDocument(target, bundle.documents[1]!.id)).toBeUndefined();
  });

  it("rejects an unknown mode", async () => {
    await expectCode(importProject(new MemoryProvider(), {}, "replace" as never), "invalid");
  });
});

describe("artifact nesting round trip", () => {
  it("an artifact at the deepest allowed nesting exports and imports again", async () => {
    const env = testEnv(7);
    const provider = new MemoryProvider();
    const project = await createProject(provider, { name: "Deep" }, env);
    const doc = await createDocument(
      provider,
      project.id,
      { name: "Main", canonical: canonical(["A"]) },
      env,
    );
    // nest until the artifact write gate refuses, then keep the deepest accepted payload
    let deepest: Record<string, unknown> | undefined;
    for (let n = 1; n < 80; n++) {
      let payload: Record<string, unknown> = { leaf: true };
      for (let i = 0; i < n; i++) payload = { x: payload };
      try {
        await putArtifact(
          provider,
          { projectId: project.id, documentId: doc.id, kind: "assistant-state", payload },
          {},
          env,
        );
        deepest = payload;
      } catch {
        break;
      }
    }
    expect(deepest).toBeDefined();
    const text = bundleToJson(await exportProject(provider, project.id, env));
    const preview = await previewImport(new MemoryProvider(), text);
    expect(preview.errors).toEqual([]);
    expect(preview.ok).toBe(true);
  });
});
