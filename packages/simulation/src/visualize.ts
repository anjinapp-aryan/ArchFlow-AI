/**
 * Visualisation adapter: a recorded run -> a canonical animation (and story) that the existing
 * renderer plays and exports. It invents nothing: every packet is one recorded call attempt,
 * reply or message, and every component state comes from a recorded state change.
 *
 * Two things differ from the run, and both are reported in the result:
 * - time is stretched (`timeScale`), and a packet is drawn slower than it really travelled;
 * - only a sample of requests is drawn (metrics always cover all of them).
 */
import {
  LIMITS,
  validateCanonical,
  type CanonicalDocument,
  type CanonicalEvent,
  type Chapter,
  type NodeStateEvent,
  type PacketEvent,
  type Story,
} from "@archflow/canonical-model";
import { MARKER_TYPES, type ComponentState, type SimEvent } from "./events.ts";
import { explainEvent } from "./explain.ts";

const HOP_MS = 500;
const SLOT_MS = 1500;
const MIN_STATE_MS = 120;
const MAX_REQUESTS = 120;
const MAX_ANIMATION_EVENTS = 3000;
const TAIL_MS = 1000;

export interface VisualOptions {
  /** Draw these requests instead of the automatic sample. */
  requests?: string[];
}

export interface Visualization {
  document: CanonicalDocument;
  /** Animation ms per simulated ms. */
  timeScale: number;
  shownRequests: string[];
  totalRequests: number;
}

const STATE_LOOK: Record<
  Exclude<ComponentState, "healthy">,
  { state: NodeStateEvent["state"]; label: string }
> = {
  degraded: { state: "warn", label: "degraded" },
  unavailable: { state: "down", label: "unavailable" },
  recovering: { state: "warn", label: "recovering" },
  saturated: { state: "busy", label: "saturated" },
  circuit_open: { state: "warn", label: "circuit open" },
  circuit_half_open: { state: "warn", label: "circuit half-open" },
  queue_full: { state: "busy", label: "queue full" },
  stale_replica: { state: "warn", label: "stale replica" },
};

/** Animation length for a run: long enough to follow, short enough to watch. */
export function timeScaleFor(durationMs: number): number {
  return Math.min(Math.max(durationMs * 3, 20_000), 90_000) / durationMs;
}

/** One request per time slot, preferring one that failed, spread over the whole run. */
function sampleRequests(events: readonly SimEvent[], scale: number): string[] {
  const failed = new Set<string>();
  for (const e of events)
    if (e.outcome === "failed" && e.correlationId !== undefined) failed.add(e.correlationId);
  const slots = new Map<number, string>();
  for (const e of events) {
    if (e.type !== "request.start") continue;
    const slot = Math.floor((e.t * scale) / SLOT_MS);
    const held = slots.get(slot);
    if (held === undefined || (!failed.has(held) && failed.has(e.correlationId!)))
      slots.set(slot, e.correlationId!);
  }
  const all = [...slots.values()];
  if (all.length <= MAX_REQUESTS) return all;
  const step = all.length / MAX_REQUESTS;
  return Array.from({ length: MAX_REQUESTS }, (_, i) => all[Math.floor(i * step)]!);
}

interface Attempt {
  packet: PacketEvent;
  failed?: boolean;
}

/** Packets, timeouts and replies of one request, in recorded order. */
function requestEvents(
  events: readonly SimEvent[],
  correlationId: string,
  scale: number,
  flowId: string,
): CanonicalEvent[] {
  const out: CanonicalEvent[] = [];
  const attempts = new Map<string, Attempt>();
  const retried = new Set<string>();
  const timedOut = new Set<string>();
  const answers = new Map<string, string>();
  for (const e of events) {
    if (e.type === "retry.scheduled") retried.add(`${e.callId}#${e.attempt! - 1}`);
    if (e.type === "call.timeout") timedOut.add(`${e.callId}#${e.attempt}`);
  }
  /** Earliest animation time each component can act, so cause is drawn before effect. */
  const ready = new Map<string, number>();
  const start = (component: string, t: number): number =>
    Math.round(Math.max(t * scale, ready.get(component) ?? 0));
  const arrived = (component: string, at: number): void => {
    ready.set(component, Math.max(ready.get(component) ?? 0, at));
  };
  let n = 0;
  const id = (): string => `${flowId}-${++n}`;
  const packet = (p: Omit<PacketEvent, "type" | "id" | "flowId" | "durationMs">): PacketEvent => {
    const made: PacketEvent = { type: "packet", id: id(), flowId, durationMs: HOP_MS, ...p };
    out.push(made);
    return made;
  };

  for (const e of events) {
    const key = `${e.callId}#${e.attempt}`;
    if (e.type === "call.send") {
      const attempt = e.attempt ?? 1;
      const previous = attempts.get(`${e.callId}#${attempt - 1}`);
      const failsAndRetries = retried.has(key) && !timedOut.has(key);
      const variant: PacketEvent["variant"] = failsAndRetries
        ? "error"
        : previous?.failed
          ? "retry"
          : e.op === "publish"
            ? "event"
            : "request";
      const label = attempt > 1 ? `retry ${attempt}` : undefined;
      const made = packet({
        t: start(e.source!, e.t),
        from: e.source!,
        to: e.target!,
        edgeId: e.link!,
        variant,
        ...(label ? { label } : {}),
        ...(attempt > 1 ? { attempt } : {}),
        ...(variant === "retry" ? { retryOf: previous!.packet.id } : {}),
      });
      attempts.set(key, { packet: made, failed: failsAndRetries });
      if (failsAndRetries) arrived(e.source!, made.t + HOP_MS);
      arrived(e.target!, made.t + HOP_MS);
    } else if (e.type === "call.reply") {
      // source answers target
      const sent = attempts.get(key);
      // a failed attempt that is retried is already drawn red; a late answer is never drawn
      if (!sent || sent.failed || timedOut.has(key)) continue;
      const failed = e.outcome === "failed";
      const hit = answers.get(`${e.source}`);
      answers.delete(`${e.source}`);
      const made = packet({
        t: start(e.source!, e.t),
        from: e.source!,
        to: e.target!,
        edgeId: e.link!,
        variant: failed ? "error" : "response",
        respondsTo: sent.packet.id,
        ...(failed
          ? { label: (e.reason ?? "error").replaceAll("_", " ") }
          : hit
            ? { label: hit }
            : {}),
      });
      arrived(e.target!, made.t + HOP_MS);
    } else if (e.type === "call.timeout") {
      const sent = attempts.get(key);
      if (!sent) continue;
      const end = Math.max(Math.round(e.t * scale), sent.packet.t + HOP_MS);
      out.push({
        type: "timeout",
        id: id(),
        flowId,
        nodeId: e.source!,
        waitingFor: sent.packet.id,
        t: sent.packet.t,
        durationMs: end - sent.packet.t,
        label: "timeout",
      });
      sent.failed = true;
      arrived(e.source!, end);
    } else if (e.type === "queue.dispatch") {
      const made = packet({
        t: start(e.source!, e.t),
        from: e.source!,
        to: e.target!,
        edgeId: e.link!,
        variant: "event",
        label: (e.attempt ?? 1) > 1 ? "redelivery" : "message",
      });
      arrived(e.target!, made.t + HOP_MS);
    } else if (e.type === "cache.hit") answers.set(e.target!, "hit");
    else if (e.type === "cache.miss") answers.set(e.target!, "miss");
    else if (e.type === "cache.stale_hit") answers.set(e.target!, "stale hit");
    else if (e.type === "replica.stale_read") answers.set(e.target!, "stale data");
  }
  return out;
}

/** One interval per recorded component state, never two at once. */
function stateEvents(events: readonly SimEvent[], scale: number, endMs: number): NodeStateEvent[] {
  const changes = new Map<string, { t: number; to: ComponentState }[]>();
  for (const e of events)
    if (e.type === "component.state") {
      const list = changes.get(e.source!) ?? [];
      list.push({ t: Math.round(e.t * scale), to: e.to as ComponentState });
      changes.set(e.source!, list);
    }
  const out: NodeStateEvent[] = [];
  let n = 0;
  for (const [nodeId, all] of changes) {
    // changes too close together to see are merged into the later one
    const list = all.filter((c, i) => i + 1 >= all.length || all[i + 1]!.t - c.t >= MIN_STATE_MS);
    let failure: NodeStateEvent | undefined;
    list.forEach((c, i) => {
      const until = list[i + 1]?.t ?? endMs;
      if (until - c.t < 1) return;
      if (c.to === "healthy") {
        if (!failure) return;
        out.push({
          type: "node_state",
          id: `s${++n}`,
          nodeId,
          t: c.t,
          durationMs: Math.min(1000, until - c.t),
          state: "ok",
          label: "healthy",
          recovers: failure.id,
        });
        failure = undefined;
        return;
      }
      const look = STATE_LOOK[c.to];
      const made: NodeStateEvent = {
        type: "node_state",
        id: `s${++n}`,
        nodeId,
        t: c.t,
        durationMs: until - c.t,
        state: look.state,
        label: look.label,
      };
      out.push(made);
      if (look.state === "down" || look.state === "warn") failure = made;
    });
  }
  return out;
}

/** "depth 12/50" notes above queues, whenever the shown figure changes. */
function queueNotes(
  doc: CanonicalDocument,
  events: readonly SimEvent[],
  scale: number,
  endMs: number,
): CanonicalEvent[] {
  const samples = new Map<string, Map<number, number>>();
  for (const e of events) {
    const queue =
      e.type === "queue.enqueue" ? e.target : e.type === "queue.dispatch" ? e.source : undefined;
    if (queue === undefined) continue;
    const bySecond = samples.get(queue) ?? new Map<number, number>();
    bySecond.set(Math.floor((e.t * scale) / SLOT_MS), e.value ?? 0);
    samples.set(queue, bySecond);
  }
  const out: CanonicalEvent[] = [];
  let n = 0;
  for (const [queue, bySlot] of samples) {
    const node = doc.diagram.nodes.find((x) => x.id === queue);
    if (!node) continue;
    const list = [...bySlot]
      .sort((a, b) => a[0] - b[0])
      .filter((s, i, a) => s[1] !== a[i - 1]?.[1]);
    list.forEach(([slot, depth], i) => {
      const t = slot * SLOT_MS;
      const until = Math.min(list[i + 1] ? list[i + 1]![0] * SLOT_MS : endMs, endMs);
      if (until - t < 1) return;
      out.push({
        type: "note",
        id: `q${++n}`,
        t,
        durationMs: until - t,
        text: `queued: ${depth}`,
        x: node.x,
        y: node.y - 38,
      });
    });
  }
  return out;
}

export function visualize(
  doc: CanonicalDocument,
  events: readonly SimEvent[],
  durationMs: number,
  options: VisualOptions = {},
): { ok: true; value: Visualization } | { ok: false; message: string } {
  const scale = timeScaleFor(durationMs);
  const total = events.reduce((n, e) => n + (e.type === "request.start" ? 1 : 0), 0);
  const shown = options.requests ?? sampleRequests(events, scale);
  const wanted = new Set(shown);
  const byRequest = new Map<string, SimEvent[]>();
  for (const e of events) {
    if (e.correlationId === undefined || !wanted.has(e.correlationId)) continue;
    const list = byRequest.get(e.correlationId) ?? [];
    list.push(e);
    byRequest.set(e.correlationId, list);
  }

  const runEnd = Math.round(durationMs * scale);
  const traffic: CanonicalEvent[] = [];
  const flows: { id: string; label: string }[] = [];
  for (const id of shown) {
    const flowId = `f-${id}`;
    const made = requestEvents(byRequest.get(id) ?? [], id, scale, flowId);
    if (made.length === 0) continue;
    if (traffic.length + made.length > MAX_ANIMATION_EVENTS) break;
    flows.push({ id: flowId, label: `Request ${id}` });
    traffic.push(...made);
  }
  let end = runEnd;
  for (const e of traffic) end = Math.max(end, e.t + e.durationMs);
  end = Math.min(LIMITS.maxDurationMs, Math.max(1000, end + TAIL_MS));

  const all = [
    ...stateEvents(events, scale, end),
    ...queueNotes(doc, events, scale, end),
    ...traffic,
  ]
    .filter((e) => e.t + e.durationMs <= end)
    .sort((a, b) => a.t - b.t);

  const base: CanonicalDocument = { ...doc };
  delete base.story;
  delete base.presentation;
  const document: CanonicalDocument = {
    ...base,
    scenario: {
      id: "simulation",
      name: "Simulation",
      diagramId: doc.diagram.id,
      durationMs: end,
      flows,
      events: all,
    },
  };
  const checked = validateCanonical(document, { directionPolicy: "off" });
  if (!checked.ok || !checked.value) {
    const first = checked.errors[0];
    return { ok: false, message: `${first?.code}: ${first?.message}` };
  }
  return {
    ok: true,
    value: {
      document: checked.value,
      timeScale: scale,
      shownRequests: flows.map((f) => f.id.slice(2)),
      totalRequests: total,
    },
  };
}

// ---- timeline and story -------------------------------------------------------------------

export interface Marker {
  event: SimEvent;
  text: string;
  kind: "failure" | "recovery" | "retry" | "circuit" | "queue" | "cache" | "replica" | "limit";
}

const markerKind = (e: SimEvent): Marker["kind"] => {
  if (e.type === "failure.start") return "failure";
  if (e.type === "failure.end" || e.type === "recovery.end") return "recovery";
  if (e.type === "retry.exhausted") return "retry";
  if (e.type === "circuit.transition") return "circuit";
  if (e.type === "queue.backpressure") return "queue";
  if (e.type === "cache.stampede") return "cache";
  if (e.type === "replica.stale_read") return "replica";
  return "limit";
};

/**
 * Moments worth looking at. Repeating kinds (stale reads, exhausted retries, stampedes) are
 * kept once per component per second, so the list stays readable.
 */
export function markers(
  events: readonly SimEvent[],
  name: (id: string) => string,
  limit = 200,
): Marker[] {
  const seen = new Set<string>();
  const out: Marker[] = [];
  for (const e of events) {
    if (!MARKER_TYPES.has(e.type)) continue;
    if (
      e.type === "replica.stale_read" ||
      e.type === "retry.exhausted" ||
      e.type === "cache.stampede"
    ) {
      const key = `${e.type} ${e.target} ${Math.floor(e.t / 1000)}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push({ event: e, text: explainEvent(e, name), kind: markerKind(e) });
    if (out.length >= limit) break;
  }
  return out;
}

const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/**
 * A walkthrough of the run as story chapters (played and exported by the existing story mode):
 * the start, then one chapter per distinct kind of moment, in order.
 */
export function simulationStory(
  document: CanonicalDocument,
  events: readonly SimEvent[],
  timeScale: number,
  title: string,
): Story {
  const labels = new Map(document.diagram.nodes.map((n) => [n.id, n.label]));
  const name = (id: string): string => labels.get(id) ?? id;
  const end = document.scenario!.durationMs;
  const picked: Marker[] = [];
  const kinds = new Set<string>();
  for (const m of markers(events, name, 2000)) {
    const kind = `${m.event.type} ${m.event.target ?? ""} ${m.event.to ?? ""} ${m.event.value === 0 ? 0 : ""}`;
    if (kinds.has(kind)) continue;
    kinds.add(kind);
    const at = m.event.t * timeScale;
    // moments closer than 2 s belong to the same chapter
    if (picked.length > 0 && at - picked.at(-1)!.event.t * timeScale < 2000) continue;
    if (at < 2000 || at > end - 1000) continue;
    picked.push(m);
    if (picked.length >= 11) break;
  }
  const starts = [0, ...picked.map((m) => Math.round(m.event.t * timeScale))];
  const chapters: Chapter[] = starts.map((from, i) => {
    const to = starts[i + 1] ?? end;
    const marker = i === 0 ? undefined : picked[i - 1]!;
    const nodes = [...new Set([marker?.event.source, marker?.event.target])].filter(
      (x): x is string => x !== undefined && labels.has(x),
    );
    const text = marker ? marker.text : "Normal traffic before anything notable happens.";
    const durationMs = Math.min(8000, Math.max(3000, to - from));
    return {
      id: `sim-ch${i + 1}`,
      title: clip(marker ? marker.text : "Start", 80),
      fromMs: from,
      toMs: to,
      durationMs,
      ...(nodes.length > 0 ? { nodes } : {}),
      captions: [{ id: `sim-cap${i + 1}`, atMs: 0, durationMs, text: clip(text, 200) }],
    };
  });
  return { title: clip(title, 200), showCaptions: true, chapters };
}
