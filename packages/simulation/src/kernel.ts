/**
 * The discrete-event engine. Nothing here reads a clock, a timer or an unseeded random source:
 * time is the time of the next scheduled task, and every observable effect is recorded as a
 * `SimEvent`. The renderer and the UI only read what this records.
 */
import { LIMITS, type CanonicalDocument } from "@archflow/canonical-model";
import type { ComponentState, FailureReason, Operation, SimEvent } from "./events.ts";
import { addEffect, noEffects, strength, type Effects } from "./failures.ts";
import {
  createMetrics,
  observeEvent,
  summarizeMetrics,
  type SimulationMetrics,
} from "./metrics.ts";
import {
  parseSimulationConfig,
  SIM_LIMITS,
  type CacheConfig,
  type FailureSpec,
  type QueueConfig,
  type ReplicaConfig,
  type ResiliencePolicy,
  type SimIssue,
  type SimulationConfig,
} from "./model.ts";
import {
  backoffDelay,
  breakerAdmit,
  breakerRecord,
  breakerTick,
  createBreaker,
  isRetryable,
  mergePolicy,
} from "./resilience.ts";
import { createRng, random, type Stream } from "./rng.ts";
import { cancel, createScheduler, peek, pop, schedule } from "./scheduler.ts";
import type {
  Call,
  ComponentRuntime,
  Message,
  QueueState,
  RunState,
  Step,
  Task,
  Work,
} from "./state.ts";
import { buildTopology, type SimLink, type Topology } from "./topology.ts";

export type SimStatus = "ready" | "running" | "paused" | "finished" | "stopped";

/** How long failed downstream calls keep a component marked as degraded. */
const TROUBLE_MS = 1500;
const REPLICA_RETRY_MS = 200;
const MAX_HOPS = 32;
const SNAPSHOT_VERSION = 2;

/** Ids come from the diagram, so "constructor" or "__proto__" must behave like any other key. */
const own = <T>(map: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(map, key) ? map[key] : undefined;

function put<T>(map: Record<string, T>, key: string, value: T): T {
  Object.defineProperty(map, key, { value, writable: true, enumerable: true, configurable: true });
  return value;
}

const STATUSES: readonly string[] = ["ready", "running", "paused", "finished", "stopped"];

/** A snapshot must carry every part of the run state, with the right shape. */
function completeRun(run: unknown): run is RunState {
  if (typeof run !== "object" || run === null) return false;
  const r = run as Record<string, unknown>;
  const object = (v: unknown): boolean => typeof v === "object" && v !== null && !Array.isArray(v);
  return (
    ["now", "seq", "nextId", "processed", "inFlightCalls", "entryTurn"].every(
      (k) => typeof r[k] === "number",
    ) &&
    [
      "rng",
      "scheduler",
      "components",
      "works",
      "calls",
      "requests",
      "bulkheads",
      "breakers",
      "queues",
      "caches",
      "replicas",
      "primaries",
      "linkFailures",
      "metrics",
    ].every((k) => object(r[k])) &&
    Array.isArray(r.history) &&
    Array.isArray((r.scheduler as Record<string, unknown>).heap) &&
    typeof r.historyTruncated === "boolean"
  );
}

const kind = (v: unknown): string => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

/** `value` has every field of `template`, of the same kind. One level deep. */
function shaped(value: unknown, template: object): boolean {
  if (kind(value) !== "object") return false;
  return Object.entries(template).every(
    ([k, t]) => t === null || kind(own(value as Record<string, unknown>, k)) === kind(t),
  );
}

/** The parts of a restored run that the kernel reads without checking, against a fresh run. */
function matchesFresh(run: RunState, fresh: RunState): boolean {
  const perId = ["components", "queues", "caches", "replicas"] as const;
  const records = <T>(map: Record<string, T>, template: object): boolean =>
    Object.values(map).every((v) => shaped(v, template));
  return (
    perId.every((part) =>
      Object.entries(fresh[part]).every(([id, t]) => shaped(own<unknown>(run[part], id), t)),
    ) &&
    shaped(run.metrics, fresh.metrics) &&
    shaped(run.scheduler, fresh.scheduler) &&
    kind(run.rng) === kind(fresh.rng) &&
    records(run.works, { comp: "", source: {}, steps: [], path: [] }) &&
    records(run.calls, { link: "", from: "", to: "", path: [] }) &&
    records(run.breakers, { phase: "", window: [] })
  );
}

type EventFields = Omit<SimEvent, "id" | "seq" | "t" | "type">;

/** Role defaults for a component's own work, ms (services use the configured default). */
const ROLE_SERVICE_MS: Partial<Record<string, number>> = {
  client: 0,
  gateway: 5,
  balancer: 2,
  cache: 2,
  queue: 1,
  db: 20,
  replica: 15,
};

function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** What is happening now: enough to draw a running simulation. */
export interface LiveView {
  now: number;
  inFlightRequests: number;
  /** Call attempts not yet ended, and queued messages being consumed. */
  calls: {
    link: string;
    from: string;
    to: string;
    attempt: number;
    /** On the way there, being handled, or the answer on the way back. */
    phase: "request" | "processing" | "response";
    since: number;
  }[];
  components: Record<
    string,
    { state: ComponentState; busy: number; waiting: number; depth?: number }
  >;
}

function resolveEntry(config: SimulationConfig, topo: Topology): string | undefined {
  if (config.traffic.entries) return config.traffic.entries[0];
  if (config.traffic.entry !== undefined) return config.traffic.entry;
  const sends = (id: string): boolean => (topo.out.get(id)?.length ?? 0) > 0;
  const client = topo.components.find((c) => c.role === "client" && sends(c.id));
  if (client) return client.id;
  const inbound = new Set(topo.links.map((l) => l.to));
  return topo.components.find((c) => !inbound.has(c.id) && sends(c.id))?.id;
}

function semanticIssues(config: SimulationConfig, topo: Topology): SimIssue[] {
  const issues: SimIssue[] = [];
  const add = (code: SimIssue["code"], path: string, message: string): void => {
    issues.push({ code, path, message });
  };
  if (topo.components.length === 0) add("sim.empty_diagram", "", "the diagram has no components");
  const links = new Set(topo.links.map((l) => l.id));
  for (const [id, c] of Object.entries(config.components)) {
    const known = topo.byId.get(id);
    if (!known) {
      add("sim.unknown_component", `/components/${id}`, `unknown component "${id}"`);
      continue;
    }
    for (const [key, role] of [
      ["queue", "queue"],
      ["cache", "cache"],
      ["replica", "replica"],
    ] as const)
      if (c[key] && known.role !== role)
        add(
          "sim.role_mismatch",
          `/components/${id}/${key}`,
          `"${known.label}" is a ${known.role}, not a ${role}`,
        );
    for (const inv of c.cache?.invalidations ?? [])
      if (inv.key !== undefined && !/^k\d+$/.test(inv.key))
        add("sim.too_many_keys", `/components/${id}/cache/invalidations`, "keys are k0, k1, ...");
  }
  for (const id of Object.keys(config.links))
    if (!links.has(id)) add("sim.unknown_link", `/links/${id}`, `unknown connector "${id}"`);
  const seen = new Set<string>();
  config.failures.forEach((f, i) => {
    const path = `/failures/${i}`;
    if (seen.has(f.id)) add("sim.duplicate_failure", path, `failure id "${f.id}" is used twice`);
    seen.add(f.id);
    if (!topo.byId.has(f.target) && !(f.type === "network" && links.has(f.target)))
      add("sim.unknown_component", `${path}/target`, `unknown component "${f.target}"`);
    if (f.startMs >= config.durationMs)
      add("sim.failure_after_end", `${path}/startMs`, "starts after the run ends");
  });
  const isQueue = (id: string): boolean => topo.byId.get(id)?.role === "queue";
  for (const l of topo.links)
    if (isQueue(l.from) && isQueue(l.to))
      add("sim.queue_chain", "", `queue "${l.from}" feeds queue "${l.to}"`);
  const { entry, entries } = config.traffic;
  if (entries && (entry !== undefined || new Set(entries).size !== entries.length))
    add("sim.entry_conflict", "/traffic/entries", "give each entry once, in `entries` only");
  if (topo.components.length > 0) {
    const checked = entries ?? [resolveEntry(config, topo)];
    checked.forEach((id, i) => {
      const path = entries ? `/traffic/entries/${i}` : "/traffic/entry";
      if (id === undefined) add("sim.no_entry", path, "no component sends traffic");
      else if (!topo.byId.has(id)) add("sim.unknown_component", path, `unknown component "${id}"`);
      else if ((topo.out.get(id)?.length ?? 0) === 0)
        add("sim.entry_no_route", path, `the entry component "${id}" calls nothing`);
    });
  }
  return issues;
}

export class Simulation {
  readonly config: SimulationConfig;
  readonly topology: Topology;
  /** The first (or only) entry component. */
  readonly entry: string;
  readonly entries: readonly string[];
  readonly fingerprint: string;
  private s!: RunState;
  private state: SimStatus = "ready";
  private readonly failureById: Map<string, FailureSpec>;
  private readonly linkById: Map<string, SimLink>;
  private readonly consumers: Set<string>;
  private readonly replicasOf: Map<string, string[]>;
  /** For each consumer, the queues that feed it. */
  private readonly feeders: Map<string, string[]>;

  private constructor(config: SimulationConfig, topology: Topology) {
    this.config = config;
    this.topology = topology;
    this.entry = resolveEntry(config, topology)!;
    this.entries = config.traffic.entries ?? [this.entry];
    this.fingerprint = hash(
      JSON.stringify([config, topology.components.map((c) => [c.id, c.role]), topology.links]),
    );
    this.failureById = new Map(config.failures.map((f) => [f.id, f]));
    this.linkById = new Map(topology.links.map((l) => [l.id, l]));
    this.consumers = new Set(
      topology.links.filter((l) => this.role(l.from) === "queue").map((l) => l.to),
    );
    this.feeders = new Map();
    for (const l of topology.links)
      if (this.role(l.from) === "queue")
        this.feeders.set(l.to, [...(this.feeders.get(l.to) ?? []), l.from]);
    // a replica follows the database that points at it, otherwise the first database
    const primary = topology.components.find((c) => c.role === "db")?.id;
    this.replicasOf = new Map();
    for (const c of topology.components) {
      if (c.role !== "replica") continue;
      const from =
        topology.links.find((l) => l.to === c.id && this.role(l.from) === "db")?.from ?? primary;
      if (from === undefined) continue;
      this.replicasOf.set(from, [...(this.replicasOf.get(from) ?? []), c.id]);
    }
    this.reset();
  }

  /** Validate a configuration against a diagram and create a ready simulation. */
  static create(
    doc: CanonicalDocument,
    input: unknown,
  ): { ok: true; simulation: Simulation } | { ok: false; errors: SimIssue[] } {
    const parsed = parseSimulationConfig(input);
    if (!parsed.ok) return parsed;
    if (doc.diagram.nodes.length > LIMITS.maxNodes)
      return { ok: false, errors: [{ code: "sim.schema", message: "diagram too large" }] };
    const topology = buildTopology(doc, parsed.value.components);
    const errors = semanticIssues(parsed.value, topology);
    if (errors.length > 0) return { ok: false, errors };
    return { ok: true, simulation: new Simulation(parsed.value, topology) };
  }

  // ---- lifecycle ----------------------------------------------------------------------------

  get status(): SimStatus {
    return this.state;
  }
  /** Current simulation time, ms. */
  get now(): number {
    return this.s.now;
  }
  get processed(): number {
    return this.s.processed;
  }
  /**
   * The limit the run hit, if any. `sim.limit_events` ends the run early;
   * `sim.limit_in_flight` means requests were shed while the run carried on.
   */
  get limitReached(): string | undefined {
    return this.s.limit;
  }
  get historyTruncated(): boolean {
    return this.s.historyTruncated;
  }

  start(): void {
    if (this.state === "ready") this.state = "running";
  }
  pause(): void {
    if (this.state === "running") this.state = "paused";
  }
  resume(): void {
    if (this.state === "paused") this.state = "running";
  }
  stop(): void {
    if (this.state !== "finished") this.state = "stopped";
  }

  /** Back to time 0 with the same configuration and seed. */
  reset(): void {
    const { config, topology } = this;
    this.state = "ready";
    this.s = {
      now: 0,
      seq: 0,
      nextId: 0,
      processed: 0,
      rng: createRng(config.seed),
      scheduler: createScheduler<Task>(),
      components: Object.fromEntries(
        topology.components.map((c) => [
          c.id,
          {
            state: "healthy",
            busy: 0,
            waiting: [],
            failures: [],
            troubledUntil: 0,
            turn: 0,
            fed: 0,
          },
        ]),
      ),
      works: {},
      calls: {},
      requests: {},
      inFlightCalls: 0,
      entryTurn: 0,
      bulkheads: {},
      breakers: {},
      queues: {},
      caches: {},
      replicas: {},
      primaries: {},
      linkFailures: {},
      history: [],
      historyTruncated: false,
      metrics: createMetrics({
        components: topology.components.map((c) => ({ id: c.id, role: c.role })),
      }),
    };
    for (const c of topology.components) {
      if (c.role === "queue") {
        const q: QueueState = { lanes: {}, blocked: [], pressure: false, nextConsumer: 0 };
        if (this.queueConfig(c.id).delivery === "fanout")
          for (const l of topology.out.get(c.id)!) put(q.lanes, l.to, []);
        if (Object.keys(q.lanes).length === 0) q.lanes[""] = [];
        put(this.s.queues, c.id, q);
      }
      if (c.role === "replica")
        put(this.s.replicas, c.id, { pending: [], versions: {}, lastApplyAt: 0 });
      if (c.role === "cache") {
        const cc = this.cacheConfig(c.id);
        const cache = { entries: {}, filling: {}, waiting: {}, stampeding: {} };
        put(this.s.caches, c.id, cache);
        if (cc.prewarm)
          for (let k = 0; k < config.traffic.keys; k++)
            (cache.entries as Record<string, { expiresAt: number }>)[`k${k}`] = {
              expiresAt: this.expiry(cc),
            };
        for (const inv of cc.invalidations)
          this.at(inv.atMs, {
            kind: "invalidate",
            cache: c.id,
            ...(inv.key !== undefined ? { key: inv.key } : {}),
          });
      }
    }
    for (const f of config.failures) this.at(f.startMs, { kind: "failure_start", id: f.id });
    this.at(0, { kind: config.traffic.pattern === "burst" ? "burst" : "arrival" });
  }

  // ---- running ------------------------------------------------------------------------------

  /** Process up to `count` scheduled tasks. Returns how many ran. Works while paused. */
  step(count = 1): number {
    if (this.state === "finished" || this.state === "stopped") return 0;
    if (this.state === "ready") this.state = "paused";
    let done = 0;
    while (done < count && this.processNext(this.config.durationMs)) done++;
    this.settleEnd(this.config.durationMs);
    return done;
  }

  /**
   * Run every task up to simulation time `t`. `maxEvents` bounds one call, so a caller can work
   * in batches and stay responsive; the result is the same however it is split.
   */
  advanceTo(t: number, maxEvents = Number.POSITIVE_INFINITY): number {
    if (this.state !== "running" || Number.isNaN(t)) return 0;
    const until = Math.min(t, this.config.durationMs);
    let done = 0;
    while (done < maxEvents && this.processNext(until)) done++;
    const next = peek(this.s.scheduler);
    if (this.status === "running" && (!next || next.at > until)) {
      this.s.now = Math.max(this.s.now, until);
      this.settleEnd(until);
    }
    return done;
  }

  advanceBy(ms: number, maxEvents?: number): number {
    return this.advanceTo(this.s.now + Math.max(0, ms), maxEvents);
  }

  /** Run to the end (starting or resuming as needed). */
  run(): void {
    this.start();
    this.resume();
    this.advanceTo(this.config.durationMs);
  }

  /** Finished once nothing is left to do within the run's duration. */
  private settleEnd(reached: number): void {
    if (reached < this.config.durationMs || this.state === "finished") return;
    const next = peek(this.s.scheduler);
    if (next && next.at <= this.config.durationMs) return;
    this.s.now = this.config.durationMs;
    this.state = "finished";
  }

  private processNext(until: number): boolean {
    const next = peek(this.s.scheduler);
    if (!next || next.at > until) return false;
    const max = this.config.limits?.maxProcessedEvents ?? SIM_LIMITS.maxProcessedEvents;
    if (this.s.processed >= max) {
      this.s.limit = "sim.limit_events";
      this.emit("sim.limit", { detail: "sim.limit_events" });
      this.state = "finished";
      return false;
    }
    pop(this.s.scheduler);
    this.s.now = next.at;
    this.s.processed++;
    this.handle(next.task);
    return true;
  }

  private handle(task: Task): void {
    switch (task.kind) {
      case "arrival":
        return this.arrival();
      case "burst":
        return this.burst();
      case "send": {
        const call = this.s.calls[task.call];
        if (call) this.sendAttempt(call);
        return;
      }
      case "arrive": {
        const call = this.s.calls[task.call];
        if (call && call.open && call.attempt === task.attempt) this.arrive(call);
        return;
      }
      case "serviced":
        return this.serviced(task.work);
      case "reply":
        return this.receive(task);
      case "timeout":
        return this.timedOut(task.call, task.attempt, task.stage);
      case "lost": {
        const call = this.s.calls[task.call];
        if (call && call.open && call.attempt === task.attempt)
          this.completeAttempt(call, false, "network");
        return;
      }
      case "failure_start":
        return this.failureStart(task.id);
      case "failure_end":
        return this.failureEnd(task.id);
      case "recovery_step":
        return this.recoveryStep(task.id);
      case "breaker_half": {
        const b = own(this.s.breakers, task.link);
        const p = this.policy(task.link).circuitBreaker;
        if (b && p && breakerTick(b, p, this.s.now)) this.breakerChanged(task.link, "open");
        return;
      }
      case "replica_apply":
        return this.replicaApply(task);
      case "stale_check":
        return this.refresh(task.replica);
      case "invalidate":
        return this.invalidate(task.cache, task.key);
      case "refresh":
        return this.refresh(task.comp);
    }
  }

  // ---- helpers ------------------------------------------------------------------------------

  private emit(type: SimEvent["type"], fields: EventFields): string {
    const seq = this.s.seq++;
    const event: SimEvent = { id: `e${seq}`, seq, t: this.s.now, type, ...fields };
    observeEvent(this.s.metrics, event);
    const max = this.config.limits?.maxHistory ?? SIM_LIMITS.maxHistory;
    if (this.s.history.length < max) this.s.history.push(event);
    else this.s.historyTruncated = true;
    return event.id;
  }

  private at(t: number, task: Task): number {
    return schedule(this.s.scheduler, Math.max(t, this.s?.now ?? 0), task);
  }
  private after(ms: number, task: Task): number {
    return this.at(this.s.now + Math.max(0, ms), task);
  }
  private rand(stream: Stream): number {
    return random(this.s.rng, stream);
  }
  private chance(p: number): boolean {
    return p >= 1 || (p > 0 && this.rand("failure") < p);
  }
  private id(prefix: string): string {
    return `${prefix}${++this.s.nextId}`;
  }
  private role(comp: string): string {
    return this.topology.byId.get(comp)!.role;
  }
  private runtime(comp: string): ComponentRuntime {
    return this.s.components[comp]!;
  }
  private componentConfig(comp: string): SimulationConfig["components"][string] | undefined {
    return Object.hasOwn(this.config.components, comp) ? this.config.components[comp] : undefined;
  }
  private queueConfig(comp: string): QueueConfig {
    return (
      this.componentConfig(comp)?.queue ?? {
        capacity: 100,
        overflow: "reject",
        delivery: "competing",
        highWatermark: 0.8,
        maxDeliveries: 3,
      }
    );
  }
  private cacheConfig(comp: string): CacheConfig {
    return (
      this.componentConfig(comp)?.cache ?? {
        ttlMs: 5000,
        ttlJitterMs: 0,
        mitigation: "none",
        prewarm: false,
        invalidations: [],
        stampedeThreshold: 3,
      }
    );
  }
  private replicaConfig(comp: string): ReplicaConfig {
    return this.componentConfig(comp)?.replica ?? { lagMs: 100, staleAfterMs: 500 };
  }
  private policy(link: string): ResiliencePolicy {
    return mergePolicy(
      this.config.resilience,
      Object.hasOwn(this.config.links, link) ? this.config.links[link] : undefined,
    );
  }
  private netDelay(): number {
    const n = this.config.network;
    return n.latencyMs + (n.jitterMs > 0 ? Math.round(this.rand("network") * n.jitterMs) : 0);
  }

  private effects(target: string, linkId?: string): Effects {
    const out = noEffects();
    const lists = [own(this.s.components, target)?.failures ?? []];
    if (linkId !== undefined) lists.push(own(this.s.linkFailures, linkId) ?? []);
    for (const list of lists)
      for (const a of list) {
        const f = this.failureById.get(a.id)!;
        addEffect(out, f, strength(f, a, this.s.now), a.recoveringFrom !== undefined);
      }
    return out;
  }

  private capacity(comp: string, e = this.effects(comp)): number {
    const own = this.componentConfig(comp)?.concurrency;
    const base = own ?? (this.consumers.has(comp) ? 1 : this.config.defaults.concurrency);
    let cap = e.capacityFactor <= 0 ? 0 : Math.max(1, Math.floor(base * e.capacityFactor));
    if (e.connections !== undefined) cap = Math.min(cap, e.connections);
    return cap;
  }

  private serviceTime(comp: string, e = this.effects(comp)): number {
    const c = this.componentConfig(comp);
    const role = this.role(comp);
    const base = c?.serviceMs ?? ROLE_SERVICE_MS[role] ?? this.config.defaults.serviceMs;
    const jitter = c?.jitterMs ?? (role === "client" ? 0 : this.config.defaults.jitterMs);
    const own = base + (jitter > 0 ? Math.round(this.rand("service") * jitter) : 0);
    return own * e.serviceFactor + e.addedMs;
  }

  private derivedState(comp: string): ComponentState {
    const r = this.runtime(comp);
    const e = this.effects(comp);
    if (e.refuse >= 1) return "unavailable";
    let half = false;
    for (const l of this.topology.out.get(comp)!) {
      const phase = own(this.s.breakers, l.id)?.phase;
      if (phase === "open") return "circuit_open";
      if (phase === "half_open") half = true;
    }
    if (half) return "circuit_half_open";
    const q = own(this.s.queues, comp);
    if (q) {
      if (this.depth(q) >= this.queueConfig(comp).capacity) return "queue_full";
      if (q.pressure) return "saturated";
    }
    const replica = own(this.s.replicas, comp);
    const first = replica?.pending[0];
    if (first && this.s.now - first[2] >= this.replicaConfig(comp).staleAfterMs - 1e-6)
      return "stale_replica";
    if (r.waiting.length > 0 && r.busy >= this.capacity(comp, e)) return "saturated";
    if (e.recovering) return "recovering";
    if (e.impaired || r.troubledUntil > this.s.now) return "degraded";
    return "healthy";
  }

  private refresh(comp: string): void {
    const r = this.runtime(comp);
    const next = this.derivedState(comp);
    if (next === r.state) return;
    const from = r.state;
    r.state = next;
    this.emit("component.state", { source: comp, from, to: next });
  }

  // ---- traffic ------------------------------------------------------------------------------

  private trafficOpen(): boolean {
    const stop = this.config.traffic.stopAtMs ?? this.config.durationMs;
    return this.s.now < Math.min(stop, this.config.durationMs);
  }

  private arrival(): void {
    if (!this.trafficOpen()) return;
    this.startRequest();
    const t = this.config.traffic;
    let rate = t.ratePerSec;
    if (t.pattern === "spike") {
      const third = this.config.durationMs / 3;
      const spike = t.spike ?? { atMs: third, durationMs: third, multiplier: 5 };
      if (this.s.now >= spike.atMs && this.s.now < spike.atMs + spike.durationMs)
        rate *= spike.multiplier;
    }
    const mean = 1000 / rate;
    const gap = t.arrival === "poisson" ? -Math.log(1 - this.rand("traffic")) * mean : mean;
    // microsecond resolution, so a fixed rate does not drift by floating point noise
    this.at(Math.round((this.s.now + gap) * 1000) / 1000, { kind: "arrival" });
  }

  private burst(): void {
    if (!this.trafficOpen()) return;
    for (let i = 0; i < this.config.traffic.burstSize; i++) this.startRequest();
    this.after(this.config.traffic.burstEveryMs, { kind: "burst" });
  }

  private startRequest(): void {
    const t = this.config.traffic;
    const correlationId = this.id("r");
    const op: Operation = t.writeRatio > 0 && this.rand("data") < t.writeRatio ? "write" : "read";
    const hot = t.hotKeyShare > 0 && this.rand("data") < t.hotKeyShare;
    const key = hot ? "k0" : `k${Math.floor(this.rand("data") * t.keys)}`;
    const entry = this.entries[this.s.entryTurn++ % this.entries.length]!;
    const max = this.config.limits?.maxInFlight ?? SIM_LIMITS.maxInFlight;
    if (this.s.inFlightCalls >= max) {
      this.s.limit ??= "sim.limit_in_flight";
      this.emit("request.shed", { source: entry, correlationId, op, key });
      return;
    }
    this.emit("request.start", { source: entry, correlationId, op, key });
    this.s.requests[correlationId] = this.s.now;
    const work: Work = {
      id: this.id("w"),
      comp: entry,
      source: { kind: "request" },
      correlationId,
      op,
      key,
      startedAt: this.s.now,
      steps: [],
      next: 0,
      path: [entry],
      busy: false,
    };
    this.s.works[work.id] = work;
    work.steps = this.plan(work);
    this.carryOut(work);
  }

  /** Carry out a component's plan the way it is configured to. */
  private carryOut(work: Work): void {
    if (this.componentConfig(work.comp)?.dispatch === "parallel") this.fork(work);
    else this.advance(work);
  }

  // ---- planning -----------------------------------------------------------------------------

  /** What a component does for one piece of work, given the architecture around it. */
  private plan(work: Work): Step[] {
    const comp = work.comp;
    const role = this.role(comp);
    if (work.path.length > MAX_HOPS || role === "queue" || role === "replica") return [];
    const out = this.topology.out
      .get(comp)!
      .filter(
        (l) => !work.path.includes(l.to) && !(role === "db" && this.role(l.to) === "replica"),
      );
    const op = work.op === "write" || work.op === "publish" ? "write" : "read";
    const call = (l: SimLink, o: Operation, wait = true): Step => ({
      kind: "call",
      link: l.id,
      to: l.to,
      op: o,
      wait,
    });
    const publish = (l: SimLink): Step => ({
      kind: "publish",
      link: l.id,
      to: l.to,
      op: "publish",
      wait: true,
    });

    // a read-through cache fetches from its own backend (see cacheAccess)
    if (role === "cache") return op === "write" ? out.map((l) => call(l, "write")) : [];
    if (role === "balancer" && out.length > 0) {
      const alive = out.filter((l) => this.runtime(l.to).state !== "unavailable");
      const from = alive.length > 0 ? alive : out;
      const l = from[this.runtime(comp).turn++ % from.length]!;
      return [this.role(l.to) === "queue" ? publish(l) : call(l, op)];
    }

    const byRole = (r: string): SimLink | undefined => out.find((l) => this.role(l.to) === r);
    const primary = byRole("db");
    const replica = byRole("replica");
    const readFrom = this.componentConfig(comp)?.readFrom ?? "replica";
    const useReplica =
      replica !== undefined &&
      (primary === undefined ||
        (readFrom === "replica" && this.runtime(replica.to).state !== "unavailable"));
    const readLink = useReplica ? replica : primary;
    const cache = byRole("cache");
    const readThrough =
      cache !== undefined &&
      this.topology.out.get(cache.to)!.some((l) => ["db", "replica"].includes(this.role(l.to)));
    const cacheAside = cache !== undefined && !readThrough && readLink !== undefined;

    const steps: Step[] = [];
    const after: Step[] = [];
    for (const l of out) {
      const target = this.role(l.to);
      if (target === "cache") {
        if (this.topology.out.get(l.to)!.some((x) => ["db", "replica"].includes(this.role(x.to))))
          steps.push(call(l, op));
        else if (op === "read")
          steps.push({
            kind: "lookup",
            link: l.id,
            to: l.to,
            op: "get",
            wait: true,
            ...(l === cache && readLink ? { backend: { link: readLink.id, to: readLink.to } } : {}),
          });
        else if (primary)
          after.push({ kind: "invalidate", link: l.id, to: l.to, op: "delete", wait: false });
        else steps.push(call(l, "set"));
      } else if (target === "db") {
        if (op === "read" && (cacheAside || useReplica)) continue;
        steps.push(call(l, op));
      } else if (target === "replica") {
        if (primary !== undefined && (op === "write" || !useReplica || l !== replica)) continue;
        if (op === "read" && cacheAside) continue;
        steps.push(call(l, op));
      } else if (target === "queue") steps.push(publish(l));
      else if (l.async) steps.push(call(l, "publish", false));
      else steps.push(call(l, op));
    }
    return [...steps, ...after];
  }

  /**
   * Parallel dispatch: every step the component waits for becomes a branch with its own chain
   * (a lookup keeps its fetch and fill together). Asynchronous calls leave at once; what must
   * follow the answers (cache invalidation) stays and runs after the join.
   */
  private fork(work: Work): void {
    const together = work.steps.filter((s) => s.wait);
    if (work.source.kind === "branch" || together.length < 2) return this.advance(work);
    const detached = work.steps.filter((s) => !s.wait && s.kind === "call");
    work.steps = work.steps.filter((s) => !s.wait && s.kind !== "call");
    work.next = 0;
    work.pending = together.length;
    for (const step of detached) this.sendAttempt(this.s.calls[this.createCall(work, step)]!);
    for (const step of together) {
      const branch: Work = {
        id: this.id("w"),
        comp: work.comp,
        source: { kind: "branch", parent: work.id },
        correlationId: work.correlationId,
        op: work.op,
        key: work.key,
        startedAt: this.s.now,
        steps: [step],
        next: 0,
        path: work.path,
        busy: false,
        ...(work.inCall !== undefined ? { inCall: work.inCall } : {}),
      };
      this.s.works[branch.id] = branch;
      this.advance(branch);
    }
  }

  /** One branch ended. The parent goes on once all have; the first failure is the one kept. */
  private join(branch: Work, parentId: string): void {
    const parent = this.s.works[parentId];
    if (!parent) return;
    if (branch.failed !== undefined) parent.failed ??= branch.failed;
    parent.pending!--;
    if (parent.pending === 0) this.advance(parent);
  }

  private advance(work: Work): void {
    while (work.failed === undefined) {
      const step = work.steps[work.next];
      if (!step) break;
      const callId = this.createCall(work, step);
      if (step.wait) {
        this.sendAttempt(this.s.calls[callId]!);
        return;
      }
      work.next++;
      this.sendAttempt(this.s.calls[callId]!);
      if (!this.s.works[work.id]) return;
    }
    this.finishWork(work);
  }

  private createCall(work: Work, step: Step): string {
    const call: Call = {
      id: this.id("c"),
      link: step.link,
      from: work.comp,
      to: step.to,
      op: step.op,
      key: work.key,
      correlationId: work.correlationId,
      path: work.path,
      attempt: 1,
      open: false,
      sentAt: this.s.now,
      trial: false,
      generation: -1,
      holdsBulkhead: false,
      ...(work.inCall !== undefined ? { parentCall: work.inCall } : {}),
      ...(step.wait ? { parent: work.id } : {}),
      ...(step.releases !== undefined ? { releases: step.releases } : {}),
    };
    this.s.calls[call.id] = call;
    this.s.inFlightCalls++;
    return call.id;
  }

  private callFields(call: Call): EventFields {
    return {
      source: call.from,
      target: call.to,
      link: call.link,
      correlationId: call.correlationId,
      callId: call.id,
      attempt: call.attempt,
      op: call.op,
      key: call.key,
      ...(call.parentCall !== undefined ? { parentCallId: call.parentCall } : {}),
    };
  }

  // ---- calls and resilience -----------------------------------------------------------------

  private sendAttempt(call: Call): void {
    const policy = this.policy(call.link);
    call.open = true;
    call.sentAt = this.s.now;
    call.trial = false;
    call.generation = -1;
    delete call.arrivedAt;
    delete call.repliedAt;
    const cb = policy.circuitBreaker;
    if (cb) {
      const b = own(this.s.breakers, call.link) ?? put(this.s.breakers, call.link, createBreaker());
      if (breakerTick(b, cb, this.s.now)) this.breakerChanged(call.link, "open");
      const admit = breakerAdmit(b, cb);
      if (!admit.allowed) {
        this.emit("circuit.short_circuit", this.callFields(call));
        this.completeAttempt(call, false, "circuit_open");
        return;
      }
      call.trial = admit.trial;
      call.generation = b.generation;
    }
    if (policy.bulkhead) {
      const used = own(this.s.bulkheads, call.link) ?? 0;
      if (used >= policy.bulkhead.maxConcurrent) {
        this.emit("bulkhead.rejected", this.callFields(call));
        // the call is never sent, so a half-open trial it was given goes back
        if (call.trial) own(this.s.breakers, call.link)!.trialsStarted--;
        call.generation = -1;
        this.completeAttempt(call, false, "bulkhead_full");
        return;
      }
      put(this.s.bulkheads, call.link, used + 1);
      call.holdsBulkhead = true;
    }
    this.emit("call.send", this.callFields(call));
    if (policy.timeoutMs !== undefined)
      call.timeoutHandle = this.after(policy.timeoutMs, {
        kind: "timeout",
        call: call.id,
        attempt: call.attempt,
      });
    if (policy.connectTimeoutMs !== undefined)
      call.stageHandle = this.after(policy.connectTimeoutMs, {
        kind: "timeout",
        call: call.id,
        attempt: call.attempt,
        stage: "connect",
      });
    const e = this.effects(call.to, call.link);
    if (this.chance(e.lose)) {
      this.emit("call.lost", this.callFields(call));
      // without a timeout the connection error is noticed after a round trip
      if (policy.timeoutMs === undefined && policy.connectTimeoutMs === undefined)
        this.after(2 * this.config.network.latencyMs, {
          kind: "lost",
          call: call.id,
          attempt: call.attempt,
        });
      return;
    }
    this.after(this.netDelay(), { kind: "arrive", call: call.id, attempt: call.attempt });
  }

  /** The callee started on the call: the connect timer ends, the processing timer starts. */
  private connected(id: string, attempt: number): void {
    const call = this.s.calls[id];
    if (!call || !call.open || call.attempt !== attempt) return;
    const policy = this.policy(call.link);
    if (policy.connectTimeoutMs === undefined && policy.processingTimeoutMs === undefined) return;
    if (call.stageHandle !== undefined) cancel(this.s.scheduler, call.stageHandle);
    delete call.stageHandle;
    this.emit("call.connected", {
      ...this.callFields(call),
      durationMs: this.s.now - call.sentAt,
    });
    if (policy.processingTimeoutMs !== undefined)
      call.stageHandle = this.after(policy.processingTimeoutMs, {
        kind: "timeout",
        call: id,
        attempt,
        stage: "processing",
      });
  }

  private timedOut(id: string, attempt: number, stage?: "connect" | "processing"): void {
    const call = this.s.calls[id];
    if (!call || !call.open || call.attempt !== attempt) return;
    if (stage) delete call.stageHandle;
    else delete call.timeoutHandle;
    this.emit("call.timeout", {
      ...this.callFields(call),
      reason: "timeout",
      durationMs: this.s.now - call.sentAt,
      ...(stage ? { stage } : {}),
    });
    if (stage) this.abandonWaiting(call);
    this.completeAttempt(call, false, "timeout");
  }

  /** A staged timeout also withdraws the call from the callee's waiting line. */
  private abandonWaiting(call: Call): void {
    const r = own(this.s.components, call.to);
    if (!r) return;
    const i = r.waiting.findIndex((w) => {
      const source = this.s.works[w]?.source;
      return source?.kind === "call" && source.call === call.id && source.attempt === call.attempt;
    });
    if (i < 0) return;
    delete this.s.works[r.waiting.splice(i, 1)[0]!];
    this.emit("call.cancelled", this.callFields(call));
    this.refresh(call.to);
  }

  private breakerChanged(link: string, from: string): void {
    const b = this.s.breakers[link]!;
    const l = this.linkById.get(link)!;
    this.emit("circuit.transition", {
      source: l.from,
      target: l.to,
      link,
      from,
      to: b.phase,
    });
    const p = this.policy(link).circuitBreaker!;
    if (b.phase === "open") this.at(b.openedAt + p.openMs, { kind: "breaker_half", link });
    this.refresh(l.from);
  }

  private completeAttempt(call: Call, ok: boolean, reason?: FailureReason, hit?: boolean): void {
    call.open = false;
    if (call.timeoutHandle !== undefined) {
      cancel(this.s.scheduler, call.timeoutHandle);
      delete call.timeoutHandle;
    }
    if (call.stageHandle !== undefined) {
      cancel(this.s.scheduler, call.stageHandle);
      delete call.stageHandle;
    }
    const q = own(this.s.queues, call.to);
    // a producer that gave up is no longer waiting for room
    if (q && q.blocked.length > 0)
      q.blocked = q.blocked.filter((b) => b.call !== call.id || b.attempt !== call.attempt);
    if (call.holdsBulkhead) {
      this.s.bulkheads[call.link]!--;
      call.holdsBulkhead = false;
    }
    this.emit("call.complete", {
      ...this.callFields(call),
      outcome: ok ? "ok" : "failed",
      durationMs: this.s.now - call.sentAt,
      ...(reason !== undefined ? { reason } : {}),
    });
    const policy = this.policy(call.link);
    const b = own(this.s.breakers, call.link);
    if (policy.circuitBreaker && b && call.generation >= 0) {
      const before = b.phase;
      if (breakerRecord(b, policy.circuitBreaker, this.s.now, ok, call.generation))
        this.breakerChanged(call.link, before);
    }
    const retry = policy.retry;
    if (!ok && retry && reason !== undefined && call.attempt < retry.maxAttempts) {
      if (isRetryable(retry, reason)) {
        const delay = backoffDelay(retry, call.attempt, () => this.rand("retry"));
        call.attempt++;
        this.emit("retry.scheduled", { ...this.callFields(call), reason, value: delay });
        this.after(delay, { kind: "send", call: call.id });
        return;
      }
    }
    if (!ok && retry && call.attempt > 1)
      this.emit("retry.exhausted", { ...this.callFields(call), ...(reason ? { reason } : {}) });
    delete this.s.calls[call.id];
    this.s.inFlightCalls--;
    this.callDone(call, ok, reason, hit);
  }

  private receive(task: Extract<Task, { kind: "reply" }>): void {
    const call = this.s.calls[task.call];
    if (!call || !call.open || call.attempt !== task.attempt) {
      // nobody will fetch for a miss that arrived too late
      if (task.hit === false || task.refresh) this.releaseFill(task.info.target, task.info.key);
      this.emit("call.late", {
        source: task.info.target,
        target: task.info.source,
        link: task.info.link,
        correlationId: task.info.correlationId,
        callId: task.call,
        attempt: task.attempt,
        outcome: task.ok ? "ok" : "failed",
      });
      return;
    }
    if (task.refresh) this.refreshInBackground(call);
    this.completeAttempt(call, task.ok, task.reason, task.hit);
  }

  /** Stale-while-revalidate: the caller that got the stale value fetches a new one. */
  private refreshInBackground(lookup: Call): void {
    const parent = lookup.parent !== undefined ? this.s.works[lookup.parent] : undefined;
    const step = parent?.steps[parent.next];
    if (!parent || !step?.backend) return this.releaseFill(lookup.to, lookup.key);
    const work: Work = {
      id: this.id("w"),
      comp: parent.comp,
      source: { kind: "background" },
      correlationId: parent.correlationId,
      op: "read",
      key: lookup.key,
      startedAt: this.s.now,
      steps: this.fetchAndFill(step),
      next: 0,
      path: parent.path,
      busy: false,
    };
    this.s.works[work.id] = work;
    this.advance(work);
  }

  private fetchAndFill(lookup: Step): Step[] {
    const backend = lookup.backend!;
    return [
      {
        kind: "call",
        link: backend.link,
        to: backend.to,
        op: "read",
        wait: true,
        releases: lookup.to,
      },
      {
        kind: "fill",
        link: lookup.link,
        to: lookup.to,
        op: "set",
        wait: false,
        releases: lookup.to,
      },
    ];
  }

  /** A call ended for good (after any retries). */
  private callDone(call: Call, ok: boolean, reason?: FailureReason, hit?: boolean): void {
    const parent = call.parent !== undefined ? this.s.works[call.parent] : undefined;
    if (!parent) {
      if (hit === false) this.releaseFill(call.to, call.key);
      // a fire-and-forget fill that never reached the cache frees its lock
      if (!ok && call.releases !== undefined) this.releaseFill(call.releases, call.key);
      return;
    }
    const step = parent.steps[parent.next]!;
    const optional = this.policy(call.link).optional === true;
    if (step.kind === "lookup") {
      // a broken cache is not a failure: read from the source instead
      if (step.backend && (!ok || hit === false)) {
        const [fetch, fill] = this.fetchAndFill(step);
        if (ok) parent.steps.splice(parent.next + 1, 0, fetch!, fill!);
        else parent.steps.splice(parent.next + 1, 0, { ...fetch!, releases: undefined });
      } else if (ok && hit === false) this.releaseFill(call.to, call.key);
    } else {
      // a miss answered to a plain call (not a lookup): nobody will fetch for it
      if (ok && hit === false && step.releases === undefined) this.releaseFill(call.to, call.key);
      if (step.releases !== undefined) {
        if (!ok) {
          this.releaseFill(step.releases, parent.key);
          parent.steps.splice(parent.next + 1, 1);
        } else if (parent.comp === step.releases) {
          this.fill(step.releases, parent.key);
          parent.steps.splice(parent.next + 1, 1);
        }
      }
      if (!ok && !optional) {
        const owner =
          parent.source.kind === "branch" ? this.s.works[parent.source.parent]! : parent;
        parent.failed = owner.source.kind === "request" ? (reason ?? "dependency") : "dependency";
        const r = this.runtime(parent.comp);
        if (!this.entries.includes(parent.comp)) {
          r.troubledUntil = this.s.now + TROUBLE_MS;
          this.after(TROUBLE_MS, { kind: "refresh", comp: parent.comp });
          this.refresh(parent.comp);
        }
      }
    }
    parent.next++;
    this.advance(parent);
  }

  // ---- the callee ---------------------------------------------------------------------------

  private reply(
    call: Pick<Call, "id" | "attempt" | "from" | "to" | "link" | "correlationId" | "key">,
    ok: boolean,
    reason?: FailureReason,
    extra: { hit?: boolean; refresh?: boolean } = {},
  ): void {
    const open = own(this.s.calls, call.id);
    if (open && open.open && open.attempt === call.attempt) open.repliedAt = this.s.now;
    this.emit("call.reply", {
      source: call.to,
      target: call.from,
      link: call.link,
      correlationId: call.correlationId,
      callId: call.id,
      attempt: call.attempt,
      outcome: ok ? "ok" : "failed",
      ...(reason !== undefined ? { reason } : {}),
    });
    this.after(this.netDelay(), {
      kind: "reply",
      call: call.id,
      attempt: call.attempt,
      ok,
      info: {
        source: call.from,
        target: call.to,
        link: call.link,
        correlationId: call.correlationId,
        key: call.key,
      },
      ...(reason !== undefined ? { reason } : {}),
      ...extra,
    });
  }

  private reject(call: Call, reason: FailureReason): void {
    this.emit("call.rejected", { ...this.callFields(call), reason });
    this.reply(call, false, reason);
  }

  private arrive(call: Call): void {
    const comp = call.to;
    call.arrivedAt = this.s.now;
    this.emit("call.arrive", this.callFields(call));
    const e = this.effects(comp);
    if (this.chance(e.refuse)) return this.reject(call, "unavailable");
    if (this.role(comp) === "queue") return this.enqueue(call, e);
    const r = this.runtime(comp);
    const work: Work = {
      id: this.id("w"),
      comp,
      source: { kind: "call", call: call.id, attempt: call.attempt },
      correlationId: call.correlationId,
      op: call.op,
      key: call.key,
      startedAt: this.s.now,
      steps: [],
      next: 0,
      path: [...call.path, comp],
      busy: false,
      inCall: call.id,
    };
    const waitLimit =
      e.connections !== undefined
        ? 0
        : (this.componentConfig(comp)?.waitLimit ?? this.config.defaults.waitLimit);
    if (r.busy < this.capacity(comp, e)) {
      this.s.works[work.id] = work;
      this.startService(work);
    } else if (r.waiting.length < waitLimit) {
      this.s.works[work.id] = work;
      r.waiting.push(work.id);
      this.emit("call.queued", { ...this.callFields(call), value: r.waiting.length });
    } else this.reject(call, "rejected");
    this.refresh(comp);
  }

  private startService(work: Work, extraMs = 0): void {
    work.busy = true;
    this.runtime(work.comp).busy++;
    if (work.source.kind === "call") this.connected(work.source.call, work.source.attempt);
    this.after(extraMs + this.serviceTime(work.comp), { kind: "serviced", work: work.id });
  }

  private release(work: Work): void {
    if (!work.busy) return;
    work.busy = false;
    const r = this.runtime(work.comp);
    r.busy--;
    this.pump(work.comp);
  }

  private pump(comp: string): void {
    const r = this.runtime(comp);
    while (r.waiting.length > 0 && r.busy < this.capacity(comp)) {
      const next = this.s.works[r.waiting.shift()!];
      if (next) this.startService(next);
    }
  }

  private serviced(id: string): void {
    const work = this.s.works[id];
    if (!work) return;
    const e = this.effects(work.comp);
    if (this.chance(e.refuse)) work.failed = "unavailable";
    else if (this.chance(e.error)) work.failed = "error";
    if (work.failed !== undefined) return this.finishWork(work);
    const role = this.role(work.comp);
    if (role === "cache") return this.cacheAccess(work);
    if (role === "replica" && work.op !== "write") this.replicaRead(work);
    work.steps = this.plan(work);
    this.carryOut(work);
  }

  private finishWork(work: Work): void {
    const ok = work.failed === undefined;
    const source = work.source;
    if (source.kind === "branch") {
      delete this.s.works[work.id];
      return this.join(work, source.parent);
    }
    if (ok && this.role(work.comp) === "db" && work.op === "write") this.replicate(work);
    delete this.s.works[work.id];
    this.release(work);
    if (source.kind === "request") {
      delete this.s.requests[work.correlationId];
      this.emit("request.end", {
        source: work.comp,
        correlationId: work.correlationId,
        op: work.op,
        key: work.key,
        outcome: ok ? "ok" : "failed",
        durationMs: this.s.now - work.startedAt,
        ...(work.failed !== undefined ? { reason: work.failed } : {}),
      });
    } else if (source.kind === "call") {
      const caller = work.path[work.path.length - 2]!;
      const link =
        this.s.calls[source.call]?.link ??
        this.topology.links.find((l) => l.from === caller && l.to === work.comp)!.id;
      this.reply(
        {
          id: source.call,
          attempt: source.attempt,
          from: caller,
          to: work.comp,
          link,
          correlationId: work.correlationId,
          key: work.key,
        },
        ok,
        work.failed,
        {
          ...(work.hit !== undefined ? { hit: work.hit } : {}),
          ...(work.refresh ? { refresh: true } : {}),
        },
      );
    } else if (source.kind === "message") this.settle(work, source);
    this.feed(work.comp);
    this.refresh(work.comp);
  }

  // ---- queues -------------------------------------------------------------------------------

  private depth(q: QueueState): number {
    let d = 0;
    for (const lane of Object.values(q.lanes)) d = Math.max(d, lane.length);
    return d;
  }

  private enqueue(call: Call, e: Effects): void {
    const queue = call.to;
    if (this.chance(e.error)) return this.reject(call, "error");
    this.connected(call.id, call.attempt);
    const q = this.s.queues[queue]!;
    const cfg = this.queueConfig(queue);
    const message: Message = {
      id: this.id("m"),
      correlationId: call.correlationId,
      op: call.op,
      key: call.key,
      enqueuedAt: this.s.now,
      deliveries: 0,
      path: [...call.path, queue],
    };
    const fields = { source: call.from, target: queue, link: call.link, key: call.key };
    if (this.depth(q) >= cfg.capacity) {
      if (cfg.overflow === "reject") {
        this.emit("queue.reject", {
          ...fields,
          correlationId: call.correlationId,
          reason: "queue_full",
          value: this.depth(q),
        });
        this.reply(call, false, "queue_full");
        return this.refresh(queue);
      }
      if (cfg.overflow === "block") {
        this.emit("producer.blocked", { ...fields, correlationId: call.correlationId });
        q.blocked.push({ call: call.id, attempt: call.attempt, message });
        return this.refresh(queue);
      }
      if (cfg.overflow === "drop_newest") {
        this.emit("queue.drop", {
          ...fields,
          correlationId: call.correlationId,
          detail: "newest",
          value: this.depth(q),
        });
        this.reply(call, true);
        return this.refresh(queue);
      }
      for (const lane of Object.values(q.lanes))
        if (lane.length >= cfg.capacity) {
          const old = lane.shift()!;
          this.emit("queue.drop", {
            target: queue,
            correlationId: old.correlationId,
            detail: "oldest",
            value: lane.length,
          });
        }
    }
    this.push(queue, message, fields);
    this.reply(call, true);
    this.dispatch(queue);
  }

  private push(queue: string, message: Message, fields: EventFields): void {
    const q = this.s.queues[queue]!;
    for (const lane of Object.values(q.lanes)) lane.push({ ...message });
    this.emit("queue.enqueue", {
      ...fields,
      correlationId: message.correlationId,
      value: this.depth(q),
    });
    this.pressure(queue);
  }

  private pressure(queue: string): void {
    const q = this.s.queues[queue]!;
    const cfg = this.queueConfig(queue);
    const depth = this.depth(q);
    const high = Math.max(1, Math.ceil(cfg.capacity * cfg.highWatermark));
    if (!q.pressure && depth >= high) {
      q.pressure = true;
      this.emit("queue.backpressure", { target: queue, value: 1, detail: `depth ${depth}` });
    } else if (q.pressure && depth <= Math.floor(high / 2)) {
      q.pressure = false;
      this.emit("queue.backpressure", { target: queue, value: 0, detail: `depth ${depth}` });
    }
    this.refresh(queue);
  }

  private dispatch(queue: string): void {
    const q = this.s.queues[queue]!;
    const outs = this.topology.out.get(queue)!;
    if (outs.length === 0) return;
    const free = (l: SimLink): boolean => {
      const e = this.effects(l.to);
      return e.refuse < 1 && this.runtime(l.to).busy < this.capacity(l.to, e);
    };
    let sent = true;
    while (sent) {
      sent = false;
      for (const [laneName, lane] of Object.entries(q.lanes)) {
        if (lane.length === 0) continue;
        let link: SimLink | undefined;
        if (laneName !== "") link = outs.find((l) => l.to === laneName && free(l));
        else
          for (let i = 0; i < outs.length; i++) {
            const candidate = outs[(q.nextConsumer + i) % outs.length]!;
            if (!free(candidate)) continue;
            link = candidate;
            q.nextConsumer = (q.nextConsumer + i + 1) % outs.length;
            break;
          }
        if (!link) continue;
        this.deliver(queue, laneName, lane.shift()!, link);
        sent = true;
      }
      // space opened up: let blocked producers in
      const cfg = this.queueConfig(queue);
      while (q.blocked.length > 0 && this.depth(q) < cfg.capacity) {
        const waiting = q.blocked.shift()!;
        const call = this.s.calls[waiting.call];
        // a producer that gave up takes its message with it
        if (!call || !call.open || call.attempt !== waiting.attempt) continue;
        this.push(
          queue,
          { ...waiting.message, enqueuedAt: this.s.now },
          { source: call.from, target: queue, link: call.link, key: call.key },
        );
        this.reply(call, true);
        sent = true;
      }
    }
    this.pressure(queue);
  }

  private deliver(queue: string, lane: string, message: Message, link: SimLink): void {
    message.deliveries++;
    this.emit("queue.dispatch", {
      source: queue,
      target: link.to,
      link: link.id,
      correlationId: message.correlationId,
      attempt: message.deliveries,
      durationMs: this.s.now - message.enqueuedAt,
      value: this.depth(this.s.queues[queue]!),
    });
    const work: Work = {
      id: this.id("w"),
      comp: link.to,
      source: { kind: "message", queue, lane, message },
      correlationId: message.correlationId,
      op: "write",
      key: message.key,
      startedAt: this.s.now,
      steps: [],
      next: 0,
      path: [...message.path, link.to],
      busy: false,
    };
    this.s.works[work.id] = work;
    this.startService(work, this.netDelay());
    this.refresh(link.to);
  }

  private settle(work: Work, source: Extract<Work["source"], { kind: "message" }>): void {
    const { queue, lane, message } = source;
    const fields = {
      source: work.comp,
      target: queue,
      correlationId: work.correlationId,
      attempt: message.deliveries,
      durationMs: this.s.now - work.startedAt,
    };
    if (work.failed === undefined) this.emit("queue.ack", { ...fields, outcome: "ok" });
    else {
      this.emit("queue.ack", { ...fields, outcome: "failed", reason: work.failed });
      // a consumer that went away did not use up one of the message's deliveries
      if (work.failed === "unavailable") message.deliveries--;
      if (message.deliveries >= this.queueConfig(queue).maxDeliveries)
        this.emit("queue.dead_letter", fields);
      else {
        this.s.queues[queue]!.lanes[lane]!.unshift(message);
        this.emit("queue.redeliver", fields);
      }
    }
  }

  /** A worker may be free: offer it to every queue that feeds the component, taking turns. */
  private feed(comp: string): void {
    const queues = this.feeders.get(comp);
    if (!queues) return;
    const r = this.runtime(comp);
    const start = r.fed;
    r.fed = (start + 1) % queues.length;
    for (let i = 0; i < queues.length; i++) this.dispatch(queues[(start + i) % queues.length]!);
  }

  private dispatchAll(): void {
    for (const c of this.topology.components) if (c.role === "queue") this.dispatch(c.id);
  }

  // ---- cache --------------------------------------------------------------------------------

  private expiry(cfg: CacheConfig): number {
    const jitter = cfg.ttlJitterMs > 0 ? Math.round(this.rand("cache") * cfg.ttlJitterMs) : 0;
    return this.s.now + cfg.ttlMs + jitter;
  }

  private cacheEvent(type: SimEvent["type"], work: Work, extra: EventFields = {}): void {
    const caller = work.path[work.path.length - 2];
    this.emit(type, {
      ...(caller !== undefined ? { source: caller } : {}),
      target: work.comp,
      correlationId: work.correlationId,
      key: work.key,
      ...extra,
    });
  }

  private cacheAccess(work: Work): void {
    const cache = this.s.caches[work.comp]!;
    if (work.op === "set") {
      this.fill(work.comp, work.key, work);
      return this.finishWork(work);
    }
    if (work.op === "delete") {
      this.invalidate(work.comp, work.key);
      return this.finishWork(work);
    }
    if (work.op === "write") {
      this.invalidate(work.comp, work.key);
      work.steps = this.plan(work);
      return this.advance(work);
    }
    const cfg = this.cacheConfig(work.comp);
    const entry = cache.entries[work.key];
    const filling = cache.filling[work.key] ?? 0;
    const backend = this.topology.out
      .get(work.comp)!
      .find((l) => ["db", "replica"].includes(this.role(l.to)) && !work.path.includes(l.to));
    if (entry && entry.expiresAt > this.s.now) {
      this.cacheEvent("cache.hit", work);
      work.hit = true;
      return this.finishWork(work);
    }
    if (entry && cfg.mitigation === "stale_while_revalidate" && (!backend || filling > 0)) {
      this.cacheEvent("cache.stale_hit", work);
      work.hit = true;
      if (filling === 0) {
        // cache-aside: the caller refreshes while using the old value
        cache.filling[work.key] = 1;
        work.refresh = true;
      }
      return this.finishWork(work);
    }
    if (cfg.mitigation === "coalesce" && filling > 0) {
      this.cacheEvent("cache.coalesced", work);
      (cache.waiting[work.key] ??= []).push(work.id);
      return this.release(work);
    }
    // value: fetches of this key now in progress, this one included
    this.cacheEvent("cache.miss", work, { value: filling + 1 });
    cache.filling[work.key] = filling + 1;
    if (filling + 1 >= cfg.stampedeThreshold && !cache.stampeding[work.key]) {
      cache.stampeding[work.key] = true;
      this.cacheEvent("cache.stampede", work, { value: filling + 1 });
    }
    if (backend) {
      work.steps = [
        {
          kind: "call",
          link: backend.id,
          to: backend.to,
          op: "read",
          wait: true,
          releases: work.comp,
        },
      ];
      work.hit = true;
      return this.advance(work);
    }
    work.hit = false;
    this.finishWork(work);
  }

  private fill(comp: string, key: string, work?: Work): void {
    const cache = this.s.caches[comp]!;
    cache.entries[key] = { expiresAt: this.expiry(this.cacheConfig(comp)) };
    this.emit("cache.fill", {
      target: comp,
      key,
      ...(work ? { correlationId: work.correlationId } : {}),
    });
    this.releaseFill(comp, key);
  }

  /** One fetch of `key` ended: wake the lookups that waited for it. */
  private releaseFill(comp: string, key: string): void {
    const cache = own(this.s.caches, comp);
    if (!cache) return;
    const left = (cache.filling[key] ?? 0) - 1;
    if (left > 0) cache.filling[key] = left;
    else {
      delete cache.filling[key];
      delete cache.stampeding[key];
    }
    const waiting = cache.waiting[key];
    if (!waiting) return;
    delete cache.waiting[key];
    for (const id of waiting) {
      const work = this.s.works[id];
      // if the fetch failed, the first waiter tries itself and the rest wait for it
      if (work) this.cacheAccess(work);
    }
  }

  private invalidate(comp: string, key?: string): void {
    const cache = this.s.caches[comp]!;
    if (key === undefined) cache.entries = {};
    else delete cache.entries[key];
    this.emit("cache.invalidate", { target: comp, ...(key !== undefined ? { key } : {}) });
  }

  // ---- replication --------------------------------------------------------------------------

  private replicate(work: Work): void {
    const versions =
      own(this.s.primaries, work.comp) ??
      put<Record<string, number>>(this.s.primaries, work.comp, {});
    const version = (versions[work.key] ?? 0) + 1;
    versions[work.key] = version;
    for (const id of this.replicasOf.get(work.comp) ?? []) {
      const replica = this.s.replicas[id]!;
      const cfg = this.replicaConfig(id);
      const lag = cfg.lagMs + this.effects(id).addedLagMs;
      // changes are applied in the order they were made
      const applyAt = Math.max(this.s.now + lag, replica.lastApplyAt);
      replica.lastApplyAt = applyAt;
      replica.pending.push([work.key, version, this.s.now]);
      this.emit("replica.write", {
        source: work.comp,
        target: id,
        key: work.key,
        correlationId: work.correlationId,
      });
      this.at(applyAt, {
        kind: "replica_apply",
        replica: id,
        key: work.key,
        version,
        writtenAt: this.s.now,
      });
      this.after(cfg.staleAfterMs, { kind: "stale_check", replica: id });
    }
  }

  /** An outage without a duration refuses every call until the run ends. */
  private downForGood(comp: string): boolean {
    return this.runtime(comp).failures.some((a) => {
      const f = this.failureById.get(a.id)!;
      return f.type === "unavailable" && f.durationMs === undefined && (f.probability ?? 1) >= 1;
    });
  }

  private replicaApply(task: Extract<Task, { kind: "replica_apply" }>): void {
    if (this.effects(task.replica).refuse >= 1) {
      // after an outage with no end the write stays pending; retrying it could never succeed
      if (!this.downForGood(task.replica)) this.after(REPLICA_RETRY_MS, task);
      return;
    }
    const replica = this.s.replicas[task.replica]!;
    const i = replica.pending.findIndex((p) => p[0] === task.key && p[1] === task.version);
    if (i >= 0) replica.pending.splice(i, 1);
    replica.versions[task.key] = Math.max(replica.versions[task.key] ?? 0, task.version);
    this.emit("replica.apply", {
      target: task.replica,
      key: task.key,
      durationMs: this.s.now - task.writtenAt,
    });
    this.refresh(task.replica);
  }

  private replicaRead(work: Work): void {
    const replica = this.s.replicas[work.comp]!;
    const missing = replica.pending.find((p) => p[0] === work.key);
    const fields = {
      source: work.path[work.path.length - 2]!,
      target: work.comp,
      key: work.key,
      correlationId: work.correlationId,
    };
    this.emit("replica.read", fields);
    if (missing) this.emit("replica.stale_read", { ...fields, value: this.s.now - missing[2] });
  }

  // ---- failures -----------------------------------------------------------------------------

  private failureList(target: string): { id: string; recoveringFrom?: number }[] {
    return (
      own(this.s.components, target)?.failures ??
      own(this.s.linkFailures, target) ??
      put(this.s.linkFailures, target, [])
    );
  }

  private failureStart(id: string): void {
    const f = this.failureById.get(id)!;
    this.failureList(f.target).push({ id });
    this.emit("failure.start", { target: f.target, failureId: id, detail: f.type });
    if (f.durationMs !== undefined) this.after(f.durationMs, { kind: "failure_end", id });
    const comp = own(this.s.components, f.target);
    if (!comp) return;
    if (this.effects(f.target).refuse >= 1) {
      // calls waiting for a worker lose their connection
      for (const workId of comp.waiting.splice(0)) {
        const work = this.s.works[workId];
        if (!work) continue;
        work.failed = "unavailable";
        this.finishWork(work);
      }
    }
    this.refresh(f.target);
  }

  private failureEnd(id: string): void {
    const f = this.failureById.get(id)!;
    const active = this.failureList(f.target).find((a) => a.id === id);
    if (!active) return;
    this.emit("failure.end", { target: f.target, failureId: id, detail: f.type });
    if (f.recovery.mode === "gradual") {
      active.recoveringFrom = this.s.now;
      this.after(f.recovery.rampMs / 5, { kind: "recovery_step", id });
      if (own(this.s.components, f.target)) this.refresh(f.target);
      return;
    }
    this.removeFailure(f);
  }

  private recoveryStep(id: string): void {
    const f = this.failureById.get(id)!;
    const active = this.failureList(f.target).find((a) => a.id === id);
    if (!active || active.recoveringFrom === undefined) return;
    // a small tolerance: the ramp is walked in fifths
    if (this.s.now - active.recoveringFrom >= f.recovery.rampMs - 1e-6) {
      this.removeFailure(f);
      this.emit("recovery.end", { target: f.target, failureId: id });
      return;
    }
    this.after(f.recovery.rampMs / 5, { kind: "recovery_step", id });
    if (own(this.s.components, f.target)) {
      this.pump(f.target);
      this.refresh(f.target);
    }
    this.dispatchAll();
  }

  private removeFailure(f: FailureSpec): void {
    const list = this.failureList(f.target);
    const i = list.findIndex((a) => a.id === f.id);
    if (i >= 0) list.splice(i, 1);
    if (own(this.s.components, f.target)) {
      this.pump(f.target);
      this.refresh(f.target);
    }
    this.dispatchAll();
  }

  // ---- reading the run ----------------------------------------------------------------------

  /** The recorded history so far. Treat as read-only. */
  events(): readonly SimEvent[] {
    return this.s.history;
  }

  metrics(): SimulationMetrics {
    return summarizeMetrics(this.s.metrics, this.s.now);
  }

  componentState(id: string): ComponentState {
    return this.runtime(id).state;
  }

  get inFlightRequests(): number {
    return Object.keys(this.s.requests).length;
  }

  /** The present moment of the run, read from its state (not from the history). */
  view(): LiveView {
    const calls: LiveView["calls"] = Object.values(this.s.calls)
      .filter((c) => c.open)
      .map((c) => ({
        link: c.link,
        from: c.from,
        to: c.to,
        attempt: c.attempt,
        ...(c.repliedAt !== undefined
          ? { phase: "response" as const, since: c.repliedAt }
          : c.arrivedAt !== undefined
            ? { phase: "processing" as const, since: c.arrivedAt }
            : { phase: "request" as const, since: c.sentAt }),
      }));
    for (const w of Object.values(this.s.works)) {
      if (w.source.kind !== "message") continue;
      const from = w.source.queue;
      const link = this.topology.out.get(from)!.find((l) => l.to === w.comp)!.id;
      calls.push({
        link,
        from,
        to: w.comp,
        attempt: w.source.message.deliveries,
        phase: "processing",
        since: w.startedAt,
      });
    }
    return {
      now: this.s.now,
      inFlightRequests: this.inFlightRequests,
      calls,
      components: Object.fromEntries(
        this.topology.components.map((c) => {
          const r = this.runtime(c.id);
          const q = own(this.s.queues, c.id);
          return [
            c.id,
            {
              state: r.state,
              busy: r.busy,
              waiting: r.waiting.length,
              ...(q ? { depth: this.depth(q) } : {}),
            },
          ];
        }),
      ),
    };
  }

  /** The whole run state, serialised. `restore` continues from exactly this point. */
  snapshot(): string {
    return JSON.stringify({
      version: SNAPSHOT_VERSION,
      fingerprint: this.fingerprint,
      status: this.state,
      run: this.s,
    });
  }

  restore(snapshot: string): { ok: true } | { ok: false; errors: SimIssue[] } {
    const bad = (message: string): { ok: false; errors: SimIssue[] } => ({
      ok: false,
      errors: [{ code: "sim.snapshot_invalid", message }],
    });
    let data: { version?: unknown; fingerprint?: unknown; status?: unknown; run?: unknown };
    try {
      data = JSON.parse(snapshot) as typeof data;
    } catch {
      return bad("not JSON");
    }
    if (data?.version !== SNAPSHOT_VERSION) return bad("unknown snapshot version");
    if (data.fingerprint !== this.fingerprint)
      return bad("the snapshot belongs to another architecture or configuration");
    const run = data.run;
    if (!completeRun(run) || !STATUSES.includes(data.status as string))
      return bad("incomplete snapshot");
    const held = { s: this.s, state: this.state };
    this.reset();
    const fresh = JSON.parse(JSON.stringify(this.s)) as RunState;
    this.s = held.s;
    this.state = held.state;
    if (!matchesFresh(run, fresh)) return bad("incomplete snapshot");
    this.s = run;
    this.state = data.status as SimStatus;
    return { ok: true };
  }
}
