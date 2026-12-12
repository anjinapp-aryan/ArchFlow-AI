import { describe, expect, it } from "vitest";
import { validateCanonical } from "@archflow/canonical-model";
import { AWS_FIXTURE_IDS, buildAwsFixture } from "@archflow/aws-architecture";
import { awsPresetOptions, labelSimulatedStory, runAwsPreset } from "../src/aws-story.ts";

describe("AWS story and simulation glue", () => {
  it("offers presets by diagram structure", () => {
    expect(awsPresetOptions(buildAwsFixture("D")).map((p) => p.id)).toContain("aws-dlq-fallback");
    expect(awsPresetOptions(buildAwsFixture("C")).map((p) => p.id)).not.toContain("aws-az-failure");
    for (const id of AWS_FIXTURE_IDS)
      for (const p of awsPresetOptions(buildAwsFixture(id)))
        expect(p.summary).toMatch(/^Simulated/);
  });

  it.each([
    ["A", "aws-az-failure"],
    ["B", "aws-db-failover"],
    ["D", "aws-dlq-fallback"],
    ["E", "aws-cache-cold"],
  ] as const)("fixture %s, %s: valid labelled animation and walkthrough", async (id, preset) => {
    const doc = buildAwsFixture(id);
    const r = await runAwsPreset(doc, preset);
    if (!r || !r.ok) throw new Error(JSON.stringify(r));
    const { document, story, rows, notice } = r.value;
    expect(validateCanonical({ ...document, story }, { directionPolicy: "off" }).errors).toEqual(
      [],
    );
    expect(notice).toMatch(/not a measurement of real AWS/);
    expect(story.title).toMatch(/^Simulated/);
    expect(story.description).toBe(notice);
    expect(story.chapters.length).toBeGreaterThan(0);
    for (const c of story.chapters) {
      expect(c.title).toMatch(/^Simulated/);
      for (const k of c.captions ?? []) expect(k.text).toMatch(/^Simulated/);
    }
    for (const row of rows) expect(row.label).toMatch(/^Simulated/);
    // AWS look survives: services, groups and frames are kept
    expect(document.diagram.nodes.every((n) => n.service !== undefined)).toBe(true);
    expect(document.diagram.groups?.length).toBe(doc.diagram.groups?.length);
  });

  it("is deterministic", async () => {
    const doc = buildAwsFixture("B");
    const a = await runAwsPreset(doc, "aws-az-failure");
    const b = await runAwsPreset(doc, "aws-az-failure");
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("refuses unknown or unfitting presets without throwing", async () => {
    const doc = buildAwsFixture("C");
    expect(await runAwsPreset(doc, "nope")).toMatchObject({ ok: false });
    expect(await runAwsPreset(doc, "aws-az-failure")).toMatchObject({ ok: false });
  });

  it("labelSimulatedStory does not double the label or modify its input", () => {
    const story = {
      title: "Simulated: x",
      chapters: [
        {
          id: "c",
          title: "Failure",
          fromMs: 0,
          durationMs: 3000,
          captions: [{ id: "k", atMs: 0, durationMs: 1000, text: "Simulated: a" }],
        },
      ],
    };
    const before = JSON.stringify(story);
    const out = labelSimulatedStory(story);
    expect(JSON.stringify(story)).toBe(before);
    expect(out.chapters[0]!.captions![0]!.text).toBe("Simulated: a");
    expect(out.chapters[0]!.title).toBe("Simulated: Failure");
  });
});
