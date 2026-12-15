import { describe, expect, it } from "vitest";
import type { CanonicalDocument } from "@archflow/canonical-model";
import { compareArtifacts, compareDocuments, compareVersions } from "../src/compare.ts";
import { createDocument } from "../src/documents.ts";
import { seededIds, type WorkspaceEnv } from "../src/ids.ts";
import { MemoryProvider } from "../src/memory-provider.ts";
import { createProject } from "../src/projects.ts";
import { snapshotVersion } from "../src/versions.ts";

function base(): CanonicalDocument {
  return {
    schema: "archflow/canonical@1",
    diagram: {
      id: "shop",
      name: "Shop",
      nodes: [
        { id: "web", label: "Web", kind: "client", x: 0, y: 0, w: 120, h: 60, groupId: "edge" },
        { id: "api", label: "API", kind: "service", x: 200, y: 0, w: 120, h: 60, groupId: "app" },
        { id: "db", label: "Orders DB", kind: "db", x: 400, y: 0, w: 120, h: 60, groupId: "app" },
      ],
      edges: [
        { id: "e1", from: "web", to: "api", label: "HTTPS" },
        { id: "e2", from: "api", to: "db", label: "SQL" },
      ],
      groups: [
        { id: "cloud", label: "Cloud" },
        { id: "edge", label: "Edge", parentId: "cloud" },
        { id: "app", label: "App tier", parentId: "cloud" },
      ],
    },
  } as CanonicalDocument;
}

const clone = (d: CanonicalDocument): CanonicalDocument => structuredClone(d);

describe("compareDocuments", () => {
  it("reports nothing for identical documents", () => {
    const d = compareDocuments(base(), base());
    expect(d.identical).toBe(true);
    expect(d.layoutOnly).toBe(0);
    expect(d.semantic.changes).toEqual([]);
  });

  it("reports added, removed and changed components with the changed fields", () => {
    const after = clone(base());
    after.diagram.nodes.push({
      id: "cache",
      label: "Cache",
      kind: "cache",
      x: 400,
      y: 200,
      w: 120,
      h: 60,
    });
    after.diagram.nodes = after.diagram.nodes.filter((n) => n.id !== "web");
    after.diagram.edges = after.diagram.edges.filter((e) => e.id !== "e1");
    after.diagram.nodes.find((n) => n.id === "db")!.config = { engine: "postgres" };
    after.diagram.nodes.find((n) => n.id === "api")!.label = "Orders API";
    const d = compareDocuments(base(), after);
    expect(d.nodesAdded.map((n) => n.id)).toEqual(["cache"]);
    expect(d.nodesRemoved.map((n) => n.id)).toEqual(["web"]);
    expect(d.nodesChanged.map((c) => [c.after.id, c.fields])).toEqual([
      ["api", ["label"]],
      ["db", ["config"]],
    ]);
    expect(d.edgesRemoved.map((e) => e.id)).toEqual(["e1"]);
    expect(d.identical).toBe(false);
    expect(d.semantic.summary.added).toBeGreaterThanOrEqual(1);
    expect(d.semantic.summary.removed).toBeGreaterThanOrEqual(1);
  });

  it("reports connection changes", () => {
    const after = clone(base());
    after.diagram.edges[1]!.to = "web";
    after.diagram.edges[0]!.stroke = "dashed";
    after.diagram.edges.push({ id: "e3", from: "web", to: "db" } as never);
    const d = compareDocuments(base(), after);
    expect(d.edgesAdded.map((e) => e.id)).toEqual(["e3"]);
    expect(d.edgesChanged.map((c) => [c.after.id, c.fields])).toEqual([
      ["e1", ["stroke"]],
      ["e2", ["to"]],
    ]);
  });

  it("reports hierarchy moves of components and boundaries", () => {
    const after = clone(base());
    after.diagram.nodes.find((n) => n.id === "db")!.groupId = "edge";
    delete after.diagram.nodes.find((n) => n.id === "web")!.groupId;
    after.diagram.groups.find((g) => g.id === "app")!.parentId = "edge";
    const d = compareDocuments(base(), after);
    expect(d.hierarchy).toEqual([
      { kind: "node", id: "web", label: "Web", beforeParentId: "edge", afterParentId: null },
      { kind: "node", id: "db", label: "Orders DB", beforeParentId: "app", afterParentId: "edge" },
      {
        kind: "group",
        id: "app",
        label: "App tier",
        beforeParentId: "cloud",
        afterParentId: "edge",
      },
    ]);
    expect(d.groupsChanged.map((c) => c.fields)).toEqual([["parentId"]]);
  });

  it("ignores pure layout changes but counts them", () => {
    const after = clone(base());
    for (const n of after.diagram.nodes) {
      n.x += 50;
      n.w = 160;
    }
    after.diagram.edges[0]!.waypoints = [{ x: 10, y: 10 }];
    after.diagram.edges[1]!.routing = "orthogonal";
    after.diagram.edges[1]!.labelPos = 0.3;
    after.diagram.groups[0]!.frame = { x: 0, y: 0, w: 900, h: 400 };
    const d = compareDocuments(base(), after);
    expect(d.nodesChanged).toEqual([]);
    expect(d.edgesChanged).toEqual([]);
    expect(d.groupsChanged).toEqual([]);
    expect(d.layoutOnly).toBe(3 + 2 + 1);
    expect(d.identical).toBe(true);
    expect(d.semantic.changes).toEqual([]);
  });

  it("flags scenario, story, presentation and diagram changes", () => {
    const after = clone(base());
    after.presentation = { theme: "dark" };
    after.diagram.name = "Shop v2";
    after.story = { chapters: [{ id: "c1", title: "Intro", fromMs: 0, durationMs: 1000 }] };
    const d = compareDocuments(base(), after);
    expect(d).toMatchObject({
      presentationChanged: true,
      storyChanged: true,
      diagramChanged: true,
      scenarioChanged: false,
      identical: false,
    });
  });

  it("does not mutate its inputs", () => {
    const a = base();
    const b = clone(base());
    b.diagram.nodes[0]!.label = "X";
    const ja = JSON.stringify(a);
    const jb = JSON.stringify(b);
    compareDocuments(a, b);
    expect(JSON.stringify(a)).toBe(ja);
    expect(JSON.stringify(b)).toBe(jb);
  });
});

describe("compareArtifacts", () => {
  const req = (id: string, description: string, priority = "must") => ({
    id,
    description,
    category: "performance",
    kind: "non_functional",
    priority,
  });

  it("compares requirements by id", () => {
    const before = {
      schema: "archflow.requirements/1",
      requirements: [req("REQ-001", "Fast"), req("REQ-002", "Secure")],
    };
    const after = {
      schema: "archflow.requirements/1",
      requirements: [req("REQ-001", "Fast", "should"), req("REQ-003", "Cheap")],
    };
    const d = compareArtifacts(before, after);
    expect(d.kind).toBe("requirements");
    expect(d.added.map((e) => e.id)).toEqual(["REQ-003"]);
    expect(d.removed.map((e) => e.id)).toEqual(["REQ-002"]);
    expect(d.changed.map((c) => [c.after.id, c.fields])).toEqual([["REQ-001", ["priority"]]]);
    expect(d.unchanged).toBe(0);
  });

  it("compares ADRs, pairing renumbered entries by title", () => {
    const adr = (id: string, title: string, status: string) => ({
      id,
      title,
      status,
      decision: "Use Postgres",
    });
    const before = {
      schema: "archflow.adr/1",
      adrs: [adr("ADR-001", "Database choice", "proposed"), adr("ADR-002", "Cache", "accepted")],
    };
    const after = {
      schema: "archflow.adr/1",
      adrs: [adr("ADR-001", "Database choice", "accepted"), adr("ADR-007", "cache ", "accepted")],
    };
    const d = compareArtifacts(before, after);
    expect(d.kind).toBe("adrs");
    expect(d.changed.map((c) => [c.before.id, c.after.id, c.fields])).toEqual([
      ["ADR-001", "ADR-001", ["status"]],
      ["ADR-002", "ADR-007", ["id", "title"]],
    ]);
    expect(d.added).toEqual([]);
    expect(d.removed).toEqual([]);
  });

  it("treats a missing payload as empty", () => {
    const d = compareArtifacts(undefined, { adrs: [{ id: "ADR-001", title: "T" }] });
    expect(d.kind).toBe("adrs");
    expect(d.added).toHaveLength(1);
    expect(compareArtifacts(null, undefined)).toMatchObject({
      kind: "none",
      added: [],
      removed: [],
    });
  });
});

describe("compareVersions", () => {
  it("compares stored versions including their requirements and ADRs", async () => {
    let t = Date.parse("2026-12-15T10:00:00.000Z");
    const env: WorkspaceEnv = { now: () => new Date(t).toISOString(), id: seededIds(7) };
    const provider = new MemoryProvider();
    const p = await createProject(provider, { name: "P" }, env);
    const d = await createDocument(provider, p.id, { name: "D", canonical: base() }, env);
    const v1 = await snapshotVersion(
      provider,
      {
        projectId: p.id,
        documentId: d.id,
        canonical: base(),
        summary: "one",
        source: "manual-edit",
        artifacts: { requirements: { requirements: [{ id: "REQ-001", description: "Fast" }] } },
      },
      { env },
    );
    t += 61_000;
    const after = clone(base());
    after.diagram.nodes.push({
      id: "q",
      label: "Queue",
      kind: "queue",
      x: 0,
      y: 300,
      w: 120,
      h: 60,
    });
    const v2 = await snapshotVersion(
      provider,
      {
        projectId: p.id,
        documentId: d.id,
        canonical: after,
        summary: "two",
        source: "ai-proposal",
        artifacts: {
          requirements: { requirements: [{ id: "REQ-001", description: "Very fast" }] },
          adrs: { adrs: [{ id: "ADR-001", title: "Queue" }] },
        },
      },
      { env },
    );
    const diff = compareVersions(v1.version, v2.version);
    expect(diff.before.id).toBe(v1.version.id);
    expect(diff.after.summary).toBe("two");
    expect(diff.nodesAdded.map((n) => n.id)).toEqual(["q"]);
    expect(diff.requirements.changed.map((c) => c.fields)).toEqual([["description"]]);
    expect(diff.adrs.added.map((e) => e.title)).toEqual(["Queue"]);
  });
});
