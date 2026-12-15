import { describe, expect, it } from "vitest";
import { MemoryProvider } from "../src/memory-provider.ts";
import { createProject } from "../src/projects.ts";
import { createDocument, getDocument, saveDocument } from "../src/documents.ts";
import {
  clearRecovery,
  readRecovery,
  shouldOfferRecovery,
  writeRecovery,
} from "../src/recovery.ts";
import { chainDoc, testEnv } from "./test-env.ts";

describe("recovery snapshots", () => {
  it("write/read/clear a validated snapshot without touching the document", async () => {
    const p = new MemoryProvider();
    const env = testEnv();
    const pr = await createProject(p, { name: "P" }, env);
    const d = await createDocument(p, pr.id, { name: "D", canonical: chainDoc(2) }, env);
    expect(await readRecovery(p, d.id)).toBeUndefined();
    const snap = await writeRecovery(p, d.id, chainDoc(5), {}, env);
    expect(snap).toMatchObject({ projectId: pr.id, documentId: d.id, baseRevision: 1 });
    const read = await readRecovery(p, d.id);
    expect(read?.canonical.diagram.nodes).toHaveLength(5);
    // never auto-applied
    expect((await getDocument(p, d.id))?.canonical.diagram.nodes).toHaveLength(2);
    await clearRecovery(p, d.id);
    expect(await readRecovery(p, d.id)).toBeUndefined();
  });

  it("refuses invalid content and unknown documents", async () => {
    const p = new MemoryProvider();
    const env = testEnv();
    const pr = await createProject(p, { name: "P" }, env);
    const d = await createDocument(p, pr.id, { name: "D", canonical: chainDoc(2) }, env);
    await expect(writeRecovery(p, d.id, { bad: 1 }, {}, env)).rejects.toMatchObject({
      code: "invalid",
    });
    await expect(
      writeRecovery(p, "d_" + "0".repeat(22), chainDoc(), {}, env),
    ).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(readRecovery(p, "x")).rejects.toMatchObject({ code: "invalid" });
  });

  it("offers a snapshot only when newer than the stored document and different", async () => {
    const p = new MemoryProvider();
    const env = testEnv();
    const pr = await createProject(p, { name: "P" }, env);
    const d = await createDocument(p, pr.id, { name: "D", canonical: chainDoc(2) }, env);
    const same = await writeRecovery(p, d.id, chainDoc(2), {}, env);
    expect(shouldOfferRecovery(same, d)).toBe(false); // identical content
    const diff = await writeRecovery(p, d.id, chainDoc(3), {}, env);
    expect(shouldOfferRecovery(diff, d)).toBe(true);
    const saved = await saveDocument(p, d.id, { canonical: chainDoc(4) }, 1, env);
    expect(shouldOfferRecovery(diff, saved)).toBe(false); // the document is newer
    expect(shouldOfferRecovery(undefined, saved)).toBe(false);
  });
});
