import { describe, expect, it } from "vitest";
import { WorkspaceEvents } from "../src/events.ts";
import { BUNDLE_LIMITS, bundleToJson } from "../src/export-import.ts";
import { MemoryProvider } from "../src/memory-provider.ts";
import { openWorkspace } from "../src/workspace.ts";
import { edited, sizedDoc } from "./perf-harness.ts";
import { chainDoc, testEnv } from "./test-env.ts";

/**
 * The documented backup and restore procedure (docs/audits/PHASE6_RELIABILITY_REPORT.md,
 * "Backup and recovery"): export a project as a JSON bundle, verify version integrity, restore
 * into an empty browser profile through the import preview, verify again.
 */
const open = (seed: number, provider = new MemoryProvider()) =>
  openWorkspace({ provider, env: testEnv(seed), events: new WorkspaceEvents({ channel: null }) });

describe("backup and restore procedure", () => {
  it("export, lose the browser profile, preview, import (merge keeps ids), verify", async () => {
    const env = testEnv(31);
    const src = await openWorkspace({
      provider: new MemoryProvider(),
      env,
      events: new WorkspaceEvents({ channel: null }),
    });
    const project = await src.projects.create({ name: "Backed up", description: "procedure" });
    let content = chainDoc(40);
    const doc = await src.documents.create(project.id, { name: "Main", canonical: content });
    let rev = doc.revision;
    for (let i = 0; i < 6; i++) {
      content = edited(content, `e${i}`, 0.2);
      await src.documents.save(doc.id, { canonical: content }, rev);
      rev = (
        await src.versions.snapshot({
          projectId: project.id,
          documentId: doc.id,
          canonical: content,
          summary: `edit ${i}`,
          source: "manual-edit",
        })
      ).documentRevision;
      env.advance(61_000);
    }
    await src.artifacts.put({
      projectId: project.id,
      documentId: doc.id,
      kind: "adrs",
      payload: { adrs: [{ id: "ADR-1", title: "Use queues" }] },
    });
    // 1. integrity check before the backup
    for (const v of await src.versions.list(doc.id))
      expect((await src.versions.verify(v.id)).status).toBe("ok");
    // 2. backup file
    const file = bundleToJson(await src.exportProject(project.id));

    // 3. a new, empty profile (other device, cleared site data)
    const dst = await open(32);
    const preview = await dst.previewImport(file);
    expect(preview).toMatchObject({
      ok: true,
      projectId: project.id,
      projectName: "Backed up",
      documentCount: 1,
      versionCount: 6,
      artifactCount: 1,
      conflicts: [],
      projectExists: false,
      errors: [],
    });
    // 4. restore with the original ids
    const restored = await dst.importProject(file, "merge");
    expect(restored.id).toBe(project.id);
    const [rdoc] = await dst.documents.list(project.id);
    expect(rdoc!.id).toBe(doc.id);
    expect(rdoc!.canonical).toEqual((await src.documents.get(doc.id))!.canonical);
    // 5. verify after restore
    const versions = await dst.versions.list(doc.id);
    expect(versions.length).toBe(6);
    for (const v of versions) expect((await dst.versions.verify(v.id)).status).toBe("ok");
    expect(await dst.artifacts.get(project.id, doc.id, "adrs")).toBeDefined();
    // restoring the same file again is a no-op that reports every id as a conflict
    const again = await dst.previewImport(file);
    expect(again.projectExists).toBe(true);
    expect(again.mergeableDocumentCount).toBe(0);
    // the editor can continue: save and snapshot on the restored document
    const saved = await dst.documents.save(doc.id, { canonical: chainDoc(41) }, rdoc!.revision);
    expect(saved.revision).toBe(rdoc!.revision + 1);
    src.close();
    dst.close();
  });

  it("an exported object (not text) previews cleanly even when stored documents carried undefined members", async () => {
    const ws = await open(33);
    const p = await ws.projects.create({ name: "Undefined members" });
    const doc = chainDoc(3) as unknown as { diagram: { nodes: Array<Record<string, unknown>> } };
    doc.diagram.nodes[0]!.subtitle = undefined; // what an editor object can contain
    const d = await ws.documents.create(p.id, { name: "d", canonical: doc });
    await ws.versions.snapshot({
      projectId: p.id,
      documentId: d.id,
      canonical: doc,
      summary: "s",
      source: "manual-edit",
    });
    const bundle = await ws.exportProject(p.id);
    const other = await open(34);
    expect((await other.previewImport(bundle)).errors).toEqual([]);
    expect((await other.previewImport(bundleToJson(bundle))).errors).toEqual([]);
    ws.close();
    other.close();
  });

  it("a corrupted stored version is reported by verify and by the import preview of its backup", async () => {
    const provider = new MemoryProvider();
    const ws = await open(35, provider);
    const p = await ws.projects.create({ name: "Corrupt" });
    const d = await ws.documents.create(p.id, { name: "d", canonical: chainDoc(5) });
    const s = await ws.versions.snapshot({
      projectId: p.id,
      documentId: d.id,
      canonical: chainDoc(5),
      summary: "s",
      source: "manual-edit",
    });
    // bit rot / manual tampering in storage (DevTools): change content without the hash
    const raw = (await provider.get<Record<string, unknown>>("versions", s.version.id))!;
    const canonical = structuredClone(raw.canonical) as { diagram: { name: string } };
    canonical.diagram.name = "changed behind the hash";
    await provider.put("versions", s.version.id, { ...raw, canonical });
    expect((await ws.versions.verify(s.version.id)).status).toBe("corrupt");
    await expect(
      ws.versions.restore(d.id, s.version.id, (await ws.documents.get(d.id))!.revision),
    ).rejects.toMatchObject({ code: "invalid" });
    const preview = await ws.previewImport(bundleToJson(await ws.exportProject(p.id)));
    expect(preview.ok).toBe(false);
    expect(preview.errors.join(" ")).toMatch(/content hash mismatch/);
    ws.close();
  });

  it("the largest storable document with a full 50-version history exports under the import limit and restores", async () => {
    const env = testEnv(36);
    const ws = await openWorkspace({
      provider: new MemoryProvider(),
      env,
      events: new WorkspaceEvents({ channel: null }),
    });
    const p = await ws.projects.create({ name: "Max history" });
    let content = sizedDoc(500, 1500);
    const d = await ws.documents.create(p.id, { name: "max", canonical: content });
    let rev = d.revision;
    for (let i = 0; i < 52; i++) {
      content = edited(content, `m${i}`, 0.01);
      await ws.documents.save(d.id, { canonical: content }, rev);
      rev = (
        await ws.versions.snapshot({
          projectId: p.id,
          documentId: d.id,
          canonical: content,
          summary: `m${i}`,
          source: "manual-edit",
        })
      ).documentRevision;
      env.advance(61_000);
    }
    expect((await ws.versions.list(d.id)).length).toBe(50); // capped
    const text = bundleToJson(await ws.exportProject(p.id));
    const bytes = new TextEncoder().encode(text).length;
    console.log(
      `[backup size] 500 nodes + 1500 edges x 50 versions: ${(bytes / 1048576).toFixed(1)} MB ` +
        `(import limit ${BUNDLE_LIMITS.maxBytes / 1048576} MB)`,
    );
    expect(bytes).toBeGreaterThan(8 * 1048576); // the former 8 MB limit could not restore this
    expect(bytes).toBeLessThan(BUNDLE_LIMITS.maxBytes);
    const dst = await open(37);
    const preview = await dst.previewImport(text);
    expect(preview.errors).toEqual([]);
    const imported = await dst.importProject(text, "copy");
    const [doc] = await dst.documents.list(imported.id);
    expect((await dst.versions.list(doc!.id)).length).toBe(50);
    ws.close();
    dst.close();
  }, 120_000);
});
