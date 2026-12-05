import * as z from "zod/mini";
import { IdSchema } from "@archflow/canonical-model";
import { ROLES } from "./events.ts";

/**
 * Simulation configuration (`archflow.simulation/1`): everything that decides a run besides the
 * architecture itself. It is data only (no expressions, no code), closed (unknown keys are
 * errors) and bounded (`SIM_LIMITS`), so an imported or AI-written configuration cannot make
 * the kernel run forever or grow without limit.
 */

export const SIM_SCHEMA_ID = "archflow.simulation/1" as const;

export const SIM_LIMITS = {
  minDurationMs: 1000,
  maxDurationMs: 600_000,
  maxRatePerSec: 200,
  maxBurstSize: 500,
  maxEntries: 20,
  maxFailures: 50,
  maxComponentOverrides: 500,
  maxLinkOverrides: 1500,
  maxAttempts: 10,
  maxConcurrency: 1000,
  maxQueueCapacity: 10_000,
  maxKeys: 10_000,
  maxInvalidations: 100,
  maxLatencyMs: 120_000,
  /** Scheduler events processed in one run before it stops with `sim.limit`. */
  maxProcessedEvents: 2_000_000,
  /** Recorded events kept in the history (metrics keep counting beyond it). */
  maxHistory: 200_000,
  /** Calls in flight at once; new requests are shed beyond it. */
  maxInFlight: 20_000,
} as const;

const finite = z.number().check(z.refine((n) => Number.isFinite(n), "must be finite"));
const between = (lo: number, hi: number) => finite.check(z.gte(lo), z.lte(hi));
const intBetween = (lo: number, hi: number) => z.int().check(z.gte(lo), z.lte(hi));
const latency = between(0, SIM_LIMITS.maxLatencyMs);
const Text = (max: number) => z.string().check(z.maxLength(max));

export const RETRY_ON = ["timeout", "error", "unavailable", "rejected", "network"] as const;

export const RetryPolicySchema = z.strictObject({
  /** Total attempts including the first (1 = no retry). */
  maxAttempts: intBetween(1, SIM_LIMITS.maxAttempts),
  backoff: z._default(z.enum(["none", "fixed", "exponential"]), "exponential"),
  /** First delay (fixed: every delay). */
  baseMs: z._default(latency, 100),
  /** Cap for exponential backoff. */
  maxMs: z._default(latency, 5000),
  multiplier: z._default(between(1, 10), 2),
  jitter: z._default(z.enum(["none", "full", "equal"]), "none"),
  retryOn: z._default(z.array(z.enum(RETRY_ON)).check(z.maxLength(5)), [
    "timeout",
    "unavailable",
    "rejected",
    "network",
  ]),
});

export const CircuitBreakerSchema = z.strictObject({
  /** Open when failed / calls in the window reaches this rate ... */
  failureRate: z._default(between(0.01, 1), 0.5),
  /** ... and the window holds at least this many calls. */
  minimumCalls: z._default(intBetween(1, 1000), 5),
  /** Rolling observation window, ms. */
  windowMs: z._default(between(100, SIM_LIMITS.maxDurationMs), 10_000),
  /** Time spent open before trial calls are allowed. */
  openMs: z._default(between(1, SIM_LIMITS.maxDurationMs), 5000),
  /** Trial calls allowed while half-open; all must succeed to close. */
  halfOpenTrials: z._default(intBetween(1, 50), 1),
});

export const ResiliencePolicySchema = z.strictObject({
  /** Per-attempt timeout at the caller. Absent: the caller waits for an answer. */
  timeoutMs: z.optional(between(1, SIM_LIMITS.maxLatencyMs)),
  /** Per attempt: time until the callee starts on the call (travel and waiting for a worker). */
  connectTimeoutMs: z.optional(between(1, SIM_LIMITS.maxLatencyMs)),
  /** Per attempt: time from that point until the answer reaches the caller. */
  processingTimeoutMs: z.optional(between(1, SIM_LIMITS.maxLatencyMs)),
  retry: z.optional(RetryPolicySchema),
  circuitBreaker: z.optional(CircuitBreakerSchema),
  /** Caller-side limit of concurrent calls on a connector; more are refused at once. */
  bulkhead: z.optional(z.strictObject({ maxConcurrent: intBetween(1, SIM_LIMITS.maxConcurrency) })),
  /** A failed optional call does not fail the caller's work (graceful degradation). */
  optional: z.optional(z.boolean()),
});

export const QueueConfigSchema = z.strictObject({
  capacity: z._default(intBetween(1, SIM_LIMITS.maxQueueCapacity), 100),
  overflow: z._default(z.enum(["reject", "drop_newest", "drop_oldest", "block"]), "reject"),
  /** competing: consumers share one queue; fanout: every consumer gets every message. */
  delivery: z._default(z.enum(["competing", "fanout"]), "competing"),
  /** Depth (fraction of capacity) at which backpressure is signalled. */
  highWatermark: z._default(between(0.1, 1), 0.8),
  /** Deliveries before a message that keeps failing is dead-lettered. */
  maxDeliveries: z._default(intBetween(1, 10), 3),
});

export const CacheConfigSchema = z.strictObject({
  ttlMs: z._default(between(1, SIM_LIMITS.maxDurationMs), 5000),
  /** Random extra TTL (0..ttlJitterMs) per entry, so entries do not expire together. */
  ttlJitterMs: z._default(between(0, SIM_LIMITS.maxDurationMs), 0),
  mitigation: z._default(z.enum(["none", "coalesce", "stale_while_revalidate"]), "none"),
  /** Every key is present at t = 0 (and expires together unless jittered). */
  prewarm: z._default(z.boolean(), false),
  invalidations: z._default(
    z
      .array(
        z.strictObject({ atMs: between(0, SIM_LIMITS.maxDurationMs), key: z.optional(IdSchema) }),
      )
      .check(z.maxLength(SIM_LIMITS.maxInvalidations)),
    [],
  ),
  /** Concurrent backend fetches of one key that count as a stampede. */
  stampedeThreshold: z._default(intBetween(2, 1000), 3),
});

export const ReplicaConfigSchema = z.strictObject({
  /** Replication delay from the primary, ms. */
  lagMs: z._default(between(0, SIM_LIMITS.maxLatencyMs), 100),
  /** The replica counts as stale while a write older than this has not been applied. */
  staleAfterMs: z._default(between(1, SIM_LIMITS.maxLatencyMs), 500),
});

export const ComponentConfigSchema = z.strictObject({
  role: z.optional(z.enum(ROLES)),
  /** Time to do this component's own work per call. */
  serviceMs: z.optional(latency),
  /** Random extra service time (0..jitterMs). */
  jitterMs: z.optional(latency),
  /** Calls processed at once (queue consumers: messages processed at once). */
  concurrency: z.optional(intBetween(1, SIM_LIMITS.maxConcurrency)),
  /** Calls allowed to wait for a worker; more are rejected. */
  waitLimit: z.optional(intBetween(0, SIM_LIMITS.maxQueueCapacity)),
  queue: z.optional(QueueConfigSchema),
  cache: z.optional(CacheConfigSchema),
  replica: z.optional(ReplicaConfigSchema),
  /** How it calls the dependencies it waits for: one after another (default) or all at once. */
  dispatch: z.optional(z.enum(["sequential", "parallel"])),
  /** Reads go to replicas (default) or to the primary. Applies to callers. */
  readFrom: z.optional(z.enum(["replica", "primary"])),
});

export const FAILURE_TYPES = [
  "unavailable",
  "latency",
  "intermittent",
  "error",
  "network",
  "saturation",
  "connection_exhaustion",
  "degraded",
  "replica_lag",
] as const;

export const FailureSchema = z.strictObject({
  id: IdSchema,
  target: IdSchema,
  type: z.enum(FAILURE_TYPES),
  startMs: between(0, SIM_LIMITS.maxDurationMs),
  /** Absent: until the end of the run. */
  durationMs: z.optional(between(1, SIM_LIMITS.maxDurationMs)),
  /** Chance that one call is affected (intermittent, error, network). */
  probability: z.optional(between(0, 1)),
  /**
   * Strength, by type: latency and replica_lag: added ms; degraded: service-time multiplier;
   * saturation: remaining fraction of capacity (0..1); connection_exhaustion: connections left.
   */
  intensity: z.optional(between(0, SIM_LIMITS.maxLatencyMs)),
  recovery: z._default(
    z.strictObject({
      mode: z._default(z.enum(["immediate", "gradual"]), "immediate"),
      rampMs: z._default(between(1, SIM_LIMITS.maxDurationMs), 3000),
    }),
    { mode: "immediate", rampMs: 3000 },
  ),
});

export const TrafficSchema = z.strictObject({
  /** Component that sends the requests; default: the first client or user component. */
  entry: z.optional(IdSchema),
  /** Several entry components, taking requests in turn. Not together with `entry`. */
  entries: z.optional(z.array(IdSchema).check(z.minLength(1), z.maxLength(SIM_LIMITS.maxEntries))),
  pattern: z._default(z.enum(["fixed", "burst", "spike"]), "fixed"),
  /** Requests per simulated second (fixed and spike base rate). */
  ratePerSec: z._default(between(0.01, SIM_LIMITS.maxRatePerSec), 5),
  arrival: z._default(z.enum(["uniform", "poisson"]), "uniform"),
  burstSize: z._default(intBetween(1, SIM_LIMITS.maxBurstSize), 20),
  burstEveryMs: z._default(between(100, SIM_LIMITS.maxDurationMs), 5000),
  spike: z.optional(
    z.strictObject({
      atMs: between(0, SIM_LIMITS.maxDurationMs),
      durationMs: between(1, SIM_LIMITS.maxDurationMs),
      multiplier: between(1, 50),
    }),
  ),
  /** Share of requests that write (the rest read). */
  writeRatio: z._default(between(0, 1), 0),
  /** Distinct data keys. */
  keys: z._default(intBetween(1, SIM_LIMITS.maxKeys), 100),
  /** Share of requests that use the single hot key `k0`. */
  hotKeyShare: z._default(between(0, 1), 0),
  /** No new requests after this time (default: the whole run). */
  stopAtMs: z.optional(between(0, SIM_LIMITS.maxDurationMs)),
});

export const SimulationConfigSchema = z.strictObject({
  schema: z.literal(SIM_SCHEMA_ID),
  id: IdSchema,
  name: Text(200),
  description: z.optional(Text(2000)),
  seed: intBetween(0, 0xffffffff),
  durationMs: between(SIM_LIMITS.minDurationMs, SIM_LIMITS.maxDurationMs),
  traffic: z._default(TrafficSchema, {
    pattern: "fixed",
    ratePerSec: 5,
    arrival: "uniform",
    burstSize: 20,
    burstEveryMs: 5000,
    writeRatio: 0,
    keys: 100,
    hotKeyShare: 0,
  }),
  network: z._default(z.strictObject({ latencyMs: latency, jitterMs: z._default(latency, 0) }), {
    latencyMs: 20,
    jitterMs: 0,
  }),
  defaults: z._default(
    z.strictObject({
      serviceMs: z._default(latency, 30),
      jitterMs: z._default(latency, 0),
      concurrency: z._default(intBetween(1, SIM_LIMITS.maxConcurrency), 50),
      waitLimit: z._default(intBetween(0, SIM_LIMITS.maxQueueCapacity), 100),
    }),
    { serviceMs: 30, jitterMs: 0, concurrency: 50, waitLimit: 100 },
  ),
  components: z._default(z.record(IdSchema, ComponentConfigSchema), {}),
  failures: z._default(z.array(FailureSchema).check(z.maxLength(SIM_LIMITS.maxFailures)), []),
  /** Defaults for every connector. */
  resilience: z._default(ResiliencePolicySchema, {}),
  /** Per-connector overrides (keys are canonical edge ids), merged field by field. */
  links: z._default(z.record(IdSchema, ResiliencePolicySchema), {}),
  limits: z.optional(
    z.strictObject({
      maxProcessedEvents: z.optional(intBetween(1, SIM_LIMITS.maxProcessedEvents)),
      maxHistory: z.optional(intBetween(1, SIM_LIMITS.maxHistory)),
      maxInFlight: z.optional(intBetween(1, SIM_LIMITS.maxInFlight)),
    }),
  ),
});

export type SimulationConfig = z.infer<typeof SimulationConfigSchema>;
export type SimulationConfigInput = z.input<typeof SimulationConfigSchema>;
export type RetryPolicy = z.infer<typeof RetryPolicySchema>;
export type CircuitBreakerPolicy = z.infer<typeof CircuitBreakerSchema>;
export type ResiliencePolicy = z.infer<typeof ResiliencePolicySchema>;
export type QueueConfig = z.infer<typeof QueueConfigSchema>;
export type CacheConfig = z.infer<typeof CacheConfigSchema>;
export type ReplicaConfig = z.infer<typeof ReplicaConfigSchema>;
export type ComponentConfig = z.infer<typeof ComponentConfigSchema>;
export type FailureSpec = z.infer<typeof FailureSchema>;
export type FailureType = (typeof FAILURE_TYPES)[number];
export type TrafficConfig = z.infer<typeof TrafficSchema>;

/** Stable machine-readable issue codes for simulation configurations and runs. */
export const SIM_CODES = {
  "sim.schema": "configuration does not match archflow.simulation/1",
  "sim.unknown_component": "a component id in the configuration is not in the diagram",
  "sim.unknown_link": "a connector id in the configuration is not in the diagram",
  "sim.duplicate_failure": "two failures share an id",
  "sim.failure_after_end": "a failure starts after the run ends",
  "sim.no_entry": "no component can send traffic",
  "sim.entry_no_route": "the entry component has no outgoing connector to call",
  "sim.entry_conflict": "both `entry` and `entries` are set, or an entry is listed twice",
  "sim.empty_diagram": "the diagram has no components",
  "sim.queue_chain": "a queue feeds another queue, which is not simulated",
  "sim.role_mismatch": "a setting does not apply to the component's role",
  "sim.too_many_keys": "more invalidation keys than data keys",
  "sim.limit_events": "the run stopped after the maximum number of processed events",
  "sim.limit_in_flight": "requests were shed because too many calls were in flight",
  "sim.history_truncated": "later events were not kept in the history; metrics still count them",
  "sim.snapshot_invalid": "a snapshot does not belong to this simulation or is malformed",
} as const;
export type SimCode = keyof typeof SIM_CODES;

export interface SimIssue {
  code: SimCode | `sim.schema.${string}`;
  /** JSON Pointer into the configuration, when the issue is about one field. */
  path?: string;
  message: string;
}

const pointer = (path: readonly PropertyKey[]): string =>
  path.length === 0 ? "" : `/${path.map((p) => String(p)).join("/")}`;

/** Structural validation only (field types and limits). `prepareSimulation` adds the diagram checks. */
export function parseSimulationConfig(
  input: unknown,
): { ok: true; value: SimulationConfig } | { ok: false; errors: SimIssue[] } {
  const r = z.safeParse(SimulationConfigSchema, input);
  if (r.success) return { ok: true, value: r.data };
  return {
    ok: false,
    errors: r.error.issues.slice(0, 50).map((i) => ({
      code: `sim.schema.${i.code}`,
      path: pointer(i.path),
      message: i.message,
    })),
  };
}
