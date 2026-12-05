/**
 * Recorded simulation events: the observable history of a run. The kernel appends one of these
 * whenever something happens that a person (or the metrics, the visualisation, a test) may want
 * to know. Every metric, chart, timeline marker and animated packet is derived from them.
 *
 * Events are flat, bounded, JSON-serialisable records. Their ids are `e<seq>`, where `seq` is the
 * kernel's recording counter, so the same run always produces the same ids.
 */

/** Component roles the simulation understands. */
export const ROLES = [
  "client",
  "gateway",
  "balancer",
  "service",
  "db",
  "replica",
  "cache",
  "queue",
  "external",
] as const;
export type Role = (typeof ROLES)[number];

/** Component states. Not every state applies to every role (see `STATES_BY_ROLE`). */
export const COMPONENT_STATES = [
  "healthy",
  "degraded",
  "unavailable",
  "recovering",
  "saturated",
  "circuit_open",
  "circuit_half_open",
  "queue_full",
  "stale_replica",
] as const;
export type ComponentState = (typeof COMPONENT_STATES)[number];

const BASE: ComponentState[] = ["healthy", "degraded", "unavailable", "recovering", "saturated"];
const CALLER: ComponentState[] = [...BASE, "circuit_open", "circuit_half_open"];
/** The states each role can be in. */
export const STATES_BY_ROLE: Record<Role, readonly ComponentState[]> = {
  client: CALLER,
  gateway: CALLER,
  balancer: CALLER,
  service: CALLER,
  external: CALLER,
  db: BASE,
  cache: BASE,
  replica: [...BASE, "stale_replica"],
  queue: [...BASE, "queue_full"],
};

/** Why a call or request failed. */
export const FAILURE_REASONS = [
  "timeout",
  "error",
  "unavailable",
  "rejected",
  "network",
  "circuit_open",
  "bulkhead_full",
  "queue_full",
  "dependency",
] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];

/** What a request or call does to data (decides cache and replica behaviour). */
export type Operation = "read" | "write" | "publish" | "get" | "set" | "delete" | "consume";

export const SIM_EVENT_TYPES = [
  // requests (end-to-end, at the entry component)
  "request.start",
  "request.end",
  "request.shed",
  // calls between components (one attempt each)
  "call.send",
  "call.arrive",
  "call.queued",
  "call.rejected",
  "call.reply",
  "call.complete",
  "call.timeout",
  "call.connected",
  "call.cancelled",
  "call.late",
  "call.lost",
  // resilience
  "retry.scheduled",
  "retry.exhausted",
  "circuit.transition",
  "circuit.short_circuit",
  "bulkhead.rejected",
  // component health
  "component.state",
  "failure.start",
  "failure.end",
  "recovery.end",
  // queues
  "queue.enqueue",
  "queue.reject",
  "queue.drop",
  "queue.dispatch",
  "queue.ack",
  "queue.redeliver",
  "queue.dead_letter",
  "queue.backpressure",
  "producer.blocked",
  // cache
  "cache.hit",
  "cache.miss",
  "cache.stale_hit",
  "cache.coalesced",
  "cache.fill",
  "cache.invalidate",
  "cache.stampede",
  // replication
  "replica.write",
  "replica.apply",
  "replica.read",
  "replica.stale_read",
  // run control
  "sim.limit",
] as const;
export type SimEventType = (typeof SIM_EVENT_TYPES)[number];

export type Outcome = "ok" | "failed";

/**
 * One recorded event. Only the fields that matter for its type are set; the table in
 * `docs/architecture/PHASE3_SIMULATION_DOMAIN_MODEL.md` lists them per type.
 */
export interface SimEvent {
  /** `e<seq>`: stable for a given configuration and seed. */
  id: string;
  /** Recording order (0, 1, 2, ...). Strictly increasing. */
  seq: number;
  /** Simulation time, ms. */
  t: number;
  type: SimEventType;
  /** Component that acts (caller, sender, the component whose state changed). */
  source?: string;
  /** Component acted on (callee, receiver). */
  target?: string;
  /** Connector (canonical edge id) the call or message uses. */
  link?: string;
  /** End-to-end request this event belongs to (`r<n>`). */
  correlationId?: string;
  /** Logical call (`c<n>`); its attempts share the id. */
  callId?: string;
  /** 1-based attempt of a call. */
  attempt?: number;
  op?: Operation;
  /** Data key (`k<n>`) for cache and database operations. */
  key?: string;
  outcome?: Outcome;
  reason?: FailureReason;
  /** Elapsed time this event closes (call latency, request latency, wait), ms. */
  durationMs?: number;
  /** One number whose meaning depends on the type: queue depth, replica lag, backoff delay, ... */
  value?: number;
  /** State transitions (`component.state`, `circuit.transition`). */
  from?: string;
  to?: string;
  /** Failure id from the configuration (`failure.*`). */
  failureId?: string;
  /** Which limit a `call.timeout` hit; absent for the whole-attempt timeout. */
  stage?: "connect" | "processing";
  /** The call whose handling made this call; absent for calls made by an entry component. */
  parentCallId?: string;
  /** Short human-readable detail, at most 120 characters. */
  detail?: string;
}

/** Event types that mark something a learner should look at (timeline markers, story chapters). */
export const MARKER_TYPES: ReadonlySet<SimEventType> = new Set<SimEventType>([
  "failure.start",
  "failure.end",
  "recovery.end",
  "circuit.transition",
  "retry.exhausted",
  "queue.backpressure",
  "cache.stampede",
  "replica.stale_read",
  "sim.limit",
]);
