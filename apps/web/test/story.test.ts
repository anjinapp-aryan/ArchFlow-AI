import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCanonical, type CanonicalDocument, type Story } from "@archflow/canonical-model";
import { outlineStory, storyAt, storyDuration } from "@archflow/renderer-adapter";
import { exportFrameCount, exportFrameTime } from "../src/export.ts";
import { captionPx, storyTimeline, wrapText, type OverlayContext } from "../src/overlay.ts";
import { prepare } from "../src/pipeline.ts";

const source = readFileSync(
  new URL("../../../fixtures/scenarios/order-flow.canonical.json", import.meta.url),
  "utf8",
);
const doc = ((): CanonicalDocument => {
  const r = parseCanonical(JSON.parse(source));
  if (!r.ok) throw new Error("fixture");
  return r.value;
})();

/** Canvas stand-in that records every call and property write. */
function recorder(): { ctx: OverlayContext; log: unknown[] } {
  const log: unknown[] = [];
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (target, key: string) =>
      key in target
        ? target[key]
        : (...args: unknown[]) => {
            if (key === "measureText") return { width: String(args[0]).length * 7 };
            log.push([key, ...args]);
          },
    set: (target, key: string, value) => {
      log.push([key, value]);
      target[key] = value;
      return true;
    },
  });
  return { ctx: ctx as unknown as OverlayContext, log };
}

describe("caption layout", () => {
  const measure = (s: string): number => s.length;

  it("wraps on words, splits long words and ends clipped text with an ellipsis", () => {
    expect(wrapText("one two three", 7, measure)).toEqual(["one two", "three"]);
    expect(wrapText("abcdefghij", 4, measure)).toEqual(["abcd", "efgh", "ij"]);
    expect(wrapText("aa bb cc dd ee", 2, measure, 2)).toEqual(["aa", "b…"]);
    expect(wrapText("   ", 10, measure)).toEqual([]);
  });

  it("sizes text from the frame, so larger videos get proportionally larger captions", () => {
    expect(captionPx(1280, 720)).toBe(22);
    expect(captionPx(3840, 2160)).toBe(65);
    expect(captionPx(200, 100)).toBe(11);
  });
});

describe("story timeline", () => {
  const story = outlineStory(doc);
  const timeline = storyTimeline(doc, story, doc.scenario!.durationMs);
  const surface = {
    width: 1280,
    height: 720,
    bounds: [0, 0, 1600, 900] as [number, number, number, number],
  };

  it("drives export frames over the story's length with the same instants as playback", () => {
    expect(timeline.durationMs).toBe(storyDuration(story));
    const total = exportFrameCount(timeline.durationMs, 30);
    expect(exportFrameTime(total - 1, timeline.durationMs, 30)).toBe(timeline.durationMs);
    for (const i of [0, 45, 200, total - 1]) {
      const t = exportFrameTime(i, timeline.durationMs, 30);
      expect(timeline.scenarioTime(t)).toBe(
        storyAt(story, t, doc.scenario!.durationMs)!.scenarioMs,
      );
    }
  });

  it("paints the same overlay for the same instant and surface", () => {
    const a = recorder();
    const b = recorder();
    timeline.overlay(a.ctx, surface, 4000);
    timeline.overlay(b.ctx, surface, 4000);
    expect(a.log).toEqual(b.log);
    const written = a.log.filter((c) => (c as unknown[])[0] === "fillText");
    expect(written.length).toBeGreaterThanOrEqual(2); // heading and caption
    expect(String((written[0] as unknown[])[1])).toContain(`2 / ${story.chapters.length}`);
  });

  it("places callouts and top captions inside the frame", () => {
    const node = doc.diagram.nodes[0]!.id;
    const told: Story = {
      chapters: [
        {
          id: "c",
          title: "t",
          fromMs: 0,
          durationMs: 2000,
          captions: [
            { id: "a", atMs: 0, durationMs: 2000, text: "callout", nodeId: node },
            { id: "b", atMs: 0, durationMs: 2000, text: "above", position: "top" },
          ],
        },
      ],
    };
    const r = recorder();
    storyTimeline(doc, told, 5000).overlay(r.ctx, surface, 100);
    for (const c of r.log as unknown[][])
      if (c[0] === "fillText") {
        expect(c[2]).toBeGreaterThanOrEqual(0);
        expect(c[2]).toBeLessThan(surface.width);
        expect(c[3]).toBeGreaterThanOrEqual(0);
        expect(c[3]).toBeLessThan(surface.height);
      }
    expect(r.log.filter((c) => (c as unknown[])[0] === "fillText")).toHaveLength(3);
  });
});

describe("story through the pipeline", () => {
  const story = outlineStory(doc);
  const withStory = JSON.stringify({ ...doc, presentation: { theme: "midnight" }, story });

  it("a saved document reopens with its story and look, and the engine never sees them", async () => {
    const plain = await prepare("json", source);
    const told = await prepare("json", withStory);
    if (!plain.ok || !told.ok) throw new Error("prepare failed");
    expect(told.document.story).toEqual(story);
    expect(told.diagram.presentation).toEqual({ theme: "midnight" });
    expect(told.engineJson).toBe(plain.engineJson);
  });

  it("survives scenario regeneration; chapters past the new end only warn", async () => {
    const late = {
      ...doc,
      story: { chapters: [{ id: "c", title: "t", fromMs: 590_000, durationMs: 1000 }] },
    };
    const r = await prepare("json", JSON.stringify(late), { regenerate: true });
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    expect(r.document.story).toEqual(late.story);
    expect(r.issues.map((i) => i.code).join()).toContain("story.beyond_scenario");
  });

  it("refuses a hand-written story that names unknown components", async () => {
    const bad = { ...doc, story: { chapters: [{ ...story.chapters[0]!, nodes: ["nope"] }] } };
    const r = await prepare("json", JSON.stringify(bad));
    expect(r.ok).toBe(false);
    expect(r.issues.map((i) => i.code)).toContain("story.unknown_node");
  });
});
