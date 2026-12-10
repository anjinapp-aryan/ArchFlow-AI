import { describe, expect, it } from "vitest";
import {
  AssistantContextSchema,
  buildAssistantContext,
  redactSecrets,
  type Adr,
  type RequirementsSpec,
} from "../src/index.ts";
import { deepFreeze, doc, edge, node, prov } from "./fixtures.ts";

/** Best-effort credential redaction of the assistant context (browser and server share it). */

const AWS = "AKIA" + "IOSFODNN7EXAMPLE";
const GHP = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const SEEDS = ["hunter2", "S3cretPw", AWS, GHP, "tok_9f8e7d6c", "adrPw77", "reqPw55", "grpPw11"];

function seededDoc() {
  return doc(
    [
      node("web", "client", { label: "Web" }),
      node("api", "service", {
        label: "Orders API password=hunter2",
        provenance: prov("terraform", "aws_lb.api", "aws_lb", { token: "tok_9f8e7d6c" }),
      }),
      node("db", "db", {
        label: "Orders DB",
        subtitle: "postgres://admin:S3cretPw@db.internal:5432/orders",
        groupId: "g1",
      }),
    ],
    [
      edge("web", "api", { id: "e1", label: `calls with ${GHP}` }),
      edge("api", "db", { id: "e2", label: `SQL as ${AWS}` }),
    ],
    [{ id: "g1", label: "Data tier secret=grpPw11" }],
  );
}

describe("buildAssistantContext redaction", () => {
  it("redacts seeded secrets and keeps ids, kinds, structure and plain labels", () => {
    const spec = {
      requirements: [
        { id: "REQ-001", description: "Use api_key=reqPw55 for partners", priority: "must" },
      ],
    } as unknown as RequirementsSpec;
    const adrs = [
      {
        id: "ADR-001",
        title: "Database",
        status: "accepted",
        decision: "Connect with password: adrPw77",
      },
    ] as unknown as Adr[];
    const ctx = buildAssistantContext(deepFreeze(seededDoc()), {
      spec,
      adrs,
      selected: { componentId: "api" },
      lastProposalSummary: `Rotated ${AWS}`,
    });
    expect(AssistantContextSchema.safeParse(ctx).success).toBe(true);
    const json = JSON.stringify(ctx);
    for (const s of SEEDS) expect(json, s).not.toContain(s);
    expect(ctx.components.map((c) => [c.id, c.kind])).toEqual([
      ["api", "service"],
      ["web", "client"],
      ["db", "db"],
    ]);
    expect(ctx.relationships.map((r) => [r.id, r.from, r.to])).toEqual([
      ["e1", "web", "api"],
      ["e2", "api", "db"],
    ]);
    const label = (id: string) => ctx.components.find((c) => c.id === id)?.label;
    expect(label("api")).toBe("Orders API password=[redacted]");
    expect(label("web")).toBe("Web");
    expect(ctx.components.find((c) => c.id === "db")?.technology).toBe(
      "postgres://admin:[redacted]@db.internal:5432/orders",
    );
    expect(ctx.boundaries).toEqual([{ id: "g1", label: "Data tier secret=[redacted]" }]);
    expect(ctx.selected).toEqual({ componentId: "api" });
    expect(ctx.requirements?.[0]?.id).toBe("REQ-001");
    expect(ctx.adrs?.[0]?.title).toBe("Database");
  });
});

describe("redactSecrets", () => {
  it("redacts nested strings, attribute records and secret change details; keeps ids", () => {
    const input = {
      id: "api",
      componentIds: ["api", "db"],
      label: `key ${AWS}`,
      nested: { deeper: [{ text: "password=hunter2", count: 3, flag: true }] },
      attrs: {
        engine: "postgres",
        db_password: "plainword",
        note: "a".repeat(10) + "Zx9" + "b".repeat(40),
        hash: "0123456789abcdef0123456789abcdef01234567",
      },
      details: [
        { field: "attr:password", before: "oldpw", after: "newpw" },
        { field: "label", before: "Orders", after: "Orders v2" },
      ],
    };
    const frozen = deepFreeze(structuredClone(input));
    const out = redactSecrets(frozen);
    expect(out.id).toBe("api");
    expect(out.componentIds).toEqual(["api", "db"]);
    expect(out.label).toBe("key [redacted]");
    expect(out.nested.deeper[0]).toEqual({ text: "password=[redacted]", count: 3, flag: true });
    expect(out.attrs.engine).toBe("postgres");
    expect(out.attrs.db_password).toBe("[redacted]");
    expect(out.attrs.hash).toBe("[redacted]"); // long hex as a whole attribute value
    expect(out.details[0]).toEqual({
      field: "attr:password",
      before: "[redacted]",
      after: "[redacted]",
    });
    expect(out.details[1]).toEqual({ field: "label", before: "Orders", after: "Orders v2" });
    expect(frozen.label).toBe(`key ${AWS}`); // input untouched
  });

  it("redacts an id-named key whose value is not an id", () => {
    expect(redactSecrets({ ruleFindingId: "x password=hunter2" })).toEqual({
      ruleFindingId: "x password=[redacted]",
    });
  });

  it("keeps a __proto__ key as a plain property", () => {
    const parsed = JSON.parse('{"__proto__": {"polluted": "password=hunter2"}}') as object;
    const out = redactSecrets(parsed) as Record<string, unknown>;
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(JSON.stringify(out)).not.toContain("hunter2");
  });
});
