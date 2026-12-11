import { describe, expect, it } from "vitest";
import { Issues } from "../../src/common.ts";
import { buildArchitecture, safeAttrs, safeValue } from "../../src/infra/graph.ts";
import { parseYamlStream } from "../../src/infra/yaml.ts";

describe("infrastructure graph builder", () => {
  it("builds a valid canonical document with provenance, drops dangling references", () => {
    const issues = new Issues();
    const r = buildArchitecture(
      {
        format: "compose",
        id: "t",
        name: "Test",
        nodes: [
          {
            key: "web",
            label: "web",
            kind: "service",
            group: "net",
            provenance: { format: "compose", ref: "service:web", line: 2 },
          },
          {
            key: "db",
            label: "db",
            kind: "db",
            provenance: { format: "compose", ref: "service:db" },
          },
        ],
        edges: [
          {
            from: "web",
            to: "db",
            provenance: {
              format: "compose",
              ref: "service:web->service:db",
              evidence: "depends_on",
            },
          },
          { from: "web", to: "ghost", provenance: { format: "compose", ref: "x" } },
        ],
        groups: [{ key: "net", label: "frontend" }],
      },
      issues,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.document.schemaMinor).toBe(6);
    expect(r.document.diagram.nodes[0]!.provenance?.ref).toBe("service:web");
    expect(r.document.diagram.edges).toHaveLength(1);
    expect(r.warnings.map((w) => w.code)).toContain("compose.dangling_reference");
  });
  it("redacts secret values", () => {
    expect(safeValue("DB_PASSWORD", "hunter2")).toBe("[redacted]");
    expect(safeValue("url", "postgres://u:p@db/x")).toBe("[redacted]");
    expect(safeValue("image", "nginx:1.27")).toBe("nginx:1.27");
    expect(safeValue("secrets_inline", "true")).toBe("true");
    expect(safeValue("auth", "bearerAuth")).toBe("bearerAuth");
    expect(safeValue("op:POST /auth/token", "issue a token")).toBe("issue a token");
    expect(safeValue("secrets", "db_password")).toBe("db_password");
    expect(safeValue("secrets_inline", "postgres://u:p@db/x")).toBe("[redacted]");
    expect(
      safeAttrs([
        ["api_key", "x"],
        ["port", 80],
      ]),
    ).toEqual({ api_key: "[redacted]", port: "80" });
  });
  it("parses multi-document YAML safely and refuses alias bombs", () => {
    const issues = new Issues();
    const docs = parseYamlStream("a: 1\n---\nb: !!js/function 'x'\n", issues, "kubernetes");
    expect(docs.length).toBeGreaterThanOrEqual(1);
    const bomb = ["a: &a [x,x,x,x,x,x,x,x,x,x]"];
    for (let i = 0; i < 9; i++)
      bomb.push(
        `${String.fromCharCode(98 + i)}: &${String.fromCharCode(98 + i)} [*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)},*${String.fromCharCode(97 + i)}]`,
      );
    const i2 = new Issues();
    expect(parseYamlStream(bomb.join("\n"), i2, "kubernetes")).toHaveLength(0);
    expect(i2.errors.length).toBeGreaterThan(0);
  });
});
