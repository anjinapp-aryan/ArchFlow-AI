import { describe, expect, it } from "vitest";
import { importMermaid } from "@archflow/diagram-importers";
import type { CanonicalDocument } from "@archflow/canonical-model";
import { changeFocus, compareArchitectures } from "../src/index.ts";
import {
  bigStack,
  clone,
  deepFreeze,
  doc,
  edge,
  node,
  shuffled,
  tf,
  webStack,
} from "./compare-fixtures.ts";

function mermaid(text: string): CanonicalDocument {
  const r = importMermaid(text);
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.document;
}

describe("compareArchitectures", () => {
  it("reports no change for identical documents", () => {
    const c = compareArchitectures(webStack(), webStack());
    expect(c.changes).toEqual([]);
    expect(c.summary).toEqual({
      added: 0,
      removed: 0,
      modified: 0,
      renamed: 0,
      unchanged: 4 + 3 + 1,
      ambiguous: 0,
    });
    expect(c.nodeMatches).toEqual({ cache: "cache", db: "db", lb: "lb", web: "web" });
  });

  it("ignores reordered arrays", () => {
    expect(compareArchitectures(webStack(), shuffled(webStack())).changes).toEqual([]);
  });

  it("ignores layout-only changes (positions, sizes, waypoints, anchors, styling)", () => {
    const after = clone(webStack());
    for (const n of after.diagram.nodes) {
      n.x += 300;
      n.y -= 40;
      n.w = 200;
    }
    for (const e of after.diagram.edges) {
      e.waypoints = [{ x: 10, y: 20 }];
      e.routing = "orthogonal";
      e.stroke = "dashed";
      e.labelPos = 0.3;
      e.fromAnchor = { side: "right", x: 1, y: 0.5 };
    }
    after.diagram.groups[0] = { id: "vpc", label: "main VPC", frame: { x: 0, y: 0, w: 10, h: 10 } };
    expect(compareArchitectures(webStack(), after).changes).toEqual([]);
  });

  it("matches by provenance even when canonical ids change", () => {
    const after = clone(webStack());
    const ids: Record<string, string> = { lb: "n1", web: "n2", db: "n3", cache: "n4" };
    for (const n of after.diagram.nodes) n.id = ids[n.id] ?? n.id;
    for (const e of after.diagram.edges) {
      e.from = ids[e.from] ?? e.from;
      e.to = ids[e.to] ?? e.to;
    }
    const c = compareArchitectures(webStack(), after);
    expect(c.changes).toEqual([]);
    expect(c.nodeMatches).toEqual({ cache: "n4", db: "n3", lb: "n1", web: "n2" });
  });

  it("reports added and removed components and relationships", () => {
    const after = clone(webStack());
    after.diagram.nodes = after.diagram.nodes.filter((n) => n.id !== "cache");
    after.diagram.edges = after.diagram.edges.filter((e) => e.to !== "cache");
    after.diagram.nodes.push(
      node({ id: "q", label: "events", kind: "queue", provenance: tf("aws_sqs_queue.events") }),
    );
    after.diagram.edges.push(
      edge({ id: "e9", from: "web", to: "q", interaction: "async_message" }),
      edge({ id: "e10", from: "lb", to: "db" }),
    );
    const c = compareArchitectures(webStack(), after);
    const brief = c.changes.map((x) => [x.id, x.category]);
    expect(brief).toEqual([
      ["component:added:terraform:aws_sqs_queue.events", "component"],
      ["component:removed:terraform:aws_elasticache_cluster.sessions", "component"],
      ["relationship:added:e9", "relationship"],
      ["relationship:added:e10", "dependency"],
      ["relationship:removed:e3", "relationship"],
    ]);
    expect(c.changes.find((x) => x.id === "relationship:added:e10")?.label).toBe(
      "web-lb -> orders-db",
    );
    expect(c.summary.added).toBe(3);
    expect(c.summary.removed).toBe(2);
  });

  it("reports configuration and infrastructure attribute changes with values", () => {
    const after = webStack({
      webAttrs: { instance_type: "t3.large", public: "true", tls: "true" },
    });
    const c = compareArchitectures(webStack(), after);
    expect(c.changes).toHaveLength(1);
    const ch = c.changes[0];
    expect(ch?.kind).toBe("modified");
    expect(ch?.category).toBe("configuration");
    expect(ch?.match).toBe("provenance");
    expect(ch?.details).toEqual([
      { field: "attrs.instance_type", before: "t3.small", after: "t3.large" },
      { field: "attrs.public", before: "false", after: "true" },
      { field: "attrs.tls", after: "true" },
    ]);

    const onlyInfra = webStack({ webAttrs: { instance_type: "t3.large", public: "false" } });
    expect(compareArchitectures(webStack(), onlyInfra).changes[0]?.category).toBe("infrastructure");
  });

  it("reports modified relationships (interaction, label, evidence)", () => {
    const after = clone(webStack());
    const e2 = after.diagram.edges.find((e) => e.id === "e2");
    if (!e2?.provenance) throw new Error("fixture");
    e2.interaction = "async_message";
    e2.label = "writes";
    e2.provenance.evidence = "env DATABASE_URL";
    e2.provenance.inferred = true;
    const c = compareArchitectures(webStack(), after);
    expect(c.changes).toHaveLength(1);
    expect(c.changes[0]).toMatchObject({
      id: "relationship:modified:terraform:aws_instance.web->aws_db_instance.orders",
      kind: "modified",
      category: "dependency",
      label: "web -> orders-db: writes",
      details: [
        { field: "interaction", after: "async_message" },
        { field: "label", after: "writes" },
        { field: "evidence", before: "depends_on", after: "env DATABASE_URL" },
        { field: "inferred", before: "false", after: "true" },
      ],
    });
    expect(changeFocus(c.changes[0] as never)).toEqual({
      before: { nodeIds: ["db", "web"], edgeIds: ["e2"] },
      after: { nodeIds: ["db", "web"], edgeIds: ["e2"] },
    });
  });

  it("detects a renamed resource by type and neighbours", () => {
    const after = clone(webStack());
    const web = after.diagram.nodes.find((n) => n.id === "web");
    if (!web) throw new Error("fixture");
    web.id = "frontend";
    web.label = "frontend";
    web.provenance = tf("aws_instance.frontend", { instance_type: "t3.small", public: "false" });
    for (const e of after.diagram.edges) {
      if (e.from === "web") e.from = "frontend";
      if (e.to === "web") e.to = "frontend";
      if (e.provenance)
        e.provenance.ref = e.provenance.ref.replace("aws_instance.web", "aws_instance.frontend");
    }
    const c = compareArchitectures(webStack(), after);
    const renamed = c.changes.filter((x) => x.kind === "renamed");
    expect(renamed).toHaveLength(1);
    expect(renamed[0]).toMatchObject({
      id: "component:renamed:terraform:aws_instance.web->terraform:aws_instance.frontend",
      beforeId: "web",
      afterId: "frontend",
      match: "structure",
      details: [
        { field: "label", before: "web", after: "frontend" },
        { field: "ref", before: "aws_instance.web", after: "aws_instance.frontend" },
      ],
    });
    expect(c.nodeMatches["web"]).toBe("frontend");
    // relationships follow the matched endpoints: only the identity change, no add/remove
    expect(c.changes.filter((x) => x.target === "relationship")).toEqual([]);
    expect(c.summary.added + c.summary.removed).toBe(0);
  });

  it("flags ambiguous structural candidates instead of choosing one", () => {
    const before = doc(
      [
        node({ id: "q", label: "jobs", kind: "queue", provenance: tf("aws_sqs_queue.jobs") }),
        node({ id: "w", label: "worker", provenance: tf("aws_instance.worker") }),
      ],
      [edge({ id: "e1", from: "q", to: "w" })],
    );
    const after = doc(
      [
        node({ id: "q", label: "jobs", kind: "queue", provenance: tf("aws_sqs_queue.jobs") }),
        node({ id: "wa", label: "worker-a", provenance: tf("aws_instance.worker_a") }),
        node({ id: "wb", label: "worker-b", provenance: tf("aws_instance.worker_b") }),
      ],
      [edge({ id: "e1", from: "q", to: "wa" }), edge({ id: "e2", from: "q", to: "wb" })],
    );
    const c = compareArchitectures(before, after);
    const removed = c.changes.find(
      (x) => x.id === "component:removed:terraform:aws_instance.worker",
    );
    expect(removed).toMatchObject({ ambiguous: true, candidates: ["wa", "wb"] });
    const added = c.changes.filter((x) => x.target === "component" && x.kind === "added");
    expect(added.map((x) => [x.afterId, x.ambiguous, x.candidates])).toEqual([
      ["wa", true, ["w"]],
      ["wb", true, ["w"]],
    ]);
    expect(c.summary.ambiguous).toBe(3);
    expect(c.summary.renamed).toBe(0);
    expect(changeFocus(removed as never).after.nodeIds).toEqual(["wa", "wb"]);
  });

  it("flags duplicate labels as ambiguous", () => {
    const before = doc([node({ id: "a", label: "Worker" }), node({ id: "b", label: "Worker" })]);
    const after = doc([node({ id: "x", label: "worker" }), node({ id: "y", label: "WORKER" })]);
    const c = compareArchitectures(before, after);
    expect(c.changes).toHaveLength(4);
    expect(c.changes.every((x) => x.ambiguous === true)).toBe(true);
    expect(c.changes.find((x) => x.beforeId === "a")?.candidates).toEqual(["x", "y"]);
  });

  it("reports OpenAPI operation changes in the api category", () => {
    const prov = (attrs: Record<string, string>) => ({
      format: "openapi" as const,
      ref: "api:shop",
      type: "openapi.api",
      attrs,
    });
    const before = doc([
      node({
        id: "api",
        label: "Shop API",
        provenance: prov({
          "op:GET /users": "listUsers",
          "op:DELETE /users/{id}": "deleteUser",
          auth: "bearer",
        }),
      }),
    ]);
    const after = doc([
      node({
        id: "api",
        label: "Shop API",
        provenance: prov({
          "op:GET /users": "listUsers",
          "op:POST /users": "createUser",
          auth: "bearer",
        }),
      }),
    ]);
    const c = compareArchitectures(before, after);
    expect(c.changes).toHaveLength(1);
    expect(c.changes[0]).toMatchObject({
      category: "api",
      kind: "modified",
      details: [
        { field: "operations", after: "added POST /users; removed DELETE /users/{id}" },
        { field: "attrs.op:DELETE /users/{id}", before: "deleteUser" },
        { field: "attrs.op:POST /users", after: "createUser" },
      ],
    });
  });

  it("allows a kind change when the provenance ref matches", () => {
    const after = clone(webStack());
    const cache = after.diagram.nodes.find((n) => n.id === "cache");
    if (!cache) throw new Error("fixture");
    cache.kind = "db";
    const c = compareArchitectures(webStack(), after);
    expect(c.changes).toHaveLength(1);
    expect(c.changes[0]).toMatchObject({
      kind: "modified",
      match: "provenance",
      details: [{ field: "kind", before: "cache", after: "db" }],
    });
  });

  it("never matches different kinds without provenance", () => {
    const before = doc([node({ id: "a", label: "Store", kind: "service" })]);
    const after = doc([node({ id: "a", label: "Store", kind: "db" })]);
    const c = compareArchitectures(before, after);
    expect(c.changes.map((x) => x.kind)).toEqual(["added", "removed"]);
    expect(c.nodeMatches).toEqual({});
  });

  it("reports boundary changes and renames by member overlap", () => {
    const after = clone(webStack());
    after.diagram.groups = [{ id: "vpc2", label: "prod VPC" }];
    for (const n of after.diagram.nodes) if (n.groupId === "vpc") n.groupId = "vpc2";
    const cache = after.diagram.nodes.find((n) => n.id === "cache");
    if (cache) cache.groupId = "vpc2";
    const c = compareArchitectures(webStack(), after);
    const boundary = c.changes.filter((x) => x.target === "boundary");
    expect(boundary).toHaveLength(1);
    expect(boundary[0]).toMatchObject({
      kind: "renamed",
      match: "structure",
      details: [{ field: "label", before: "main VPC", after: "prod VPC" }],
    });
    // members of the renamed boundary are not reported; the newly enclosed one is
    const comps = c.changes.filter((x) => x.target === "component");
    expect(comps.map((x) => [x.beforeId, x.details])).toEqual([
      ["cache", [{ field: "boundary", before: "(none)", after: "prod VPC" }]],
    ]);
  });

  it("compares hand-drawn Mermaid diagrams without provenance", () => {
    const before = mermaid("flowchart LR\n  A[Client] --> B[API]\n  B --> C[(Orders DB)]\n");
    const after = mermaid(
      "flowchart TB\n  A[Client] --> B[API Gateway]\n  B --> C[(Orders DB)]\n  B --> D[Billing]\n",
    );
    const c = compareArchitectures(before, after);
    expect(c.changes.map((x) => [x.kind, x.target, x.label])).toEqual([
      ["added", "component", "Billing"],
      ["modified", "component", "API Gateway"],
      ["added", "relationship", "API Gateway -> Billing"],
    ]);
    expect(c.changes[1]?.match).toBe("id");
  });

  it("does not mutate deep-frozen inputs and is deterministic", () => {
    const before = deepFreeze(webStack());
    const after = deepFreeze(shuffled(webStack({ webAttrs: { public: "true" } })));
    const snapshot = JSON.stringify([before, after]);
    const first = compareArchitectures(before, after);
    const second = compareArchitectures(before, after);
    expect(JSON.stringify([before, after])).toBe(snapshot);
    expect(second).toEqual(first);
  });

  it("compares 500 components per side in under 300 ms", () => {
    const before = bigStack(500);
    const after = clone(bigStack(500, "x"));
    // different canonical ids, same provenance; plus a few real changes
    after.diagram.nodes = after.diagram.nodes.filter((n) => n.id !== "x499");
    after.diagram.edges = after.diagram.edges.filter((e) => e.to !== "x499");
    const n7 = after.diagram.nodes[7];
    if (n7?.provenance?.attrs) n7.provenance.attrs["replicas"] = "5";
    compareArchitectures(before, after); // warm-up
    const t0 = performance.now();
    const c = compareArchitectures(before, after);
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(300);
    expect(c.summary).toMatchObject({ added: 0, removed: 2, modified: 1, renamed: 0 });
    expect(Object.keys(c.nodeMatches)).toHaveLength(499);
  });

  it("matches unprovenanced nodes with new ids structurally (500 nodes, renames)", () => {
    const strip = (d: CanonicalDocument): CanonicalDocument => {
      const c = clone(d);
      for (const n of c.diagram.nodes) delete n.provenance;
      return c;
    };
    const before = strip(bigStack(500));
    const after = strip(bigStack(500));
    const n3 = after.diagram.nodes[3];
    if (n3) {
      n3.label = "renamed service";
      n3.id = "renamed";
      for (const e of after.diagram.edges) {
        if (e.from === "svc3") e.from = "renamed";
        if (e.to === "svc3") e.to = "renamed";
      }
    }
    const t0 = performance.now();
    const c = compareArchitectures(before, after);
    expect(performance.now() - t0).toBeLessThan(300);
    expect(c.changes.map((x) => [x.kind, x.beforeId, x.afterId])).toEqual([
      ["renamed", "svc3", "renamed"],
    ]);
  });
});
