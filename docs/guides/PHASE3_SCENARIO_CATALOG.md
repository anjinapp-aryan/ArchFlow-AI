# Scenario catalog

Generated from `packages/simulation/src/scenarios.ts` (18 scenarios). Every scenario runs through the same engine.

## Healthy request flow (`healthy`)

- Objective: Follow a request through every tier and back.
- Needs: A client, services and a database called synchronously.
- Initial conditions: All components healthy; 2 requests per second.
- Expected behaviour: Every request succeeds with similar latency.
- State changes: None.
- Metrics: Success rate, P50 and P95 latency, Throughput
- Why: End-to-end latency is the sum of each tier's processing time and every network hop, because each caller waits for the call below it.
- Seed 1, 10 s simulated

```
User -> API : request
API -> Order Service : create
Order Service -> Orders DB : query
```

## High traffic (`high-traffic`)

- Objective: See where capacity runs out when load rises.
- Needs: A tier with limited concurrency.
- Initial conditions: 60 requests per second; the database serves 2 queries at once (about 50 per second).
- Expected behaviour: The database saturates, queries wait and some are rejected.
- State changes: Orders DB: healthy to saturated.
- Metrics: P95 latency, Rejected calls, Success rate
- Why: Arrivals exceed what the database can serve, so work waits. Once the waiting line is full, further calls are rejected immediately.
- Seed 2, 15 s simulated; compare with `healthy`

```
User -> API : request
API -> Order Service : create
Order Service -> Orders DB : query
```

## Traffic spike (`traffic-spike`)

- Objective: Watch a system absorb a burst and recover.
- Needs: A tier with limited concurrency.
- Initial conditions: 10 requests per second, 80 between seconds 5 and 9.
- Expected behaviour: Latency climbs during the spike and falls once the backlog drains.
- State changes: Orders DB: healthy, saturated, healthy.
- Metrics: P95 latency over time, Throughput
- Why: The waiting line is a buffer: it turns a short overload into extra latency instead of errors, as long as it does not fill up.
- Seed 3, 20 s simulated

```
User -> API : request
API -> Order Service : create
Order Service -> Orders DB : query
```

## Slow downstream service (`slow-downstream`)

- Objective: See latency travel upstream.
- Needs: A synchronous chain of at least three components.
- Initial conditions: Healthy; Payment Service gains 800 ms from second 5 to 13.
- Expected behaviour: Every caller above Payment Service becomes slower by the same amount.
- State changes: Payment Service: healthy, degraded, healthy.
- Metrics: P95 latency, Latency per component
- Why: A synchronous caller cannot answer before its callee does, so added latency is paid by every tier above it.
- Seed 4, 20 s simulated

```
User -> API Gateway
API Gateway -> Checkout Service
Checkout Service -> Payment Service
Checkout Service -> Inventory Service
Payment Service -> Payment DB
```

## Database outage (`database-outage`)

- Objective: See which services depend on a database and what happens when it is gone.
- Needs: Services calling a database.
- Initial conditions: Healthy; Orders DB is down from second 5 to 12, then recovers over 3 seconds.
- Expected behaviour: Requests fail while it is down; failures fade out during recovery.
- State changes: Orders DB: healthy, unavailable, recovering, healthy. Order Service and API: degraded.
- Metrics: Failed requests, Availability, Recovery time
- Why: Only components on the path to the database are affected, because only their work needs its answer.
- Seed 5, 20 s simulated; compare with `healthy`

```
User -> API : request
API -> Order Service : create
Order Service -> Orders DB : query
```

## Cascading service failure (`cascading-failure`)

- Objective: See one slow dependency exhaust the capacity above it.
- Needs: A caller with limited concurrency waiting on a slow dependency.
- Initial conditions: Payment DB gains 3 s from second 5; Checkout Service has 8 workers.
- Expected behaviour: Checkout workers all wait on payments, the service saturates and rejects new requests, including their inventory work.
- State changes: Payment DB: degraded. Checkout Service: saturated.
- Metrics: Rejected calls, Success rate, Component states
- Why: A worker waiting for a slow answer cannot serve anything else. The failure spreads upwards through capacity, not through the connector itself.
- Seed 6, 25 s simulated

```
User -> API Gateway
API Gateway -> Checkout Service
Checkout Service -> Payment Service
Checkout Service -> Inventory Service
Payment Service -> Payment DB
```

## Retry and exponential backoff (`retry-backoff`)

- Objective: Use retries with backoff to ride out intermittent errors.
- Needs: A call that sometimes fails.
- Initial conditions: Payment Service fails 40% of calls; up to 4 attempts, 100 ms doubling backoff.
- Expected behaviour: Most requests succeed after retries; a few exhaust all attempts.
- State changes: Payment Service: degraded.
- Metrics: Retries, Retry exhaustion, Success rate
- Why: If failures are independent, the chance that all four attempts fail is 0.4 to the fourth power, about 3%. The price is extra load and latency.
- Seed 8, 15 s simulated

```
User -> Checkout Service
Checkout Service -> Payment Service
```

## Circuit breaker activation (`circuit-breaker`)

- Objective: Stop calling a failing dependency, then probe for recovery.
- Needs: A call to a dependency that fails for a while.
- Initial conditions: Payment Service is down from second 5 to 16.
- Expected behaviour: The breaker opens, calls fail fast, trial calls reopen it while payments are down, and it closes after recovery.
- State changes: closed, open, half open, open, half open, closed.
- Metrics: Circuit transitions, Short-circuited calls, Failed latency
- Why: An open breaker answers immediately without calling, sparing both sides. A half-open breaker risks a few trial calls to learn whether the dependency is back.
- Seed 9, 30 s simulated

```
User -> Checkout Service
Checkout Service -> Payment Service
```

## Timeout propagation (`timeout-propagation`)

- Objective: Understand what a timeout does and does not cancel.
- Needs: A chain with timeouts at two levels.
- Initial conditions: Payment DB gains 1.2 s; Checkout waits at most 600 ms for payments.
- Expected behaviour: Checkout times out and fails; the payment work finishes late and is ignored.
- State changes: Payment DB: degraded. Checkout Service: degraded.
- Metrics: Timeouts, Late replies, Failed requests
- Why: A timeout ends the caller's wait. It does not stop the callee, which keeps using capacity to produce an answer nobody reads.
- Seed 10, 20 s simulated

```
User -> API Gateway
API Gateway -> Checkout Service
Checkout Service -> Payment Service
Checkout Service -> Inventory Service
Payment Service -> Payment DB
```

## Slow queue consumer (`slow-consumer`)

- Objective: See lag grow when messages arrive faster than they are processed.
- Needs: A producer, a queue and a consumer.
- Initial conditions: 10 messages per second; the worker handles about 7.
- Expected behaviour: Producers succeed while queue depth and lag grow steadily.
- State changes: None: the symptom is queue depth and lag, not a component state.
- Metrics: Queue depth, Consumer lag, Consumer throughput
- Why: A queue decouples the producer from the consumer, so the producer does not notice. The cost appears as lag.
- Seed 7, 30 s simulated; compare with `queue-healthy`

```
User -> Order Service
Order Service -> Order Queue
Order Queue -> Worker
```

## Healthy queue (`queue-healthy`)

- Objective: See a consumer keeping up with its queue.
- Needs: A producer, a queue and a consumer.
- Initial conditions: 10 messages per second; the worker handles about 16.
- Expected behaviour: Depth stays near zero and lag is tiny.
- State changes: None.
- Metrics: Queue depth, Consumer lag
- Why: While consumers are faster than producers, a queue stays almost empty.
- Seed 7, 30 s simulated

```
User -> Order Service
Order Service -> Order Queue
Order Queue -> Worker
```

## Queue saturation and backpressure (`queue-saturation`)

- Objective: Fill a queue and see what its overflow policy does to producers.
- Needs: A producer, a bounded queue and a consumer.
- Initial conditions: 20 messages per second into a 40-message queue; the worker handles about 5.
- Expected behaviour: Backpressure is signalled at 32 messages, then new messages are rejected.
- State changes: Order Queue: healthy, saturated, queue full.
- Metrics: Queue depth, Rejected messages, Backpressure events
- Why: A bounded queue cannot absorb a permanent overload. Rejecting tells producers to slow down; try the other overflow policies to see what they trade.
- Seed 7, 30 s simulated; compare with `queue-healthy`

```
User -> Order Service
Order Service -> Order Queue
Order Queue -> Worker
```

## Consumer outage and recovery (`consumer-outage`)

- Objective: See a queue hold work while its consumer is down, then drain.
- Needs: A producer, a queue and a consumer.
- Initial conditions: The worker is down from second 5 to 13.
- Expected behaviour: Depth rises to about 80, then falls as the restarted worker catches up.
- State changes: Worker: healthy, unavailable, healthy.
- Metrics: Queue depth, Consumer lag, Dead-lettered messages
- Why: Nothing is lost while the consumer is away, as long as the queue has room. Recovery needs spare consumer capacity to drain the backlog.
- Seed 7, 30 s simulated; compare with `queue-healthy`

```
User -> Order Service
Order Service -> Order Queue
Order Queue -> Worker
```

## Cache hits and misses (`cache-hit-miss`)

- Objective: See a cache-aside read: hit, or miss then database then fill.
- Needs: A service with both a cache and a database.
- Initial conditions: Empty cache, 30 keys, 8 s TTL, 5% writes that invalidate.
- Expected behaviour: Mostly misses at first, then a rising hit ratio.
- State changes: None.
- Metrics: Hit ratio, Backend calls
- Why: Each key costs one database read per TTL period or invalidation; everything else is served by the cache.
- Seed 12, 15 s simulated

```
User -> Product Service
Product Service -> Redis Cache
Product Service -> Product DB
```

## Cache stampede (`cache-stampede`)

- Objective: See what happens when a popular key expires under load.
- Needs: A hot key, a cache and a slow database.
- Initial conditions: 80 reads per second, 80% for one key; entries expire after 4 s; the database takes 300 ms.
- Expected behaviour: At each expiry many requests miss at once and all hit the database.
- State changes: Product DB: saturated at each expiry.
- Metrics: Stampede events, Backend calls, P99 latency
- Why: Until the first fetch finishes, every other request also finds the key missing and fetches it too.
- Seed 11, 15 s simulated

```
User -> Product Service
Product Service -> Redis Cache
Product Service -> Product DB
```

## Cache stampede mitigation (`stampede-mitigation`)

- Objective: Let only one request refill an expired key.
- Needs: The cache stampede scenario.
- Initial conditions: The same load with request coalescing (single flight).
- Expected behaviour: One database read per expired key; other requests wait for it.
- State changes: Product DB stays healthy.
- Metrics: Backend calls, Coalesced lookups, P99 latency
- Why: Coalescing makes later misses wait for the fetch already in progress. Try stale-while-revalidate to serve the old value instead of waiting.
- Seed 11, 15 s simulated; compare with `cache-stampede`

```
User -> Product Service
Product Service -> Redis Cache
Product Service -> Product DB
```

## Database replica lag (`replica-lag`)

- Objective: See stale reads when a replica falls behind its primary.
- Needs: A primary database and a read replica.
- Initial conditions: 50 ms replication delay; 3 s extra from second 6 to 14.
- Expected behaviour: Reads soon after a write return old data while lag is high.
- State changes: Read Replica: healthy, stale replica, healthy.
- Metrics: Stale reads, Replication lag
- Why: The replica only shows writes it has applied. A read that arrives before its write has replicated breaks read-after-write consistency.
- Seed 13, 25 s simulated

```
User -> Profile Service
Profile Service -> Primary DB : write
Profile Service -> Read Replica : read
Primary DB -> Read Replica : replicate
```

## Replica outage and catch-up (`replica-recovery`)

- Objective: See reads move to the primary and the replica catch up afterwards.
- Needs: A primary database and a read replica.
- Initial conditions: The replica is down from second 6 to 13.
- Expected behaviour: Reads are served by the primary; the replica applies the missed writes on return.
- State changes: Read Replica: unavailable, then healthy.
- Metrics: Replica reads, Replication lag, Success rate
- Why: Writes made during the outage are applied after the replica returns. Routing reads to the primary keeps them correct at the cost of primary load.
- Seed 14, 25 s simulated

```
User -> Profile Service
Profile Service -> Primary DB : write
Profile Service -> Read Replica : read
Primary DB -> Read Replica : replicate
```
