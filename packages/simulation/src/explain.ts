/**
 * Plain-language sentences for recorded events: used by the timeline, the inspector and story
 * captions. Everything said comes from the event's own fields.
 */
import type { SimEvent } from "./events.ts";

export type NameOf = (id: string) => string;

const words = (s: string | undefined): string => (s ?? "").replaceAll("_", " ");
const ms = (n: number | undefined): string => `${Math.round(n ?? 0)} ms`;

export function explainEvent(e: SimEvent, name: NameOf): string {
  const source = e.source !== undefined ? name(e.source) : "";
  const target = e.target !== undefined ? name(e.target) : "";
  switch (e.type) {
    case "request.start":
      return `${source} sends request ${e.correlationId} (${e.op}).`;
    case "request.end":
      return e.outcome === "ok"
        ? `Request ${e.correlationId} succeeded in ${ms(e.durationMs)}.`
        : `Request ${e.correlationId} failed after ${ms(e.durationMs)}: ${words(e.reason)}.`;
    case "request.shed":
      return `Request ${e.correlationId} was shed: too many calls are in flight.`;
    case "call.send":
      return `${source} calls ${target}${(e.attempt ?? 1) > 1 ? ` (attempt ${e.attempt})` : ""}.`;
    case "call.arrive":
      return `${source}'s call reaches ${target}.`;
    case "call.queued":
      return `${target} has no free worker: the call waits (${e.value} waiting).`;
    case "call.rejected":
      return `${target} refuses the call: ${words(e.reason)}.`;
    case "call.reply":
      return e.outcome === "ok"
        ? `${source} answers ${target}.`
        : `${source} answers ${target} with a failure: ${words(e.reason)}.`;
    case "call.complete":
      return e.outcome === "ok"
        ? `${source} got its answer from ${target} in ${ms(e.durationMs)}.`
        : `${source}'s call to ${target} failed: ${words(e.reason)}.`;
    case "call.timeout":
      return e.stage === "connect"
        ? `${source} could not connect to ${target} in time (${ms(e.durationMs)}).`
        : e.stage === "processing"
          ? `${target} did not answer ${source} within the processing limit (${ms(e.durationMs)}).`
          : `${source} gave up waiting for ${target} after ${ms(e.durationMs)}. ${target} may still be working.`;
    case "call.connected":
      return `${target} starts on the call from ${source} after ${ms(e.durationMs)}.`;
    case "call.cancelled":
      return `${target} drops the waiting call from ${source}.`;
    case "call.late":
      return `A late answer from ${source} reaches ${target}, which no longer waits for it.`;
    case "call.lost":
      return `The network lost the call from ${source} to ${target}.`;
    case "retry.scheduled":
      return `${source} will retry ${target} in ${ms(e.value)} (attempt ${e.attempt}).`;
    case "retry.exhausted":
      return `${source} gave up on ${target} after ${e.attempt} attempts.`;
    case "circuit.transition":
      return e.to === "open"
        ? `The breaker from ${source} to ${target} opens: calls now fail at once.`
        : e.to === "half_open"
          ? `The breaker from ${source} to ${target} is half open: trial calls are allowed.`
          : `The breaker from ${source} to ${target} closes: the trials succeeded.`;
    case "circuit.short_circuit":
      return `Not sent: the breaker from ${source} to ${target} is open.`;
    case "bulkhead.rejected":
      return `Not sent: ${source} already has the maximum number of calls to ${target}.`;
    case "component.state":
      return `${source} changes from ${words(e.from)} to ${words(e.to)}.`;
    case "failure.start":
      return `Failure injected on ${target}: ${words(e.detail)}.`;
    case "failure.end":
      return `The ${words(e.detail)} failure on ${target} is removed.`;
    case "recovery.end":
      return `${target} has fully recovered.`;
    case "queue.enqueue":
      return `A message enters ${target} (depth ${e.value}).`;
    case "queue.reject":
      return `${target} is full and rejects the message from ${source}.`;
    case "queue.drop":
      return `${target} is full and drops the ${e.detail} message.`;
    case "queue.dispatch":
      return `${source} hands a message to ${target} after ${ms(e.durationMs)} of waiting.`;
    case "queue.ack":
      return e.outcome === "ok"
        ? `${source} finished a message from ${target}.`
        : `${source} failed to process a message from ${target}.`;
    case "queue.redeliver":
      return `The message goes back to ${target} for another delivery.`;
    case "queue.dead_letter":
      return `A message from ${target} is dead-lettered after repeated failures.`;
    case "queue.backpressure":
      return e.value === 1
        ? `${target} signals backpressure (${e.detail}).`
        : `Backpressure on ${target} ends (${e.detail}).`;
    case "producer.blocked":
      return `${source} is blocked until ${target} has room.`;
    case "cache.hit":
      return `${target} has ${e.key}: cache hit.`;
    case "cache.miss":
      return `${target} does not have ${e.key}: cache miss.`;
    case "cache.stale_hit":
      return `${target} serves an expired ${e.key} while it is refreshed.`;
    case "cache.coalesced":
      return `The miss for ${e.key} waits for the fetch already in progress.`;
    case "cache.fill":
      return `${target} stores ${e.key}.`;
    case "cache.invalidate":
      return e.key !== undefined ? `${target} drops ${e.key}.` : `${target} is emptied.`;
    case "cache.stampede":
      return `Cache stampede on ${target}: ${e.value} fetches of ${e.key} are running at once.`;
    case "replica.write":
      return `The write of ${e.key} is on its way to ${target}.`;
    case "replica.apply":
      return `${target} applies the write of ${e.key} after ${ms(e.durationMs)}.`;
    case "replica.read":
      return `${target} serves a read of ${e.key}.`;
    case "replica.stale_read":
      return `Stale read: ${target} has not yet applied a write of ${e.key} made ${ms(e.value)} ago.`;
    case "sim.limit":
      return "The run stopped at a resource limit.";
  }
}
