import type { FailureReason } from "./events.ts";
import type { CircuitBreakerPolicy, ResiliencePolicy, RetryPolicy } from "./model.ts";

/** Retry, backoff and circuit breaker rules: pure functions over plain data. */

/** Connector policy: the per-connector settings win, field by field, over the defaults. */
export const mergePolicy = (
  base: ResiliencePolicy,
  own: ResiliencePolicy | undefined,
): ResiliencePolicy => ({ ...base, ...own });

export function isRetryable(policy: RetryPolicy, reason: FailureReason): boolean {
  // a dependency failure reaches the caller as an error response
  const seen = reason === "dependency" ? "error" : reason;
  return (policy.retryOn as readonly string[]).includes(seen);
}

/** Delay before attempt `attempt + 1`, after attempt `attempt` (1-based) failed. */
export function backoffDelay(policy: RetryPolicy, attempt: number, random: () => number): number {
  if (policy.backoff === "none") return 0;
  const raw =
    policy.backoff === "fixed"
      ? policy.baseMs
      : Math.min(policy.maxMs, policy.baseMs * policy.multiplier ** (attempt - 1));
  if (policy.jitter === "full") return Math.round(random() * raw);
  if (policy.jitter === "equal") return Math.round(raw / 2 + random() * (raw / 2));
  return Math.round(raw);
}

export type BreakerPhase = "closed" | "open" | "half_open";

export interface BreakerState {
  phase: BreakerPhase;
  /** Outcomes in the rolling window while closed: [time, failed 0/1]. */
  window: [number, number][];
  openedAt: number;
  trialsStarted: number;
  trialsSucceeded: number;
  /** Increases at every transition, so results of earlier trials are ignored. */
  generation: number;
}

export const createBreaker = (): BreakerState => ({
  phase: "closed",
  window: [],
  openedAt: 0,
  trialsStarted: 0,
  trialsSucceeded: 0,
  generation: 0,
});

function enter(b: BreakerState, phase: BreakerPhase, now: number): void {
  b.phase = phase;
  b.generation++;
  b.window = [];
  b.trialsStarted = 0;
  b.trialsSucceeded = 0;
  if (phase === "open") b.openedAt = now;
}

/** Open -> half-open once the open time has passed. Returns true when it changed. */
export function breakerTick(b: BreakerState, p: CircuitBreakerPolicy, now: number): boolean {
  if (b.phase !== "open" || now < b.openedAt + p.openMs) return false;
  enter(b, "half_open", now);
  return true;
}

/** May a call be sent now? A half-open breaker hands out a limited number of trials. */
export function breakerAdmit(
  b: BreakerState,
  p: CircuitBreakerPolicy,
): { allowed: boolean; trial: boolean } {
  if (b.phase === "closed") return { allowed: true, trial: false };
  if (b.phase === "half_open" && b.trialsStarted < p.halfOpenTrials) {
    b.trialsStarted++;
    return { allowed: true, trial: true };
  }
  return { allowed: false, trial: false };
}

/**
 * Record how an admitted call ended. `generation` is the breaker generation when it was sent:
 * results from before a transition are ignored, so a late failure cannot reopen a breaker.
 */
export function breakerRecord(
  b: BreakerState,
  p: CircuitBreakerPolicy,
  now: number,
  ok: boolean,
  generation: number,
): boolean {
  if (generation !== b.generation) return false;
  if (b.phase === "half_open") {
    if (!ok) enter(b, "open", now);
    else if (++b.trialsSucceeded >= p.halfOpenTrials) enter(b, "closed", now);
    else return false;
    return true;
  }
  if (b.phase !== "closed") return false;
  b.window.push([now, ok ? 0 : 1]);
  while (b.window.length > 0 && b.window[0]![0] < now - p.windowMs) b.window.shift();
  // keep the window bounded however high the request rate is
  if (b.window.length > 1000) b.window.shift();
  const failed = b.window.reduce((n, x) => n + x[1], 0);
  if (b.window.length < p.minimumCalls || failed / b.window.length < p.failureRate) return false;
  enter(b, "open", now);
  return true;
}
