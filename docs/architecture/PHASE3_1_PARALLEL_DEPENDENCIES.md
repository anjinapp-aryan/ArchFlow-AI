# Phase 3.1 — entry components and parallel dependencies

## Multiple entry components

`traffic.entries` (1 to 20 component ids) takes requests in turn, in the listed order. The total rate is `ratePerSec`; there is no per-entry rate or weight. `traffic.entry` still works; giving both, or an id twice, is `sim.entry_conflict`. Every entry must exist (`sim.unknown_component`) and call something (`sim.entry_no_route`). Without either field the first client is the entry, as before.

## Dispatch

`components.<id>.dispatch`: `"sequential"` (default) or `"parallel"`. Edges are not all treated as synchronous calls; the existing plan still decides which connectors a piece of work uses (balancer picks one, cache-aside skips the database on a read, and so on).

With `parallel`, the calls the component waits for are made at the same instant:

- Each is a **branch** with its own chain, so a cache lookup keeps its miss, fetch and fill together.
- Asynchronous connectors are sent at the same time and not waited for.
- Cache invalidations that follow a write still run after the join.
- The component keeps one worker for the whole join.

## Join and failure

- The parent continues when **all** branches have ended. There is no fail-fast and no cancellation of sibling calls.
- A failed branch fails the parent unless its connector has `optional: true`. The first failure's reason is kept.
- Timeouts, retries, breakers and bulkheads apply per connector, inside the branch.
- A branch that fails does not stop other branches, including retries.

## Correlation

Every event keeps the request's `correlationId`. Call events made while handling another call carry `parentCallId`. Calls made by an entry component, and by consumers of queued messages, have none.

## Cycles and queues

A component never calls one already on its chain (and chains stop at 32 hops), in either dispatch mode. A queue feeding a queue is still refused (`sim.queue_chain`).
