import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { CanonicalDocument, CanonicalNode } from "@archflow/canonical-model";
import { Issues, type ImportResult } from "../../src/common.ts";
import { importOpenApi, openApiSpec } from "../../src/infra/openapi.ts";

const fixture = (name: string): string =>
  readFileSync(new URL(`../../../../fixtures/infra/openapi/${name}`, import.meta.url), "utf8");

function ok(r: ImportResult): CanonicalDocument {
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.document;
}
const byRef = (d: CanonicalDocument, ref: string): CanonicalNode => {
  const n = d.diagram.nodes.find((x) => x.provenance?.ref === ref);
  if (!n) throw new Error(`no node ${ref}`);
  return n;
};
const edgeBetween = (d: CanonicalDocument, from: string, to: string) =>
  d.diagram.edges.find((e) => e.from === byRef(d, from).id && e.to === byRef(d, to).id);
const codes = (r: ImportResult): string[] => [
  ...(r.ok ? [] : r.errors.map((e) => e.code)),
  ...r.warnings.map((w) => w.code),
];
/** Attributes as the importer states them (before the shared provenance redaction). */
function specAttrs(text: string, ref: string): Record<string, string> {
  const spec = openApiSpec(text, {}, new Issues());
  const n = spec?.nodes.find((x) => x.provenance.ref === ref);
  return n?.provenance.attrs ?? {};
}

describe("OpenAPI importer", () => {
  it("imports a petstore-like YAML spec: client -> API -> tags -> schemas", () => {
    const text = fixture("petstore.yaml");
    const r = importOpenApi(text, { fileName: "petstore.yaml" });
    const d = ok(r);
    const kinds = Object.fromEntries(d.diagram.nodes.map((n) => [n.provenance!.ref, n.kind]));
    expect(kinds).toEqual({
      client: "client",
      api: "gateway",
      "tag:pets": "service",
      "path:/health": "service",
      "schema:Pet": "document",
      "schema:Error": "document",
      "schema:NewPet": "document",
    });
    const api = byRef(d, "api");
    expect(api.label).toBe("Petstore 1.0.0");
    expect(api.provenance).toMatchObject({ format: "openapi", file: "petstore.yaml" });
    expect(api.provenance!.attrs).toMatchObject({
      servers: "https://petstore.example.com/v1",
      public: "true",
      tls: "true",
      operations: "4",
    });
    expect(api.provenance!.attrs!.security_schemes).toBe("api_key=apiKey header name=X-API-Key");
    const pets = byRef(d, "tag:pets");
    expect(pets.provenance!.line).toBe(10);
    expect(Object.keys(pets.provenance!.attrs!).filter((k) => k.startsWith("op:"))).toEqual([
      "op:GET /pets",
      "op:POST /pets",
      "op:GET /pets/{petId}",
    ]);
    expect(pets.provenance!.attrs!["op:GET /pets"]).toBe("List all pets");
    expect(edgeBetween(d, "client", "api")?.label).toBe("HTTPS");
    expect(edgeBetween(d, "api", "tag:pets")).toBeDefined();
    expect(edgeBetween(d, "tag:pets", "schema:Pet")?.label).toBe("response");
    expect(edgeBetween(d, "tag:pets", "schema:NewPet")?.label).toBe("request");
    // auth as stated by the source (global requirement, and none for the open /health)
    expect(specAttrs(text, "api").auth).toBe("api_key");
    expect(specAttrs(text, "tag:pets").auth).toBe("api_key");
    expect(specAttrs(text, "path:/health").auth).toBe("none");
    // standard keys survive the shared provenance redaction
    expect(api.provenance!.attrs!.auth).toBe("api_key");
    expect(byRef(d, "path:/health").provenance!.attrs!.auth).toBe("none");
  });

  it("gives the same model for the JSON version", () => {
    const y = ok(importOpenApi(fixture("petstore.yaml")));
    const j = ok(importOpenApi(fixture("petstore.json")));
    const shape = (d: CanonicalDocument) => ({
      nodes: d.diagram.nodes.map((n) => [n.id, n.label, n.kind, n.provenance?.attrs]),
      edges: d.diagram.edges.map((e) => [e.from, e.to, e.label, e.interaction]),
    });
    expect(shape(j)).toEqual(shape(y));
  });

  it("imports 3.1 webhooks as async messages to webhook subscribers", () => {
    const text = fixture("webhooks-3.1.yaml");
    const d = ok(importOpenApi(text));
    const subs = byRef(d, "webhooks");
    expect(subs.kind).toBe("external");
    expect(subs.label).toBe("Webhook subscribers");
    expect(subs.provenance!.attrs).toMatchObject({
      webhooks: "2",
      "webhook:POST invoicePaid": "Invoice paid notification",
      "webhook:POST invoiceVoided": "Invoice voided notification [deprecated]",
    });
    const e = edgeBetween(d, "api", "webhooks")!;
    expect(e.interaction).toBe("async_message");
    expect(e.label).toBe("webhooks");
    expect(edgeBetween(d, "webhooks", "schema:InvoiceEvent")?.label).toBe("payload");
    const api = byRef(d, "api").provenance!.attrs!;
    expect(api.public).toBe("false");
    expect(api.tls).toBe("false");
    expect(api.openapi).toBe("3.1.0");
  });

  it("imports a medium spec: tags, refs, security schemes, IdP, callbacks", () => {
    const text = fixture("medium.yaml");
    const r = importOpenApi(text);
    const d = ok(r);
    expect(codes(r)).toContain("openapi.external_ref");
    const ext = r.warnings.find((w) => w.code === "openapi.external_ref")!;
    expect(ext.message).toMatch(/^2 external/);

    const orders = byRef(d, "tag:orders");
    expect(orders.provenance!.attrs).toMatchObject({
      operations: "3",
      deprecated_operations: "1",
      "op:DELETE /orders/{id}": "Cancel an order [deprecated]",
    });
    // response and request bodies via components/responses and components/requestBodies
    expect(edgeBetween(d, "tag:orders", "schema:Order")?.label).toBe("response");
    expect(edgeBetween(d, "tag:orders", "schema:NewOrder")?.label).toBe("request");
    expect(byRef(d, "tag:users").provenance!.attrs!["op:GET /users/{id}"]).toBe("getUser");

    const idp = byRef(d, "security:oauth");
    expect(idp.kind).toBe("external");
    expect(idp.label).toBe("Identity provider");
    expect(idp.provenance!.attrs!.urls).toBe(
      "https://login.example.com/authorize https://login.example.com/token",
    );
    expect(edgeBetween(d, "api", "security:oauth")).toBeDefined();
    expect(edgeBetween(d, "api", "webhooks")?.label).toBe("callbacks");
    expect(edgeBetween(d, "webhooks", "schema:ShipmentEvent")).toBeDefined();

    const api = byRef(d, "api").provenance!.attrs!;
    expect(api.public).toBe("true");
    expect(api.security_schemes).toContain("bearerAuth=http bearer JWT");
    expect(api.security_schemes).toContain("oauth=oauth2");
    expect(specAttrs(text, "api").auth).toBe("bearerAuth,oauth");
    expect(specAttrs(text, "tag:catalog").auth).toBe("bearerAuth,oauth,none");
    expect(specAttrs(text, "path:/status").auth).toBe("none");
  });

  it("never copies example or secret values into the document", () => {
    const json = JSON.stringify(ok(importOpenApi(fixture("medium.yaml"))));
    expect(json).not.toContain("SECRETPAYLOAD");
    expect(json).not.toContain("eyJhbGci");
    expect(json).not.toContain("sk_live");
    const inline = `openapi: 3.0.0
info: {title: T, version: "1"}
servers:
  - url: https://admin:hunter2@api.example.com
paths:
  /login:
    post:
      summary: Log in
      requestBody:
        content:
          application/json:
            example: {password: hunter2, apiKey: AKIAABCDEFGHIJKLMNOP}
            schema:
              type: object
              example: {token: "Bearer abcdefghijklmnopqrstuvwxyz0123456789ABCD"}
      responses:
        "200": {description: ok}
components:
  securitySchemes:
    key:
      type: apiKey
      in: query
      name: key
      example: abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH
`;
    const out = JSON.stringify(ok(importOpenApi(inline)));
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("AKIA");
    expect(out).not.toContain("abcdefghijklmnopqrstuvwxyz");
  });

  it("rejects Swagger 2.0 with a clear error", () => {
    const r = importOpenApi(fixture("swagger2.yaml"));
    expect(r.ok).toBe(false);
    expect(codes(r)).toEqual(["openapi.unsupported_version"]);
    if (!r.ok) expect(r.errors[0]!.message).toMatch(/Swagger 2\.0 is not supported/);
    const j = importOpenApi('{"swagger":"2.0","paths":{}}');
    expect(codes(j)).toEqual(["openapi.unsupported_version"]);
  });

  it("rejects missing version, missing paths, other versions and malformed input", () => {
    expect(codes(importOpenApi("info: {title: x}\npaths: {}\n"))).toEqual([
      "openapi.missing_version",
    ]);
    expect(codes(importOpenApi("openapi: 3.0.0\ninfo: {title: x}\n"))).toEqual([
      "openapi.missing_paths",
    ]);
    expect(codes(importOpenApi("openapi: 4.0.0\npaths: {}\n"))).toEqual([
      "openapi.unsupported_version",
    ]);
    expect(codes(importOpenApi("openapi: 3.0.0\npaths: {}\n"))).toEqual(["openapi.no_operations"]);
    expect(codes(importOpenApi('{"openapi": "3.0.0", "paths": {'))).toEqual([
      "openapi.syntax_error",
    ]);
    const y = importOpenApi("openapi: 3.0.0\npaths:\n  /a:\n    get: [unclosed\n");
    expect(y.ok).toBe(false);
    expect(codes(y)[0]).toBe("openapi.yaml_error");
    expect(codes(importOpenApi("- just\n- a list\n"))).toEqual(["openapi.not_an_object"]);
    expect(codes(importOpenApi("   "))).toEqual(["openapi.empty"]);
    const deep = `{"openapi":"3.0.0","paths":{},"x":${"[".repeat(5000)}${"]".repeat(5000)}}`;
    expect(codes(importOpenApi(deep))).toEqual(["openapi.too_deep"]);
  });

  it("handles recursive and circular $refs without hanging", () => {
    const text = `openapi: 3.0.0
info: {title: Tree, version: "1"}
paths:
  /nodes:
    get:
      responses:
        "200":
          $ref: "#/components/responses/A"
        "201":
          content:
            application/json:
              schema: {$ref: "#/components/schemas/Node"}
    post:
      requestBody: {$ref: "#/components/requestBodies/Loop"}
      responses:
        "200":
          content:
            application/json:
              schema: {$ref: "#/components/schemas/Missing"}
components:
  responses:
    A: {$ref: "#/components/responses/B"}
    B: {$ref: "#/components/responses/A"}
  requestBodies:
    Loop: {$ref: "#/components/requestBodies/Loop"}
  schemas:
    Node:
      type: object
      properties:
        children: {type: array, items: {$ref: "#/components/schemas/Node"}}
        other: {$ref: "#/components/schemas/Other"}
    Other: {$ref: "#/components/schemas/Node"}
`;
    const t0 = performance.now();
    const r = importOpenApi(text);
    expect(performance.now() - t0).toBeLessThan(2000);
    const d = ok(r);
    expect(edgeBetween(d, "path:/nodes", "schema:Node")?.label).toBe("response");
    expect(codes(r)).toEqual(
      expect.arrayContaining(["openapi.ref_cycle", "openapi.unresolved_ref"]),
    );
  });

  it("does not fetch external $refs and reports them", () => {
    const text = `openapi: 3.0.0
info: {title: Ext, version: "1"}
paths:
  /a:
    $ref: "https://evil.example.com/paths.yaml#/a"
  /b:
    get:
      responses:
        "200":
          content:
            application/json:
              schema: {$ref: "./models.yaml#/Model"}
`;
    const r = importOpenApi(text);
    const d = ok(r);
    expect(codes(r)).toContain("openapi.external_ref");
    expect(r.warnings.find((w) => w.code === "openapi.external_ref")!.message).toMatch(/^2 /);
    expect(d.diagram.nodes.map((n) => n.provenance!.ref).sort()).toEqual([
      "api",
      "client",
      "path:/b",
    ]);
  });

  it("keeps a large spec readable and fast (1000 operations)", { timeout: 30_000 }, () => {
    const tags = 40;
    const lines = [
      "openapi: 3.1.0",
      "info: {title: Big, version: '9'}",
      "security: [{bearer: []}]",
      "paths:",
    ];
    for (let i = 0; i < 250; i++) {
      lines.push(`  /r${i}/items/{id}:`);
      for (const [mi, m] of ["get", "put", "delete", "patch"].entries()) {
        const s = (i * 4 + mi) % 120;
        lines.push(
          `    ${m}:`,
          `      tags: [t${i % tags}]`,
          `      summary: ${m} r${i}`,
          `      responses: {"200": {content: {application/json: {schema: {$ref: "#/components/schemas/S${s}"}}}}}`,
        );
      }
    }
    lines.push("components:", "  schemas:");
    for (let s = 0; s < 120; s++) lines.push(`    S${s}: {type: object}`);
    const text = lines.join("\n") + "\n";
    const t0 = performance.now();
    const r = importOpenApi(text);
    const ms = performance.now() - t0;
    const d = ok(r);
    expect(ms).toBeLessThan(2000);
    expect(d.diagram.nodes.length).toBeLessThanOrEqual(500);
    expect(d.diagram.nodes.filter((n) => n.kind === "service")).toHaveLength(tags);
    expect(d.diagram.nodes.filter((n) => n.kind === "document")).toHaveLength(40);
    expect(codes(r)).toEqual(expect.arrayContaining(["openapi.schemas_truncated"]));
    const t0Node = byRef(d, "tag:t0").provenance!.attrs!;
    expect(t0Node.operations).toBe("28");
    expect(Object.keys(t0Node).length).toBeLessThanOrEqual(40);
  });

  it("limits schema links per component", () => {
    const lines = ["openapi: 3.0.0", "info: {title: Links, version: '1'}", "paths:"];
    for (let i = 0; i < 10; i++)
      lines.push(
        `  /x/${i}:`,
        "    get:",
        "      tags: [x]",
        `      responses: {"200": {content: {application/json: {schema: {$ref: "#/components/schemas/S${i}"}}}}}`,
      );
    lines.push("components:", "  schemas:");
    for (let i = 0; i < 10; i++) lines.push(`    S${i}: {type: object}`);
    const r = importOpenApi(lines.join("\n"));
    const d = ok(r);
    expect(d.diagram.edges.filter((e) => e.from === byRef(d, "tag:x").id)).toHaveLength(8);
    expect(codes(r)).toContain("openapi.schema_links_truncated");
  });

  it("truncates operation lists with a count and an info warning", () => {
    const lines = ["openapi: 3.0.0", "info: {title: Many, version: '1'}", "paths:"];
    for (let i = 0; i < 50; i++)
      lines.push(`  /x/${String(i).padStart(2, "0")}:`, "    get:", "      tags: [x]");
    const r = importOpenApi(lines.join("\n"));
    const attrs = byRef(ok(r), "tag:x").provenance!.attrs!;
    expect(attrs.operations).toBe("50");
    expect(attrs.operations_omitted).toBe("16");
    expect(Object.keys(attrs).filter((k) => k.startsWith("op:"))).toHaveLength(34);
    expect(codes(r)).toContain("openapi.operations_truncated");
  });

  it("is deterministic and orders operations by path then method", () => {
    const text = fixture("medium.yaml");
    expect(JSON.stringify(importOpenApi(text))).toBe(JSON.stringify(importOpenApi(text)));
    const shuffled = `openapi: 3.0.0
info: {title: S, version: "1"}
paths:
  /b:
    post: {tags: [t], summary: B post}
    get: {tags: [t], summary: B get}
  /a:
    delete: {tags: [t], summary: A delete}
`;
    const keys = Object.keys(byRef(ok(importOpenApi(shuffled)), "tag:t").provenance!.attrs!);
    expect(keys.filter((k) => k.startsWith("op:"))).toEqual([
      "op:DELETE /a",
      "op:GET /b",
      "op:POST /b",
    ]);
  });

  it("keeps long operation keys unique within the attribute key limit", () => {
    const long = "/" + "segment/".repeat(12);
    const text = `openapi: 3.0.0
info: {title: L, version: "1"}
paths:
  ${long}a:
    get: {tags: [t], summary: one}
  ${long}b:
    get: {tags: [t], summary: two}
`;
    const attrs = byRef(ok(importOpenApi(text)), "tag:t").provenance!.attrs!;
    const ops = Object.keys(attrs).filter((k) => k.startsWith("op:"));
    expect(ops).toHaveLength(2);
    for (const k of ops) expect(k.length).toBeLessThanOrEqual(64);
  });
});
