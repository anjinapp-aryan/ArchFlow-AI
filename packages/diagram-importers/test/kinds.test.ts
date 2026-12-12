import { describe, expect, it } from "vitest";
import { loadAwsImporter } from "../src/aws-loader.ts";
import {
  IMPORT_INFERRED_KINDS,
  inferImportedKind,
  inferKind,
  kindFromIcon,
  parseKindName,
  parseStyle,
} from "../src/index.ts";

// AWS4 icon names live in the lazily loaded AWS importer
await loadAwsImporter();

const style = (s: string): Map<string, string> => parseStyle(s).map;

describe("text-parser kind inference (behaviour frozen)", () => {
  it("keeps the original first-match results", () => {
    expect(
      [
        "Customer",
        "React Frontend",
        "API Gateway",
        "Postgres DB",
        "Kafka",
        "Redis",
        "S3 Bucket",
        "Stripe",
        "Billing",
        // first match wins in the text parser, even where the importer refuses to guess
        "User Service",
        "Redis DB",
        // importer-only keywords are not part of the text parser
        "Ingress",
        "NLB",
        "ElastiCache",
      ].map(inferKind),
    ).toEqual([
      "user",
      "client",
      "gateway",
      "db",
      "queue",
      "cache",
      "cloud",
      "external",
      "service",
      "user",
      "cache",
      "service",
      "service",
      "service",
    ]);
  });
});

describe("strict importer kind inference", () => {
  const kind = (label: string): string | undefined => {
    const r = inferImportedKind(label);
    return r && "kind" in r ? r.kind : undefined;
  };

  it("infers only infrastructure kinds, from unambiguous keywords", () => {
    expect(IMPORT_INFERRED_KINDS).toEqual(["queue", "cache", "db", "gateway", "balancer"]);
    expect(
      [
        "Kafka",
        "Amazon SQS",
        "RabbitMQ",
        "Redis",
        "Memcached",
        "PostgreSQL",
        "MySQL",
        "MongoDB",
        "API Gateway",
        "Ingress",
        "Load Balancer",
        "ALB",
        "NLB",
      ].map(kind),
    ).toEqual([
      "queue",
      "queue",
      "queue",
      "cache",
      "cache",
      "db",
      "db",
      "db",
      "gateway",
      "gateway",
      "balancer",
      "balancer",
      "balancer",
    ]);
  });

  it("never infers people, clients, clouds or external systems from labels", () => {
    for (const label of ["User", "Customer", "Browser", "S3 Bucket", "Stripe", "Admin Portal"])
      expect(inferImportedKind(label)).toBeUndefined();
  });

  it("does not turn services that use infrastructure into that infrastructure", () => {
    expect(inferImportedKind("User Service")).toBeUndefined(); // no infrastructure keyword
    expect(inferImportedKind("Kafka Consumer")).toEqual({ role: "Consumer" });
    expect(inferImportedKind("Cache Warmer Job")).toEqual({ role: "Warmer" });
    expect(inferImportedKind("Database Proxy")).toEqual({ role: "Proxy" });
    expect(inferImportedKind("Gateway Service")).toEqual({ role: "Service" });
    expect(inferImportedKind("Redis client")).toEqual({ role: "client" });
  });

  it("reports ambiguity instead of guessing", () => {
    expect(inferImportedKind("Redis DB")).toEqual({ ambiguous: ["cache", "db"] });
    expect(inferImportedKind("Kafka Gateway")).toEqual({ ambiguous: ["gateway", "queue"] });
  });

  it("is case-insensitive and word-bounded", () => {
    expect(kind("postgresql")).toBe("db");
    expect(kind("REDIS")).toBe("cache");
    expect(inferImportedKind("Kafkaesque")).toBeUndefined();
    expect(inferImportedKind("Dbeaver")).toBeUndefined();
    expect(inferImportedKind("")).toBeUndefined();
  });
});

describe("explicit kind names", () => {
  it("accepts canonical names and a few aliases, case-insensitively", () => {
    expect(
      [
        "db",
        "Queue",
        " CACHE ",
        "database",
        "Load Balancer",
        "load-balancer",
        "api_gateway",
        "actor",
      ].map(parseKindName),
    ).toEqual(["db", "queue", "cache", "db", "balancer", "balancer", "gateway", "user"]);
  });
  it("rejects anything else", () => {
    for (const v of ["mainframe", "", "kubernetes", "db;drop", "dbs"])
      expect(parseKindName(v)).toBeUndefined();
  });
});

describe("cloud icon names (draw.io shape libraries)", () => {
  it("maps AWS, Azure, GCP and Kubernetes icons", () => {
    const cases: [string, string | undefined][] = [
      ["shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.sqs;", "queue"],
      ["shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.elasticache;", "cache"],
      ["shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.dynamodb;", "db"],
      ["shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.api_gateway;", "gateway"],
      ["shape=mxgraph.aws4.application_load_balancer;", "balancer"],
      ["shape=mxgraph.aws4.elasticache_for_redis;", "cache"],
      ["shape=mxgraph.aws4.rds_postgresql_instance;", "db"],
      // `_alt` icons are drawing variants of the same service
      ["shape=mxgraph.aws4.rds_postgresql_instance_alt;", "db"],
      ["shape=mxgraph.aws4.aurora_instance_alt;", "db"],
      ["shape=mxgraph.azure.service_bus_queues;", "queue"],
      ["shape=mxgraph.azure.azure_load_balancer;", "balancer"],
      ["image;image=img/lib/azure2/databases/Azure_Cosmos_DB.svg;", "db"],
      ["image;image=img/lib/azure2/databases/Cache_Redis.svg;", "cache"],
      ["image;image=img/lib/azure2/app_services/API_Management_Services.svg;", "gateway"],
      ["shape=mxgraph.gcp2.load_balancing;", "balancer"],
      ["shape=mxgraph.gcp2.task_queues_2;", "queue"],
      ["shape=mxgraph.kubernetes.icon2;prIcon=ing", "gateway"],
      // container platforms have no canonical kind
      ["shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.ecs;", undefined],
      ["shape=mxgraph.aws4.eks;", undefined],
      ["image;image=img/lib/azure2/compute/Kubernetes_Services.svg;", undefined],
      ["shape=mxgraph.kubernetes.icon2;prIcon=pod", undefined],
      // network gateways are not API gateways
      ["shape=mxgraph.aws4.nat_gateway;", undefined],
      ["shape=mxgraph.aws4.internet_gateway;", undefined],
      // not an icon reference
      ["rounded=1;", undefined],
      ["image;image=https://example.com/img/lib/azure2/databases/Azure_Cosmos_DB.svg;", undefined],
    ];
    for (const [s, k] of cases) expect([s, kindFromIcon(style(s))?.kind]).toEqual([s, k]);
  });
});
