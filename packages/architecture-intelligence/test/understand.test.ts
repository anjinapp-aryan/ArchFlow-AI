import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CanonicalDocumentSchema, type CanonicalDocument } from "@archflow/canonical-model";
import { importMermaid } from "@archflow/diagram-importers";
import { understandArchitecture } from "../src/understand.ts";
import { bigDoc, composeDoc, deepFreeze, doc, edge, node, prov, threeTierDoc } from "./fixtures.ts";

const comp = (d: CanonicalDocument, id: string) =>
  understandArchitecture(d).components.find((c) => c.id === id)!;

describe("understandArchitecture: components", () => {
  it("decides roles from provenance type and image first", () => {
    const d = composeDoc();
    expect(comp(d, "pg")).toMatchObject({
      role: "data_store",
      roleBasis: "type",
      format: "compose",
    });
    expect(comp(d, "redis")).toMatchObject({ role: "cache", roleBasis: "type" });
    expect(comp(d, "proxy")).toMatchObject({ role: "load_balancer", roleBasis: "type" });
    expect(comp(d, "api")).toMatchObject({
      role: "compute",
      roleBasis: "type",
      ref: "service:api",
    });
  });

  it("maps Terraform and Kubernetes resource types", () => {
    const d = doc(
      [
        node("lb", "service", { provenance: prov("terraform", "aws_lb.web", "aws_lb") }),
        node("q", "service", {
          provenance: prov("terraform", "aws_sqs_queue.jobs", "aws_sqs_queue"),
        }),
        node("rds", "service", {
          provenance: prov("terraform", "aws_db_instance.main", "aws_db_instance"),
        }),
        node("ing", "service", { provenance: prov("kubernetes", "Ingress/shop/web", "Ingress") }),
        node("dep", "db", { provenance: prov("kubernetes", "StatefulSet/shop/pg", "StatefulSet") }),
      ],
      [],
    );
    expect(comp(d, "lb").role).toBe("load_balancer");
    expect(comp(d, "q").role).toBe("queue");
    expect(comp(d, "rds").role).toBe("data_store");
    expect(comp(d, "ing").role).toBe("gateway");
    // Generic workload type: the specific canonical kind wins.
    expect(comp(d, "dep")).toMatchObject({ role: "data_store", roleBasis: "kind" });
  });

  it("falls back to kind, then to name keywords (flagged as name)", () => {
    const d = doc([node("a", "db"), node("b", "service", { label: "Redis cache" }), node("c")], []);
    expect(comp(d, "a")).toMatchObject({ role: "data_store", roleBasis: "kind" });
    expect(comp(d, "b")).toMatchObject({ role: "cache", roleBasis: "name" });
    expect(comp(d, "c")).toMatchObject({ role: "compute", roleBasis: "kind" });
  });
});

describe("understandArchitecture: relationships", () => {
  it("reports interaction, protocol basis and explicitness", () => {
    const i = understandArchitecture(composeDoc());
    const r = (id: string) => i.relationships.find((x) => x.id === id)!;
    expect(r("api-pg")).toMatchObject({
      protocol: "SQL",
      protocolBasis: "inferred",
      explicit: true,
    });
    expect(r("api-redis")).toMatchObject({ protocol: "Redis", explicit: false });
    expect(r("api-redis").evidence).toMatchObject({
      inferred: true,
      file: "compose/main",
      line: 1,
    });
    expect(r("api-redis").evidence.text).toContain("env REDIS_URL");
    expect(i.summary).toMatchObject({
      explicitRelationships: 4,
      inferredRelationships: 1,
      formats: ["compose"],
    });
  });

  it("takes the protocol from the label as explicit, and none when nothing states it", () => {
    const d = doc(
      [node("a"), node("b"), node("c")],
      [
        edge("a", "b", { id: "ab", label: "HTTPS" }),
        edge("b", "c", { id: "bc", stroke: "dashed" }),
      ],
    );
    const i = understandArchitecture(d);
    expect(i.relationships[0]).toMatchObject({
      protocol: "HTTPS",
      protocolBasis: "explicit",
      interaction: "sync_request",
    });
    expect(i.relationships[1]).toMatchObject({ interaction: "async_message" });
    expect(i.relationships[1]!.protocol).toBeUndefined();
  });
});

describe("understandArchitecture: boundaries", () => {
  it("classifies groups and only marks security with evidence", () => {
    const d = doc(
      [
        node("a", "service", { groupId: "priv" }),
        node("b", "service", { groupId: "pub" }),
        node("c", "service", {
          groupId: "ns",
          provenance: prov("kubernetes", "Deployment/shop/c", "Deployment"),
        }),
        node("np", "service", {
          groupId: "ns",
          provenance: prov("kubernetes", "NetworkPolicy/shop/deny", "NetworkPolicy"),
        }),
      ],
      [],
      [
        { id: "vpc", label: "Main VPC" },
        { id: "priv", label: "Private subnet", parentId: "vpc" },
        { id: "pub", label: "Public subnet", parentId: "vpc" },
        { id: "ns", label: "shop" },
      ],
    );
    const i = understandArchitecture(d);
    const b = (id: string) => i.boundaries.find((x) => x.id === id)!;
    expect(b("vpc")).toMatchObject({ kind: "network", nodeIds: ["a", "b"], security: false });
    expect(b("priv")).toMatchObject({ kind: "subnet", security: true });
    expect(b("pub")).toMatchObject({ kind: "subnet", security: false });
    expect(b("ns")).toMatchObject({ kind: "namespace", security: true });
    expect(b("ns").evidence.some((e) => e.inferred)).toBe(true);
    expect(i.components.find((c) => c.id === "a")!.boundary).toBe("Private subnet");
  });
});

describe("understandArchitecture: dependencies and entry points", () => {
  it("computes direct, transitive and depth with cycles cut", () => {
    const d = doc(
      [node("a"), node("b"), node("c"), node("d")],
      [edge("a", "b"), edge("b", "c"), edge("c", "b"), edge("c", "d"), edge("d", "d")],
    );
    const i = understandArchitecture(d);
    const dep = (id: string) => i.dependencies.find((x) => x.nodeId === id)!;
    expect(dep("a")).toMatchObject({ dependsOn: ["b"], dependents: [], transitive: 3, depth: 2 });
    expect(dep("b")).toMatchObject({
      dependsOn: ["c"],
      dependents: ["a", "c"],
      transitive: 2,
      depth: 1,
    });
    expect(dep("d")).toMatchObject({ transitive: 0, depth: 0 });
    expect(i.entryPoints).toEqual(["a"]);
  });

  it("ignores monitoring connectors and dangling edges", () => {
    const d = doc(
      [node("a"), node("b")],
      [edge("a", "b", { interaction: "monitoring" }), edge("a", "zz")],
    );
    const i = understandArchitecture(d);
    expect(i.relationships).toHaveLength(1);
    expect(i.dependencies.find((x) => x.nodeId === "a")!.dependsOn).toEqual([]);
    expect(i.entryPoints).toEqual([]);
  });
});

describe("understandArchitecture: general properties", () => {
  it("is deterministic and does not mutate its input", () => {
    const d = deepFreeze(composeDoc());
    const a = understandArchitecture(d);
    const b = understandArchitecture(structuredClone(d));
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("works on hand-drawn diagrams (Mermaid import, existing fixture)", () => {
    const res = importMermaid(readFileSync("fixtures/diagrams/02-branching.mmd", "utf8"));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const i = understandArchitecture(res.document);
    expect(i.summary.formats).toEqual([]);
    expect(i.summary.components).toBe(5);
    expect(i.components.find((c) => c.label === "Shared DB")!.role).toBe("data_store");
    expect(i.components.find((c) => c.label === "Gateway")!.role).toBe("gateway");

    const alb = CanonicalDocumentSchema.parse(
      JSON.parse(readFileSync("fixtures/scenarios/aws-alb.canonical.json", "utf8")),
    );
    const j = understandArchitecture(alb);
    expect(j.components.length).toBe(alb.diagram.nodes.length);
    expect(j.entryPoints).toContain("client");
  });

  it("summarises a three-tier hand-drawn diagram", () => {
    const i = understandArchitecture(threeTierDoc());
    expect(i.summary).toMatchObject({ components: 4, relationships: 3, dataStores: 1 });
    expect(i.relationships.find((r) => r.to === "db")!.protocol).toBe("SQL");
  });

  it("analyses 500 nodes / 1500 edges quickly", () => {
    const d = bigDoc();
    understandArchitecture(d);
    const t0 = performance.now();
    const i = understandArchitecture(d);
    expect(performance.now() - t0).toBeLessThan(500);
    expect(i.components).toHaveLength(500);
  });
});
