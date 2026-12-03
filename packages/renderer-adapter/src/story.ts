import type {
  CameraKeyframe,
  CanonicalDocument,
  Chapter,
  PacketEvent,
  Point,
  Rect,
  Story,
  Caption,
} from "@archflow/canonical-model";
import {
  DEFAULT_CAMERA_OPTIONS,
  viewRect,
  type Bounds,
  type CameraPlan,
  type CameraSegment,
  type CameraView,
} from "./camera.ts";
import { drawnPath } from "./route.ts";
import { endingSummary } from "./summary.ts";

/**
 * Story mode: chapters that explain an animation. Everything here is a pure function of the
 * canonical document and a story time, so playback and video export show the same instant. The
 * engine never sees the story; the application clock plays story time, which maps to scenario
 * time per chapter.
 */

export const storyDuration = (story: Story): number =>
  story.chapters.reduce((sum, c) => sum + c.durationMs, 0);

/** Story time at which chapter `index` starts. */
export const chapterStart = (story: Story, index: number): number =>
  story.chapters.slice(0, index).reduce((sum, c) => sum + c.durationMs, 0);

/** Chapter showing at `t` (start included, end excluded; the last one also at the very end). */
export function chapterIndexAt(story: Story, t: number): number {
  let end = 0;
  for (let i = 0; i < story.chapters.length; i++) {
    end += story.chapters[i]!.durationMs;
    if (t < end) return i;
  }
  return story.chapters.length - 1;
}

export interface StoryFrame {
  index: number;
  chapter: Chapter;
  localMs: number;
  /** Instant of the animation to draw. */
  scenarioMs: number;
  captions: Caption[];
  highlight: { nodes: string[]; edges: string[] };
}

/** What a story shows at `t`; undefined for a story without chapters. */
export function storyAt(
  story: Story,
  t: number,
  scenarioDurationMs: number,
): StoryFrame | undefined {
  const index = chapterIndexAt(story, t);
  const chapter = story.chapters[index];
  if (!chapter) return undefined;
  const localMs = Math.max(0, Math.min(chapter.durationMs, t - chapterStart(story, index)));
  const scenarioMs = Math.min(
    chapter.fromMs + localMs,
    chapter.toMs ?? scenarioDurationMs,
    scenarioDurationMs,
  );
  const live = (s: { atMs: number; durationMs: number }): boolean =>
    localMs >= s.atMs &&
    (localMs < s.atMs + s.durationMs || s.atMs + s.durationMs >= chapter.durationMs);
  const shown = chapter.highlights ? chapter.highlights.filter(live) : [chapter];
  return {
    index,
    chapter,
    localMs,
    scenarioMs,
    captions: story.showCaptions === false ? [] : (chapter.captions ?? []).filter(live),
    highlight: {
      nodes: [...new Set(shown.flatMap((h) => h.nodes ?? []))],
      edges: [...new Set(shown.flatMap((h) => h.edges ?? []))],
    },
  };
}

type Focus = Pick<CameraKeyframe, "nodes" | "edges" | "groupId">;

/** World rectangle around the listed elements; undefined when nothing is listed. */
export function focusRect(doc: CanonicalDocument, focus: Focus): Rect | undefined {
  const { nodes, edges, groups } = doc.diagram;
  const points: Point[] = [];
  const addRect = (r: Rect): void =>
    void points.push({ x: r.x, y: r.y }, { x: r.x + r.w, y: r.y + r.h });
  const ids = new Set(focus.nodes ?? []);
  if (focus.groupId !== undefined) {
    const inside = new Set([focus.groupId]);
    // groups may be listed in any order: repeat until no child group is added
    for (let grew = true; grew;) {
      grew = false;
      for (const g of groups)
        if (g.parentId !== undefined && inside.has(g.parentId) && !inside.has(g.id)) {
          inside.add(g.id);
          grew = true;
        }
    }
    for (const g of groups) if (inside.has(g.id) && g.frame) addRect(g.frame);
    for (const n of nodes) if (n.groupId !== undefined && inside.has(n.groupId)) ids.add(n.id);
  }
  for (const n of nodes) if (ids.has(n.id)) addRect(n);
  const listed = new Set(focus.edges ?? []);
  for (const e of edges) if (listed.has(e.id)) points.push(...drawnPath(doc, e).pts);
  if (points.length === 0) return undefined;
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

/** Free space kept around a chapter's focus (world px). */
const FOCUS_MARGIN = 48;

/**
 * The camera of a story as an ordinary `CameraPlan` (evaluated by `cameraBoundsAt`, like the
 * automatic camera). A chapter without keyframes frames its own components and connectors;
 * a keyframe or chapter with nothing listed shows the whole diagram.
 */
export function storyCameraPlan(
  doc: CanonicalDocument,
  story: Story,
  overview: Bounds,
  aspect: number,
): CameraPlan {
  const durationMs = storyDuration(story);
  const whole: CameraView = {
    cx: overview[0] + overview[2] / 2,
    cy: overview[1] + overview[3] / 2,
    zoom: 1,
  };
  const base = viewRect({ overview, aspect }, whole);
  const { maxZoom, moveMs } = DEFAULT_CAMERA_OPTIONS;
  const viewFor = (focus: Focus): CameraView => {
    const r = focusRect(doc, focus);
    if (!r) return whole;
    const zoom = Math.max(
      1,
      Math.min(maxZoom, base.w / (r.w + 2 * FOCUS_MARGIN), base.h / (r.h + 2 * FOCUS_MARGIN)),
    );
    return zoom === 1 ? whole : { cx: r.x + r.w / 2, cy: r.y + r.h / 2, zoom };
  };

  const targets: { t: number; view: CameraView; focus: string[] }[] = [];
  story.chapters.forEach((c, i) => {
    const start = chapterStart(story, i);
    const keys: CameraKeyframe[] = c.camera?.length
      ? [...c.camera].sort((a, b) => a.atMs - b.atMs)
      : [
          {
            atMs: 0,
            ...(c.nodes ? { nodes: c.nodes } : {}),
            ...(c.edges ? { edges: c.edges } : {}),
          },
        ];
    for (const k of keys)
      targets.push({
        t: start + k.atMs,
        view: viewFor(k),
        focus: k.nodes?.length ? k.nodes : ["overview"],
      });
  });

  const segments: CameraSegment[] = [];
  const same = (a: CameraView, b: CameraView): boolean =>
    a.cx === b.cx && a.cy === b.cy && a.zoom === b.zoom;
  const push = (
    kind: "hold" | "move",
    t0: number,
    t1: number,
    from: CameraView,
    to: CameraView,
    focus: string[],
  ): void => {
    if (t1 > t0)
      segments.push({ kind, t0, t1, from, to, focus, overview: kind === "hold" && to === whole });
  };
  let view = whole;
  let at = 0;
  let focus = ["overview"];
  targets.forEach((target, i) => {
    push("hold", at, target.t, view, view, focus);
    const next = targets[i + 1]?.t ?? durationMs;
    at = target.t;
    focus = target.focus;
    if (!same(view, target.view)) {
      at = Math.min(next, target.t + moveMs);
      push("move", target.t, at, view, target.view, focus);
      view = target.view;
    }
  });
  push("hold", at, durationMs, view, view, focus);
  return {
    enabled: segments.length > 0,
    reason: `story: ${story.chapters.length} chapter(s)`,
    overview,
    aspect,
    durationMs,
    options: { ...DEFAULT_CAMERA_OPTIONS },
    segments,
  };
}

/** Shortest chapter of a generated outline, and the reading time added after its traffic. */
const OUTLINE_MIN_MS = 3000;
const OUTLINE_READ_MS = 1500;
const OUTLINE_MAX_STEPS = 8;

const clip = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

/**
 * Deterministic outline from the diagram and its scenario (no AI): an overview, one chapter per
 * stage of traffic (packets that overlap in time form one stage, consecutive replies another)
 * and the outcome. Health probes are left out.
 */
export function outlineStory(doc: CanonicalDocument): Story {
  const { nodes, edges } = doc.diagram;
  const name = new Map(nodes.map((n) => [n.id, n.label || n.id]));
  const label = (id: string): string => name.get(id) ?? id;
  const scenario = doc.scenario;
  const total = scenario?.durationMs ?? 0;
  const packets = (scenario?.events ?? [])
    .filter((e): e is PacketEvent => e.type === "packet" && e.variant !== "probe")
    .sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const isReply = (p: PacketEvent): boolean => p.variant === "response" || p.variant === "success";
  const stages: { packets: PacketEvent[]; end: number }[] = [];
  for (const p of packets) {
    const last = stages[stages.length - 1];
    if (last && (p.t < last.end || (isReply(p) && last.packets.every(isReply)))) {
      last.packets.push(p);
      last.end = Math.max(last.end, p.t + p.durationMs);
    } else stages.push({ packets: [p], end: p.t + p.durationMs });
  }
  while (stages.length > OUTLINE_MAX_STEPS) {
    // merge the shortest pair of neighbours (first one on a tie)
    let best = 0;
    const span = (i: number): number => stages[i + 1]!.end - stages[i]!.packets[0]!.t;
    for (let i = 1; i < stages.length - 1; i++) if (span(i) < span(best)) best = i;
    const [b] = stages.splice(best + 1, 1);
    stages[best]!.packets.push(...b!.packets);
    stages[best]!.end = Math.max(stages[best]!.end, b!.end);
  }

  const chapters: Chapter[] = [];
  let captions = 0;
  const chapter = (
    title: string,
    caption: string,
    fromMs: number,
    toMs: number,
    refs: { nodes?: string[]; edges?: string[] },
  ): void => {
    const durationMs = Math.max(OUTLINE_MIN_MS, toMs - fromMs + OUTLINE_READ_MS);
    chapters.push({
      id: `chapter-${chapters.length + 1}`,
      title: clip(title, 200),
      fromMs,
      toMs,
      durationMs,
      ...refs,
      ...(caption
        ? {
            captions: [
              { id: `caption-${++captions}`, atMs: 0, durationMs, text: clip(caption, 500) },
            ],
          }
        : {}),
    });
  };

  chapter(
    "System overview",
    `${doc.diagram.name || "This system"}: ${nodes.length} components and ${edges.length} connections.`,
    0,
    0,
    {},
  );
  for (const s of stages) {
    const first = s.packets[0]!;
    const replies = s.packets.every(isReply);
    const failed = s.packets.some((p) => p.variant === "error" || p.variant === "retry");
    const targets = [...new Set(s.packets.map((p) => p.to))];
    const title = replies
      ? `Response returns to ${label(s.packets[s.packets.length - 1]!.to)}`
      : `${label(first.from)} → ${targets.length === 1 ? label(targets[0]!) : `${targets.length} components`}${failed ? ": failure handling" : ""}`;
    const said = [
      ...new Set(
        s.packets.map(
          (p) =>
            `${label(p.from)} → ${label(p.to)}${p.label ? `: ${p.label}` : ""}${p.variant === "error" ? " (error)" : p.variant === "retry" ? " (retry)" : ""}`,
        ),
      ),
    ];
    for (const e of scenario!.events)
      if (e.type === "timeout" && e.t < s.end && e.t + e.durationMs > first.t)
        said.push(`${label(e.nodeId)} times out`);
    const used = s.packets.flatMap((p) => {
      const id =
        p.edgeId ??
        edges.find(
          (e) => (e.from === p.from && e.to === p.to) || (e.from === p.to && e.to === p.from),
        )?.id;
      return id === undefined ? [] : [id];
    });
    chapter(title, said.join(". ") + ".", first.t, Math.min(total, s.end), {
      nodes: [...new Set(s.packets.flatMap((p) => [p.from, p.to]))].slice(0, 100),
      edges: [...new Set(used)].slice(0, 100),
    });
  }
  const summary = endingSummary(doc);
  // the outcome note itself is drawn by the animation: the chapter only holds on it
  if (summary) chapter("Outcome", "", summary.t0, total, {});
  return { title: clip(doc.diagram.name || "Architecture story", 200), chapters };
}

/**
 * A story after its diagram changed: references to elements that no longer exist are removed and
 * listed, so a stale chapter can never point at something else or block the animation.
 */
export function reconcileStory(
  story: Story,
  doc: CanonicalDocument,
): { story: Story; dropped: string[] } {
  const nodes = new Set(doc.diagram.nodes.map((n) => n.id));
  const edges = new Set(doc.diagram.edges.map((e) => e.id));
  const groups = new Set(doc.diagram.groups.map((g) => g.id));
  const dropped = new Set<string>();
  const keep = (ids: string[] | undefined, known: Set<string>): string[] | undefined =>
    ids?.filter((id) => known.has(id) || !dropped.add(id));
  const refs = <T extends { nodes?: string[] | undefined; edges?: string[] | undefined }>(
    x: T,
  ): T => ({
    ...x,
    ...(x.nodes ? { nodes: keep(x.nodes, nodes) } : {}),
    ...(x.edges ? { edges: keep(x.edges, edges) } : {}),
  });
  const chapters = story.chapters.map((c) => {
    const out = refs(c);
    if (c.captions)
      out.captions = c.captions.map((t) => {
        if (t.nodeId === undefined || nodes.has(t.nodeId)) return t;
        dropped.add(t.nodeId);
        const rest = { ...t };
        delete rest.nodeId;
        return rest;
      });
    if (c.camera)
      out.camera = c.camera.map((k) => {
        const next = refs(k);
        if (k.groupId !== undefined && !groups.has(k.groupId)) {
          dropped.add(k.groupId);
          delete next.groupId;
        }
        return next;
      });
    if (c.highlights) out.highlights = c.highlights.map(refs);
    return out;
  });
  return { story: { ...story, chapters }, dropped: [...dropped].sort() };
}

// --- editing (pure: each returns a new story) ---------------------------------------------------

/** An id not used by any chapter or caption of the story. */
export function freeStoryId(story: Story, prefix: string): string {
  const used = new Set(
    story.chapters.flatMap((c) => [c.id, ...(c.captions ?? []).map((t) => t.id)]),
  );
  let n = 1;
  while (used.has(`${prefix}-${n}`)) n++;
  return `${prefix}-${n}`;
}

export const moveChapter = (story: Story, index: number, by: number): Story => {
  const to = index + by;
  if (index < 0 || index >= story.chapters.length || to < 0 || to >= story.chapters.length)
    return story;
  const chapters = [...story.chapters];
  const [c] = chapters.splice(index, 1);
  chapters.splice(to, 0, c!);
  return { ...story, chapters };
};

export const removeChapter = (story: Story, index: number): Story => ({
  ...story,
  chapters: story.chapters.filter((_, i) => i !== index),
});

/**
 * A chapter with a new length: captions and highlights are cut to it, and what would start after
 * its end is removed, so the story stays valid.
 */
export function resizeChapter(c: Chapter, durationMs: number): Chapter {
  const cut = <T extends { atMs: number; durationMs: number }>(items: T[]): T[] =>
    items
      .filter((x) => x.atMs + 100 <= durationMs)
      .map((x) => ({ ...x, durationMs: Math.min(x.durationMs, durationMs - x.atMs) }));
  return {
    ...c,
    durationMs,
    ...(c.captions ? { captions: cut(c.captions) } : {}),
    ...(c.highlights ? { highlights: cut(c.highlights) } : {}),
    ...(c.camera ? { camera: c.camera.filter((k) => k.atMs <= durationMs) } : {}),
  };
}
