import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { importMermaid } from "@archflow/diagram-importers";
import { synthesizeScenario } from "@archflow/scenario-synthesizer";
import {
  SERVICE_NODE_RADIUS,
  serializeEngineDocument,
  toEngineDocument,
  typedContainers,
  type ThemeId,
} from "../src/index.ts";

/**
 * Documents without `service` and `kind` must produce the engine documents the adapter produced
 * before typed AWS content existed. The hashes were recorded with the adapter at commit d2c94f0.
 */
const HEAD_HASHES: Record<string, string> = {
  "aws-alb|default|false": "3f16a52e0ff22c9e",
  "aws-alb|default|true": "fe788c3388194b65",
  "aws-alb|light|false": "86a78e4a75e0cf0f",
  "aws-alb|light|true": "00299ae52bfb3bdd",
  "aws-alb|blueprint|false": "2f4cfccc90e7c13a",
  "aws-alb|blueprint|true": "8fa7e69b43fb4a21",
  "linear-3|default|false": "cb8d3b0a946a12cb",
  "linear-3|default|true": "8f9830cb803f31b9",
  "linear-3|light|false": "e5243c99c4c14b3f",
  "linear-3|light|true": "6fd50b639e92e338",
  "linear-3|blueprint|false": "a899f18773da487f",
  "linear-3|blueprint|true": "e37ac13e29891a0d",
  "order-flow|default|false": "9e4293a7945d1b6c",
  "order-flow|default|true": "19126a39c2cb6e14",
  "order-flow|light|false": "9c62be22733e1bec",
  "order-flow|light|true": "4dcd0bc9a61063f6",
  "order-flow|blueprint|false": "9a1b135d9256aebb",
  "order-flow|blueprint|true": "2996a29838f571c1",
  "mermaid-syntax|default|false": "d5db73ab043bde33",
  "mermaid-syntax|default|true": "ea2987e6ca13a752",
  "mermaid-syntax|light|false": "e17bf8789482ff05",
  "mermaid-syntax|light|true": "516c0625572282c5",
  "mermaid-syntax|blueprint|false": "9334c865a43da40a",
  "mermaid-syntax|blueprint|true": "bfc35a3ec6ecd87f",
};

const root = new URL("../../../fixtures/", import.meta.url);
const scenario = (f: string): unknown =>
  JSON.parse(readFileSync(new URL(`scenarios/${f}.canonical.json`, root), "utf8"));
const mermaid = (): unknown => {
  const r = importMermaid(readFileSync(new URL("diagrams/14-mermaid-syntax.mmd", root), "utf8"));
  return (
    synthesizeScenario((r as unknown as { document: never }).document, {}) as { document: unknown }
  ).document;
};

describe("untyped documents are adapted exactly as before", () => {
  const docs: [string, () => unknown][] = [
    ["aws-alb", () => scenario("aws-alb")],
    ["linear-3", () => scenario("linear-3")],
    ["order-flow", () => scenario("order-flow")],
    ["mermaid-syntax", mermaid],
  ];
  for (const [id, load] of docs)
    for (const theme of ["default", "light", "blueprint"] as ThemeId[])
      for (const dim of [false, true])
        it(`${id} / ${theme} / dim ${dim}`, () => {
          const r = toEngineDocument(load(), { groups: "flatten", theme, dimInactive: dim });
          expect(r.ok).toBe(true);
          if (!r.ok) return;
          const hash = createHash("sha256")
            .update(serializeEngineDocument(r.document))
            .digest("hex")
            .slice(0, 16);
          expect(hash).toBe(HEAD_HASHES[`${id}|${theme}|${dim}`]);
        });
});

describe("typed AWS content", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Loose = Record<string, any>;
  const doc = (): Loose => {
    const d = structuredClone(scenario("linear-3")) as Loose;
    d.diagram.groups = [
      { id: "vpc", label: "VPC", kind: "aws.vpc", frame: { x: 0, y: 0, w: 900, h: 400 } },
      { id: "plain", label: "Plain", parentId: "vpc" },
    ];
    d.diagram.nodes[0].service = "aws.ec2";
    d.diagram.nodes[0].groupId = "vpc";
    return d;
  };

  it("gives a service node an invisible engine box and no title", () => {
    const r = toEngineDocument(doc(), { groups: "flatten", serviceSurface: () => "#abcdef" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const n = r.document.nodes[0]!;
    expect(n.label).toBe("");
    expect(n.accent).toBe("#abcdef");
    expect(n.style).toMatchObject({
      fill: "#abcdef",
      stroke: "#abcdef",
      shadow: false,
      showIcon: false,
      cornerRadius: SERVICE_NODE_RADIUS,
    });
    // other nodes keep their title
    expect(r.document.nodes[1]!.label).not.toBe("");
  });

  it("exposes typed containers and counts only undrawn groups as flattened", () => {
    const d = doc();
    const c = typedContainers(d as never);
    expect(c.map((x) => [x.id, x.kind, x.depth])).toEqual([["vpc", "aws.vpc", 0]]);
    const r = toEngineDocument(d, { groups: "flatten" });
    expect(r.ok && r.warnings.find((w) => w.code === "info.groups_flattened")?.message).toContain(
      "1 group(s)",
    );
  });
});
