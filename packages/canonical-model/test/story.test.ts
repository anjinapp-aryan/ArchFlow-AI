import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCanonical, validateCanonical, type CanonicalDocument } from "../src/index.ts";

const fixture = (): Record<string, unknown> =>
  JSON.parse(
    readFileSync(
      new URL("../../../fixtures/scenarios/order-flow.canonical.json", import.meta.url),
      "utf8",
    ),
  ) as Record<string, unknown>;

const parsed = (): CanonicalDocument => {
  const r = parseCanonical(fixture());
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.value;
};

describe("presentation and story (minor 4)", () => {
  it("a document without them stays without them", () => {
    const d = parsed();
    expect(d.schemaMinor).toBe(4);
    expect(Object.keys(d)).not.toContain("presentation");
    expect(Object.keys(d)).not.toContain("story");
  });

  it("round-trips every field through JSON", () => {
    const d = parsed();
    const node = d.diagram.nodes[0]!.id;
    const edge = d.diagram.edges[0]!.id;
    const full: CanonicalDocument = {
      ...d,
      presentation: { theme: "midnight", dimInactive: true },
      story: {
        title: "Orders",
        description: "How an order is placed",
        showCaptions: false,
        chapters: [
          {
            id: "c1",
            title: "Overview",
            description: "All of it",
            fromMs: 0,
            toMs: 3000,
            durationMs: 4000,
            nodes: [node],
            edges: [edge],
            captions: [{ id: "k1", atMs: 0, durationMs: 1000, text: "Hello", position: "top" }],
            camera: [{ atMs: 0 }, { atMs: 2000, nodes: [node], edges: [edge] }],
            highlights: [{ atMs: 0, durationMs: 500, nodes: [node] }],
            narration: "Say hello",
          },
        ],
      },
    };
    const r = parseCanonical(JSON.parse(JSON.stringify(full)));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual(full);
  });

  it("is closed: unknown themes and fields are refused", () => {
    const d = parsed();
    expect(validateCanonical({ ...d, presentation: { theme: "neon" } }).ok).toBe(false);
    expect(validateCanonical({ ...d, story: { chapters: [], script: "x" } }).ok).toBe(false);
    const chapter = { id: "c", title: "t", fromMs: 0, durationMs: 1000, url: "http://x" };
    expect(validateCanonical({ ...d, story: { chapters: [chapter] } }).ok).toBe(false);
  });

  it("keeps chapter order as written", () => {
    const d = parsed();
    const chapter = (id: string) => ({ id, title: id, fromMs: 0, durationMs: 1000 });
    const r = validateCanonical({ ...d, story: { chapters: [chapter("z"), chapter("a")] } });
    expect(r.ok && r.value.story!.chapters.map((c) => c.id)).toEqual(["z", "a"]);
  });
});
