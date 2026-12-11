import { describe, expect, it } from "vitest";
import {
  CANONICAL_SCHEMA_ID,
  parseCanonical,
  validateCanonical,
  type CanonicalDocument,
} from "../src/index.ts";

const base = (): CanonicalDocument => ({
  schema: CANONICAL_SCHEMA_ID,
  schemaMinor: 5,
  diagram: {
    id: "d",
    name: "Provenance",
    nodes: [
      { id: "web", label: "web", kind: "service", x: 0, y: 0, w: 120, h: 60 },
      { id: "db", label: "db", kind: "db", x: 300, y: 0, w: 120, h: 60 },
    ],
    edges: [
      {
        id: "e1",
        from: "web",
        to: "db",
        direction: "forward",
        arrowHead: "triangle",
        stroke: "solid",
        routing: "straight",
      },
    ],
    groups: [],
  },
});

const withProvenance = (): CanonicalDocument => {
  const d = base();
  d.diagram.nodes[0]!.provenance = {
    format: "compose",
    ref: "service:web",
    type: "compose.service",
    file: "compose.yaml",
    line: 3,
    attrs: { image: "nginx:1.27", public: "true", DB_PASSWORD: "[redacted]" },
  };
  d.diagram.edges[0]!.provenance = {
    format: "compose",
    ref: "service:web->service:db",
    inferred: true,
    evidence: "env DATABASE_URL -> db",
  };
  return d;
};

describe("provenance (minor 5)", () => {
  it("is accepted on nodes and edges and round-trips through JSON", () => {
    const d = withProvenance();
    const v = parseCanonical(JSON.parse(JSON.stringify(d)));
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.value.diagram.nodes[0]!.provenance).toEqual(d.diagram.nodes[0]!.provenance);
      expect(v.value.diagram.edges[0]!.provenance?.inferred).toBe(true);
    }
  });

  it("is strict and bounded", () => {
    const unknownKey = withProvenance() as unknown as {
      diagram: { nodes: { provenance: Record<string, unknown> }[] };
    };
    unknownKey.diagram.nodes[0]!.provenance["script"] = "x";
    expect(validateCanonical(unknownKey).ok).toBe(false);

    const many = withProvenance();
    many.diagram.nodes[0]!.provenance!.attrs = Object.fromEntries(
      Array.from({ length: 41 }, (_, i) => [`k${i}`, "v"]),
    );
    expect(validateCanonical(many).ok).toBe(false);

    const long = withProvenance();
    long.diagram.nodes[0]!.provenance!.attrs = { k: "x".repeat(201) };
    expect(validateCanonical(long).ok).toBe(false);

    const badFormat = withProvenance() as unknown as {
      diagram: { nodes: { provenance: { format: string } }[] };
    };
    badFormat.diagram.nodes[0]!.provenance.format = "helm";
    expect(validateCanonical(badFormat).ok).toBe(false);

    const badLine = withProvenance();
    badLine.diagram.nodes[0]!.provenance!.line = 0;
    expect(validateCanonical(badLine).ok).toBe(false);
  });

  it("a minor-4 document migrates to the current minor (6) with its content unchanged", () => {
    const d = { ...base(), schemaMinor: 4 };
    const v = parseCanonical(d);
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.value.schemaMinor).toBe(6);
      expect(v.value.diagram).toEqual(validateCanonical({ ...d, schemaMinor: 5 }).value!.diagram);
    }
  });
});
