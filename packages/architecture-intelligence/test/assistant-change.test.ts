import { describe, expect, it } from "vitest";
import { validateCanonical, type CanonicalDocument } from "@archflow/canonical-model";
import {
  applyChange,
  bindProposal,
  documentFingerprint,
  previewChange,
  sanitizeChangeProposal,
  type ChangeOperation,
  type ChangeProposal,
} from "../src/index.ts";
import { deepFreeze, doc, edge, node, threeTierDoc } from "./fixtures.ts";

const base = (): CanonicalDocument => {
  const d = threeTierDoc();
  d.diagram.nodes[0] = { ...d.diagram.nodes[0]!, x: 0, y: 0 };
  d.diagram.nodes[1] = { ...d.diagram.nodes[1]!, x: 200, y: 0 };
  d.diagram.nodes[2] = { ...d.diagram.nodes[2]!, x: 400, y: 0 };
  d.diagram.nodes[3] = { ...d.diagram.nodes[3]!, x: 600, y: 0 };
  d.diagram.edges.forEach((e, i) => (e.id = `e${i + 1}`));
  return d;
};

const withScenario = (): CanonicalDocument => ({
  ...base(),
  scenario: {
    id: "s",
    durationMs: 10_000,
    flows: [],
    events: [
      {
        type: "packet",
        id: "p1",
        t: 0,
        durationMs: 500,
        from: "client",
        to: "web",
        edgeId: "e1",
        variant: "request",
      },
      {
        type: "packet",
        id: "p2",
        t: 600,
        durationMs: 500,
        from: "web",
        to: "app",
        edgeId: "e2",
        variant: "request",
      },
      {
        type: "packet",
        id: "p3",
        t: 1200,
        durationMs: 500,
        from: "app",
        to: "db",
        edgeId: "e3",
        variant: "request",
      },
      { type: "node_state", id: "s1", t: 1200, durationMs: 800, nodeId: "db", state: "busy" },
    ],
  },
  presentation: { theme: "dark" },
});

const opBase = { reason: "because", requirementIds: [], adrIds: [] };
const proposal = (operations: ChangeOperation[]): ChangeProposal => ({
  schema: "archflow.change/1",
  id: "CHG-1",
  summary: "s",
  operations,
  expectedBenefits: [],
  risks: [],
});
const addCache: ChangeOperation = {
  ...opBase,
  opId: "op1",
  op: "add_node",
  node: { id: "cache", label: "Redis cache", kind: "cache" },
};
const addCacheEdge: ChangeOperation = {
  ...opBase,
  opId: "op2",
  op: "add_edge",
  edge: { id: "e-cache", from: "app", to: "cache", label: "get", interaction: "sync_request" },
};

function run(d: CanonicalDocument, ops: ChangeOperation[], approved: string[] | "all" = "all") {
  return previewChange(d, bindProposal(proposal(ops), d), approved);
}

describe("change engine", () => {
  it("adds a node and an edge with placement, defaults and inferred provenance", () => {
    const d = deepFreeze(base());
    const before = JSON.stringify(d);
    const r = run(d, [addCache, addCacheEdge]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(JSON.stringify(d)).toBe(before);
    const n = r.after.diagram.nodes.find((x) => x.id === "cache")!;
    expect(n.provenance?.inferred).toBe(true);
    for (const o of r.after.diagram.nodes.filter((x) => x.id !== "cache")) {
      const apart =
        n.x + n.w + 20 <= o.x ||
        o.x + o.w + 20 <= n.x ||
        n.y + n.h + 20 <= o.y ||
        o.y + o.h + 20 <= n.y;
      expect(apart).toBe(true);
    }
    const e = r.after.diagram.edges.find((x) => x.id === "e-cache")!;
    expect(e).toMatchObject({ stroke: "solid", interaction: "sync_request", direction: "forward" });
    expect(r.after.schemaMinor).toBe(d.schemaMinor);
    expect(validateCanonical(r.after).ok).toBe(true);
    expect(r.comparison.summary.added).toBeGreaterThanOrEqual(2);
    expect(r.ops.every((o) => o.applied)).toBe(true);
  });

  it("maps async interaction to a dashed connector", () => {
    const r = run(base(), [
      addCache,
      { ...addCacheEdge, edge: { id: "ee", from: "app", to: "cache", interaction: "event" } },
    ]);
    expect(r.ok && r.after.diagram.edges.find((e) => e.id === "ee")).toMatchObject({
      stroke: "dashed",
      interaction: "async_message",
    });
  });

  it("updates node and edge via allowed fields only, keeps geometry and provenance", () => {
    const d = base();
    const r = run(d, [
      {
        ...opBase,
        opId: "u1",
        op: "update_node",
        id: "app",
        set: { label: "Orders API", kind: "gateway" },
      },
      {
        ...opBase,
        opId: "u2",
        op: "update_edge",
        id: "e3",
        set: { label: "SQL/TLS", interaction: "async_message" },
      },
    ]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const app = r.after.diagram.nodes.find((n) => n.id === "app")!;
    expect(app).toMatchObject({ label: "Orders API", kind: "gateway", x: 400, w: 120 });
    expect(r.after.diagram.edges.find((e) => e.id === "e3")).toMatchObject({
      label: "SQL/TLS",
      stroke: "dashed",
      from: "app",
      to: "db",
    });
  });

  it("rewires an edge and drops its anchors", () => {
    const r = run(base(), [
      { ...opBase, opId: "u", op: "update_edge", id: "e3", set: { from: "web" } },
    ]);
    expect(r.ok && r.after.diagram.edges.find((e) => e.id === "e3")?.from).toBe("web");
  });

  it("removes a node and cascades its edges", () => {
    const r = run(base(), [{ ...opBase, opId: "r", op: "remove_node", id: "app" }]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.after.diagram.nodes.map((n) => n.id)).not.toContain("app");
    expect(r.after.diagram.edges.map((e) => e.id)).toEqual(["e1"]);
  });

  it("removes an edge", () => {
    const r = run(base(), [{ ...opBase, opId: "r", op: "remove_edge", id: "e3" }]);
    expect(r.ok && r.after.diagram.edges.length).toBe(2);
  });

  it("adds a group and puts a node into it", () => {
    const r = run(base(), [
      { ...opBase, opId: "g", op: "add_group", group: { id: "dmz", label: "DMZ" } },
      { ...addCache, node: { id: "cache", label: "C", kind: "cache", groupId: "dmz" } },
    ]);
    expect(r.ok && r.after.diagram.nodes.find((n) => n.id === "cache")?.groupId).toBe("dmz");
  });

  it("drops invalid references, duplicates and collisions with issues", () => {
    const d = base();
    const { proposal: p, issues } = sanitizeChangeProposal(
      proposal([
        { ...opBase, opId: "a", op: "remove_node", id: "ghost" },
        { ...opBase, opId: "b", op: "add_edge", edge: { id: "x", from: "app", to: "nope" } },
        {
          ...opBase,
          opId: "c",
          op: "add_node",
          node: { id: "web", label: "dup", kind: "service" },
        },
        { ...opBase, opId: "d", op: "add_edge", edge: { id: "self", from: "app", to: "app" } },
        { ...opBase, opId: "e", op: "update_node", id: "app", set: {} },
        { ...opBase, opId: "ok", op: "update_node", id: "app", set: { label: "X" } },
        { ...opBase, opId: "ok", op: "update_node", id: "app", set: { label: "Y" } },
        {
          ...opBase,
          opId: "f",
          op: "add_node",
          node: { id: "n", label: "g", kind: "service", groupId: "none" },
        },
      ]),
      d,
    );
    expect(p.operations.map((o) => o.opId)).toEqual(["ok"]);
    expect(issues).toHaveLength(7);
  });

  it("rejects duplicate new ids within one proposal and ops on removed nodes", () => {
    const { proposal: p } = sanitizeChangeProposal(
      proposal([
        addCache,
        { ...addCache, opId: "again" },
        { ...opBase, opId: "rm", op: "remove_node", id: "cache" },
        { ...opBase, opId: "late", op: "update_node", id: "cache", set: { label: "z" } },
      ]),
      base(),
    );
    expect(p.operations.map((o) => o.opId)).toEqual(["op1", "rm"]);
  });

  it("returns change.empty for no ops (clarification) and nothing approved", () => {
    const d = base();
    const c = previewChange(
      d,
      bindProposal({ ...proposal([]), clarification: "Which database?" }, d),
      "all",
    );
    expect(c).toMatchObject({ ok: false, code: "change.empty", message: "Which database?" });
    expect(run(d, [addCache], [])).toMatchObject({ ok: false, code: "change.empty" });
  });

  it("is stale after a semantic edit but not after moving a node", () => {
    const d = base();
    const bound = bindProposal(proposal([addCache]), d);
    const moved: CanonicalDocument = {
      ...d,
      diagram: { ...d.diagram, nodes: d.diagram.nodes.map((n) => ({ ...n, x: n.x + 50 })) },
    };
    expect(previewChange(moved, bound, "all").ok).toBe(true);
    const renamed: CanonicalDocument = {
      ...d,
      diagram: {
        ...d.diagram,
        nodes: d.diagram.nodes.map((n) => (n.id === "db" ? { ...n, label: "Postgres" } : n)),
      },
    };
    expect(previewChange(renamed, bound, "all")).toMatchObject({ ok: false, code: "change.stale" });
    expect(applyChange(renamed, bound, "all")).toMatchObject({ code: "change.stale" });
  });

  it("supports partial approval and rejects a dependency violation", () => {
    const d = base();
    const ops = [
      addCache,
      addCacheEdge,
      {
        ...opBase,
        opId: "op3",
        op: "update_node" as const,
        id: "db",
        set: { label: "Primary DB" },
      },
    ];
    const ok = run(d, ops, ["op3"]);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.ops.map((o) => o.applied)).toEqual([false, false, true]);
      expect(ok.after.diagram.nodes).toHaveLength(4);
    }
    const bad = run(d, ops, ["op2"]);
    expect(bad).toMatchObject({ ok: false, code: "change.invalid" });
    expect(run(d, ops, ["op1", "op2"]).ok).toBe(true);
    const unknown = run(d, ops, ["op3", "zzz"]);
    expect(unknown.ok && unknown.warnings.some((w) => w.includes("zzz"))).toBe(true);
  });

  it("rejecting (approving nothing) leaves the document untouched and is a no-op error", () => {
    const d = deepFreeze(base());
    const snap = JSON.parse(JSON.stringify(d));
    expect(run(d, [addCache], [])).toMatchObject({ ok: false });
    expect(d).toEqual(snap);
  });

  it("is pure: input deep-equal after apply (undo is caller-side)", () => {
    const d = deepFreeze(withScenario());
    const snap = JSON.parse(JSON.stringify(d));
    const r = run(d, [{ ...opBase, opId: "r", op: "remove_node", id: "app" }, addCache]);
    expect(r.ok).toBe(true);
    expect(d).toEqual(snap);
  });

  it("drops scenario events that used a removed node and keeps scenario, presentation", () => {
    const d = withScenario();
    const r = run(d, [{ ...opBase, opId: "r", op: "remove_node", id: "app" }]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.after.scenario?.events.map((e) => e.id)).toEqual(["p1", "s1"]);
    expect(r.after.presentation).toEqual({ theme: "dark" });
    expect(r.warnings.some((w) => w.includes("animation"))).toBe(true);
    expect(validateCanonical(r.after).ok).toBe(true);
  });

  it("cleans story references to removed elements", () => {
    const d: CanonicalDocument = {
      ...withScenario(),
      story: {
        chapters: [
          {
            id: "c",
            title: "T",
            fromMs: 0,
            durationMs: 1000,
            nodes: ["app", "db"],
            edges: ["e3"],
            captions: [{ id: "k", atMs: 0, durationMs: 500, text: "x", nodeId: "app" }],
          },
        ],
      },
    };
    const r = run(d, [{ ...opBase, opId: "r", op: "remove_node", id: "app" }]);
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(r.after.story?.chapters[0]).toMatchObject({ nodes: ["db"], edges: [], captions: [] });
  });

  it("repairs scenario events whose connector was rewired", () => {
    const d = withScenario();
    const r = run(d, [{ ...opBase, opId: "u", op: "update_edge", id: "e3", set: { to: "web" } }]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.after.scenario?.events.some((e) => e.id === "p3")).toBe(false);
  });

  it("fails with change.invalid when limits would be exceeded", () => {
    const nodes = Array.from({ length: 500 }, (_, i) => node(`n${i}`, "service", { x: i * 10 }));
    const d = doc(nodes, []);
    expect(run(d, [addCache])).toMatchObject({ ok: false, code: "change.invalid" });
  });

  it("handles 400 nodes in under a second", () => {
    const nodes = Array.from({ length: 400 }, (_, i) =>
      node(`n${i}`, "service", { x: (i % 20) * 160, y: Math.floor(i / 20) * 100 }),
    );
    const edges = nodes.slice(1).map((n, i) => edge(`n${i}`, n.id, { id: `e${i}` }));
    const d = doc(nodes, edges);
    const t = performance.now();
    const r = run(d, [
      addCache,
      { ...addCacheEdge, edge: { id: "ec", from: "n399", to: "cache" } },
    ]);
    expect(performance.now() - t).toBeLessThan(1000);
    expect(r.ok).toBe(true);
  });
});

describe("documentFingerprint", () => {
  it("ignores geometry, scenario and presentation; reacts to semantics", () => {
    const a = base();
    const fp = documentFingerprint(a);
    expect(fp).toMatch(/^[0-9a-f]{16}$/);
    expect(documentFingerprint(withScenario())).toBe(fp);
    const moved = {
      ...a,
      diagram: { ...a.diagram, nodes: a.diagram.nodes.map((n) => ({ ...n, x: 9, w: 300 })) },
    };
    expect(documentFingerprint(moved)).toBe(fp);
    const edge1 = {
      ...a,
      diagram: {
        ...a.diagram,
        edges: a.diagram.edges.map((e, i) => (i ? e : { ...e, to: "app" })),
      },
    };
    expect(documentFingerprint(edge1)).not.toBe(fp);
    const grp = { ...a, diagram: { ...a.diagram, groups: [{ id: "g", label: "G" }] } };
    expect(documentFingerprint(grp)).not.toBe(fp);
    const kind = {
      ...a,
      diagram: {
        ...a.diagram,
        nodes: a.diagram.nodes.map((n, i) => (i ? n : { ...n, kind: "user" as const })),
      },
    };
    expect(documentFingerprint(kind)).not.toBe(fp);
  });
});
