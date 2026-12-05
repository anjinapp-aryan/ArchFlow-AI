import type { FailureSpec, FailureType } from "./model.ts";

/** What the active failures do to one component (or connector) at one instant. */

export interface ActiveFailure {
  id: string;
  /** 1 while injected; ramps from 1 to 0 during a gradual recovery. */
  recoveringFrom?: number;
}

export interface Effects {
  /** Probability that a call is refused because the component is down. */
  refuse: number;
  /** Probability that a call is answered with an error. */
  error: number;
  /** Probability that a call is lost on the network. */
  lose: number;
  addedMs: number;
  serviceFactor: number;
  capacityFactor: number;
  /** Absolute cap on concurrent calls (connection exhaustion); undefined: none. */
  connections?: number;
  addedLagMs: number;
  /** Something other than a replication delay is wrong. */
  impaired: boolean;
  recovering: boolean;
}

export const noEffects = (): Effects => ({
  refuse: 0,
  error: 0,
  lose: 0,
  addedMs: 0,
  serviceFactor: 1,
  capacityFactor: 1,
  addedLagMs: 0,
  impaired: false,
  recovering: false,
});

/** Default probability and intensity of each failure type. */
export const FAILURE_DEFAULTS: Record<FailureType, { probability: number; intensity: number }> = {
  unavailable: { probability: 1, intensity: 0 },
  latency: { probability: 1, intensity: 500 },
  intermittent: { probability: 0.3, intensity: 0 },
  error: { probability: 1, intensity: 0 },
  network: { probability: 1, intensity: 0 },
  saturation: { probability: 1, intensity: 0.1 },
  connection_exhaustion: { probability: 1, intensity: 1 },
  degraded: { probability: 1, intensity: 4 },
  replica_lag: { probability: 1, intensity: 3000 },
};

/** Share of a failure still present at `now` (1 injected, falling to 0 while recovering). */
export function strength(f: FailureSpec, a: ActiveFailure, now: number): number {
  if (a.recoveringFrom === undefined) return 1;
  return Math.max(0, 1 - (now - a.recoveringFrom) / f.recovery.rampMs);
}

export function addEffect(into: Effects, f: FailureSpec, share: number, recovering: boolean): void {
  const d = FAILURE_DEFAULTS[f.type];
  const p = (f.probability ?? d.probability) * share;
  const x = f.intensity ?? d.intensity;
  if (recovering) into.recovering = true;
  else if (f.type !== "replica_lag") into.impaired = true;
  switch (f.type) {
    case "unavailable":
      into.refuse = Math.max(into.refuse, p);
      break;
    case "latency":
      into.addedMs += x * share;
      break;
    case "intermittent":
    case "error":
      into.error = Math.max(into.error, p);
      break;
    case "network":
      into.lose = Math.max(into.lose, p);
      break;
    case "saturation":
      into.capacityFactor *= 1 - (1 - Math.min(1, x)) * share;
      break;
    case "connection_exhaustion":
      if (share > 0.5) into.connections = Math.floor(x);
      break;
    case "degraded":
      into.serviceFactor *= 1 + (Math.max(1, x) - 1) * share;
      break;
    case "replica_lag":
      into.addedLagMs += x * share;
      break;
  }
}
