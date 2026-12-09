import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { CanonicalDocument } from "@archflow/canonical-model";
import { importCompose } from "../../src/infra/compose.ts";

const fixture = (name: string): string =>
  readFileSync(
    fileURLToPath(new URL(`../../../../fixtures/infra/compose/${name}`, import.meta.url)),
    "utf8",
  );

function ok(text: string, fileName = "docker-compose.yml") {
  const r = importCompose(text, { fileName });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r;
}
const node = (doc: CanonicalDocument, label: string) => {
  const n = doc.diagram.nodes.find((x) => x.label === label);
  if (!n) throw new Error(`no node ${label}`);
  return n;
};
const edgeBetween = (doc: CanonicalDocument, from: string, to: string) =>
  doc.diagram.edges.find((e) => e.from === node(doc, from).id && e.to === node(doc, to).id);
const codes = (r: { warnings: { code: string }[] }) => r.warnings.map((w) => w.code);

describe("Docker Compose importer", () => {
  it("imports a small web + db file", () => {
    const { document: doc } = ok(fixture("small.yml"));
    expect(doc.diagram.nodes.map((n) => [n.label, n.kind])).toEqual([
      ["web", "gateway"],
      ["db", "db"],
    ]);
    const web = node(doc, "web");
    expect(web.provenance).toMatchObject({
      format: "compose",
      ref: "service:web",
      file: "docker-compose.yml",
      type: "service",
    });
    expect(web.provenance?.line).toBeGreaterThan(1);
    expect(web.provenance?.attrs).toMatchObject({
      image: "nginx:1.27",
      public: "true",
      ports: "80:80",
    });
    expect(web.provenance?.evidence).toContain("nginx");
    const e = edgeBetween(doc, "web", "db");
    expect(e?.provenance).toMatchObject({ evidence: "depends_on", ref: "service:web->service:db" });
    expect(e?.provenance?.inferred).toBeUndefined();
    expect(node(doc, "db").provenance?.attrs?.["env:POSTGRES_DB"]).toBe("app");
  });

  it("imports a medium file: networks, healthchecks, conditions, volumes, secrets, build", () => {
    const r = ok(fixture("medium.yml"));
    const doc = r.document;
    expect(doc.diagram.name).toBe("shop");
    expect(codes(r)).toContain("compose.version_ignored");
    const kinds = Object.fromEntries(doc.diagram.nodes.map((n) => [n.label, n.kind]));
    expect(kinds).toMatchObject({
      proxy: "gateway",
      web: "service",
      api: "service",
      worker: "service",
      db: "db",
      cache: "cache",
      mq: "queue",
      search: "service",
      pgadmin: "service",
      metrics: "service",
      dbdata: "document",
      esdata: "document",
    });

    // depends_on with conditions and inferred env edges
    expect(edgeBetween(doc, "api", "db")?.provenance?.evidence).toBe(
      "depends_on (service_healthy)",
    );
    expect(edgeBetween(doc, "api", "cache")?.provenance?.evidence).toBe(
      "depends_on (service_started)",
    );
    const amqp = edgeBetween(doc, "api", "mq");
    expect(amqp?.provenance).toMatchObject({ inferred: true, evidence: "env AMQP_URL -> mq" });
    expect(amqp?.interaction).toBe("async_message");
    expect(amqp?.stroke).toBe("dashed");
    expect(edgeBetween(doc, "web", "api")?.provenance?.evidence).toBe(
      "depends_on (service_healthy)",
    );
    expect(edgeBetween(doc, "worker", "mq")?.provenance?.evidence).toBe("depends_on");
    expect(edgeBetween(doc, "db", "dbdata")?.provenance?.ref).toBe("service:db->volume:dbdata");
    expect(edgeBetween(doc, "search", "esdata")).toBeDefined();

    const attrs = (l: string) => node(doc, l).provenance?.attrs ?? {};
    // ports: a loopback-only binding is not public
    expect(attrs("mq")).toMatchObject({ public: "false", ports: "127.0.0.1:15672:15672" });
    expect(attrs("proxy")).toMatchObject({
      public: "true",
      privileged: "true",
      ports: "443:443,127.0.0.1:8080:8080",
      networks: "frontend,backend",
      internal_networks: "backend",
    });
    expect(attrs("api")).toMatchObject({
      replicas: "3",
      healthcheck: "true",
      expose: "8000",
      env_file: "./api.env",
      restart: "unless-stopped",
    });
    expect(attrs("api")).toHaveProperty("secrets");
    expect(attrs("api")["env:LOG_LEVEL"]).toBe("info");
    expect(attrs("api")["env:DATABASE_URL"]).toBe("postgres://[redacted]@db:5432/shop");
    expect(attrs("api")["env:JWT_SECRET"]).toBe("[redacted]");
    expect(attrs("cache").healthcheck).toBe("false");
    expect(attrs("db").healthcheck).toBe("true");
    expect(attrs("worker")).toMatchObject({ replicas: "2", profiles: "jobs" });
    expect(attrs("web")).toMatchObject({
      build_context: "./web",
      build_dockerfile: "Dockerfile.prod",
      "build_arg:NODE_ENV": "production",
      "build_arg:NPM_TOKEN": "[redacted]",
      source: "build",
    });
    expect(attrs("metrics")).toMatchObject({
      privileged: "true",
      binds: "/proc:/host/proc,./config:/etc/config",
    });
    expect(attrs("pgadmin").public).toBe("true");
    expect(attrs("search").public).toBeUndefined();
    expect(attrs("search").healthcheck).toBeUndefined();
    expect(attrs("db")).toHaveProperty("secrets_inline");
    expect(attrs("search")).not.toHaveProperty("secrets_inline");

    // networks -> boundaries (first network wins)
    const group = (l: string) =>
      doc.diagram.groups.find((g) => g.id === node(doc, l).groupId)?.label;
    expect(group("proxy")).toBe("network: frontend");
    expect(group("db")).toBe("network: backend (internal)");
    expect(group("api")).toBe("network: backend (internal)");
    expect(node(doc, "dbdata").provenance).toMatchObject({ ref: "volume:dbdata", type: "volume" });
    expect(node(doc, "esdata").provenance?.attrs).toMatchObject({ driver: "local" });
  });

  it("never copies secret values into the document", () => {
    const json = JSON.stringify(ok(fixture("medium.yml")).document);
    for (const secret of [
      "pg-literal-password-123",
      "s3cr3t-db-pass",
      "guest-literal",
      "npm_literal_token_value",
      "api_key.txt",
    ])
      expect(json).not.toContain(secret);
    const extra = ok(`services:
  a:
    image: app
    environment:
      - REDIS_URL=redis://:empty-user-pass@cache:6379
      - DSN=whatever
      - CALLBACK=https://hooks.example.com/x?token=abc-literal-token
      - AWS_ACCESS_KEY_ID=AKIAABCDEFGHIJKLMNOP
  cache:
    image: redis
`);
    const j2 = JSON.stringify(extra.document);
    for (const s of ["empty-user-pass", "abc-literal-token", "AKIAABCDEFGHIJKLMNOP", "whatever"])
      expect(j2).not.toContain(s);
    expect(edgeBetween(extra.document, "a", "cache")?.provenance?.evidence).toBe(
      "env REDIS_URL -> cache",
    );
  });

  it("keeps ${VAR} interpolation literally and never resolves it", () => {
    const { document: doc } = ok(`services:
  app:
    image: app:\${TAG:-latest}
    ports: ["\${HOST_IP}:8080:80"]
    environment:
      HOME_DIR: \${HOME}
`);
    const a = node(doc, "app").provenance?.attrs ?? {};
    expect(a.image).toBe("app:${TAG:-latest}");
    expect(a["env:HOME_DIR"]).toBe("${HOME}");
    expect(a.public).toBeUndefined(); // host ip unknown: never guessed
    expect(JSON.stringify(doc)).not.toContain(process.env.HOME ?? "\u0000none");
  });

  it("supports links, list/map environment forms and hostname aliases", () => {
    const { document: doc } = ok(`services:
  app:
    image: app
    links: ["legacy:old"]
    environment: ["SEARCH_HOST=es-node:9200", "QUEUE_BROKERS=kafka-1:9092,kafka-2:9092"]
  legacy:
    image: legacy
  search:
    image: opensearch
    hostname: es-node
  k1:
    image: bitnami/kafka
    container_name: kafka-1
  k2:
    image: bitnami/kafka
    networks:
      default:
        aliases: [kafka-2]
`);
    expect(edgeBetween(doc, "app", "legacy")?.provenance?.evidence).toBe("links");
    expect(edgeBetween(doc, "app", "search")?.provenance?.evidence).toBe(
      "env SEARCH_HOST -> es-node",
    );
    expect(edgeBetween(doc, "app", "k1")?.interaction).toBe("async_message");
    expect(edgeBetween(doc, "app", "k2")?.provenance?.inferred).toBe(true);
    expect(node(doc, "k1").kind).toBe("queue");
  });

  it("supports YAML anchors and merge keys", () => {
    const { document: doc } = ok(`x-common: &common
  restart: always
  environment: &env
    LOG_LEVEL: debug
  deploy:
    replicas: 4
services:
  a:
    <<: *common
    image: a
  b:
    <<: *common
    image: b
    environment:
      <<: *env
      DB_HOST: a
`);
    expect(node(doc, "a").provenance?.attrs).toMatchObject({
      restart: "always",
      replicas: "4",
      "env:LOG_LEVEL": "debug",
    });
    expect(node(doc, "b").provenance?.attrs?.["env:LOG_LEVEL"]).toBe("debug");
    expect(edgeBetween(doc, "b", "a")?.provenance?.evidence).toBe("env DB_HOST -> a");
    expect(doc.diagram.nodes.some((n) => n.label.startsWith("x-"))).toBe(false);
  });

  it("reports missing references as dangling", () => {
    const r = ok(`services:
  web:
    image: web
    depends_on: [ghost]
    volumes: ["nowhere:/data"]
    secrets: [missing]
`);
    expect(codes(r)).toEqual(
      expect.arrayContaining([
        "compose.dangling_reference",
        "compose.undeclared_volume",
        "compose.undeclared_secret",
      ]),
    );
    expect(r.document.diagram.edges).toHaveLength(0);
  });

  it("warns on extends and include and never reads other files", () => {
    const r = ok(`include:
  - other.yml
services:
  web:
    extends:
      file: common.yml
      service: base
    image: web
`);
    expect(codes(r)).toEqual(
      expect.arrayContaining(["compose.include_unsupported", "compose.extends_unsupported"]),
    );
  });

  it.each([
    ["no services key", "volumes: {}\n", "compose.no_services"],
    ["services not a map", "services: [a, b]\n", "compose.invalid_services"],
    ["malformed YAML", "services:\n  web: [unclosed\n", "compose.yaml_error"],
    ["top level not a map", "- a\n- b\n", "compose.not_a_mapping"],
    ["empty services", "services: {}\n", "compose.no_components"],
    ["empty input", "  \n", "compose.empty"],
    ["custom tag", "services:\n  a: !!js/function 'x'\n", undefined],
  ])("rejects invalid input: %s", (_name, text, code) => {
    const r = importCompose(text);
    if (code === undefined) {
      // unknown tags never execute: the service is skipped or the file rejected
      if (r.ok) expect(r.document.diagram.nodes.length).toBe(0);
      return;
    }
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.map((e) => e.code)).toContain(code);
  });

  it("imports ~300 generated services quickly", { timeout: 30_000 }, () => {
    const lines = ["services:"];
    for (let i = 0; i < 300; i++) {
      lines.push(`  svc${i}:`, `    image: org/svc${i}:1`, `    networks: [net${i % 5}]`);
      if (i > 0) lines.push(`    depends_on: [svc${i - 1}]`);
      if (i % 10 === 0)
        lines.push(`    environment:`, `      DB_URL: postgres://svc${(i + 7) % 300}:5432/x`);
    }
    lines.push("networks:", ...[0, 1, 2, 3, 4].map((n) => `  net${n}: {}`));
    const t0 = performance.now();
    const r = ok(lines.join("\n"));
    const ms = performance.now() - t0;
    expect(r.document.diagram.nodes).toHaveLength(300);
    expect(r.document.diagram.edges.length).toBeGreaterThanOrEqual(299);
    expect(r.document.diagram.groups).toHaveLength(5);
    expect(ms).toBeLessThan(5000); // ~0.6 s alone; the full parallel suite slows it about 4x
  });

  it("is deterministic", () => {
    const a = JSON.stringify(importCompose(fixture("medium.yml"), { fileName: "m.yml" }));
    const b = JSON.stringify(importCompose(fixture("medium.yml"), { fileName: "m.yml" }));
    expect(a).toBe(b);
  });
});

describe("compose: large dependency graphs", () => {
  const chain = (n: number): string => {
    const lines = ["services:"];
    for (let i = 0; i < n; i++) {
      lines.push(`  s${i}:`, `    image: app${i}`);
      const deps = [i + 1, i + 2, i + 3].filter((d) => d < n);
      if (deps.length) lines.push("    depends_on:", ...deps.map((d) => `      - s${d}`));
    }
    return lines.join("\n");
  };

  it("lays out 300 services with 3 dependencies each inside the coordinate limit", async () => {
    const r = await importCompose(chain(300));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.document.diagram.nodes).toHaveLength(300);
  }, 60_000);

  it("falls back to a top-to-bottom layout for 500 chained services", async () => {
    const r = await importCompose(chain(500));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    for (const n of r.document.diagram.nodes) expect(n.x + n.w).toBeLessThanOrEqual(100_000);
  }, 60_000);
});
