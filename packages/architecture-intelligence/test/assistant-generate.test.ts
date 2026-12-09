import { describe, expect, it } from "vitest";
import { validateCanonical, type CanonicalDocument } from "@archflow/canonical-model";
import {
  proposalToDocument,
  sanitizeProposal,
  understandArchitecture,
  validateArchitecture,
  type ArchitectureProposal,
} from "../src/index.ts";
import { SPEC, STYLE_FIXTURES, proposal } from "./assistant-b-fixtures.ts";

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function overlaps(doc: CanonicalDocument): string[] {
  const out: string[] = [];
  const ns = doc.diagram.nodes;
  for (let i = 0; i < ns.length; i++)
    for (let j = i + 1; j < ns.length; j++) {
      const a = ns[i]!;
      const b = ns[j]!;
      if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h)
        out.push(`${a.id}/${b.id}`);
    }
  return out;
}

describe("style fixtures", () => {
  for (const [style, p] of Object.entries(STYLE_FIXTURES)) {
    it(`${style}: sanitises, maps, validates and integrates with Phase 4`, () => {
      const s = sanitizeProposal(p, SPEC);
      expect(s.ok).toBe(true);
      const r = proposalToDocument(p, { name: `My ${style}` });
      if (!r.ok) throw new Error(r.errors.join("; "));
      const { document } = r;
      expect(document.schemaMinor).toBe(5);
      expect(document.diagram.name).toBe(`My ${style}`);
      expect(validateCanonical(document).ok).toBe(true);
      expect(overlaps(document)).toEqual([]);
      expect(document.diagram.nodes).toHaveLength(p.components.length);
      expect(document.diagram.edges).toHaveLength(p.relationships.length);
      for (const n of document.diagram.nodes)
        expect(n.provenance).toMatchObject({ format: "text", inferred: true });
      // round trip through JSON like the editor does
      expect(validateCanonical(JSON.parse(JSON.stringify(document))).ok).toBe(true);
      // Phase 4
      const insight = understandArchitecture(document);
      expect(insight.components.length).toBe(p.components.length);
      const findings = validateArchitecture(document);
      expect(Array.isArray(findings.findings)).toBe(true);
    });
  }

  it("maps interaction to stroke and kind, and boundaries to framed groups", () => {
    const r = proposalToDocument(STYLE_FIXTURES.cloud_native!);
    if (!r.ok) throw new Error(r.errors.join());
    const edges = new Map(r.document.diagram.edges.map((e) => [e.id, e]));
    expect(edges.get("r4")).toMatchObject({ stroke: "dashed", interaction: "async_message" });
    expect(edges.get("r2")).toMatchObject({ stroke: "solid", interaction: "sync_request" });
    expect(r.document.diagram.nodes.find((n) => n.id === "cache")!.kind).toBe("cache");
    const groups = r.document.diagram.groups;
    expect(groups.map((g) => g.id).sort()).toEqual(["ns", "vpc"]);
    expect(groups.every((g) => g.frame)).toBe(true);
    const r3 = proposalToDocument(STYLE_FIXTURES.event_driven!);
    if (!r3.ok) throw new Error("x");
    expect(r3.document.diagram.edges.find((e) => e.id === "r1")!.stroke).toBe("dashed");
    const r4 = proposalToDocument(STYLE_FIXTURES.three_tier!);
    if (!r4.ok) throw new Error("x");
    expect(r4.document.diagram.edges.find((e) => e.id === "r4")!.stroke).toBe("dotted");
  });

  it("is deterministic and keeps identities stable", () => {
    const a = proposalToDocument(STYLE_FIXTURES.microservices!);
    const b = proposalToDocument(clone(STYLE_FIXTURES.microservices!));
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    if (!a.ok) throw new Error("x");
    expect(a.document.diagram.nodes.map((n) => n.id)).toEqual(
      STYLE_FIXTURES.microservices!.components.map((c) => c.id),
    );
  });

  it("does not mutate its input", () => {
    const p = clone(STYLE_FIXTURES.microservices!);
    const before = JSON.stringify(p);
    proposalToDocument(p);
    sanitizeProposal(p, SPEC);
    expect(JSON.stringify(p)).toBe(before);
  });
});

describe("sanitizeProposal", () => {
  it("rejects schema-invalid proposals", () => {
    const bad = { ...clone(STYLE_FIXTURES.monolith!), extra: 1 } as unknown as ArchitectureProposal;
    expect(sanitizeProposal(bad).ok).toBe(false);
    const badId = clone(STYLE_FIXTURES.monolith!);
    badId.components[0]!.id = "has space";
    expect(sanitizeProposal(badId).ok).toBe(false);
    expect(sanitizeProposal(null as unknown as ArchitectureProposal).ok).toBe(false);
  });

  it("rejects a proposal without components and boundary/component id clashes", () => {
    expect(sanitizeProposal(proposal("A", "monolith", [], [], [])).ok).toBe(false);
    const clash = proposal(
      "A",
      "monolith",
      [["x", "X"]],
      [["x", "X", "service", undefined, []]],
      [],
    );
    expect(sanitizeProposal(clash).ok).toBe(false);
  });

  it("drops dangling and duplicate relationships, duplicate components, unknown refs", () => {
    const p = clone(STYLE_FIXTURES.microservices!);
    p.relationships.push(
      { id: "rx", from: "orders", to: "ghost", interaction: "sync_request" },
      { id: "r1", from: "web", to: "gw", interaction: "sync_request" },
      { id: "ry", from: "orders", to: "orders", interaction: "sync_request" },
      { id: "rz", from: "web", to: "gw", interaction: "sync_request" },
    );
    p.components.push({ ...p.components[0]!, label: "dup" });
    p.components[1]!.boundaryId = "nope";
    p.components[2]!.requirementIds = ["REQ-001", "REQ-777"];
    const r = sanitizeProposal(p, SPEC);
    if (!r.ok) throw new Error(r.errors.join());
    expect(r.proposal.relationships.map((x) => x.id)).toEqual(["r1", "r2", "r3", "r4", "r5", "r6"]);
    expect(r.proposal.components).toHaveLength(6);
    expect(r.proposal.components[1]!.boundaryId).toBeUndefined();
    expect(r.proposal.components[2]!.requirementIds).toEqual(["REQ-001"]);
    expect(r.issues.length).toBeGreaterThanOrEqual(5);
  });

  it("recomputes coverage from component links, ignoring false claims", () => {
    const p = clone(STYLE_FIXTURES.monolith!);
    p.coverage = [
      { requirementId: "REQ-001", status: "not_covered", componentIds: [] },
      { requirementId: "REQ-003", status: "covered", componentIds: ["web", "ghost"] },
    ];
    p.components[2]!.requirementIds = [];
    const r = sanitizeProposal(p, SPEC);
    if (!r.ok) throw new Error(r.errors.join());
    const cov = Object.fromEntries(r.proposal.coverage.map((c) => [c.requirementId, c]));
    expect(cov["REQ-001"]).toMatchObject({ status: "covered", componentIds: ["app"] });
    expect(cov["REQ-002"]!.status).toBe("covered");
    expect(cov["REQ-003"]).toMatchObject({ status: "not_covered", componentIds: [] });
  });

  it("flags uncovered must requirements and keeps partial claims", () => {
    const p = clone(STYLE_FIXTURES.monolith!);
    p.coverage = [{ requirementId: "REQ-002", status: "partial", componentIds: ["app"] }];
    p.components[1]!.requirementIds = ["REQ-002"];
    const r = sanitizeProposal(p, SPEC);
    if (!r.ok) throw new Error();
    expect(r.proposal.coverage.find((c) => c.requirementId === "REQ-002")!.status).toBe("partial");
    expect(r.issues.join()).toMatch(/must requirement REQ-001/);
  });

  it("breaks boundary parent cycles and filters flows", () => {
    const p = clone(STYLE_FIXTURES.cloud_native!);
    p.boundaries[0]!.parentId = "ns";
    p.flows = [
      { id: "F1", name: "go", kind: "request", relationshipIds: ["r1", "bad"], description: "d" },
      { id: "F2", name: "none", kind: "data", relationshipIds: ["bad"], description: "d" },
    ];
    const r = sanitizeProposal(p);
    if (!r.ok) throw new Error();
    expect(r.proposal.boundaries.some((b) => b.parentId === "ns")).toBe(false);
    expect(r.proposal.flows.map((f) => f.id)).toEqual(["F1"]);
    expect(r.proposal.flows[0]!.relationshipIds).toEqual(["r1"]);
    expect(proposalToDocument(p).ok).toBe(true);
  });

  it("strips control characters from labels", () => {
    const p = clone(STYLE_FIXTURES.monolith!);
    p.components[0]!.label = "Bro\u0000wser\n";
    const r = sanitizeProposal(p);
    if (!r.ok) throw new Error();
    expect(r.proposal.components[0]!.label).toBe("Browser");
  });
});

describe("large proposals", () => {
  it("lays out 60 components without overlap", () => {
    type Comp = [string, string, string, string | undefined, string[]];
    const comps: Comp[] = [];
    const rels: [string, string, string, string][] = [];
    comps.push(["gw", "Gateway", "gateway", undefined, ["REQ-001"]]);
    for (let i = 0; i < 29; i++) {
      comps.push([`s${i}`, `Service ${i}`, "service", `b${i % 3}`, ["REQ-002"]]);
      comps.push([`d${i}`, `Store ${i}`, "db", `b${i % 3}`, []]);
      rels.push([`ra${i}`, "gw", `s${i}`, "sync_request"]);
      rels.push([`rb${i}`, `s${i}`, `d${i}`, i % 2 ? "sync_request" : "async_message"]);
    }
    comps.push(["bus", "Bus", "queue", undefined, []]);
    rels.push(["rbus", "s0", "bus", "event"]);
    expect(comps).toHaveLength(60);
    const p = proposal(
      "BIG",
      "microservices",
      [
        ["b0", "A"],
        ["b1", "B"],
        ["b2", "C"],
      ],
      comps,
      rels,
    );
    const r = proposalToDocument(p);
    if (!r.ok) throw new Error(r.errors.join());
    expect(r.document.diagram.nodes).toHaveLength(60);
    expect(overlaps(r.document)).toEqual([]);
    expect(validateCanonical(r.document).ok).toBe(true);
    expect(understandArchitecture(r.document).components).toHaveLength(60);
  });

  it("rejects proposals over the component limit", () => {
    const comps = Array.from(
      { length: 61 },
      (_, i): [string, string, string, string | undefined, string[]] => [
        `c${i}`,
        `C${i}`,
        "service",
        undefined,
        [],
      ],
    );
    expect(proposalToDocument(proposal("X", "monolith", [], comps, [])).ok).toBe(false);
  });
});
