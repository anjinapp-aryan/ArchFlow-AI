import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { serializeEngineDocument, toEngineDocument } from "../src/index.ts";

const load = (): {
  diagram: { nodes: Record<string, unknown>[]; edges: Record<string, unknown>[] };
} =>
  JSON.parse(
    readFileSync(
      new URL("../../../fixtures/scenarios/aws-alb.canonical.json", import.meta.url),
      "utf8",
    ),
  );

const adapt = (doc: unknown): string => {
  const r = toEngineDocument(doc, { groups: "flatten" });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return serializeEngineDocument(r.document);
};

describe("provenance (canonical minor 5)", () => {
  it("is never rendered: the engine document is byte-identical with or without it", () => {
    const traced = load();
    for (const n of traced.diagram.nodes)
      n["provenance"] = {
        format: "terraform",
        ref: `aws_instance.${String(n["id"])}`,
        type: "aws_instance",
        file: "main.tf",
        line: 12,
        attrs: { instance_type: "t3.small", public: "false" },
      };
    for (const e of traced.diagram.edges)
      e["provenance"] = { format: "terraform", ref: String(e["id"]), evidence: "depends_on" };
    expect(adapt(traced)).toBe(adapt(load()));
  });
});
