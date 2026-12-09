import { describe, expect, it } from "vitest";
import type { CanonicalDocument } from "@archflow/canonical-model";
import type { PatternId } from "../src/types.ts";
import { understandArchitecture } from "../src/understand.ts";
import { composeDoc, doc, edge, node, prov, threeTierDoc } from "./fixtures.ts";

const ids = (d: CanonicalDocument): PatternId[] =>
  understandArchitecture(d).patterns.map((p) => p.id);
const pattern = (d: CanonicalDocument, id: PatternId) =>
  understandArchitecture(d).patterns.find((p) => p.id === id);

describe("pattern detection: false-positive safeguards", () => {
  it("a plain 2-node diagram has no patterns", () => {
    expect(ids(doc([node("a"), node("b")], [edge("a", "b")]))).toEqual([]);
    expect(ids(doc([node("a"), node("b", "db")], [edge("a", "b")]))).toEqual([]);
  });

  it("an empty diagram has no patterns", () => {
    expect(ids(doc([], []))).toEqual([]);
  });

  it("a linear chain of services has no patterns", () => {
    expect(ids(doc([node("a"), node("b"), node("c")], [edge("a", "b"), edge("b", "c")]))).toEqual(
      [],
    );
  });
});

describe("pattern detection", () => {
  it("three_tier with evidence", () => {
    const p = pattern(threeTierDoc(), "three_tier")!;
    expect(p.nodeIds).toEqual(["app", "db", "web"]);
    expect(p.confidence).toBe("medium");
    expect(p.evidence.length).toBeGreaterThanOrEqual(3);
  });

  it("microservices only when each service owns its store", () => {
    const own = doc(
      ["a", "b", "c"]
        .flatMap((s) => [node(s), node(`${s}-db`, "db")])
        .concat(node("gw", "gateway")),
      ["a", "b", "c"].flatMap((s) => [edge("gw", s), edge(s, `${s}-db`)]),
    );
    expect(pattern(own, "microservices")).toMatchObject({ confidence: "high" });
    const shared = doc(
      [node("a"), node("b"), node("c"), node("db", "db")],
      [edge("a", "db"), edge("b", "db"), edge("c", "db")],
    );
    expect(pattern(shared, "microservices")).toBeUndefined();
  });

  it("event_driven needs a queue with a producer, a consumer and an async link", () => {
    const d = doc(
      [node("p"), node("q", "queue"), node("c")],
      [
        edge("p", "q", { interaction: "async_message" }),
        edge("q", "c", { interaction: "async_message" }),
      ],
    );
    expect(pattern(d, "event_driven")).toMatchObject({ nodeIds: ["c", "p", "q"] });
    const noConsumer = doc(
      [node("p"), node("q", "queue")],
      [edge("p", "q", { interaction: "async_message" })],
    );
    expect(pattern(noConsumer, "event_driven")).toBeUndefined();
    const allSync = doc(
      [node("p"), node("q", "queue"), node("c")],
      [edge("p", "q"), edge("q", "c")],
    );
    expect(pattern(allSync, "event_driven")).toBeUndefined();
  });

  it("api_gateway needs at least 2 services behind the gateway", () => {
    const d = doc(
      [node("gw", "gateway"), node("a"), node("b")],
      [edge("gw", "a"), edge("gw", "b")],
    );
    expect(pattern(d, "api_gateway")).toMatchObject({ confidence: "high" });
    expect(
      pattern(doc([node("gw", "gateway"), node("a")], [edge("gw", "a")]), "api_gateway"),
    ).toBeUndefined();
  });

  it("cqrs needs separate command and query sides with separate stores", () => {
    const d = doc(
      [
        node("cmd", "service", { label: "Order Command Service" }),
        node("qry", "service", { label: "Order Query Service" }),
        node("wdb", "db", { label: "Orders write DB" }),
        node("rdb", "db", { label: "Orders read model" }),
      ],
      [edge("cmd", "wdb"), edge("qry", "rdb")],
    );
    expect(pattern(d, "cqrs")).toMatchObject({ confidence: "medium" });
    const sameStore = doc(
      [
        node("cmd", "service", { label: "Command Service" }),
        node("qry", "service", { label: "Query Service" }),
        node("db", "db"),
      ],
      [edge("cmd", "db"), edge("qry", "db")],
    );
    expect(pattern(sameStore, "cqrs")).toBeUndefined();
  });

  it("event_sourcing from an event store image (high) or name (medium)", () => {
    const byImage = doc(
      [
        node("svc", "service", {
          provenance: prov("compose", "service:svc", "compose.service", { image: "shop/svc" }),
        }),
        node("es", "service", {
          provenance: prov("compose", "service:es", "compose.service", {
            image: "eventstore/eventstore:24",
          }),
        }),
      ],
      [edge("svc", "es")],
    );
    expect(pattern(byImage, "event_sourcing")).toMatchObject({ confidence: "high" });
    const byName = doc(
      [node("svc"), node("es", "db", { label: "Event Store" })],
      [edge("svc", "es")],
    );
    expect(pattern(byName, "event_sourcing")).toMatchObject({ confidence: "medium" });
  });

  it("service_discovery from a registry or Kubernetes Services", () => {
    const d = doc(
      [node("a"), node("consul", "service", { label: "Consul" })],
      [edge("a", "consul")],
    );
    expect(pattern(d, "service_discovery")).toMatchObject({ confidence: "medium" });
    const k = (id: string, type: string) =>
      node(id, "service", { provenance: prov("kubernetes", `${type}/shop/${id}`, type) });
    const k8s = doc(
      [
        k("svc-a", "Service"),
        k("svc-b", "Service"),
        k("dep-a", "Deployment"),
        k("dep-b", "Deployment"),
      ],
      [edge("svc-a", "dep-a"), edge("svc-b", "dep-b")],
    );
    expect(pattern(k8s, "service_discovery")).toMatchObject({ nodeIds: ["svc-a", "svc-b"] });
  });

  it("cache_aside needs service -> cache and service -> db, not cache -> db", () => {
    expect(ids(composeDoc())).toContain("cache_aside");
    const readThrough = doc(
      [node("s"), node("c", "cache"), node("d", "db")],
      [edge("s", "c"), edge("s", "d"), edge("c", "d")],
    );
    expect(pattern(readThrough, "cache_aside")).toBeUndefined();
    expect(
      pattern(doc([node("s"), node("c", "cache")], [edge("s", "c")]), "cache_aside"),
    ).toBeUndefined();
  });

  it("read_replicas from replicate_source_db (high) or replica naming next to a primary (low)", () => {
    const tf = doc(
      [
        node("main", "service", {
          provenance: prov("terraform", "aws_db_instance.main", "aws_db_instance"),
        }),
        node("ro", "service", {
          provenance: prov("terraform", "aws_db_instance.ro", "aws_db_instance", {
            replicate_source_db: "main",
          }),
        }),
      ],
      [],
    );
    expect(pattern(tf, "read_replicas")).toMatchObject({ confidence: "high", nodeIds: ["ro"] });
    const named = doc(
      [node("p", "db", { label: "Primary" }), node("r", "db", { label: "Read replica" })],
      [],
    );
    expect(pattern(named, "read_replicas")).toMatchObject({ confidence: "low" });
    expect(
      pattern(doc([node("r", "db", { label: "Replica" })], []), "read_replicas"),
    ).toBeUndefined();
  });

  it("load_balancing needs 2 targets or a replicated target", () => {
    const d = doc(
      [node("lb", "balancer"), node("a"), node("b")],
      [edge("lb", "a"), edge("lb", "b")],
    );
    expect(pattern(d, "load_balancing")).toBeDefined();
    expect(
      pattern(doc([node("lb", "balancer"), node("a")], [edge("lb", "a")]), "load_balancing"),
    ).toBeUndefined();
    const replicated = doc(
      [
        node("lb", "balancer"),
        node("a", "service", {
          provenance: prov("kubernetes", "Deployment/x/a", "Deployment", { replicas: "3" }),
        }),
      ],
      [edge("lb", "a")],
    );
    expect(pattern(replicated, "load_balancing")!.explanation).toContain("3 replicas");
  });

  it("name-only evidence lowers confidence", () => {
    const d = doc(
      [node("gw", "service", { label: "API Gateway" }), node("a"), node("b")],
      [edge("gw", "a"), edge("gw", "b")],
    );
    expect(pattern(d, "api_gateway")).toMatchObject({ confidence: "low" });
  });
});
