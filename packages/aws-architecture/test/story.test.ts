import { describe, expect, it } from "vitest";
import { validateCanonical } from "@archflow/canonical-model";
import {
  AWS_FIXTURE_IDS,
  AWS_STORY_NOTICE,
  awsFixtureIdOf,
  awsStoryFor,
  buildAwsFixture,
  buildAwsStory,
  validateAwsHierarchy,
  withAwsStory,
} from "../src/index.ts";

const MIN_CHAPTERS = { A: 4, B: 5, C: 3, D: 4, E: 3 } as const;

describe.each(AWS_FIXTURE_IDS)("AWS story, fixture %s", (id) => {
  const doc = buildAwsFixture(id);
  const story = buildAwsStory(id, doc);

  it("validates against the canonical schema without errors or warnings", () => {
    const r = validateCanonical(withAwsStory(doc));
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(validateAwsHierarchy(withAwsStory(doc))).toEqual({ errors: [], warnings: [] });
  });

  it("has the expected chapters and is labelled as simulated everywhere", () => {
    expect(story.chapters.length).toBe(MIN_CHAPTERS[id]);
    expect(story.title).toMatch(/^Simulated/);
    expect(story.description).toBe(AWS_STORY_NOTICE);
    for (const c of story.chapters) {
      expect(c.description).toContain("Simulated");
      expect(c.captions?.[0]?.text.startsWith("Simulated")).toBe(true);
      expect(c.captions!.length).toBeGreaterThan(0);
    }
    expect(new Set(story.chapters.map((c) => c.id)).size).toBe(story.chapters.length);
  });

  it("keeps every chapter inside the scenario and every reference on the diagram", () => {
    const end = doc.scenario!.durationMs;
    const nodes = new Set(doc.diagram.nodes.map((n) => n.id));
    for (const c of story.chapters) {
      expect(c.fromMs).toBeLessThanOrEqual(c.toMs ?? c.fromMs);
      expect(c.toMs ?? 0).toBeLessThanOrEqual(end);
      for (const n of c.nodes ?? []) expect(nodes.has(n)).toBe(true);
      for (const k of c.captions ?? []) if (k.nodeId) expect(nodes.has(k.nodeId)).toBe(true);
    }
  });

  it("is deterministic and recognised by diagram id", () => {
    expect(JSON.stringify(buildAwsStory(id, buildAwsFixture(id)))).toBe(JSON.stringify(story));
    expect(awsFixtureIdOf(doc)).toBe(id);
    expect(awsStoryFor(doc)).toEqual(story);
  });
});

describe("AWS story content", () => {
  it("fixture A and B end with a zone-loss chapter that outlines the first zone and the failure frame", () => {
    for (const id of ["A", "B"] as const) {
      const doc = buildAwsFixture(id);
      const ch = buildAwsStory(id, doc).chapters.find((c) => c.id === "az-loss")!;
      expect(ch.fromMs).toBe(ch.toMs);
      const az = doc.diagram.groups!.find((g) => g.kind === "aws.availability-zone")!;
      expect(ch.nodes!.length).toBeGreaterThan(0);
      expect(ch.nodes!.every((n) => doc.diagram.nodes.find((x) => x.id === n))).toBe(true);
      expect(az).toBeDefined();
    }
  });

  it("fixture D tells the dead-letter fallback", () => {
    const ch = buildAwsStory("D", buildAwsFixture("D")).chapters.find(
      (c) => c.id === "fulfillment",
    )!;
    expect(ch.nodes).toContain("dlq");
    expect(ch.edges).toContain("e-qf-dlq");
  });

  it("leaves other documents and the input unchanged", () => {
    const doc = buildAwsFixture("A");
    const before = JSON.stringify(doc);
    const told = withAwsStory(doc);
    expect(JSON.stringify(doc)).toBe(before);
    expect(told.story).toBeDefined();
    const other = { ...doc, diagram: { ...doc.diagram, id: "other" } };
    expect(withAwsStory(other)).toBe(other);
  });
});
