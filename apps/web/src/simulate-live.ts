/**
 * Live execution of a simulation, without DOM or timers: a lifecycle around the kernel and the
 * geometry of what to draw for its present state. The caller decides when to advance (animation
 * frames in the browser, a loop in tests); that cadence never changes what the run computes.
 */
import type { CanonicalDocument } from "@archflow/canonical-model";
import { drawnPath } from "@archflow/renderer-adapter";
import {
  Simulation,
  type ComponentState,
  type LiveView,
  type SimIssue,
} from "@archflow/simulation";
import { toResult, type RunResult } from "./simulate-model.ts";

export type LiveState = "ready" | "running" | "paused" | "completed" | "stopped" | "failed";
export type LiveAction = "start" | "pause" | "resume" | "step" | "stop" | "reset" | "replay";

/** The actions that mean something in each state; nothing else is offered or accepted. */
export const LIVE_ACTIONS: Record<LiveState, readonly LiveAction[]> = {
  ready: ["start", "step"],
  running: ["pause", "stop"],
  paused: ["resume", "step", "stop", "reset"],
  completed: ["replay", "reset"],
  stopped: ["start", "reset"],
  failed: ["reset"],
};

/** Most scheduler tasks processed by one call, so the page can paint between calls. */
export const LIVE_BATCH = 4000;

export class LiveRun {
  state: LiveState = "ready";
  error = "";
  /** Simulation time the presentation has asked for, ms. */
  private target = 0;

  private constructor(readonly sim: Simulation) {}

  static create(
    doc: CanonicalDocument,
    config: unknown,
  ): { ok: true; run: LiveRun } | { ok: false; errors: SimIssue[] } {
    const made = Simulation.create(doc, config);
    return made.ok ? { ok: true, run: new LiveRun(made.simulation) } : made;
  }

  can(action: LiveAction): boolean {
    return LIVE_ACTIONS[this.state].includes(action);
  }

  start(): boolean {
    if (!this.can("start")) return false;
    if (this.state === "stopped") this.rewind();
    this.sim.start();
    this.state = "running";
    return true;
  }
  pause(): boolean {
    if (!this.can("pause")) return false;
    this.sim.pause();
    this.state = "paused";
    return true;
  }
  resume(): boolean {
    if (!this.can("resume")) return false;
    this.sim.resume();
    this.target = this.sim.now;
    this.state = "running";
    return true;
  }
  stop(): boolean {
    if (!this.can("stop")) return false;
    this.sim.stop();
    this.state = "stopped";
    return true;
  }
  reset(): boolean {
    if (!this.can("reset")) return false;
    this.rewind();
    return true;
  }

  private rewind(): void {
    this.sim.reset();
    this.target = 0;
    this.error = "";
    this.state = "ready";
  }

  /** Process the next `count` scheduled tasks and stay paused. Returns how many ran. */
  step(count = 1): number {
    if (!this.can("step")) return 0;
    return this.guard(() => {
      const done = this.sim.step(count);
      this.target = this.sim.now;
      this.state = this.sim.status === "finished" ? "completed" : "paused";
      return done;
    });
  }

  /**
   * Move a running simulation on by `simMs`, at most `batch` tasks per call. When a batch is not
   * enough the rest is not owed: the run just proceeds more slowly than asked.
   */
  advance(simMs: number, batch = LIVE_BATCH): number {
    if (this.state !== "running") return 0;
    return this.guard(() => {
      this.target = Math.min(this.sim.config.durationMs, this.target + Math.max(0, simMs));
      const done = this.sim.advanceTo(this.target, batch);
      if (done >= batch) this.target = this.sim.now;
      if (this.sim.status === "finished") this.state = "completed";
      return done;
    });
  }

  private guard(work: () => number): number {
    try {
      return work();
    } catch (e) {
      this.state = "failed";
      this.error = e instanceof Error ? e.message : String(e);
      return 0;
    }
  }

  result(): RunResult {
    return toResult(this.sim);
  }
}

// ---- what to draw ---------------------------------------------------------------------------

export interface Point {
  x: number;
  y: number;
}
export interface Box extends Point {
  w: number;
  h: number;
}
export interface LiveDot extends Point {
  kind: "request" | "retry" | "response" | "processing";
}
export interface LiveBadge extends Box {
  id: string;
  state: ComponentState;
  text: string;
}

export interface Geometry {
  boxes: Map<string, Box>;
  paths: Map<string, { from: string; pts: Point[] }>;
}

export function geometry(doc: CanonicalDocument): Geometry {
  return {
    boxes: new Map(doc.diagram.nodes.map((n) => [n.id, { x: n.x, y: n.y, w: n.w, h: n.h }])),
    paths: new Map(
      doc.diagram.edges.map((e) => [e.id, { from: e.from, pts: drawnPath(doc, e).pts }]),
    ),
  };
}

/** The component under a world point; the last drawn wins where boxes overlap. */
export function hitComponent(g: Geometry, p: Point): string | undefined {
  let hit: string | undefined;
  for (const [id, b] of g.boxes)
    if (p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h) hit = id;
  return hit;
}

/** The point a fraction of the way along a polyline. */
export function along(pts: readonly Point[], fraction: number): Point {
  const lengths = pts.slice(1).map((p, i) => Math.hypot(p.x - pts[i]!.x, p.y - pts[i]!.y));
  let left = lengths.reduce((a, b) => a + b, 0) * Math.min(1, Math.max(0, fraction));
  for (let i = 0; i < lengths.length; i++) {
    if (left <= lengths[i]!) {
      const k = lengths[i] === 0 ? 0 : left / lengths[i]!;
      return {
        x: pts[i]!.x + (pts[i + 1]!.x - pts[i]!.x) * k,
        y: pts[i]!.y + (pts[i + 1]!.y - pts[i]!.y) * k,
      };
    }
    left -= lengths[i]!;
  }
  return pts[pts.length - 1]!;
}

/** Most calls drawn at once; the status line states the real number. */
export const MAX_DOTS = 400;

export function liveDots(g: Geometry, view: LiveView, travelMs: number): LiveDot[] {
  const out: LiveDot[] = [];
  for (const c of view.calls) {
    if (out.length >= MAX_DOTS) break;
    const path = g.paths.get(c.link);
    if (!path || path.pts.length === 0) continue;
    const progress = travelMs > 0 ? Math.min(1, (view.now - c.since) / travelMs) : 1;
    // fraction of the way from the caller to the callee
    const there =
      c.phase === "request" ? progress * 0.9 : c.phase === "response" ? 0.9 * (1 - progress) : 0.9;
    const fraction = path.from === c.from ? there : 1 - there;
    out.push({
      ...along(path.pts, fraction),
      kind:
        c.phase === "response"
          ? "response"
          : c.phase === "processing"
            ? "processing"
            : c.attempt > 1
              ? "retry"
              : "request",
    });
  }
  return out;
}

export function liveBadges(g: Geometry, view: LiveView): LiveBadge[] {
  const out: LiveBadge[] = [];
  for (const [id, c] of Object.entries(view.components)) {
    const box = g.boxes.get(id);
    if (!box) continue;
    const parts = [
      ...(c.state !== "healthy" ? [c.state.replaceAll("_", " ")] : []),
      ...(c.busy > 0 ? [`${c.busy} busy`] : []),
      ...(c.waiting > 0 ? [`${c.waiting} waiting`] : []),
      ...(c.depth ? [`${c.depth} queued`] : []),
    ];
    if (parts.length > 0) out.push({ ...box, id, state: c.state, text: parts.join(", ") });
  }
  return out;
}

const DOT_COLORS: Record<LiveDot["kind"], string> = {
  request: "#4da3ff",
  retry: "#ffb020",
  response: "#3ecf8e",
  processing: "#b78bff",
};
const STATE_COLORS: Partial<Record<ComponentState, string>> = {
  healthy: "#8a96a8",
  unavailable: "#ff5d5d",
};

/** Draw on top of an engine frame; `k`, `ox`, `oy` map world coordinates to canvas pixels. */
export function drawLive(
  ctx: CanvasRenderingContext2D,
  map: { k: number; ox: number; oy: number },
  scale: number,
  layer: { dots: LiveDot[]; badges: LiveBadge[]; selected?: Box | undefined },
): void {
  const { k, ox, oy } = map;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.font = `${11 * scale}px sans-serif`;
  ctx.textBaseline = "middle";
  for (const b of layer.badges) {
    const color = STATE_COLORS[b.state] ?? "#ffb020";
    const x = b.x * k + ox;
    const y = (b.y + b.h) * k + oy + 10 * scale;
    ctx.fillStyle = "rgba(10, 17, 31, 0.85)";
    ctx.fillRect(x, y - 8 * scale, ctx.measureText(b.text).width + 8 * scale, 16 * scale);
    ctx.fillStyle = color;
    ctx.fillText(b.text, x + 4 * scale, y);
    if (b.state !== "healthy") {
      ctx.strokeStyle = color;
      ctx.lineWidth = 2 * scale;
      ctx.strokeRect(b.x * k + ox, b.y * k + oy, b.w * k, b.h * k);
    }
  }
  for (const d of layer.dots) {
    ctx.fillStyle = DOT_COLORS[d.kind];
    ctx.beginPath();
    ctx.arc(d.x * k + ox, d.y * k + oy, 4 * scale, 0, Math.PI * 2);
    ctx.fill();
  }
  const s = layer.selected;
  if (s) {
    ctx.strokeStyle = "#ffc83d";
    ctx.lineWidth = 3 * scale;
    ctx.strokeRect(
      s.x * k + ox - 5 * scale,
      s.y * k + oy - 5 * scale,
      s.w * k + 10 * scale,
      s.h * k + 10 * scale,
    );
  }
  ctx.restore();
}
