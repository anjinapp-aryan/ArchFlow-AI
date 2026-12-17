import { describe, expect, it } from "vitest";
import type { CanonicalDocument } from "@archflow/canonical-model";
import { STORES, migrateRecord, type ArtifactKind } from "../src/db-schema.ts";
import { WorkspaceEvents } from "../src/events.ts";
import { bundleToJson, type ProjectBundle } from "../src/export-import.ts";
import { hashCanonical } from "../src/hash.ts";
import { MemoryProvider } from "../src/memory-provider.ts";
import { WorkspaceError, type StorageProvider } from "../src/provider.ts";
import { openWorkspace, type Workspace } from "../src/workspace.ts";
import { chainDoc, testEnv } from "./test-env.ts";

/**
 * Security tests for the local workspace (threat model in docs/audits/PHASE6_SECURITY_REPORT.md):
 * project isolation inside one workspace, id validation on every entry point, prototype
 * pollution, non-JSON values, oversized input, malicious import bundles, markup stored as text,
 * export scope and migration safety.
 */

/** Every record of every store, as text: "nothing changed" means byte-identical storage. */
async function dump(p: StorageProvider): Promise<string> {
  const out: Record<string, unknown> = {};
  for (const s of STORES) {
    const keys = await p.keys(s);
    const values = await p.getAll(s);
    out[s] = keys.map((k, i) => [k, values[i]]);
  }
  return JSON.stringify(out);
}

const code = async (p: Promise<unknown> | (() => unknown)): Promise<string> => {
  try {
    await (typeof p === "function" ? p() : p);
    return "ok";
  } catch (e) {
    return e instanceof WorkspaceError ? e.code : `foreign:${String(e)}`;
  }
};

async function open(seed = 1, provider = new MemoryProvider()) {
  const env = testEnv(seed);
  const ws = await openWorkspace({ provider, env, events: new WorkspaceEvents({ channel: null }) });
  return { ws, env, base: provider };
}

/** One project with a document, two versions, a restore and artifacts; names carry `tag`. */
async function seedProject(ws: Workspace, env: ReturnType<typeof testEnv>, tag: string) {
  const project = await ws.projects.create({ name: `Project ${tag}`, description: `desc ${tag}` });
  const doc = await ws.documents.create(project.id, {
    name: `Doc ${tag}`,
    canonical: chainDoc(3, `Diagram ${tag}`),
  });
  const s1 = await ws.versions.snapshot({
    projectId: project.id,
    documentId: doc.id,
    canonical: chainDoc(3, `Diagram ${tag}`),
    summary: `v1 ${tag}`,
    source: "manual-edit",
  });
  env.advance(61_000);
  const s2 = await ws.versions.snapshot({
    projectId: project.id,
    documentId: doc.id,
    canonical: chainDoc(4, `Diagram ${tag}`),
    summary: `v2 ${tag}`,
    source: "manual-edit",
  });
  const restore = await ws.versions.restore(doc.id, s1.version.id, s2.documentRevision);
  for (const kind of ["requirements", "adrs"] as ArtifactKind[])
    await ws.artifacts.put({
      projectId: project.id,
      documentId: doc.id,
      kind,
      payload: { note: `${kind} ${tag}` },
    });
  await ws.artifacts.put({
    projectId: project.id,
    documentId: null,
    kind: "preferences",
    payload: { theme: `pref ${tag}` },
  });
  await ws.recovery.write(doc.id, chainDoc(5, `UNSAVED ${tag}`));
  const current = (await ws.documents.get(doc.id))!;
  return { project, doc: current, v1: s1.version, v2: s2.version, restore };
}

async function twoProjects() {
  const ctx = await open(7);
  const a = await seedProject(ctx.ws, ctx.env, "ALPHA");
  const b = await seedProject(ctx.ws, ctx.env, "BRAVO");
  return { ...ctx, a, b };
}

/** Recompute the integrity hash after tampering (the hash is corruption detection only). */
async function rehash(bundle: ProjectBundle): Promise<ProjectBundle> {
  const content: Partial<ProjectBundle> = { ...bundle };
  delete content.integrity;
  return {
    ...bundle,
    integrity: { algorithm: "sha256", contentHash: await hashCanonical(content) },
  };
}

describe("project isolation inside one workspace", () => {
  it("lists return only the requested project's records", async () => {
    const { ws, a, b } = await twoProjects();
    const docsA = await ws.documents.list(a.project.id);
    expect(docsA.map((d) => d.id)).toEqual([a.doc.id]);
    const versionsA = await ws.versions.list(a.doc.id);
    expect(versionsA.length).toBe(4); // v1, v2, pre-restore, restored
    expect(versionsA.every((v) => v.projectId === a.project.id && v.documentId === a.doc.id)).toBe(
      true,
    );
    const artsA = await ws.artifacts.list(a.project.id);
    expect(artsA.length).toBe(4); // requirements, adrs, preferences, import-metadata (restore)
    expect(artsA.every((x) => x.projectId === a.project.id)).toBe(true);
    expect(JSON.stringify([docsA, versionsA, artsA])).not.toMatch(/BRAVO/);
    // filters cannot widen the scope: B's document id under A's project yields nothing
    expect(await ws.artifacts.list(a.project.id, { documentId: b.doc.id })).toEqual([]);
    ws.close();
  });

  it("getVersion and getArtifactById with an owner scope never return another owner's record", async () => {
    const { ws, a, b } = await twoProjects();
    expect(await ws.versions.get(b.v1.id, { documentId: a.doc.id })).toBeUndefined();
    expect(await ws.versions.get(b.v1.id, { projectId: a.project.id })).toBeUndefined();
    expect((await ws.versions.get(a.v1.id, { documentId: a.doc.id }))?.id).toBe(a.v1.id);
    expect((await ws.versions.get(a.v1.id, { projectId: a.project.id }))?.id).toBe(a.v1.id);
    expect(await code(ws.versions.get(a.v1.id, { documentId: "nope" }))).toBe("invalid");
    const artB = (await ws.artifacts.list(b.project.id))[0]!;
    expect(await ws.artifacts.getById(artB.id, a.project.id)).toBeUndefined();
    expect((await ws.artifacts.getById(artB.id, b.project.id))?.id).toBe(artB.id);
    // the slot lookup is keyed by project: B's document under A's project finds nothing
    expect(await ws.artifacts.get(a.project.id, b.doc.id, "requirements")).toBeUndefined();
    ws.close();
  });

  it("restore, undo, snapshot and artifact writes across projects are refused and change nothing", async () => {
    const { ws, base, a, b } = await twoProjects();
    const before = await dump(base);
    // a version of another document (and project)
    expect(await code(ws.versions.restore(a.doc.id, b.v1.id, a.doc.revision))).toBe("not-found");
    // undo with another document's pre-restore version
    expect(await code(ws.versions.undoRestore(a.doc.id, b.restore, a.doc.revision))).toBe(
      "not-found",
    );
    // snapshot of B's document claiming A's project
    expect(
      await code(
        ws.versions.snapshot({
          projectId: a.project.id,
          documentId: b.doc.id,
          canonical: chainDoc(2),
          summary: "x",
          source: "manual-edit",
        }),
      ),
    ).toBe("not-found");
    // a snapshot of A's document whose parent is a version of B's document
    expect(
      await code(
        ws.versions.snapshot({
          projectId: a.project.id,
          documentId: a.doc.id,
          canonical: chainDoc(2),
          summary: "x",
          source: "manual-edit",
          parentVersionId: b.v1.id,
        }),
      ),
    ).toBe("invalid");
    // an artifact for B's document filed under A's project
    expect(
      await code(
        ws.artifacts.put({
          projectId: a.project.id,
          documentId: b.doc.id,
          kind: "story",
          payload: { theme: "x" },
        }),
      ),
    ).toBe("invalid");
    expect(await dump(base)).toBe(before);
    ws.close();
  });

  it("export contains only the selected project's data, no recovery state and no secrets", async () => {
    const { ws, a, b } = await twoProjects();
    const bundle = await ws.exportProject(a.project.id);
    const text = bundleToJson(bundle);
    expect(Object.keys(bundle).sort()).toEqual(
      [
        "artifacts",
        "documents",
        "exportedAt",
        "integrity",
        "meta",
        "project",
        "schema",
        "versions",
      ].sort(),
    );
    for (const id of [b.project.id, b.doc.id, b.v1.id, b.v2.id]) expect(text).not.toContain(id);
    expect(text).not.toMatch(/BRAVO/);
    // recovery snapshots, artifact slots and recent entries (meta store) are never exported
    expect(text).not.toMatch(/UNSAVED/);
    expect(text).not.toMatch(/"artifactId"|recovery\/|recent\//);
    // nothing credential-like is stored or exported by the workspace itself
    expect(text).not.toMatch(/api[_-]?key|secret|token|password|authorization|cookie/i);
    expect(bundle.documents.map((d) => d.id)).toEqual([a.doc.id]);
    expect(new Set(bundle.versions.map((v) => v.projectId))).toEqual(new Set([a.project.id]));
    expect(new Set(bundle.artifacts.map((x) => x.projectId))).toEqual(new Set([a.project.id]));
    ws.close();
  });

  it("markup in names, descriptions and summaries is stored and exported as plain text", async () => {
    const { ws, env } = await open(9);
    const markup = `<img src=x onerror="alert(1)"><script>alert('x')</script>&amp;`;
    const p = await ws.projects.create({ name: markup.slice(0, 120), description: markup });
    const d = await ws.documents.create(p.id, { name: `<b>doc</b>`, canonical: chainDoc(2) });
    const s = await ws.versions.snapshot({
      projectId: p.id,
      documentId: d.id,
      canonical: chainDoc(2),
      summary: `<svg onload=alert(1)>`,
      source: "manual-edit",
    });
    expect((await ws.projects.get(p.id))?.description).toBe(markup);
    expect((await ws.documents.get(d.id))?.name).toBe("<b>doc</b>");
    expect(s.version.summary).toBe("<svg onload=alert(1)>");
    const text = bundleToJson(await ws.exportProject(p.id));
    // JSON text, not HTML: parsing it back yields the identical strings
    expect((JSON.parse(text) as ProjectBundle).project.description).toBe(markup);
    // the workspace never escapes or rewrites text: rendering safety is the UI's textContent
    expect((await ws.projects.list({ search: "<script>" })).map((x) => x.id)).toEqual([p.id]);
    void env;
    ws.close();
  });
});

describe("invalid and malformed ids are rejected on every entry point", () => {
  const BAD: unknown[] = [
    "",
    "p_",
    "p_123",
    "p_aaaaaaaaaaaaaaaaaaaaaa", // lower case
    "p_IIIIIIIIIIIIIIIIIIIIII", // I, L, O, U are not Crockford
    "p_AAAAAAAAAAAAAAAAAAAAAA ",
    " p_AAAAAAAAAAAAAAAAAAAAAA",
    "p_AAAAAAAAAAAAAAAAAAAAAAA", // 23 characters
    "../../etc/passwd",
    "__proto__",
    "constructor",
    "recovery/d_AAAAAAAAAAAAAAAAAAAAAA",
    "p_AAAAAAAAAAAAAAAAAAAAAA\u0000",
    null,
    undefined,
    42,
    {},
    ["p_AAAAAAAAAAAAAAAAAAAAAA"],
  ];
  // each entry point with the id in the position under test; other arguments valid
  const P = "p_AAAAAAAAAAAAAAAAAAAAAA";
  const D = "d_AAAAAAAAAAAAAAAAAAAAAA";
  const V = "v_AAAAAAAAAAAAAAAAAAAAAA";
  const calls: Array<[string, (ws: Workspace, id: never) => Promise<unknown>]> = [
    ["projects.get", (ws, id) => ws.projects.get(id)],
    ["projects.update", (ws, id) => ws.projects.update(id, { name: "x" })],
    ["projects.rename", (ws, id) => ws.projects.rename(id, "x")],
    ["projects.setFavorite", (ws, id) => ws.projects.setFavorite(id, true)],
    ["projects.duplicate", (ws, id) => ws.projects.duplicate(id)],
    ["projects.archive", (ws, id) => ws.projects.archive(id)],
    ["projects.unarchive", (ws, id) => ws.projects.unarchive(id)],
    ["projects.remove", (ws, id) => ws.projects.remove(id)],
    ["projects.touchOpened", (ws, id) => ws.projects.touchOpened(id)],
    [
      "documents.create",
      (ws, id) => ws.documents.create(id, { name: "x", canonical: chainDoc(2) }),
    ],
    ["documents.get", (ws, id) => ws.documents.get(id)],
    ["documents.list", (ws, id) => ws.documents.list(id)],
    ["documents.save", (ws, id) => ws.documents.save(id, { canonical: chainDoc(2) }, 1)],
    ["documents.rename", (ws, id) => ws.documents.rename(id, "x")],
    ["documents.remove", (ws, id) => ws.documents.remove(id)],
    [
      "versions.snapshot(project)",
      (ws, id) =>
        ws.versions.snapshot({
          projectId: id,
          documentId: D,
          canonical: chainDoc(2),
          summary: "x",
          source: "manual-edit",
        }),
    ],
    [
      "versions.snapshot(document)",
      (ws, id) =>
        ws.versions.snapshot({
          projectId: P,
          documentId: id,
          canonical: chainDoc(2),
          summary: "x",
          source: "manual-edit",
        }),
    ],
    [
      "versions.snapshot(parent)",
      (ws, id) =>
        ws.versions.snapshot({
          projectId: P,
          documentId: D,
          canonical: chainDoc(2),
          summary: "x",
          source: "manual-edit",
          parentVersionId: id,
        }),
    ],
    ["versions.list", (ws, id) => ws.versions.list(id)],
    ["versions.get", (ws, id) => ws.versions.get(id)],
    ["versions.verify", (ws, id) => ws.versions.verify(id)],
    ["versions.restore(document)", (ws, id) => ws.versions.restore(id, V, 1)],
    ["versions.restore(version)", (ws, id) => ws.versions.restore(D, id, 1)],
    [
      "versions.undoRestore",
      (ws, id) => ws.versions.undoRestore(D, { preRestoreVersionId: id, newVersionId: V }, 1),
    ],
    [
      "artifacts.put(project)",
      (ws, id) => ws.artifacts.put({ projectId: id, documentId: null, kind: "adrs", payload: {} }),
    ],
    [
      "artifacts.put(document)",
      (ws, id) => ws.artifacts.put({ projectId: P, documentId: id, kind: "adrs", payload: {} }),
    ],
    ["artifacts.get", (ws, id) => ws.artifacts.get(id, null, "adrs")],
    ["artifacts.getById", (ws, id) => ws.artifacts.getById(id)],
    ["artifacts.list", (ws, id) => ws.artifacts.list(id)],
    ["artifacts.remove", (ws, id) => ws.artifacts.remove(id)],
    ["exportProject", (ws, id) => ws.exportProject(id)],
    ["recovery.write", (ws, id) => ws.recovery.write(id, chainDoc(2))],
    ["recovery.read", (ws, id) => ws.recovery.read(id)],
    ["recovery.clear", (ws, id) => ws.recovery.clear(id)],
  ];

  // null means "none" for these optional references (a project-level artifact, the default parent)
  const NULLABLE = new Set(["versions.snapshot(parent)", "artifacts.put(document)"]);

  it("every entry point raises WorkspaceError('invalid') and writes nothing", async () => {
    const { ws, base } = await open(3);
    const before = await dump(base);
    const failures: string[] = [];
    for (const [name, fn] of calls)
      for (const bad of BAD) {
        if (NULLABLE.has(name) && (bad === null || bad === undefined)) continue;
        const c = await code(fn(ws, bad as never));
        if (c !== "invalid") failures.push(`${name}(${JSON.stringify(bad)}) -> ${c}`);
      }
    expect(failures).toEqual([]);
    expect(await dump(base)).toBe(before);
    ws.close();
  });

  it("an id with the wrong prefix is invalid, not a lookup in another store", async () => {
    const { ws, a } = await twoProjects();
    expect(await code(ws.projects.get(a.doc.id))).toBe("invalid");
    expect(await code(ws.documents.get(a.project.id))).toBe("invalid");
    expect(await code(ws.versions.get(a.doc.id))).toBe("invalid");
    expect(await code(ws.artifacts.getById(a.v1.id))).toBe("invalid");
    ws.close();
  });
});

describe("prototype pollution, non-JSON values and oversized input", () => {
  const polluted = (): void => {
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty("polluted");
  };

  it("artifact payloads with __proto__, constructor or prototype keys are refused", async () => {
    const { ws, base, a } = await twoProjects();
    const before = await dump(base);
    const payloads = [
      JSON.parse('{"__proto__":{"polluted":true}}'),
      JSON.parse('{"items":[{"__proto__":{"polluted":true}}]}'),
      JSON.parse('{"constructor":{"prototype":{"polluted":true}}}'),
      JSON.parse('{"deep":{"a":{"prototype":{"polluted":true}}}}'),
    ] as unknown[];
    for (const payload of payloads)
      expect(
        await code(
          ws.artifacts.put({ projectId: a.project.id, documentId: null, kind: "adrs", payload }),
        ),
      ).toBe("invalid");
    expect(await dump(base)).toBe(before);
    polluted();
    ws.close();
  });

  it("canonical documents with forbidden keys in free-form records are refused on every write path", async () => {
    const { ws, base, a } = await twoProjects();
    const withKey = (key: string): CanonicalDocument => {
      const doc = chainDoc(2);
      (doc.diagram.nodes[0] as { config?: unknown }).config = JSON.parse(`{"${key}":"x"}`);
      return doc;
    };
    // `__proto__`: the canonical schema parser already drops it (never an own key when stored)
    const proto = await ws.documents.create(a.project.id, {
      name: "proto",
      canonical: withKey("__proto__"),
    });
    const storedConfig = (await ws.documents.get(proto.id))!.canonical.diagram.nodes[0]!
      .config as object;
    expect(Object.hasOwn(storedConfig ?? {}, "__proto__")).toBe(false);
    expect(Object.getPrototypeOf(storedConfig ?? {})).toBe(Object.prototype);
    await ws.documents.remove(proto.id);
    const before = await dump(base);
    for (const key of ["constructor", "prototype"]) {
      const doc = withKey(key);
      expect(
        await code(ws.documents.create(a.project.id, { name: "x", canonical: doc })),
        `create ${key}`,
      ).toBe("invalid");
      expect(
        await code(ws.documents.save(a.doc.id, { canonical: doc }, a.doc.revision)),
        `save ${key}`,
      ).toBe("invalid");
      expect(
        await code(
          ws.versions.snapshot({
            projectId: a.project.id,
            documentId: a.doc.id,
            canonical: doc,
            summary: "x",
            source: "manual-edit",
          }),
        ),
        `snapshot ${key}`,
      ).toBe("invalid");
      expect(await code(ws.recovery.write(a.doc.id, doc)), `recovery ${key}`).toBe("invalid");
    }
    expect(await dump(base)).toBe(before);
    // a harmless config key is still accepted
    const ok = chainDoc(2);
    (ok.diagram.nodes[0] as { config?: unknown }).config = { engine: "postgres" };
    expect(await code(ws.documents.create(a.project.id, { name: "ok", canonical: ok }))).toBe("ok");
    expect(before).not.toBe(await dump(base));
    polluted();
    ws.close();
  });

  it("version-captured artifacts with forbidden keys are refused", async () => {
    const { ws, a } = await twoProjects();
    expect(
      await code(
        ws.versions.snapshot({
          projectId: a.project.id,
          documentId: a.doc.id,
          canonical: chainDoc(6),
          summary: "x",
          source: "manual-edit",
          artifacts: { requirements: JSON.parse('{"__proto__":{"polluted":true}}') },
        }),
      ),
    ).toBe("invalid");
    polluted();
    ws.close();
  });

  it("non-JSON values (functions, Dates, Maps, Sets, cycles, NaN, BigInt, class instances) are refused", async () => {
    const { ws, base, a } = await twoProjects();
    const before = await dump(base);
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    class Thing {
      x = 1;
    }
    const values: unknown[] = [
      { f: () => 1 },
      { d: new Date(0) },
      { m: new Map([["a", 1]]) },
      { s: new Set([1]) },
      cyclic,
      { n: Number.NaN },
      { n: Number.POSITIVE_INFINITY },
      { b: BigInt(1) },
      { t: new Thing() },
      { sym: Symbol("x") },
      { r: /x/ },
      new Thing(),
      [1, 2],
      "text",
      null,
    ];
    const failures: string[] = [];
    for (const [i, payload] of values.entries()) {
      const c = await code(
        ws.artifacts.put({ projectId: a.project.id, documentId: null, kind: "adrs", payload }),
      );
      if (c !== "invalid") failures.push(`#${i} -> ${c}`);
    }
    expect(failures).toEqual([]);
    // the same values inside a canonical document are refused by the schema gate
    for (const v of [new Date(0), () => 1, Number.NaN, new Map()]) {
      const doc = chainDoc(2) as unknown as { diagram: { nodes: Array<Record<string, unknown>> } };
      doc.diagram.nodes[0]!.x = v;
      expect(await code(ws.documents.create(a.project.id, { name: "x", canonical: doc }))).toBe(
        "invalid",
      );
    }
    expect(await dump(base)).toBe(before);
    ws.close();
  });

  it("oversized input is refused before anything is written", async () => {
    const { ws, base, a } = await twoProjects();
    const before = await dump(base);
    const big = "x".repeat(600 * 1024);
    expect(
      await code(
        ws.artifacts.put({
          projectId: a.project.id,
          documentId: null,
          kind: "adrs",
          payload: { big },
        }),
      ),
    ).toBe("invalid");
    expect(
      await code(
        ws.artifacts.put({
          projectId: a.project.id,
          documentId: a.doc.id,
          kind: "ai-conversation",
          payload: {
            messages: Array.from({ length: 201 }, () => ({ role: "user", text: "hi" })),
          },
        }),
      ),
    ).toBe("invalid");
    expect(
      await code(
        ws.artifacts.put({
          projectId: a.project.id,
          documentId: a.doc.id,
          kind: "simulation",
          payload: { config: {}, runs: [] },
        }),
      ),
    ).toBe("invalid");
    let deep: Record<string, unknown> = {};
    for (let i = 0; i < 80; i++) deep = { d: deep };
    expect(
      await code(
        ws.artifacts.put({
          projectId: a.project.id,
          documentId: null,
          kind: "adrs",
          payload: deep,
        }),
      ),
    ).toBe("invalid");
    expect(await code(ws.projects.create({ name: "x".repeat(121) }))).toBe("invalid");
    expect(await code(ws.projects.create({ name: "ok", description: "x".repeat(501) }))).toBe(
      "invalid",
    );
    expect(await code(ws.projects.create({ name: "   " }))).toBe("invalid");
    expect(await code(ws.projects.create({ name: "bell\u0007" }))).toBe("invalid");
    expect(
      await code(ws.documents.create(a.project.id, { name: "big", canonical: chainDoc(501) })),
    ).toBe("invalid");
    expect(await dump(base)).toBe(before);
    ws.close();
  });
});

describe("malicious import bundles", () => {
  async function exported() {
    const src = await twoProjects();
    const bundle = await src.ws.exportProject(src.a.project.id);
    return { ...src, bundle };
  }

  const errorsOf = async (ws: Workspace, input: unknown): Promise<string> => {
    const p = await ws.previewImport(input);
    expect(p.ok).toBe(false);
    return p.errors.join(" | ");
  };

  it("bad schema id, tampering, other-project references, duplicates and huge counts are refused without writes", async () => {
    const { ws, base, bundle, b } = await exported();
    const before = await dump(base);
    const clone = (): ProjectBundle => structuredClone(bundle);

    expect(await errorsOf(ws, { ...clone(), schema: "archflow/project-bundle@2" })).toMatch(
      /Not an ArchFlow project bundle/,
    );

    const tampered = clone();
    tampered.project.name = "Tampered";
    expect(await errorsOf(ws, tampered)).toMatch(/Integrity check failed/);

    const foreignDoc = clone();
    foreignDoc.documents[0]!.projectId = b.project.id;
    expect(await errorsOf(ws, await rehash(foreignDoc))).toMatch(/belongs to another project/);

    const foreignVersion = clone();
    foreignVersion.versions[0]!.documentId = b.doc.id;
    expect(await errorsOf(ws, await rehash(foreignVersion))).toMatch(/missing document/);

    const foreignArtifact = clone();
    foreignArtifact.artifacts.find((x) => x.documentId !== null)!.documentId = b.doc.id;
    expect(await errorsOf(ws, await rehash(foreignArtifact))).toMatch(/missing document/);

    const foreignCurrent = clone();
    foreignCurrent.documents[0]!.currentVersionId = b.v1.id;
    expect(await errorsOf(ws, await rehash(foreignCurrent))).toMatch(/current version/);

    const dup = clone();
    dup.versions.push(structuredClone(dup.versions[0]!));
    expect(await errorsOf(ws, await rehash(dup))).toMatch(/Duplicate id/);

    const idClash = clone();
    idClash.artifacts[0]!.id = idClash.versions[0]!.id.replace(/^v_/, "a_");
    idClash.versions[0]!.id = idClash.artifacts[0]!.id.replace(/^a_/, "v_");
    expect((await ws.previewImport(await rehash(idClash))).ok).toBe(true); // distinct prefixes

    const huge = clone();
    huge.documents = Array.from({ length: 201 }, () => structuredClone(bundle.documents[0]!));
    expect(await errorsOf(ws, await rehash(huge))).toMatch(/documents/);

    const manyVersions = clone();
    manyVersions.versions = Array.from({ length: 5001 }, () => ({}) as never);
    expect(await errorsOf(ws, manyVersions)).toMatch(/versions/);

    const pollutedText = bundleToJson(bundle).replace(
      '"schema": "archflow/project-bundle@1"',
      '"schema": "archflow/project-bundle@1", "__proto__": {"polluted": true}',
    );
    expect(await errorsOf(ws, pollutedText)).toMatch(/forbidden key/);
    const ctorPayload = clone();
    ctorPayload.artifacts[0]!.payload = { constructor: { prototype: { polluted: true } } };
    expect(await errorsOf(ws, await rehash(ctorPayload))).toMatch(/forbidden key/);

    const newer = clone();
    newer.meta.workspaceSchemaVersion = 99;
    expect(await errorsOf(ws, await rehash(newer))).toMatch(/newer ArchFlow/);

    for (const input of [tampered, foreignDoc, dup, huge, pollutedText])
      expect(await code(ws.importProject(input, "copy"))).toBe("invalid");
    expect(await dump(base)).toBe(before);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    ws.close();
  });

  it("merge import never links its history to another project's versions", async () => {
    // Victim workspace: one project with versions. Attacker bundle: a fresh project whose version
    // parent and restore links name the victim's version ids.
    const victim = await open(21);
    const v = await seedProject(victim.ws, victim.env, "VICTIM");
    const attacker = await open(22);
    const x = await seedProject(attacker.ws, attacker.env, "ATTACKER");
    const bundle = await attacker.ws.exportProject(x.project.id);
    const evil = structuredClone(bundle);
    for (const ver of evil.versions) {
      ver.parentVersionId = v.v1.id;
      if (ver.restore) {
        ver.restore.restoredFromVersionId = v.v2.id;
        ver.restore.preRestoreVersionId = v.v1.id;
      }
    }
    const preview = await victim.ws.previewImport(await rehash(evil));
    expect(preview.ok).toBe(true);
    const before = await dump(victim.base);
    const imported = await victim.ws.importProject(await rehash(evil), "merge");
    const docs = await victim.ws.documents.list(imported.id);
    const versions = await victim.ws.versions.list(docs[0]!.id);
    const victimIds = new Set([v.v1.id, v.v2.id]);
    for (const ver of versions) {
      expect(victimIds.has(ver.parentVersionId ?? "")).toBe(false);
      expect(victimIds.has(ver.restore?.restoredFromVersionId ?? "")).toBe(false);
      expect(victimIds.has(ver.restore?.preRestoreVersionId ?? "")).toBe(false);
    }
    // the victim's own records are untouched
    const after = JSON.parse(await dump(victim.base)) as Record<string, Array<[string, unknown]>>;
    const prior = JSON.parse(before) as Record<string, Array<[string, unknown]>>;
    for (const s of STORES)
      for (const [k, val] of prior[s]!)
        expect(after[s]!.find(([kk]) => kk === k)?.[1], `${s}/${k}`).toEqual(val);
    // and a restore of the victim's version through the imported document is refused
    expect(await code(victim.ws.versions.restore(docs[0]!.id, v.v1.id, docs[0]!.revision))).toBe(
      "not-found",
    );
    victim.ws.close();
    attacker.ws.close();
  });
});

describe("migration safety", () => {
  it("a database from a newer build is refused untouched; lazy migration failures leave data intact", async () => {
    const { base, a } = await twoProjects(); // ws left open: close() would close the provider
    // simulate a newer build: raise the database schema version
    const meta = (await base.get<{ revision: number }>("meta", "workspace/schemaVersion"))!;
    await base.put(
      "meta",
      "workspace/schemaVersion",
      { schemaVersion: 1, value: 2 },
      meta.revision,
    );
    const before = await dump(base);
    await expect(
      openWorkspace({ provider: base, events: new WorkspaceEvents({ channel: null }) }),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(await dump(base)).toBe(before);
    // a single future record is refused on read and never rewritten
    await base.put("meta", "workspace/schemaVersion", { schemaVersion: 1, value: 1 });
    const raw = (await base.get<Record<string, unknown>>("projects", a.project.id))!;
    await base.put("projects", a.project.id, { ...raw, schemaVersion: 2 });
    const ws2 = await openWorkspace({
      provider: base,
      events: new WorkspaceEvents({ channel: null }),
    });
    const snapshot = await dump(base);
    expect(await code(ws2.projects.get(a.project.id))).toBe("invalid");
    expect(await code(ws2.projects.update(a.project.id, { name: "x" }))).toBe("invalid");
    expect(await code(ws2.exportProject(a.project.id))).toBe("invalid");
    expect(await dump(base)).toBe(snapshot);
    ws2.close();
  });

  it("an older record is migrated on read; a failing step is reported and the input is unchanged", () => {
    const old = { schemaVersion: 1, title: "Old", tags: ["a"] };
    const frozen = JSON.stringify(old);
    const ok = migrateRecord(
      "projects",
      old,
      { projects: { 1: (r) => ({ ...r, name: r.title }) } },
      2,
    );
    expect(ok).toMatchObject({
      ok: true,
      migrated: true,
      record: { schemaVersion: 2, name: "Old" },
    });
    const mutating = migrateRecord(
      "projects",
      old,
      {
        projects: {
          1: (r) => {
            (r.tags as string[]).push("mutated");
            throw new Error("boom");
          },
        },
      },
      2,
    );
    expect(mutating).toMatchObject({ ok: false, code: "record.migration_failed" });
    expect(
      migrateRecord("projects", old, { projects: { 1: () => null as never } }, 2),
    ).toMatchObject({ ok: false, code: "record.migration_failed" });
    expect(JSON.stringify(old)).toBe(frozen);
  });
});
