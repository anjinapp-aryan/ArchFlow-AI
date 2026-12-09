import { describe, expect, it } from "vitest";
import {
  AssistantContextSchema,
  ChatReplySchema,
  buildAssistantContext,
  documentFingerprint,
  sanitizeChatReply,
  type Adr,
  type RequirementsSpec,
} from "../src/index.ts";
import { deepFreeze, doc, edge, prov, node } from "./fixtures.ts";

const big = (n: number) => {
  const nodes = Array.from({ length: n }, (_, i) =>
    node(`n${i}`, "service", { label: `Service number ${i}`, subtitle: "sub".repeat(20) }),
  );
  const edges = nodes
    .slice(1)
    .map((x, i) => edge(`n${i}`, x.id, { id: `e${i}`, label: `call ${i}` }));
  return doc(nodes, edges);
};
const size = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;

describe("buildAssistantContext", () => {
  it("is schema-valid, includes fingerprint and technology hints", () => {
    const d = doc(
      [
        node("a", "service", {
          provenance: prov("terraform", "aws_lb.a", "aws_lb", {
            password: "hunter2",
            token: "SECRET",
          }),
        }),
        node("b", "db", { subtitle: "PostgreSQL" }),
      ],
      [edge("a", "b", { id: "e1", stroke: "dashed" })],
    );
    const ctx = buildAssistantContext(deepFreeze(d));
    expect(AssistantContextSchema.safeParse(ctx).success).toBe(true);
    expect(ctx.fingerprint).toBe(documentFingerprint(d));
    expect(ctx.components.find((c) => c.id === "a")?.technology).toBe("aws_lb");
    expect(ctx.components.find((c) => c.id === "b")?.technology).toBe("PostgreSQL");
    expect(ctx.relationships[0]?.interaction).toBe("async_message");
  });

  it("never leaks provenance attributes or secrets", () => {
    const d = doc(
      [
        node("a", "service", {
          provenance: prov(
            "compose",
            "service:a",
            "compose.service",
            { DB_PASSWORD: "hunter2", image: "x" },
            { file: "/home/me/secret.tf", evidence: "env TOKEN=abc" },
          ),
        }),
        node("b"),
      ],
      [edge("a", "b", { id: "e1", provenance: prov("compose", "x", "t", { api_key: "sk-123" }) })],
    );
    const json = JSON.stringify(buildAssistantContext(d, { includeFindings: true }));
    for (const s of ["hunter2", "sk-123", "DB_PASSWORD", "api_key", "secret.tf", "TOKEN", "abc"])
      expect(json).not.toContain(s);
  });

  it("stays within maxBytes (TextEncoder) and keeps the selected neighbourhood", () => {
    const d = big(300);
    for (const maxBytes of [4000, 12_000, 32_768]) {
      const ctx = buildAssistantContext(d, { selected: { componentId: "n250" }, maxBytes });
      expect(size(ctx)).toBeLessThanOrEqual(maxBytes);
      const ids = ctx.components.map((c) => c.id);
      expect(ids).toContain("n250");
      expect(ids).toContain("n249");
      expect(ids).toContain("n251");
      expect(ctx.selected).toEqual({ componentId: "n250" });
      const set = new Set(ids);
      expect(ctx.relationships.every((r) => set.has(r.from) && set.has(r.to))).toBe(true);
    }
  });

  it("keeps a selected relationship and its endpoints", () => {
    const ctx = buildAssistantContext(big(300), {
      selected: { relationshipId: "e200" },
      maxBytes: 5000,
    });
    expect(ctx.relationships.map((r) => r.id)).toContain("e200");
    expect(ctx.selected?.relationshipId).toBe("e200");
  });

  it("ignores unknown selections and default-bounds a 400 node diagram quickly", () => {
    const d = big(400);
    const t = performance.now();
    const ctx = buildAssistantContext(d, {
      selected: { componentId: "ghost" },
      includeFindings: true,
    });
    expect(performance.now() - t).toBeLessThan(1000);
    expect(ctx.selected).toBeUndefined();
    expect(size(ctx)).toBeLessThanOrEqual(32 * 1024);
    expect(AssistantContextSchema.safeParse(ctx).success).toBe(true);
  });

  it("drops optional parts before components when tight, includes them when roomy", () => {
    const spec = {
      schema: "archflow.requirements/1",
      title: "t",
      summary: "s",
      assumptions: [],
      gaps: [],
      conflicts: [],
      requirements: [
        {
          id: "REQ-1",
          description: "Must be fast",
          category: "performance",
          kind: "non_functional",
          priority: "must",
          sourceText: "fast",
          confidence: "high",
          origin: "explicit",
          dependsOn: [],
          openQuestions: [],
        },
      ],
    } as RequirementsSpec;
    const adrs = [
      {
        id: "ADR-1",
        title: "Use PG",
        status: "accepted",
        decision: "PG",
        context: "",
        problem: "",
        alternatives: [],
        consequences: [],
        assumptions: [],
        requirementIds: [],
        componentIds: [],
        relationshipIds: [],
      },
    ] as Adr[];
    const d0 = big(4);
    const d = doc([...d0.diagram.nodes, node("lonely")], d0.diagram.edges);
    const roomy = buildAssistantContext(d, {
      spec,
      adrs,
      includeFindings: true,
      lastProposalSummary: "did x",
    });
    expect(roomy.requirements).toHaveLength(1);
    expect(roomy.adrs).toHaveLength(1);
    expect(roomy.lastProposalSummary).toBe("did x");
    expect(roomy.findings).toBeDefined();
    const tight = buildAssistantContext(d, {
      spec,
      adrs,
      includeFindings: true,
      maxBytes: size(buildAssistantContext(d)) + 10,
    });
    expect(tight.components).toHaveLength(5);
    expect(tight.requirements).toBeUndefined();
  });

  it("does not mutate the document", () => {
    const d = deepFreeze(big(20));
    expect(() => buildAssistantContext(d, { includeFindings: true })).not.toThrow();
  });
});

describe("sanitizeChatReply", () => {
  const ctx = buildAssistantContext(big(3));
  const reply = {
    schema: "archflow.chat/1" as const,
    answer: "See <b>n1</b> ```rm -rf /``` and `n2` [link](http://evil) <script>alert(1)</script>",
    componentIds: ["n1", "ghost"],
    relationshipIds: ["e0", "zzz"],
    requirementIds: ["REQ-9"],
    adrIds: [],
    basis: "source" as const,
    wantsChange: false,
    followUps: ["<i>Why?</i>", "```x```"],
  };
  it("drops unknown ids and strips markup and code", () => {
    const { reply: r, dropped } = sanitizeChatReply(deepFreeze(reply), ctx);
    expect(dropped).toBe(3);
    expect(r.componentIds).toEqual(["n1"]);
    expect(r.relationshipIds).toEqual(["e0"]);
    expect(r.answer).not.toMatch(/[<>`]|rm -rf|http/);
    expect(r.answer).toContain("n1");
    expect(r.followUps).toEqual(["Why?"]);
    expect(ChatReplySchema.safeParse(r).success).toBe(true);
  });
});
