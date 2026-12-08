import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  parseCanonical,
  validateCanonical,
  type CanonicalDocument,
  type Story,
} from "@archflow/canonical-model";
import {
  cameraBoundsAt,
  chapterIndexAt,
  chapterStart,
  drawnPath,
  focusRect,
  freeStoryId,
  moveChapter,
  outlineStory,
  reconcileStory,
  removeChapter,
  resizeChapter,
  serializeEngineDocument,
  storyAt,
  storyCameraPlan,
  storyDuration,
  toEngineDocument,
  type Bounds,
} from "../src/index.ts";

const load = (name: string): CanonicalDocument => {
  const r = parseCanonical(
    JSON.parse(
      readFileSync(
        new URL(`../../../fixtures/scenarios/${name}.canonical.json`, import.meta.url),
        "utf8",
      ),
    ),
  );
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.value;
};
const doc = load("order-flow");
const nodeA = doc.diagram.nodes[0]!;
const nodeB = doc.diagram.nodes[1]!;
const overview: Bounds = [-100, -100, 2000, 1200];

const story: Story = {
  chapters: [
    { id: "a", title: "A", fromMs: 0, toMs: 500, durationMs: 3000 },
    {
      id: "b",
      title: "B",
      fromMs: 2000,
      durationMs: 4000,
      nodes: [nodeA.id],
      captions: [
        { id: "k1", atMs: 0, durationMs: 1000, text: "first" },
        { id: "k2", atMs: 1000, durationMs: 3000, text: "second" },
      ],
      highlights: [{ atMs: 1000, durationMs: 1000, nodes: [nodeB.id] }],
    },
  ],
};

describe("story timing", () => {
  it("adds chapter lengths; chapter starts are inclusive and ends exclusive", () => {
    expect(storyDuration(story)).toBe(7000);
    expect(chapterStart(story, 1)).toBe(3000);
    expect([0, 2999, 3000, 7000, 9999].map((t) => chapterIndexAt(story, t))).toEqual([
      0, 0, 1, 1, 1,
    ]);
  });

  it("maps story time to animation time and holds at toMs and at the end", () => {
    expect(storyAt(story, 200, 10_000)!.scenarioMs).toBe(200);
    expect(storyAt(story, 2500, 10_000)!.scenarioMs).toBe(500);
    expect(storyAt(story, 4000, 10_000)!.scenarioMs).toBe(3000);
    expect(storyAt(story, 7000, 4500)!.scenarioMs).toBe(4500);
    expect(storyAt({ chapters: [] }, 0, 1000)).toBeUndefined();
  });

  it("shows captions in their window; the one reaching the end stays to the last instant", () => {
    const at = (t: number): string[] => storyAt(story, t, 10_000)!.captions.map((c) => c.text);
    expect(at(3000)).toEqual(["first"]);
    expect(at(3999)).toEqual(["first"]);
    expect(at(4000)).toEqual(["second"]);
    expect(at(7000)).toEqual(["second"]);
    expect(storyAt({ ...story, showCaptions: false }, 3000, 10_000)!.captions).toEqual([]);
  });

  it("highlights the chapter's elements unless it lists timed highlights", () => {
    const plain: Story = { chapters: [{ ...story.chapters[1]!, highlights: undefined }] };
    expect(storyAt(plain, 100, 10_000)!.highlight.nodes).toEqual([nodeA.id]);
    expect(storyAt(story, 3500, 10_000)!.highlight.nodes).toEqual([]);
    expect(storyAt(story, 4500, 10_000)!.highlight.nodes).toEqual([nodeB.id]);
  });
});

describe("story camera", () => {
  it("starts on the overview, eases to the chapter's focus and is deterministic", () => {
    const plan = storyCameraPlan(doc, story, overview, 16 / 9);
    expect(plan).toEqual(storyCameraPlan(doc, story, overview, 16 / 9));
    expect(plan.durationMs).toBe(7000);
    expect(cameraBoundsAt(plan, 0)).toEqual(overview);
    expect(cameraBoundsAt(plan, 2999)).toEqual(overview);
    const end = cameraBoundsAt(plan, 7000);
    expect(end[2]).toBeLessThan(overview[2]);
    expect(end[0]).toBeLessThanOrEqual(nodeA.x);
    expect(end[0] + end[2]).toBeGreaterThanOrEqual(nodeA.x + nodeA.w);
    // half-way through the transition the frame lies between both
    const mid = cameraBoundsAt(plan, 3600);
    expect(mid[2]).toBeLessThan(overview[2]);
    expect(mid[2]).toBeGreaterThan(end[2]);
  });

  it("follows keyframes; an empty keyframe returns to the whole diagram", () => {
    const keyed: Story = {
      chapters: [
        {
          id: "a",
          title: "A",
          fromMs: 0,
          durationMs: 8000,
          camera: [{ atMs: 4000 }, { atMs: 0, nodes: [nodeA.id] }],
        },
      ],
    };
    const plan = storyCameraPlan(doc, keyed, overview, 16 / 9);
    expect(cameraBoundsAt(plan, 3000)[2]).toBeLessThan(overview[2]);
    expect(cameraBoundsAt(plan, 8000)).toEqual(overview);
  });

  it("focuses nodes, connectors and groups (with nested groups)", () => {
    const e = doc.diagram.edges[0]!;
    const pts = drawnPath(doc, e).pts;
    expect(focusRect(doc, {})).toBeUndefined();
    expect(focusRect(doc, { nodes: [nodeA.id] })).toEqual({
      x: nodeA.x,
      y: nodeA.y,
      w: nodeA.w,
      h: nodeA.h,
    });
    expect(focusRect(doc, { edges: [e.id] })!.x).toBe(Math.min(...pts.map((p) => p.x)));
    const grouped: CanonicalDocument = {
      ...doc,
      diagram: {
        ...doc.diagram,
        groups: [
          { id: "inner", label: "i", parentId: "outer" },
          { id: "outer", label: "o" },
        ],
        nodes: doc.diagram.nodes.map((n) => (n.id === nodeB.id ? { ...n, groupId: "inner" } : n)),
      },
    };
    expect(focusRect(grouped, { groupId: "outer" })).toMatchObject({ x: nodeB.x, w: nodeB.w });
  });
});

describe("outline without AI", () => {
  it("is deterministic, valid and refers only to real elements", () => {
    for (const name of ["order-flow", "linear-3", "aws-alb"]) {
      const d = load(name);
      const a = outlineStory(d);
      expect(a).toEqual(outlineStory(d));
      expect(a.chapters[0]!.title).toBe("System overview");
      expect(a.chapters.length).toBeGreaterThan(1);
      expect(a.chapters.length).toBeLessThanOrEqual(10);
      const r = validateCanonical({ ...d, story: a });
      expect(r.errors).toEqual([]);
      expect(r.warnings.filter((w) => w.code.startsWith("story."))).toEqual([]);
      expect(reconcileStory(a, d)).toEqual({ story: a, dropped: [] });
    }
  });

  it("works for a diagram without a scenario", () => {
    const bare: CanonicalDocument = { ...doc };
    delete bare.scenario;
    expect(outlineStory(bare).chapters).toHaveLength(1);
  });
});

describe("story editing and reconciling", () => {
  it("reorders and removes without mutating", () => {
    const moved = moveChapter(story, 1, -1);
    expect(moved.chapters.map((c) => c.id)).toEqual(["b", "a"]);
    expect(story.chapters.map((c) => c.id)).toEqual(["a", "b"]);
    expect(moveChapter(story, 0, -1)).toBe(story);
    expect(removeChapter(story, 0).chapters.map((c) => c.id)).toEqual(["b"]);
    expect(freeStoryId(story, "k")).toBe("k-1");
    expect(freeStoryId({ chapters: [{ ...story.chapters[0]!, id: "chapter-1" }] }, "chapter")).toBe(
      "chapter-2",
    );
  });

  it("shortening a chapter keeps it valid", () => {
    const c = resizeChapter(story.chapters[1]!, 1500);
    expect(c.captions!.map((t) => t.durationMs)).toEqual([1000, 500]);
    expect(validateCanonical({ ...doc, story: { chapters: [c] } }).errors).toEqual([]);
    expect(resizeChapter(story.chapters[1]!, 1000).captions).toHaveLength(1);
  });

  it("drops references to elements that no longer exist and lists them", () => {
    const stale: Story = {
      chapters: [
        {
          id: "x",
          title: "x",
          fromMs: 0,
          durationMs: 2000,
          nodes: [nodeA.id, "gone"],
          edges: ["no-edge"],
          captions: [{ id: "k", atMs: 0, durationMs: 500, text: "t", nodeId: "gone" }],
          camera: [{ atMs: 0, groupId: "no-group" }],
        },
      ],
    };
    const r = reconcileStory(stale, doc);
    expect(r.dropped).toEqual(["gone", "no-edge", "no-group"]);
    expect(validateCanonical({ ...doc, story: r.story }).errors).toEqual([]);
    expect(r.story.chapters[0]!.nodes).toEqual([nodeA.id]);
  });
});

describe("story and the engine", () => {
  it("never reaches the engine document", () => {
    const plain = toEngineDocument(doc, { groups: "flatten" });
    const told = toEngineDocument(
      { ...doc, presentation: { theme: "light" }, story: outlineStory(doc) },
      { groups: "flatten" },
    );
    if (!plain.ok || !told.ok) throw new Error("adapter failed");
    expect(serializeEngineDocument(told.document)).toBe(serializeEngineDocument(plain.document));
  });
});

describe("following references across a source edit", () => {
  const diagram = (edges: [string, string, string, string?][]): CanonicalDocument => ({
    ...doc,
    diagram: {
      ...doc.diagram,
      nodes: ["a", "b", "c"].map((id) => ({ ...nodeA, id, label: id.toUpperCase() })),
      groups: [],
      edges: edges.map(([id, from, to, label]) => ({
        ...doc.diagram.edges[0]!,
        label: undefined,
        id,
        from,
        to,
        ...(label ? { label } : {}),
      })),
    },
  });
  const told = (edges: string[]): Story => ({
    chapters: [{ id: "c1", title: "C", fromMs: 0, durationMs: 1000, edges }],
  });
  const follow = (
    from: CanonicalDocument,
    to: CanonicalDocument,
    ids: string[],
  ): { edges: string[] | undefined; dropped: string[] } => {
    const r = reconcileStory(told(ids), to, from);
    return { edges: r.story.chapters[0]!.edges, dropped: r.dropped };
  };
  const before = diagram([
    ["e1", "a", "b"],
    ["e2", "b", "c", "read"],
  ]);

  it("follows a renumbered or relabelled connector", () => {
    const inserted = diagram([
      ["e1", "c", "a"],
      ["e2", "a", "b"],
      ["e3", "b", "c", "read"],
    ]);
    expect(follow(before, inserted, ["e1", "e2"])).toEqual({ edges: ["e2", "e3"], dropped: [] });
    const relabelled = diagram([["e1", "b", "c", "write"]]);
    expect(follow(before, relabelled, ["e2"])).toEqual({ edges: ["e1"], dropped: [] });
  });

  it("reports a removed or ambiguous connector instead of taking another one", () => {
    const removed = diagram([["e1", "b", "c", "read"]]);
    expect(follow(before, removed, ["e1"])).toEqual({
      edges: [],
      dropped: ["connector A → B"],
    });
    const doubled = diagram([
      ["e1", "a", "b"],
      ["e2", "a", "b"],
    ]);
    expect(follow(before, doubled, ["e1"]).edges).toEqual([]);
    expect(follow(doubled, doubled, ["e2"]).edges).toEqual(["e2"]);
  });

  it("does not take a reversed connector for the same one (also on sequence diagrams)", () => {
    expect(follow(before, diagram([["e1", "b", "a"]]), ["e1"])).toEqual({
      edges: [],
      dropped: ["connector A → B"],
    });
  });

  it("moves a callout of a removed component to a free place, never into an overlap", () => {
    const caption = { atMs: 0, durationMs: 1000, text: "t" };
    const story: Story = {
      chapters: [
        {
          id: "c1",
          title: "C",
          fromMs: 0,
          durationMs: 1000,
          captions: [
            { ...caption, id: "k1" },
            { ...caption, id: "k2", nodeId: "gone" },
          ],
          highlights: [{ atMs: 0, durationMs: 500, nodes: ["gone"] }],
        },
      ],
    };
    const r = reconcileStory(story, before, before);
    expect(r.story.chapters[0]!.captions![1]).toMatchObject({ id: "k2", position: "top" });
    expect(r.story.chapters[0]).not.toHaveProperty("highlights");
    expect(validateCanonical({ ...before, story: r.story }).errors).toEqual(
      validateCanonical(before).errors,
    );
  });

  it("leaves no empty list behind when a chapter is shortened", () => {
    const short = resizeChapter(
      {
        id: "c1",
        title: "C",
        fromMs: 0,
        durationMs: 4000,
        highlights: [{ atMs: 3000, durationMs: 500, nodes: ["a"] }],
        captions: [{ id: "k", atMs: 3000, durationMs: 500, text: "t" }],
        camera: [{ atMs: 3000 }],
      },
      1000,
    );
    expect(Object.keys(short).sort()).toEqual(["durationMs", "fromMs", "id", "title"]);
  });
});
