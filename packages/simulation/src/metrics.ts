/**
 * Metrics derived from recorded simulation events, and nothing else: every number here can be
 * traced back to events in the run's history (`events.ts`). Nothing is sampled, estimated or
 * invented.
 *
 * The accumulator is incremental (`observeEvent` is O(1) amortised and never re-scans history)
 * and is plain JSON (no Map, Set or class instances), so the kernel can snapshot it with
 * `JSON.stringify` and restore it with `JSON.parse`. `summarizeMetrics` is pure.
 *
 * Conventions:
 * - Percentiles use the nearest-rank method: sort the samples ascending; the p-th percentile is
 *   the value at 1-based rank `ceil(p / 100 * n)`. No interpolation, so every reported
 *   percentile is a latency that actually occurred.
 * - Latency samples kept for percentiles are capped at `MAX_SAMPLES` (200,000) per array. Beyond
 *   the cap, percentiles use the first 200,000 samples in recording order. Counts, averages and
 *   maxima stay exact (they are kept as running sums and maxima).
 * - Empty sets and zero denominators give `null`, never NaN or Infinity.
 * - Records keyed by component id iterate in insertion order of first appearance (JavaScript
 *   object order; integer-like ids sort first, as the language defines).
 * - Call-related per-component events are attributed with the convention `source = caller`,
 *   `target = callee` (also for `call.reply`). Per-component call counts, active attempts and the
 *   per-component series are about calls *toward* the component (`target`).
 * - An attempt is active from its `call.send` to the `call.complete` of the same `callId`.
 *   Attempts that were never sent (short circuits, bulkhead rejections) are never active.
 * - A series bucket's active level is the highest level during the bucket, including the level it
 *   was entered with; a bucket without changes carries the previous level over.
 */
import type { ComponentState, FailureReason, Role, SimEvent } from "./events.ts";

/** Samples kept per latency array for percentiles. */
export const MAX_SAMPLES = 200_000;
/** Most time-series buckets reported; wider buckets are used beyond it. */
export const MAX_BUCKETS = 600;
/** Circuit transitions listed in the summary. */
export const MAX_CIRCUIT_TRANSITIONS = 200;
/** Recovery-time entries listed in the summary. */
export const MAX_RECOVERY_ENTRIES = 50;

export interface MetricsOptions {
  /** Width of the time-series buckets, ms (default 1000). */
  bucketMs?: number;
  /** Components known at t = 0 (so components that never change state still report, and time-in-state starts at healthy). */
  components?: { id: string; role: Role }[];
}

// ---------------------------------------------------------------------------------------------
// Accumulator (plain JSON)

/** Running statistics of one latency series: exact count/sum/max plus capped samples. */
export interface SampleAcc {
  n: number;
  sum: number;
  max: number | null;
  /** First `MAX_SAMPLES` values in recording order. */
  values: number[];
}

export interface ComponentAcc {
  role: Role | null;
  state: string;
  /** Time of the last state transition (0 at start). */
  since: number;
  /** Time in each state up to `since`, ms. */
  timeInState: Record<string, number>;
  callsIn: number;
  rejected: number;
  failedReplies: number;
  completes: number;
  completesFailed: number;
  okLatency: SampleAcc;
  maxWaiting: number;
  timeouts: number;
  connectTimeouts: number;
  processingTimeouts: number;
  retries: number;
  active: number;
  peakActive: number;
  requestsStarted: number;
  requestsOk: number;
  requestsFailed: number;
}

export interface QueueAcc {
  enqueued: number;
  rejected: number;
  dropped: number;
  dispatched: number;
  acked: number;
  failedAcks: number;
  redelivered: number;
  deadLettered: number;
  producerBlocked: number;
  depth: number | null;
  maxDepth: number | null;
  lagSum: number;
  lagN: number;
  maxLag: number | null;
  backpressureEvents: number;
}

export interface CacheAcc {
  hits: number;
  misses: number;
  staleHits: number;
  coalesced: number;
  fills: number;
  invalidations: number;
  stampedes: number;
  maxStampede: number;
}

export interface ReplicaAcc {
  writes: number;
  applied: number;
  reads: number;
  staleReads: number;
  lagSum: number;
  lagN: number;
  maxLag: number | null;
  maxStaleByMs: number | null;
}

export interface BucketAcc {
  started: number;
  ok: number;
  failed: number;
  shed: number;
  retries: number;
  timeouts: number;
  maxQueueDepth: number | null;
  /** Latencies of successful requests ending in the bucket (capped at `MAX_SAMPLES`). */
  okLatencies: number[];
  /** Highest in-flight request level at a change in the bucket; null without changes. */
  activeMax: number | null;
  /** In-flight request level after the bucket's last change; null without changes. */
  activeEnd: number | null;
}

/** One component's share of a time bucket (calls toward it). */
export interface ComponentBucketAcc {
  ok: number;
  failed: number;
  timeouts: number;
  retries: number;
  activeMax: number | null;
  activeEnd: number | null;
  latencySum: number;
  latencyN: number;
}

export interface CircuitTransition {
  t: number;
  link: string | null;
  source: string | null;
  target: string | null;
  from: string;
  to: string;
}

export interface RecoveryEntry {
  failureId: string | null;
  target: string | null;
  /** Time of the `failure.end`. */
  endedAt: number;
  /** Time from `failure.end` to the first successful end of a request started at or after it. */
  recoveryMs: number | null;
}

/** Plain JSON-serialisable incremental state (no Map/Set/class instances). */
export interface MetricsAccumulator {
  version: 1;
  events: number;
  truncated: boolean;
  lastT: number;
  requests: {
    started: number;
    ok: number;
    failed: number;
    shed: number;
    byReason: Record<string, number>;
    okLatency: SampleAcc;
    failedLatencySum: number;
    failedLatencyN: number;
    /** correlationId -> request.start time, for requests that have not ended. */
    open: Record<string, number>;
    active: number;
    peakActive: number;
  };
  calls: {
    attempts: number;
    ok: number;
    failed: number;
    failedByReason: Record<string, number>;
    timeouts: number;
    connectTimeouts: number;
    processingTimeouts: number;
    retries: number;
    retryExhausted: number;
    shortCircuits: number;
    bulkheadRejections: number;
    late: number;
    lost: number;
  };
  /** callId -> target component of the attempt that was sent and has not completed. */
  openCalls: Record<string, string>;
  circuits: { transitions: number; opened: number; list: CircuitTransition[] };
  components: Record<string, ComponentAcc>;
  queues: Record<string, QueueAcc>;
  caches: Record<string, CacheAcc>;
  replicas: Record<string, ReplicaAcc>;
  failures: {
    injected: number;
    ended: number;
    recoveries: number;
    recoverySum: number;
    recoveryN: number;
    list: RecoveryEntry[];
    /** failure.end entries still waiting for a successful request, in time order, from `pendingHead`. */
    pending: { t: number; index: number }[];
    pendingHead: number;
  };
  series: {
    bucketMs: number;
    buckets: BucketAcc[];
    /** Per component, indexed like `buckets`; null where the component had no call events. */
    components: Record<string, (ComponentBucketAcc | null)[]>;
  };
}

// ---------------------------------------------------------------------------------------------
// Summary

export interface LatencyStats {
  avg: number | null;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
}

export interface ComponentMetrics {
  role?: Role;
  state: ComponentState;
  callsIn: number;
  rejected: number;
  failedReplies: number;
  errorRate: number | null;
  latency: { avg: number | null; p50: number | null; p95: number | null; p99: number | null };
  availability: number;
  timeInState: Partial<Record<ComponentState, number>>;
  maxWaiting: number;
  callsOk: number;
  callsFailed: number;
  /** All `call.timeout` events, including the connect and processing stage ones. */
  timeouts: number;
  connectTimeouts: number;
  processingTimeouts: number;
  retries: number;
  /** Successful calls per simulated second. */
  throughputPerSec: number | null;
  /** Attempts open toward the component. */
  active: number;
  peakActive: number;
  /** End-to-end requests entering at this component (entry components only). */
  requestsStarted: number;
  requestsOk: number;
  requestsFailed: number;
}

export interface QueueMetrics {
  enqueued: number;
  rejected: number;
  dropped: number;
  dispatched: number;
  /** Successful acks. */
  acked: number;
  failedAcks: number;
  redelivered: number;
  deadLettered: number;
  producerBlocked: number;
  depth: number | null;
  maxDepth: number | null;
  avgLagMs: number | null;
  maxLagMs: number | null;
  backpressureEvents: number;
  consumerThroughputPerSec: number | null;
}

export interface CacheMetrics {
  hits: number;
  misses: number;
  staleHits: number;
  coalesced: number;
  hitRatio: number | null;
  fills: number;
  invalidations: number;
  stampedes: number;
  maxStampede: number;
}

export interface ReplicaMetrics {
  writes: number;
  applied: number;
  reads: number;
  staleReads: number;
  staleReadRatio: number | null;
  avgLagMs: number | null;
  maxLagMs: number | null;
  maxStaleByMs: number | null;
}

export interface SeriesBucket {
  /** Bucket start, ms. */
  t: number;
  started: number;
  ok: number;
  failed: number;
  shed: number;
  retries: number;
  timeouts: number;
  p95: number | null;
  maxQueueDepth: number | null;
  /** Highest number of in-flight requests during the bucket. */
  activeRequests: number;
}

export interface ComponentSeriesBucket {
  ok: number;
  failed: number;
  timeouts: number;
  retries: number;
  /** Highest number of attempts open toward the component during the bucket. */
  active: number;
  /** Average latency of successful calls completing in the bucket. */
  avgLatencyMs: number | null;
}

export interface SimulationMetrics {
  elapsedMs: number;
  events: number;
  truncated: boolean;
  requests: {
    total: number;
    ok: number;
    failed: number;
    shed: number;
    inFlight: number;
    byReason: Partial<Record<FailureReason, number>>;
    successRate: number | null;
    throughputPerSec: number | null;
    latency: LatencyStats;
    failedLatency: { avg: number | null };
  };
  calls: {
    attempts: number;
    ok: number;
    failed: number;
    failedByReason: Partial<Record<FailureReason, number>>;
    timeouts: number;
    connectTimeouts: number;
    processingTimeouts: number;
    retries: number;
    retryExhausted: number;
    shortCircuits: number;
    bulkheadRejections: number;
    late: number;
    lost: number;
  };
  /** End-to-end requests; shed requests are never active. */
  active: { current: number; peak: number; completed: number; failed: number };
  circuits: { transitions: number; opened: number; list: CircuitTransition[] };
  components: Record<string, ComponentMetrics>;
  queues: Record<string, QueueMetrics>;
  caches: Record<string, CacheMetrics>;
  replicas: Record<string, ReplicaMetrics>;
  failures: {
    injected: number;
    ended: number;
    recoveries: number;
    recoveryTimeMs: { avg: number | null; list: RecoveryEntry[] };
  };
  series: { bucketMs: number; buckets: SeriesBucket[] };
  /** Per component, aligned with `series.buckets`; components without calls are omitted. */
  componentSeries: Record<string, ComponentSeriesBucket[]>;
}

// ---------------------------------------------------------------------------------------------
// Helpers

/** Own-property read (ids come from user data; never touch the prototype chain). */
function own<T>(rec: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

/** Own-property write that is safe for any key, including `__proto__`. */
function put<T>(rec: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(rec, key, { value, writable: true, enumerable: true, configurable: true });
}

function inc(rec: Record<string, number>, key: string, by = 1): void {
  put(rec, key, (own(rec, key) ?? 0) + by);
}

function maxOf(a: number | null, b: number): number {
  return a === null || b > a ? b : a;
}

function ratio(num: number, den: number): number | null {
  return den > 0 ? num / den : null;
}

function finite(v: number | undefined): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function newSamples(): SampleAcc {
  return { n: 0, sum: 0, max: null, values: [] };
}

function addSample(s: SampleAcc, v: number): void {
  s.n += 1;
  s.sum += v;
  s.max = maxOf(s.max, v);
  if (s.values.length < MAX_SAMPLES) s.values.push(v);
}

/** Nearest-rank percentile of ascending-sorted values (see the module comment). */
function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] ?? null;
}

function sortedCopy(values: readonly number[]): number[] {
  return [...values].sort((x, y) => x - y);
}

function component(acc: MetricsAccumulator, id: string | undefined): ComponentAcc | undefined {
  if (id === undefined) return undefined;
  let c = own(acc.components, id);
  if (!c) {
    c = {
      role: null,
      state: "healthy",
      since: 0,
      timeInState: {},
      callsIn: 0,
      rejected: 0,
      failedReplies: 0,
      completes: 0,
      completesFailed: 0,
      okLatency: newSamples(),
      maxWaiting: 0,
      timeouts: 0,
      connectTimeouts: 0,
      processingTimeouts: 0,
      retries: 0,
      active: 0,
      peakActive: 0,
      requestsStarted: 0,
      requestsOk: 0,
      requestsFailed: 0,
    };
    put(acc.components, id, c);
  }
  return c;
}

function queue(acc: MetricsAccumulator, id: string | undefined): QueueAcc | undefined {
  if (id === undefined) return undefined;
  let q = own(acc.queues, id);
  if (!q) {
    q = {
      enqueued: 0,
      rejected: 0,
      dropped: 0,
      dispatched: 0,
      acked: 0,
      failedAcks: 0,
      redelivered: 0,
      deadLettered: 0,
      producerBlocked: 0,
      depth: null,
      maxDepth: null,
      lagSum: 0,
      lagN: 0,
      maxLag: null,
      backpressureEvents: 0,
    };
    put(acc.queues, id, q);
  }
  return q;
}

function cache(acc: MetricsAccumulator, id: string | undefined): CacheAcc | undefined {
  if (id === undefined) return undefined;
  let c = own(acc.caches, id);
  if (!c) {
    c = {
      hits: 0,
      misses: 0,
      staleHits: 0,
      coalesced: 0,
      fills: 0,
      invalidations: 0,
      stampedes: 0,
      maxStampede: 0,
    };
    put(acc.caches, id, c);
  }
  return c;
}

function replica(acc: MetricsAccumulator, id: string | undefined): ReplicaAcc | undefined {
  if (id === undefined) return undefined;
  let r = own(acc.replicas, id);
  if (!r) {
    r = {
      writes: 0,
      applied: 0,
      reads: 0,
      staleReads: 0,
      lagSum: 0,
      lagN: 0,
      maxLag: null,
      maxStaleByMs: null,
    };
    put(acc.replicas, id, r);
  }
  return r;
}

function emptyBucket(): BucketAcc {
  return {
    started: 0,
    ok: 0,
    failed: 0,
    shed: 0,
    retries: 0,
    timeouts: 0,
    maxQueueDepth: null,
    okLatencies: [],
    activeMax: null,
    activeEnd: null,
  };
}

function mergeBuckets(a: BucketAcc | undefined, b: BucketAcc | undefined): BucketAcc {
  const out = emptyBucket();
  for (const x of [a, b]) {
    if (!x) continue;
    out.started += x.started;
    out.ok += x.ok;
    out.failed += x.failed;
    out.shed += x.shed;
    out.retries += x.retries;
    out.timeouts += x.timeouts;
    if (x.maxQueueDepth !== null) out.maxQueueDepth = maxOf(out.maxQueueDepth, x.maxQueueDepth);
    for (const v of x.okLatencies) {
      if (out.okLatencies.length >= MAX_SAMPLES) break;
      out.okLatencies.push(v);
    }
    if (x.activeMax !== null) out.activeMax = maxOf(out.activeMax, x.activeMax);
    if (x.activeEnd !== null) out.activeEnd = x.activeEnd;
  }
  return out;
}

function emptyComponentBucket(): ComponentBucketAcc {
  return {
    ok: 0,
    failed: 0,
    timeouts: 0,
    retries: 0,
    activeMax: null,
    activeEnd: null,
    latencySum: 0,
    latencyN: 0,
  };
}

/** `a` precedes `b` in time. */
function mergeComponentBuckets(
  a: ComponentBucketAcc | null | undefined,
  b: ComponentBucketAcc | null | undefined,
): ComponentBucketAcc | null {
  if (!a && !b) return null;
  const out = emptyComponentBucket();
  for (const x of [a, b]) {
    if (!x) continue;
    out.ok += x.ok;
    out.failed += x.failed;
    out.timeouts += x.timeouts;
    out.retries += x.retries;
    out.latencySum += x.latencySum;
    out.latencyN += x.latencyN;
    if (x.activeMax !== null) out.activeMax = maxOf(out.activeMax, x.activeMax);
    if (x.activeEnd !== null) out.activeEnd = x.activeEnd;
  }
  return out;
}

function widenComponents(
  series: Record<string, (ComponentBucketAcc | null)[]>,
): Record<string, (ComponentBucketAcc | null)[]> {
  const out: Record<string, (ComponentBucketAcc | null)[]> = {};
  for (const [id, list] of Object.entries(series)) {
    const next: (ComponentBucketAcc | null)[] = [];
    for (let i = 0; i < list.length; i += 2) next.push(mergeComponentBuckets(list[i], list[i + 1]));
    put(out, id, next);
  }
  return out;
}

/** Halve the bucket count by doubling the width (pairs 2i and 2i+1 merge into i). */
function widen(buckets: readonly BucketAcc[]): BucketAcc[] {
  const out: BucketAcc[] = [];
  for (let i = 0; i < buckets.length; i += 2) out.push(mergeBuckets(buckets[i], buckets[i + 1]));
  return out;
}

/**
 * Bucket for time `t`, widening the accumulator's buckets (doubling `bucketMs`) when `t` lies
 * beyond `MAX_BUCKETS` buckets. A time exactly at the end of the last bucket stays in it.
 */
function bucketAt(acc: MetricsAccumulator, t: number): BucketAcc {
  const s = acc.series;
  const time = Math.max(0, t);
  while (time > MAX_BUCKETS * s.bucketMs) {
    s.bucketMs *= 2;
    s.buckets = widen(s.buckets);
    s.components = widenComponents(s.components);
  }
  const index = Math.min(Math.floor(time / s.bucketMs), MAX_BUCKETS - 1);
  while (s.buckets.length <= index) s.buckets.push(emptyBucket());
  return s.buckets[index] as BucketAcc;
}

/** The component's bucket for time `t` (widens first, like `bucketAt`). */
function componentBucketAt(acc: MetricsAccumulator, id: string, t: number): ComponentBucketAcc {
  bucketAt(acc, t);
  const s = acc.series;
  const index = Math.min(Math.floor(Math.max(0, t) / s.bucketMs), MAX_BUCKETS - 1);
  let list = own(s.components, id);
  if (!list) {
    list = [];
    put(s.components, id, list);
  }
  while (list.length <= index) list.push(null);
  return (list[index] ??= emptyComponentBucket());
}

/** Record an active-level change from `before` to `after` in a bucket. */
function level(b: BucketAcc | ComponentBucketAcc, before: number, after: number): void {
  b.activeMax = maxOf(b.activeMax, Math.max(before, after));
  b.activeEnd = after;
}

function requestLevel(acc: MetricsAccumulator, b: BucketAcc, delta: 1 | -1): void {
  const r = acc.requests;
  const before = r.active;
  r.active = Math.max(0, before + delta);
  r.peakActive = Math.max(r.peakActive, r.active);
  level(b, before, r.active);
}

function attemptLevel(acc: MetricsAccumulator, id: string, t: number, delta: 1 | -1): void {
  const c = component(acc, id) as ComponentAcc;
  const before = c.active;
  c.active = Math.max(0, before + delta);
  c.peakActive = Math.max(c.peakActive, c.active);
  level(componentBucketAt(acc, id, t), before, c.active);
}

function recordDepth(acc: MetricsAccumulator, q: QueueAcc | undefined, ev: SimEvent): void {
  if (!finite(ev.value)) return;
  if (q) {
    q.depth = ev.value;
    q.maxDepth = maxOf(q.maxDepth, ev.value);
  }
  const b = bucketAt(acc, ev.t);
  b.maxQueueDepth = maxOf(b.maxQueueDepth, ev.value);
}

// ---------------------------------------------------------------------------------------------
// API

export function createMetrics(options: MetricsOptions = {}): MetricsAccumulator {
  const bucketMs = finite(options.bucketMs) && options.bucketMs > 0 ? options.bucketMs : 1000;
  const acc: MetricsAccumulator = {
    version: 1,
    events: 0,
    truncated: false,
    lastT: 0,
    requests: {
      started: 0,
      ok: 0,
      failed: 0,
      shed: 0,
      byReason: {},
      okLatency: newSamples(),
      failedLatencySum: 0,
      failedLatencyN: 0,
      open: {},
      active: 0,
      peakActive: 0,
    },
    calls: {
      attempts: 0,
      ok: 0,
      failed: 0,
      failedByReason: {},
      timeouts: 0,
      connectTimeouts: 0,
      processingTimeouts: 0,
      retries: 0,
      retryExhausted: 0,
      shortCircuits: 0,
      bulkheadRejections: 0,
      late: 0,
      lost: 0,
    },
    openCalls: {},
    circuits: { transitions: 0, opened: 0, list: [] },
    components: {},
    queues: {},
    caches: {},
    replicas: {},
    failures: {
      injected: 0,
      ended: 0,
      recoveries: 0,
      recoverySum: 0,
      recoveryN: 0,
      list: [],
      pending: [],
      pendingHead: 0,
    },
    series: { bucketMs, buckets: [], components: {} },
  };
  for (const c of options.components ?? []) {
    const entry = component(acc, c.id);
    if (entry) entry.role = c.role;
  }
  return acc;
}

/** Feed one event (events arrive in seq order). O(1) amortised; never re-scans history. */
export function observeEvent(acc: MetricsAccumulator, ev: SimEvent): void {
  acc.events += 1;
  if (finite(ev.t)) acc.lastT = Math.max(acc.lastT, ev.t);
  const failed = ev.outcome === "failed";

  switch (ev.type) {
    // ---- requests
    case "request.start": {
      acc.requests.started += 1;
      const b = bucketAt(acc, ev.t);
      b.started += 1;
      requestLevel(acc, b, 1);
      const c = component(acc, ev.source);
      if (c) c.requestsStarted += 1;
      if (ev.correlationId !== undefined) put(acc.requests.open, ev.correlationId, ev.t);
      break;
    }
    case "request.end": {
      const r = acc.requests;
      const b = bucketAt(acc, ev.t);
      requestLevel(acc, b, -1);
      const c = component(acc, ev.source);
      if (c) {
        if (failed) c.requestsFailed += 1;
        else c.requestsOk += 1;
      }
      let startedAt: number | undefined;
      if (ev.correlationId !== undefined) {
        startedAt = own(r.open, ev.correlationId);
        if (startedAt !== undefined) delete r.open[ev.correlationId];
      }
      if (failed) {
        r.failed += 1;
        b.failed += 1;
        if (ev.reason !== undefined) inc(r.byReason, ev.reason);
        if (finite(ev.durationMs)) {
          r.failedLatencySum += ev.durationMs;
          r.failedLatencyN += 1;
        }
      } else {
        r.ok += 1;
        b.ok += 1;
        if (finite(ev.durationMs)) {
          addSample(r.okLatency, ev.durationMs);
          if (b.okLatencies.length < MAX_SAMPLES) b.okLatencies.push(ev.durationMs);
        }
        if (startedAt !== undefined) resolveRecoveries(acc, startedAt, ev.t);
      }
      break;
    }
    case "request.shed":
      acc.requests.shed += 1;
      bucketAt(acc, ev.t).shed += 1;
      break;

    // ---- calls
    case "call.send":
      acc.calls.attempts += 1;
      component(acc, ev.source);
      component(acc, ev.target);
      if (
        ev.target !== undefined &&
        ev.callId !== undefined &&
        own(acc.openCalls, ev.callId) === undefined
      ) {
        put(acc.openCalls, ev.callId, ev.target);
        attemptLevel(acc, ev.target, ev.t, 1);
      }
      break;
    case "call.arrive": {
      const c = component(acc, ev.target);
      if (c) c.callsIn += 1;
      break;
    }
    case "call.queued": {
      const c = component(acc, ev.target);
      if (c && finite(ev.value)) c.maxWaiting = Math.max(c.maxWaiting, ev.value);
      break;
    }
    case "call.rejected": {
      const c = component(acc, ev.target);
      if (c) c.rejected += 1;
      break;
    }
    case "call.reply": {
      // a reply travels from the callee (source) back to the caller (target)
      const c = component(acc, ev.source);
      if (c && failed) c.failedReplies += 1;
      break;
    }
    case "call.complete": {
      const c = component(acc, ev.target);
      if (c) c.completes += 1;
      if (failed) {
        acc.calls.failed += 1;
        if (ev.reason !== undefined) inc(acc.calls.failedByReason, ev.reason);
        if (c) c.completesFailed += 1;
      } else {
        acc.calls.ok += 1;
        if (c && finite(ev.durationMs)) addSample(c.okLatency, ev.durationMs);
      }
      if (ev.target !== undefined) {
        const b = componentBucketAt(acc, ev.target, ev.t);
        if (failed) b.failed += 1;
        else {
          b.ok += 1;
          if (finite(ev.durationMs)) {
            b.latencySum += ev.durationMs;
            b.latencyN += 1;
          }
        }
      }
      const openTarget = ev.callId === undefined ? undefined : own(acc.openCalls, ev.callId);
      if (openTarget !== undefined) {
        delete acc.openCalls[ev.callId as string];
        attemptLevel(acc, openTarget, ev.t, -1);
      }
      break;
    }
    case "call.timeout": {
      acc.calls.timeouts += 1;
      bucketAt(acc, ev.t).timeouts += 1;
      if (ev.stage === "connect") acc.calls.connectTimeouts += 1;
      else if (ev.stage === "processing") acc.calls.processingTimeouts += 1;
      const c = component(acc, ev.target);
      if (c) {
        c.timeouts += 1;
        if (ev.stage === "connect") c.connectTimeouts += 1;
        else if (ev.stage === "processing") c.processingTimeouts += 1;
        componentBucketAt(acc, ev.target as string, ev.t).timeouts += 1;
      }
      break;
    }
    case "call.late":
      acc.calls.late += 1;
      break;
    case "call.lost":
      acc.calls.lost += 1;
      break;

    // ---- resilience
    case "retry.scheduled": {
      acc.calls.retries += 1;
      bucketAt(acc, ev.t).retries += 1;
      const c = component(acc, ev.target);
      if (c) {
        c.retries += 1;
        componentBucketAt(acc, ev.target as string, ev.t).retries += 1;
      }
      break;
    }
    case "retry.exhausted":
      acc.calls.retryExhausted += 1;
      break;
    case "circuit.transition": {
      const cs = acc.circuits;
      cs.transitions += 1;
      if (ev.to === "open") cs.opened += 1;
      if (cs.list.length < MAX_CIRCUIT_TRANSITIONS) {
        cs.list.push({
          t: ev.t,
          link: ev.link ?? null,
          source: ev.source ?? null,
          target: ev.target ?? null,
          from: ev.from ?? "",
          to: ev.to ?? "",
        });
      }
      break;
    }
    case "circuit.short_circuit":
      acc.calls.attempts += 1;
      acc.calls.shortCircuits += 1;
      break;
    case "bulkhead.rejected":
      acc.calls.attempts += 1;
      acc.calls.bulkheadRejections += 1;
      break;

    // ---- component health
    case "component.state": {
      const c = component(acc, ev.source);
      if (c && ev.to !== undefined) {
        const at = Math.max(c.since, ev.t);
        inc(c.timeInState, c.state, at - c.since);
        c.state = ev.to;
        c.since = at;
      }
      break;
    }
    case "failure.start":
      acc.failures.injected += 1;
      component(acc, ev.target);
      break;
    case "failure.end": {
      const f = acc.failures;
      f.ended += 1;
      component(acc, ev.target);
      let index = -1;
      if (f.list.length < MAX_RECOVERY_ENTRIES) {
        index = f.list.length;
        f.list.push({
          failureId: ev.failureId ?? null,
          target: ev.target ?? null,
          endedAt: ev.t,
          recoveryMs: null,
        });
      }
      f.pending.push({ t: ev.t, index });
      break;
    }
    case "recovery.end":
      acc.failures.recoveries += 1;
      break;

    // ---- queues
    case "queue.enqueue": {
      const q = queue(acc, ev.target ?? ev.source);
      if (q) q.enqueued += 1;
      recordDepth(acc, q, ev);
      break;
    }
    case "queue.reject": {
      const q = queue(acc, ev.target ?? ev.source);
      if (q) q.rejected += 1;
      recordDepth(acc, q, ev);
      break;
    }
    case "queue.drop": {
      const q = queue(acc, ev.target ?? ev.source);
      if (q) q.dropped += 1;
      break;
    }
    case "queue.dispatch": {
      const q = queue(acc, ev.source ?? ev.target);
      if (q) {
        q.dispatched += 1;
        if (finite(ev.durationMs)) {
          q.lagSum += ev.durationMs;
          q.lagN += 1;
          q.maxLag = maxOf(q.maxLag, ev.durationMs);
        }
      }
      recordDepth(acc, q, ev);
      break;
    }
    case "queue.ack": {
      const q = queue(acc, ev.target ?? ev.source);
      if (q) {
        if (failed) q.failedAcks += 1;
        else q.acked += 1;
      }
      break;
    }
    case "queue.redeliver": {
      const q = queue(acc, ev.target ?? ev.source);
      if (q) q.redelivered += 1;
      break;
    }
    case "queue.dead_letter": {
      const q = queue(acc, ev.target ?? ev.source);
      if (q) q.deadLettered += 1;
      break;
    }
    case "queue.backpressure": {
      const q = queue(acc, ev.target ?? ev.source);
      if (q && ev.value === 1) q.backpressureEvents += 1;
      break;
    }
    case "producer.blocked": {
      const q = queue(acc, ev.target);
      if (q) q.producerBlocked += 1;
      break;
    }

    // ---- cache
    case "cache.hit": {
      const c = cache(acc, ev.target);
      if (c) c.hits += 1;
      break;
    }
    case "cache.miss": {
      const c = cache(acc, ev.target);
      if (c) {
        c.misses += 1;
        // value: concurrent backend fetches of the key, the peak a stampede reaches
        if (finite(ev.value)) c.maxStampede = Math.max(c.maxStampede, ev.value);
      }
      break;
    }
    case "cache.stale_hit": {
      const c = cache(acc, ev.target);
      if (c) c.staleHits += 1;
      break;
    }
    case "cache.coalesced": {
      const c = cache(acc, ev.target);
      if (c) c.coalesced += 1;
      break;
    }
    case "cache.fill": {
      const c = cache(acc, ev.target);
      if (c) c.fills += 1;
      break;
    }
    case "cache.invalidate": {
      const c = cache(acc, ev.target);
      if (c) c.invalidations += 1;
      break;
    }
    case "cache.stampede": {
      const c = cache(acc, ev.target);
      if (c) {
        c.stampedes += 1;
        if (finite(ev.value)) c.maxStampede = Math.max(c.maxStampede, ev.value);
      }
      break;
    }

    // ---- replication
    case "replica.write": {
      const r = replica(acc, ev.target);
      if (r) r.writes += 1;
      break;
    }
    case "replica.apply": {
      const r = replica(acc, ev.target);
      if (r) {
        r.applied += 1;
        if (finite(ev.durationMs)) {
          r.lagSum += ev.durationMs;
          r.lagN += 1;
          r.maxLag = maxOf(r.maxLag, ev.durationMs);
        }
      }
      break;
    }
    case "replica.read": {
      const r = replica(acc, ev.target);
      if (r) r.reads += 1;
      break;
    }
    case "replica.stale_read": {
      const r = replica(acc, ev.target);
      if (r) {
        r.staleReads += 1;
        if (finite(ev.value)) r.maxStaleByMs = maxOf(r.maxStaleByMs, ev.value);
      }
      break;
    }

    case "sim.limit":
      acc.truncated = true;
      break;
  }
}

/**
 * A successful request that started at `startedAt` and ended at `endedAt` resolves every pending
 * `failure.end` at or before `startedAt`. Pending entries are in time order, so this pops from
 * the front; each entry is resolved once (amortised O(1)).
 */
function resolveRecoveries(acc: MetricsAccumulator, startedAt: number, endedAt: number): void {
  const f = acc.failures;
  while (f.pendingHead < f.pending.length) {
    const p = f.pending[f.pendingHead] as { t: number; index: number };
    if (p.t > startedAt) break;
    const ms = endedAt - p.t;
    f.recoverySum += ms;
    f.recoveryN += 1;
    const entry = f.list[p.index];
    if (entry) entry.recoveryMs = ms;
    f.pendingHead += 1;
  }
  if (f.pendingHead > 64 && f.pendingHead * 2 > f.pending.length) {
    f.pending = f.pending.slice(f.pendingHead);
    f.pendingHead = 0;
  }
}

/** Summary as of simulation time `atMs` (expected to be >= the last observed event time). Pure. */
export function summarizeMetrics(acc: MetricsAccumulator, atMs: number): SimulationMetrics {
  const elapsedMs = finite(atMs) && atMs > 0 ? atMs : 0;
  const seconds = elapsedMs / 1000;
  const r = acc.requests;

  const okSorted = sortedCopy(r.okLatency.values);
  const byReason: Partial<Record<FailureReason, number>> = {};
  for (const [k, v] of Object.entries(r.byReason)) put(byReason, k, v);
  const failedByReason: Partial<Record<FailureReason, number>> = {};
  for (const [k, v] of Object.entries(acc.calls.failedByReason)) put(failedByReason, k, v);

  const components: Record<string, ComponentMetrics> = {};
  for (const [id, c] of Object.entries(acc.components)) {
    const timeInState: Record<string, number> = {};
    for (const [s, ms] of Object.entries(c.timeInState)) put(timeInState, s, ms);
    inc(timeInState, c.state, Math.max(0, elapsedMs - c.since));
    const unavailable = own(timeInState, "unavailable") ?? 0;
    const availability =
      elapsedMs > 0
        ? Math.min(1, Math.max(0, 1 - unavailable / elapsedMs))
        : c.state === "unavailable"
          ? 0
          : 1;
    const lat = sortedCopy(c.okLatency.values);
    const m: ComponentMetrics = {
      state: c.state as ComponentState,
      callsIn: c.callsIn,
      rejected: c.rejected,
      failedReplies: c.failedReplies,
      errorRate: ratio(c.completesFailed, c.completes),
      latency: {
        avg: ratio(c.okLatency.sum, c.okLatency.n),
        p50: percentile(lat, 50),
        p95: percentile(lat, 95),
        p99: percentile(lat, 99),
      },
      availability,
      timeInState: timeInState as Partial<Record<ComponentState, number>>,
      maxWaiting: c.maxWaiting,
      callsOk: c.completes - c.completesFailed,
      callsFailed: c.completesFailed,
      timeouts: c.timeouts,
      connectTimeouts: c.connectTimeouts,
      processingTimeouts: c.processingTimeouts,
      retries: c.retries,
      throughputPerSec: ratio(c.completes - c.completesFailed, seconds),
      active: c.active,
      peakActive: c.peakActive,
      requestsStarted: c.requestsStarted,
      requestsOk: c.requestsOk,
      requestsFailed: c.requestsFailed,
    };
    if (c.role !== null) m.role = c.role;
    put(components, id, m);
  }

  const queues: Record<string, QueueMetrics> = {};
  for (const [id, q] of Object.entries(acc.queues)) {
    put(queues, id, {
      enqueued: q.enqueued,
      rejected: q.rejected,
      dropped: q.dropped,
      dispatched: q.dispatched,
      acked: q.acked,
      failedAcks: q.failedAcks,
      redelivered: q.redelivered,
      deadLettered: q.deadLettered,
      producerBlocked: q.producerBlocked,
      depth: q.depth,
      maxDepth: q.maxDepth,
      avgLagMs: ratio(q.lagSum, q.lagN),
      maxLagMs: q.maxLag,
      backpressureEvents: q.backpressureEvents,
      consumerThroughputPerSec: ratio(q.acked, seconds),
    });
  }

  const caches: Record<string, CacheMetrics> = {};
  for (const [id, c] of Object.entries(acc.caches)) {
    const served = c.hits + c.staleHits;
    put(caches, id, {
      hits: c.hits,
      misses: c.misses,
      staleHits: c.staleHits,
      coalesced: c.coalesced,
      hitRatio: ratio(served, served + c.misses + c.coalesced),
      fills: c.fills,
      invalidations: c.invalidations,
      stampedes: c.stampedes,
      maxStampede: c.maxStampede,
    });
  }

  const replicas: Record<string, ReplicaMetrics> = {};
  for (const [id, rp] of Object.entries(acc.replicas)) {
    put(replicas, id, {
      writes: rp.writes,
      applied: rp.applied,
      reads: rp.reads,
      staleReads: rp.staleReads,
      staleReadRatio: ratio(rp.staleReads, rp.reads),
      avgLagMs: ratio(rp.lagSum, rp.lagN),
      maxLagMs: rp.maxLag,
      maxStaleByMs: rp.maxStaleByMs,
    });
  }

  const { series, componentSeries } = summarizeSeries(acc, elapsedMs);

  return {
    elapsedMs,
    events: acc.events,
    truncated: acc.truncated,
    requests: {
      total: r.started,
      ok: r.ok,
      failed: r.failed,
      shed: r.shed,
      inFlight: Math.max(0, r.started - r.ok - r.failed),
      byReason,
      successRate: ratio(r.ok, r.ok + r.failed),
      throughputPerSec: ratio(r.ok, seconds),
      latency: {
        avg: ratio(r.okLatency.sum, r.okLatency.n),
        p50: percentile(okSorted, 50),
        p95: percentile(okSorted, 95),
        p99: percentile(okSorted, 99),
        max: r.okLatency.max,
      },
      failedLatency: { avg: ratio(r.failedLatencySum, r.failedLatencyN) },
    },
    calls: { ...acc.calls, failedByReason },
    active: { current: r.active, peak: r.peakActive, completed: r.ok, failed: r.failed },
    circuits: {
      transitions: acc.circuits.transitions,
      opened: acc.circuits.opened,
      list: acc.circuits.list.map((x) => ({ ...x })),
    },
    components,
    queues,
    caches,
    replicas,
    failures: {
      injected: acc.failures.injected,
      ended: acc.failures.ended,
      recoveries: acc.failures.recoveries,
      recoveryTimeMs: {
        avg: ratio(acc.failures.recoverySum, acc.failures.recoveryN),
        list: acc.failures.list.map((x) => ({ ...x })),
      },
    },
    series,
    componentSeries,
  };
}

/**
 * Buckets from 0 to `atMs`: `max(1, ceil(atMs / bucketMs))` of them, doubling `bucketMs` until
 * at most `MAX_BUCKETS` are needed. Events after the last bucket (only when `atMs` is earlier than
 * the last observed event) are folded into the last bucket.
 */
function summarizeSeries(
  acc: MetricsAccumulator,
  atMs: number,
): {
  series: { bucketMs: number; buckets: SeriesBucket[] };
  componentSeries: Record<string, ComponentSeriesBucket[]>;
} {
  let components = acc.series.components;
  let bucketMs = acc.series.bucketMs;
  let buckets: readonly BucketAcc[] = acc.series.buckets;
  const needed = (): number => Math.max(1, Math.ceil(atMs / bucketMs));
  while (needed() > MAX_BUCKETS) {
    bucketMs *= 2;
    buckets = widen(buckets);
    components = widenComponents(components);
  }
  const count = needed();
  let tail: BucketAcc | undefined;
  for (let i = count; i < buckets.length; i++) tail = mergeBuckets(tail, buckets[i]);
  const out: SeriesBucket[] = [];
  let active = 0;
  for (let i = 0; i < count; i++) {
    let b = buckets[i];
    if (i === count - 1 && tail) b = mergeBuckets(b, tail);
    out.push({
      t: i * bucketMs,
      started: b?.started ?? 0,
      ok: b?.ok ?? 0,
      failed: b?.failed ?? 0,
      shed: b?.shed ?? 0,
      retries: b?.retries ?? 0,
      timeouts: b?.timeouts ?? 0,
      p95: b ? percentile(sortedCopy(b.okLatencies), 95) : null,
      maxQueueDepth: b?.maxQueueDepth ?? null,
      activeRequests: b?.activeMax ?? active,
    });
    active = b?.activeEnd ?? active;
  }

  const componentSeries: Record<string, ComponentSeriesBucket[]> = {};
  for (const [id, list] of Object.entries(components)) {
    let open = 0;
    const row: ComponentSeriesBucket[] = [];
    for (let i = 0; i < count; i++) {
      let b = list[i];
      if (i === count - 1)
        for (let j = count; j < list.length; j++) b = mergeComponentBuckets(b, list[j]);
      row.push({
        ok: b?.ok ?? 0,
        failed: b?.failed ?? 0,
        timeouts: b?.timeouts ?? 0,
        retries: b?.retries ?? 0,
        active: b?.activeMax ?? open,
        avgLatencyMs: b ? ratio(b.latencySum, b.latencyN) : null,
      });
      open = b?.activeEnd ?? open;
    }
    put(componentSeries, id, row);
  }
  return { series: { bucketMs, buckets: out }, componentSeries };
}

/** Replay `events` (optionally only those with t <= untilMs) and summarise at untilMs ?? last event t. */
export function computeMetrics(
  events: readonly SimEvent[],
  options: MetricsOptions & { untilMs?: number } = {},
): SimulationMetrics {
  const acc = createMetrics(options);
  const until = options.untilMs;
  let lastT = 0;
  for (const ev of events) {
    if (until !== undefined && ev.t > until) continue;
    observeEvent(acc, ev);
    lastT = ev.t;
  }
  return summarizeMetrics(acc, until ?? lastT);
}

// ---------------------------------------------------------------------------------------------
// Comparison

/** Which value is better: higher, lower, or neither (neutral rows only report "same" or "n/a"). */
export type MetricDirection = "higher" | "lower" | "neutral";

export interface MetricComparisonRow {
  key: string;
  label: string;
  direction: MetricDirection;
  a: number | null;
  b: number | null;
  /** b - a; null when either side is null. */
  delta: number | null;
  better: "a" | "b" | "same" | "n/a";
}

function maxAcross<T>(rec: Record<string, T>, pick: (x: T) => number | null): number | null {
  let m: number | null = null;
  for (const x of Object.values(rec)) {
    const v = pick(x);
    if (v !== null) m = maxOf(m, v);
  }
  return m;
}

function minAcross<T>(rec: Record<string, T>, pick: (x: T) => number | null): number | null {
  let m: number | null = null;
  for (const x of Object.values(rec)) {
    const v = pick(x);
    if (v !== null && (m === null || v < m)) m = v;
  }
  return m;
}

function cacheHitRatio(m: SimulationMetrics): number | null {
  let served = 0;
  let all = 0;
  for (const c of Object.values(m.caches)) {
    served += c.hits + c.staleHits;
    all += c.hits + c.staleHits + c.misses + c.coalesced;
  }
  return ratio(served, all);
}

function replicaStaleRatio(m: SimulationMetrics): number | null {
  let stale = 0;
  let reads = 0;
  for (const r of Object.values(m.replicas)) {
    stale += r.staleReads;
    reads += r.reads;
  }
  return ratio(stale, reads);
}

/**
 * The fixed comparison rows, in display order. Aggregates across components use the worst value
 * (max queue depth/lag, min availability) or a pooled ratio (cache hit ratio, stale-read ratio).
 */
export const COMPARISON_ROWS: readonly {
  key: string;
  label: string;
  direction: MetricDirection;
  get: (m: SimulationMetrics) => number | null;
}[] = [
  {
    key: "requests.total",
    label: "Requests started",
    direction: "neutral",
    get: (m) => m.requests.total,
  },
  {
    key: "requests.successRate",
    label: "Success rate",
    direction: "higher",
    get: (m) => m.requests.successRate,
  },
  {
    key: "requests.throughputPerSec",
    label: "Throughput (ok/s)",
    direction: "higher",
    get: (m) => m.requests.throughputPerSec,
  },
  {
    key: "requests.latency.avg",
    label: "Latency avg (ms)",
    direction: "lower",
    get: (m) => m.requests.latency.avg,
  },
  {
    key: "requests.latency.p50",
    label: "Latency p50 (ms)",
    direction: "lower",
    get: (m) => m.requests.latency.p50,
  },
  {
    key: "requests.latency.p95",
    label: "Latency p95 (ms)",
    direction: "lower",
    get: (m) => m.requests.latency.p95,
  },
  {
    key: "requests.latency.p99",
    label: "Latency p99 (ms)",
    direction: "lower",
    get: (m) => m.requests.latency.p99,
  },
  {
    key: "requests.latency.max",
    label: "Latency max (ms)",
    direction: "lower",
    get: (m) => m.requests.latency.max,
  },
  {
    key: "requests.failed",
    label: "Failed requests",
    direction: "lower",
    get: (m) => m.requests.failed,
  },
  { key: "requests.shed", label: "Shed requests", direction: "lower", get: (m) => m.requests.shed },
  {
    key: "calls.attempts",
    label: "Call attempts",
    direction: "neutral",
    get: (m) => m.calls.attempts,
  },
  { key: "calls.timeouts", label: "Timeouts", direction: "lower", get: (m) => m.calls.timeouts },
  { key: "calls.retries", label: "Retries", direction: "lower", get: (m) => m.calls.retries },
  {
    key: "calls.retryExhausted",
    label: "Retries exhausted",
    direction: "lower",
    get: (m) => m.calls.retryExhausted,
  },
  {
    key: "calls.shortCircuits",
    label: "Short-circuited calls",
    direction: "neutral",
    get: (m) => m.calls.shortCircuits,
  },
  {
    key: "circuits.opened",
    label: "Circuit openings",
    direction: "lower",
    get: (m) => m.circuits.opened,
  },
  {
    key: "components.minAvailability",
    label: "Lowest availability",
    direction: "higher",
    get: (m) => minAcross(m.components, (c) => c.availability),
  },
  {
    key: "queues.maxDepth",
    label: "Max queue depth",
    direction: "lower",
    get: (m) => maxAcross(m.queues, (q) => q.maxDepth),
  },
  {
    key: "queues.maxLagMs",
    label: "Max consumer lag (ms)",
    direction: "lower",
    get: (m) => maxAcross(m.queues, (q) => q.maxLagMs),
  },
  { key: "caches.hitRatio", label: "Cache hit ratio", direction: "higher", get: cacheHitRatio },
  {
    key: "replicas.staleReadRatio",
    label: "Stale-read ratio",
    direction: "lower",
    get: replicaStaleRatio,
  },
  {
    key: "failures.recoveryTimeMs.avg",
    label: "Recovery time avg (ms)",
    direction: "lower",
    get: (m) => m.failures.recoveryTimeMs.avg,
  },
];

/** Values within this relative tolerance count as the same (guards floating-point noise). */
const SAME_EPSILON = 1e-9;

/** Compare two summaries row by row (see `COMPARISON_ROWS` for the rows and directions). */
export function compareMetrics(a: SimulationMetrics, b: SimulationMetrics): MetricComparisonRow[] {
  return COMPARISON_ROWS.map((row) => {
    const va = row.get(a);
    const vb = row.get(b);
    let better: MetricComparisonRow["better"] = "n/a";
    let delta: number | null = null;
    if (va !== null && vb !== null) {
      delta = vb - va;
      const same = Math.abs(delta) <= SAME_EPSILON * Math.max(1, Math.abs(va), Math.abs(vb));
      if (same) {
        delta = 0;
        better = "same";
      } else if (row.direction === "higher") better = vb > va ? "b" : "a";
      else if (row.direction === "lower") better = vb < va ? "b" : "a";
    }
    return {
      key: row.key,
      label: row.label,
      direction: row.direction,
      a: va,
      b: vb,
      delta,
      better,
    };
  });
}
