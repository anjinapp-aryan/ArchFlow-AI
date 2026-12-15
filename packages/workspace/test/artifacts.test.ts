import { beforeEach, describe, expect, it } from "vitest";
import { MemoryProvider } from "../src/memory-provider.ts";
import { archiveProject, createProject } from "../src/projects.ts";
import { createDocument } from "../src/documents.ts";
import {
  ARTIFACT_LIMITS,
  appendBounded,
  getArtifact,
  getArtifactById,
  listArtifacts,
  putArtifact,
  removeArtifact,
  validateArtifactPayload,
} from "../src/artifacts.ts";
import { metaKeys } from "../src/db-schema.ts";
import { WorkspaceError } from "../src/provider.ts";
import { chainDoc, testEnv } from "./test-env.ts";

let p: MemoryProvider;
let env: ReturnType<typeof testEnv>;
let projectId: string;
let documentId: string;
beforeEach(async () => {
  p = new MemoryProvider();
  env = testEnv();
  projectId = (await createProject(p, { name: "Proj" }, env)).id;
  documentId = (await createDocument(p, projectId, { name: "Doc", canonical: chainDoc() }, env)).id;
});

const invalid = (kind: Parameters<typeof validateArtifactPayload>[0], payload: unknown): void => {
  expect(() => validateArtifactPayload(kind, payload)).toThrow(WorkspaceError);
};

describe("artifact payload validation", () => {
  it("accepts plain JSON objects and refuses everything else", () => {
    expect(validateArtifactPayload("requirements", { items: ["a"] })).toBeGreaterThan(0);
    invalid("requirements", [1]);
    invalid("requirements", "x");
    invalid("requirements", { d: new Date() });
    invalid("requirements", { n: NaN });
    invalid("requirements", { f: () => 1 });
    invalid("nonsense" as never, {});
    let deep: Record<string, unknown> = {};
    const root = deep;
    for (let i = 0; i < 80; i++) {
      const next = {};
      deep.x = next;
      deep = next;
    }
    invalid("preferences", root);
  });

  it("caps the serialized size at 512 KB", () => {
    expect(() =>
      validateArtifactPayload("adrs", { s: "x".repeat(ARTIFACT_LIMITS.maxBytes - 20) }),
    ).not.toThrow();
    invalid("adrs", { s: "x".repeat(ARTIFACT_LIMITS.maxBytes) });
  });

  it("bounds ai-conversation messages", () => {
    const msg = { role: "user", text: "hi" };
    validateArtifactPayload("ai-conversation", { messages: Array(200).fill(msg) });
    invalid("ai-conversation", { messages: Array(201).fill(msg) });
    invalid("ai-conversation", { messages: [{ role: "robot", text: "x" }] });
    invalid("ai-conversation", { messages: [{ role: "user" }] });
    invalid("ai-conversation", {});
  });

  it("bounds ai-proposal entries and checks version ids and states", () => {
    const entry = {
      id: "prop-1",
      proposal: { ops: [] },
      baseVersionId: null,
      state: "pending",
      resultVersionId: null,
      createdAt: "2026-12-15T00:00:00.000Z",
    };
    validateArtifactPayload("ai-proposal", { entries: Array(50).fill(entry) });
    invalid("ai-proposal", { entries: Array(51).fill(entry) });
    invalid("ai-proposal", { entries: [{ ...entry, state: "maybe" }] });
    invalid("ai-proposal", { entries: [{ ...entry, baseVersionId: "v_short" }] });
    validateArtifactPayload("ai-proposal", {
      entries: [{ ...entry, state: "applied", resultVersionId: env.id("v") }],
    });
  });

  it("simulation holds config and summary metrics only; story holds no chapters", () => {
    validateArtifactPayload("simulation", { config: { rps: 10 }, metrics: { p95: 120 } });
    invalid("simulation", { config: {}, runs: [] });
    invalid("simulation", { config: {}, events: [] });
    invalid("simulation", { config: { blob: "x".repeat(70 * 1024) } });
    validateArtifactPayload("story", { theme: "dark", speed: 1 });
    invalid("story", { chapters: [] });
  });

  it("appendBounded drops the oldest entries", () => {
    expect(appendBounded([1, 2, 3], 4, 3)).toEqual([2, 3, 4]);
    expect(appendBounded([], 1, 3)).toEqual([1]);
  });
});

describe("artifacts", () => {
  it("upserts one record per (project, document, kind) with a generated a_ id", async () => {
    const a1 = await putArtifact(
      p,
      { projectId, documentId, kind: "requirements", payload: { v: 1 } },
      {},
      env,
    );
    expect(a1.id).toMatch(/^a_[0-9A-HJKMNP-TV-Z]{22}$/);
    const a2 = await putArtifact(
      p,
      { projectId, documentId, kind: "requirements", payload: { v: 2 } },
      {},
      env,
    );
    expect(a2.id).toBe(a1.id);
    expect(a2.revision).toBe(2);
    expect(a2.createdAt).toBe(a1.createdAt);
    const projLevel = await putArtifact(
      p,
      { projectId, documentId: null, kind: "requirements", payload: { v: 3 } },
      {},
      env,
    );
    expect(projLevel.id).not.toBe(a1.id);
    expect((await getArtifact(p, projectId, documentId, "requirements"))?.payload).toEqual({
      v: 2,
    });
    expect((await getArtifact(p, projectId, null, "requirements"))?.payload).toEqual({ v: 3 });
    expect(await getArtifact(p, projectId, documentId, "adrs")).toBeUndefined();
    expect((await getArtifactById(p, a1.id))?.revision).toBe(2);
    expect(await listArtifacts(p, projectId)).toHaveLength(2);
    expect(await listArtifacts(p, projectId, { documentId: null })).toHaveLength(1);
    expect(await listArtifacts(p, projectId, { kind: "adrs" })).toHaveLength(0);
  });

  it("concurrent first writes from two tabs create a single artifact", async () => {
    await Promise.all(
      [1, 2, 3].map((v) =>
        putArtifact(p, { projectId, documentId, kind: "story", payload: { v } }, {}, env),
      ),
    );
    expect(await listArtifacts(p, projectId, { kind: "story" })).toHaveLength(1);
  });

  it("expectedRevision makes the upsert optimistic", async () => {
    const a = await putArtifact(
      p,
      { projectId, documentId, kind: "adrs", payload: { v: 1 } },
      { expectedRevision: 0 },
      env,
    );
    await expect(
      putArtifact(
        p,
        { projectId, documentId, kind: "adrs", payload: { v: 2 } },
        { expectedRevision: 0 },
        env,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    const b = await putArtifact(
      p,
      { projectId, documentId, kind: "adrs", payload: { v: 2 } },
      { expectedRevision: a.revision },
      env,
    );
    expect(b.revision).toBe(2);
  });

  it("refuses documents of another project, archived projects and invalid payloads", async () => {
    const other = await createProject(p, { name: "Other" }, env);
    await expect(
      putArtifact(p, { projectId: other.id, documentId, kind: "adrs", payload: {} }, {}, env),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      putArtifact(
        p,
        { projectId, documentId, kind: "ai-conversation", payload: { messages: 1 } },
        {},
        env,
      ),
    ).rejects.toMatchObject({ code: "invalid" });
    await archiveProject(p, other.id, undefined, env);
    await expect(
      putArtifact(p, { projectId: other.id, documentId: null, kind: "adrs", payload: {} }, {}, env),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(await p.keys("artifacts")).toEqual([]);
  });

  it("remove deletes the artifact and its slot; a new put creates a fresh record", async () => {
    const a = await putArtifact(
      p,
      { projectId, documentId, kind: "alternatives", payload: {} },
      {},
      env,
    );
    await removeArtifact(p, a.id);
    expect(await getArtifactById(p, a.id)).toBeUndefined();
    expect(
      await p.get("meta", metaKeys.artifactSlot(projectId, documentId, "alternatives")),
    ).toBeUndefined();
    const b = await putArtifact(
      p,
      { projectId, documentId, kind: "alternatives", payload: {} },
      {},
      env,
    );
    expect(b.id).not.toBe(a.id);
    expect(b.revision).toBe(1);
  });

  it("a stale slot (artifact missing) is repaired on the next put", async () => {
    const a = await putArtifact(p, { projectId, documentId, kind: "adrs", payload: {} }, {}, env);
    await p.delete("artifacts", a.id);
    const b = await putArtifact(
      p,
      { projectId, documentId, kind: "adrs", payload: { v: 1 } },
      {},
      env,
    );
    expect(b.id).not.toBe(a.id);
    expect((await getArtifact(p, projectId, documentId, "adrs"))?.id).toBe(b.id);
  });
});
