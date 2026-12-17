import { describe, expect, it } from "vitest";
import type { CanonicalDocument } from "@archflow/canonical-model";
import { archiveProject, createProject } from "../src/projects.ts";
import { createDocument, getDocument, saveDocument } from "../src/documents.ts";
import { listArtifacts } from "../src/artifacts.ts";
import { hashCanonical } from "../src/hash.ts";
import { seededIds, type WorkspaceEnv } from "../src/ids.ts";
import { MemoryProvider } from "../src/memory-provider.ts";
import { WorkspaceError } from "../src/provider.ts";
import {
  getVersion,
  listVersions,
  restoreVersion,
  snapshotVersion,
  undoRestore,
  verifyVersion,
  type StoredVersion,
} from "../src/versions.ts";

const T0 = Date.parse("2026-12-15T10:00:00.000Z");

function testEnv(seed = 1): WorkspaceEnv & { advance(ms: number): void } {
  let t = T0;
  const id = seededIds(seed);
  return {
    now: () => new Date(t).toISOString(),
    id,
    advance(ms: number) {
      t += ms;
    },
  };
}

function canonical(labels: string[]): CanonicalDocument {
  return {
    schema: "archflow/canonical@1",
    schemaMinor: 0,
    diagram: {
      id: "diagram",
      name: "Shop",
      nodes: labels.map((label, i) => ({
        id: `n${i}`,
        label,
        kind: "service",
        x: i * 200,
        y: 0,
        w: 120,
        h: 60,
      })),
      edges: labels.slice(1).map((_, i) => ({
        id: `e${i}`,
        from: `n${i}`,
        to: `n${i + 1}`,
        direction: "forward",
        arrowHead: "triangle",
        stroke: "solid",
        routing: "curved",
      })),
      groups: [],
    },
  } as CanonicalDocument;
}

async function setup(seed = 1) {
  const env = testEnv(seed);
  const provider = new MemoryProvider();
  const project = await createProject(provider, { name: "Shop" }, env);
  const doc = await createDocument(
    provider,
    project.id,
    { name: "Main", canonical: canonical(["A"]) },
    env,
  );
  const snap = (
    labels: string[],
    extra: Partial<Parameters<typeof snapshotVersion>[1]> = {},
    cap?: number,
  ) =>
    snapshotVersion(
      provider,
      {
        projectId: project.id,
        documentId: doc.id,
        canonical: canonical(labels),
        summary: `labels ${labels.join(",")}`,
        source: "manual-edit",
        ...extra,
      },
      cap === undefined ? { env } : { env, cap },
    );
  return { env, provider, project, doc, snap };
}

async function dump(provider: MemoryProvider): Promise<string> {
  const out: Record<string, unknown> = {};
  for (const s of ["projects", "documents", "versions", "artifacts", "meta"] as const) {
    out[s] = await provider.getAll(s);
  }
  return JSON.stringify(out);
}

async function expectCode(p: Promise<unknown>, code: WorkspaceError["code"]): Promise<void> {
  await expect(p).rejects.toBeInstanceOf(WorkspaceError);
  await expect(p).rejects.toMatchObject({ code });
}

describe("snapshotVersion", () => {
  it("stores a validated snapshot with a verifiable content hash and moves the current pointer", async () => {
    const { provider, doc, snap } = await setup();
    const r = await snap(["A", "B"], { author: "me" });
    expect(r.outcome).toBe("created");
    expect(r.version.id).toMatch(/^v_[0-9A-HJKMNP-TV-Z]{22}$/);
    expect(r.version.contentHash).toBe(await hashCanonical(r.version.canonical));
    expect(r.version.parentVersionId).toBeNull();
    expect(r.version.author).toBe("me");
    expect(r.version.source).toBe("manual-edit");
    const stored = await getDocument(provider, doc.id);
    expect(stored?.currentVersionId).toBe(r.version.id);
    expect(stored?.revision).toBe(r.documentRevision);
    expect(await verifyVersion(provider, r.version.id)).toMatchObject({
      status: "ok",
      canonicalValid: true,
    });
  });

  it("detects a corrupted stored version", async () => {
    const { provider, snap } = await setup();
    const { version } = await snap(["A", "B"]);
    const raw = (await provider.get<StoredVersion>("versions", version.id))!;
    raw.canonical.diagram.nodes[0]!.label = "tampered";
    await provider.put("versions", version.id, raw);
    const v = await verifyVersion(provider, version.id);
    expect(v.status).toBe("corrupt");
    expect(v.actualHash).not.toBe(v.expectedHash);
  });

  it("skips an exact duplicate of the latest version", async () => {
    const { env, provider, doc, snap } = await setup();
    const first = await snap(["A", "B"]);
    env.advance(120_000);
    const again = await snap(["A", "B"], { summary: "same content" });
    expect(again.outcome).toBe("duplicate");
    expect(again.version.id).toBe(first.version.id);
    expect(await listVersions(provider, doc.id)).toHaveLength(1);
    expect(again.documentRevision).toBe(first.documentRevision);
  });

  it("coalesces same-source snapshots within 60 s, recomputing the hash and keeping the parent chain", async () => {
    const { env, provider, doc, snap } = await setup();
    const v1 = await snap(["A"], { source: "ai-generate" });
    env.advance(120_000);
    const v2 = await snap(["A", "B"]);
    env.advance(10_000);
    const v3 = await snap(["A", "B", "C"], { summary: "third" });
    expect(v3.outcome).toBe("coalesced");
    expect(v3.version.id).toBe(v2.version.id);
    expect(v3.version.parentVersionId).toBe(v1.version.id);
    expect(v3.version.summary).toBe("third");
    expect(v3.version.contentHash).not.toBe(v2.version.contentHash);
    expect(v3.version.contentHash).toBe(await hashCanonical(v3.version.canonical));
    expect(v3.version.canonical.diagram.nodes.map((n) => n.label)).toEqual(["A", "B", "C"]);
    expect(v3.version.updatedAt).toBe(env.now());
    expect(await verifyVersion(provider, v3.version.id)).toMatchObject({ status: "ok" });
    expect(await listVersions(provider, doc.id)).toHaveLength(2);

    // a different source starts a new version, and so does the end of the window
    env.advance(5_000);
    const ai = await snap(["A", "B", "C", "D"], { source: "ai-proposal", aiProposalId: "prop-1" });
    expect(ai.outcome).toBe("created");
    expect(ai.version.parentVersionId).toBe(v2.version.id);
    expect(ai.version.aiProposalId).toBe("prop-1");
    env.advance(61_000);
    const late = await snap(["A", "B", "C", "D", "E"], { source: "ai-proposal" });
    expect(late.outcome).toBe("created");
    const list = await listVersions(provider, doc.id);
    expect(list.map((v) => v.id)).toEqual([
      late.version.id,
      ai.version.id,
      v2.version.id,
      v1.version.id,
    ]);
  });

  it("never coalesces a snapshot taken with coalesce: false (duplicates are still skipped)", async () => {
    const { env, provider, doc, snap } = await setup();
    const v1 = await snap(["A"], { source: "import", summary: "Initial version (imported)" });
    env.advance(5_000);
    const kept = await snap(["A", "B"], { source: "import", coalesce: false });
    expect(kept.outcome).toBe("created");
    expect(kept.version.id).not.toBe(v1.version.id);
    expect(kept.version.parentVersionId).toBe(v1.version.id);
    env.advance(5_000);
    const dup = await snap(["A", "B"], { source: "import", coalesce: false });
    expect(dup.outcome).toBe("duplicate");
    const list = await listVersions(provider, doc.id);
    expect(list.map((v) => v.canonical.diagram.nodes.map((n) => n.label))).toEqual([
      ["A", "B"],
      ["A"],
    ]);
    await expect(snap(["C"], { coalesce: "no" as unknown as boolean })).rejects.toMatchObject({
      code: "invalid",
    });
  });

  it("caps the history, pruning the oldest but never the current version or the latest restore anchors", async () => {
    const { env, provider, doc, snap } = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      env.advance(61_000);
      ids.push((await snap(["A", `v${i}`], {}, 5)).version.id);
    }
    // restore the oldest: it, the pre-restore and the result become anchors
    const current = (await getDocument(provider, doc.id))!;
    const restore = await restoreVersion(provider, doc.id, ids[0]!, current.revision, {
      env,
      cap: 5,
    });
    for (let i = 4; i < 12; i++) {
      env.advance(61_000);
      const r = await snapshotVersion(
        provider,
        {
          projectId: current.projectId,
          documentId: doc.id,
          canonical: canonical(["A", `v${i}`]),
          summary: `v${i}`,
          source: "manual-edit",
        },
        { env, cap: 5 },
      );
      ids.push(r.version.id);
    }
    const list = await listVersions(provider, doc.id);
    expect(list).toHaveLength(5);
    const kept = new Set(list.map((v) => v.id));
    expect(kept.has(ids[0]!)).toBe(true); // restored-from anchor
    expect(kept.has(restore.preRestoreVersionId)).toBe(true);
    expect(kept.has(restore.newVersionId)).toBe(true);
    expect(kept.has(ids.at(-1)!)).toBe(true); // current
    expect((await getDocument(provider, doc.id))?.currentVersionId).toBe(ids.at(-1));
    expect(kept.has(ids[1]!)).toBe(false);
  });

  it("caps at 50 by default", async () => {
    const { env, provider, doc, snap } = await setup();
    for (let i = 0; i < 53; i++) {
      env.advance(61_000);
      await snap(["A", `v${i}`]);
    }
    const list = await listVersions(provider, doc.id);
    expect(list).toHaveLength(50);
    expect(list.at(-1)?.summary).toBe("labels A,v3");
  });

  it("records requirements and ADR artifacts with the version; artifact changes alone are a new version", async () => {
    const { env, snap } = await setup();
    const reqs = { requirements: [{ id: "REQ-001", description: "Checkout under 1 s" }] };
    const a = await snap(["A"], { artifacts: { requirements: reqs } });
    expect(a.version.artifacts?.requirements).toEqual(reqs);
    env.advance(61_000);
    const b = await snap(["A"], { artifacts: { requirements: reqs, adrs: { adrs: [] } } });
    expect(b.outcome).toBe("created");
    await expectCode(snap(["A"], { artifacts: { other: 1 } as never }), "invalid");
    await expectCode(snap(["A"], { artifacts: { adrs: { f: () => 1 } } }), "invalid");
  });

  it("rejects invalid input", async () => {
    const { project, doc, provider, snap } = await setup();
    await expectCode(snap([], { canonical: { schema: "nope" } }), "invalid");
    await expectCode(snap(["A"], { source: "magic" as never }), "invalid");
    await expectCode(snap(["A"], { documentId: "d_bad" }), "invalid");
    await expectCode(snap(["A"], { parentVersionId: "v_x" }), "invalid");
    const other = await createProject(provider, { name: "Other" });
    await expectCode(snap(["A"], { projectId: other.id }), "not-found");
    expect(project.id).not.toBe(other.id);
    await archiveProject(provider, project.id);
    await expectCode(snap(["A", "Z"]), "invalid");
    expect(await listVersions(provider, doc.id)).toHaveLength(0);
  });
});

describe("restoreVersion / undoRestore", () => {
  async function history() {
    const ctx = await setup();
    const v1 = await ctx.snap(["A"]);
    ctx.env.advance(61_000);
    const saved = await saveDocument(
      ctx.provider,
      ctx.doc.id,
      { canonical: canonical(["A", "B"]) },
      v1.documentRevision,
      ctx.env,
    );
    const v2 = await ctx.snap(["A", "B"]);
    ctx.env.advance(61_000);
    // unsaved-as-version edit: the document differs from its latest version
    const edited = await saveDocument(
      ctx.provider,
      ctx.doc.id,
      { canonical: canonical(["A", "B", "C"]) },
      v2.documentRevision,
      ctx.env,
    );
    expect(saved.revision).toBeLessThan(edited.revision);
    return { ...ctx, v1: v1.version, v2: v2.version, edited };
  }

  it("snapshots the current content first, restores, records metadata, and undo brings it back", async () => {
    const { provider, env, doc, project, v1, v2, edited } = await history();
    const r = await restoreVersion(provider, doc.id, v1.id, edited.revision, { env });
    const after = (await getDocument(provider, doc.id))!;
    expect(after.canonical).toEqual(v1.canonical);
    expect(after.revision).toBe(r.documentRevision);
    expect(after.currentVersionId).toBe(r.newVersionId);
    expect(after.sourceSummary).toEqual({ nodeCount: 1, edgeCount: 0 });

    const pre = (await getVersion(provider, r.preRestoreVersionId))!;
    expect(pre.source).toBe("restore");
    expect(pre.summary).toMatch(/^Before restore to /);
    expect(pre.canonical).toEqual(edited.canonical);
    expect(pre.parentVersionId).toBe(v2.id);
    const result = (await getVersion(provider, r.newVersionId))!;
    expect(result.source).toBe("restore");
    expect(result.parentVersionId).toBe(v1.id);
    expect(result.contentHash).toBe(v1.contentHash);
    const list = await listVersions(provider, doc.id);
    expect(list.slice(0, 2).map((v) => v.id)).toEqual([r.newVersionId, r.preRestoreVersionId]);

    const meta = await listArtifacts(provider, project.id, {
      documentId: doc.id,
      kind: "import-metadata",
    });
    expect(meta).toHaveLength(1);
    expect(meta[0]!.payload).toMatchObject({
      restoredFromVersionId: v1.id,
      preRestoreVersionId: r.preRestoreVersionId,
      newVersionId: r.newVersionId,
    });

    env.advance(1_000);
    const undo = await undoRestore(provider, doc.id, r, r.documentRevision, { env });
    const back = (await getDocument(provider, doc.id))!;
    expect(back.canonical).toEqual(edited.canonical);
    expect(undo.restoredFromVersionId).toBe(r.preRestoreVersionId);
    // the restored content was itself snapshotted before the undo: nothing is lost
    expect((await getVersion(provider, undo.preRestoreVersionId))!.canonical).toEqual(v1.canonical);
    const meta2 = await listArtifacts(provider, project.id, {
      documentId: doc.id,
      kind: "import-metadata",
    });
    expect(meta2).toHaveLength(1);
    expect((meta2[0]!.payload as { restores: unknown[] }).restores).toHaveLength(2);
  });

  it("refuses a stale document revision and writes nothing", async () => {
    const { provider, env, doc, v1, edited } = await history();
    const before = await dump(provider);
    await expectCode(
      restoreVersion(provider, doc.id, v1.id, edited.revision - 1, { env }),
      "conflict",
    );
    expect(await dump(provider)).toBe(before);
    const r = await restoreVersion(provider, doc.id, v1.id, edited.revision, { env });
    const before2 = await dump(provider);
    await expectCode(undoRestore(provider, doc.id, r, edited.revision, { env }), "conflict");
    expect(await dump(provider)).toBe(before2);
  });

  it("leaves unrelated projects untouched", async () => {
    const { provider, env, doc, v1, edited } = await history();
    const other = await createProject(provider, { name: "Other" }, env);
    const otherDoc = await createDocument(
      provider,
      other.id,
      { name: "X", canonical: canonical(["Q"]) },
      env,
    );
    await snapshotVersion(
      provider,
      {
        projectId: other.id,
        documentId: otherDoc.id,
        canonical: canonical(["Q"]),
        summary: "q",
        source: "import",
      },
      { env },
    );
    const snapshot = async () =>
      JSON.stringify([
        await provider.getByIndex("documents", "projectId", other.id),
        await provider.getByIndex("versions", "projectId", other.id),
        await provider.getByIndex("artifacts", "projectId", other.id),
        await provider.get("projects", other.id),
      ]);
    const before = await snapshot();
    const r = await restoreVersion(provider, doc.id, v1.id, edited.revision, { env });
    await undoRestore(provider, doc.id, r, r.documentRevision, { env });
    expect(await snapshot()).toBe(before);
  });

  it("refuses corrupt versions, versions of other documents and unknown undo targets", async () => {
    const { provider, env, doc, project, v1, v2, edited } = await history();
    const raw = (await provider.get<StoredVersion>("versions", v1.id))!;
    raw.canonical.diagram.name = "tampered";
    await provider.put("versions", v1.id, raw);
    await expectCode(restoreVersion(provider, doc.id, v1.id, edited.revision, { env }), "invalid");
    const doc2 = await createDocument(
      provider,
      project.id,
      { name: "B", canonical: canonical(["X"]) },
      env,
    );
    await expectCode(restoreVersion(provider, doc2.id, v2.id, doc2.revision, { env }), "not-found");
    await expectCode(
      undoRestore(
        provider,
        doc.id,
        { preRestoreVersionId: v2.id, newVersionId: v2.id },
        edited.revision,
        { env },
      ),
      "not-found",
    );
  });
});
