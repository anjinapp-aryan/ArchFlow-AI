/**
 * The complete mutable state of a run. Everything here is plain JSON data, so a snapshot is a
 * serialisation of this object and restoring it continues the run exactly.
 */
import type { ComponentState, FailureReason, Operation, SimEvent } from "./events.ts";
import type { ActiveFailure } from "./failures.ts";
import type { MetricsAccumulator } from "./metrics.ts";
import type { BreakerState } from "./resilience.ts";
import type { RngState } from "./rng.ts";
import type { SchedulerState } from "./scheduler.ts";

export type Task =
  | { kind: "arrival" }
  | { kind: "burst" }
  | { kind: "send"; call: string }
  | { kind: "arrive"; call: string; attempt: number }
  | { kind: "serviced"; work: string }
  | {
      kind: "reply";
      call: string;
      attempt: number;
      ok: boolean;
      /** Who answered whom, for a reply that arrives after the caller gave up. */
      info: { source: string; target: string; link: string; correlationId: string; key: string };
      reason?: FailureReason;
      hit?: boolean;
      /** The answer was stale: the caller refreshes the entry in the background. */
      refresh?: boolean;
    }
  | { kind: "timeout"; call: string; attempt: number; stage?: "connect" | "processing" }
  | { kind: "lost"; call: string; attempt: number }
  | { kind: "failure_start"; id: string }
  | { kind: "failure_end"; id: string }
  | { kind: "recovery_step"; id: string }
  | { kind: "breaker_half"; link: string }
  | { kind: "replica_apply"; replica: string; key: string; version: number; writtenAt: number }
  | { kind: "stale_check"; replica: string }
  | { kind: "invalidate"; cache: string; key?: string }
  | { kind: "refresh"; comp: string };

/** One thing a component does while handling work. */
export interface Step {
  kind: "call" | "lookup" | "fill" | "invalidate" | "publish";
  link: string;
  to: string;
  op: Operation;
  /** The caller waits for the answer. */
  wait: boolean;
  /** For a cache lookup: where to fetch on a miss. */
  backend?: { link: string; to: string };
  /** The step releases the cache's fill lock for the work's key when it ends. */
  releases?: string;
}

export interface Work {
  id: string;
  comp: string;
  /** What started it: an end-to-end request, a call, a queued message or a background task. */
  source:
    | { kind: "request" }
    | { kind: "call"; call: string; attempt: number }
    | { kind: "message"; queue: string; lane: string; message: Message }
    | { kind: "background" }
    /** One of the calls a component makes at the same time; `parent` joins them. */
    | { kind: "branch"; parent: string };
  correlationId: string;
  op: Operation;
  key: string;
  startedAt: number;
  steps: Step[];
  next: number;
  /** Components already on this chain, so cyclic diagrams terminate. */
  path: string[];
  failed?: FailureReason;
  /** The work holds one of the component's workers. */
  busy: boolean;
  /** Cache lookups answer with whether the key was found. */
  hit?: boolean;
  refresh?: boolean;
  /** Parallel branches that have not ended. */
  pending?: number;
  /** The call this work (or the work that started it) is handling. */
  inCall?: string;
}

export interface Call {
  id: string;
  link: string;
  from: string;
  to: string;
  op: Operation;
  key: string;
  correlationId: string;
  /** Work waiting for the result; absent for fire-and-forget calls. */
  parent?: string;
  path: string[];
  attempt: number;
  /** The current attempt has not ended. */
  open: boolean;
  sentAt: number;
  trial: boolean;
  generation: number;
  holdsBulkhead: boolean;
  timeoutHandle?: number;
  /** Connect or processing timer of the current attempt. */
  stageHandle?: number;
  parentCall?: string;
  /** When the current attempt reached the callee, and when the callee answered it. */
  arrivedAt?: number;
  repliedAt?: number;
  /** Cache fill lock released when the call ends for good. */
  releases?: string;
}

export interface Message {
  id: string;
  correlationId: string;
  op: Operation;
  key: string;
  enqueuedAt: number;
  deliveries: number;
  path: string[];
}

export interface QueueState {
  /** One lane for competing consumers (""), one per consumer for fan-out. */
  lanes: Record<string, Message[]>;
  /** Producers waiting for space (overflow "block"). */
  blocked: { call: string; attempt: number; message: Message }[];
  pressure: boolean;
  nextConsumer: number;
}

export interface CacheState {
  entries: Record<string, { expiresAt: number }>;
  /** Backend fetches in progress per key. */
  filling: Record<string, number>;
  /** Lookups waiting for another caller's fill (request coalescing). */
  waiting: Record<string, string[]>;
  stampeding: Record<string, true>;
}

export interface ReplicaState {
  /** Writes sent to the replica but not applied: [key, version, written at]. */
  pending: [string, number, number][];
  versions: Record<string, number>;
  lastApplyAt: number;
}

export interface ComponentRuntime {
  state: ComponentState;
  busy: number;
  waiting: string[];
  failures: ActiveFailure[];
  /** Until when failed downstream calls keep the component marked degraded. */
  troubledUntil: number;
  /** Round-robin position of a balancer. */
  turn: number;
  /** Which of a consumer's queues is offered a free worker first. */
  fed: number;
}

export interface RunState {
  now: number;
  seq: number;
  nextId: number;
  processed: number;
  rng: RngState;
  scheduler: SchedulerState<Task>;
  components: Record<string, ComponentRuntime>;
  works: Record<string, Work>;
  calls: Record<string, Call>;
  /** Requests started and not ended: id -> start time. */
  requests: Record<string, number>;
  inFlightCalls: number;
  /** Round-robin position over the entry components. */
  entryTurn: number;
  bulkheads: Record<string, number>;
  breakers: Record<string, BreakerState>;
  queues: Record<string, QueueState>;
  caches: Record<string, CacheState>;
  replicas: Record<string, ReplicaState>;
  /** Version of every key written to each primary database. */
  primaries: Record<string, Record<string, number>>;
  linkFailures: Record<string, ActiveFailure[]>;
  history: SimEvent[];
  historyTruncated: boolean;
  metrics: MetricsAccumulator;
  limit?: string;
}
