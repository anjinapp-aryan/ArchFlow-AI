# Queue, cache and replication models

Simplified teaching models. They do not reproduce any product's internals.

## Queue

A producer's call succeeds when the queue accepts the message. Consumers are the components the queue points at; each processes `concurrency` messages at once (default 1). `delivery`: `competing` (one shared line, consumers take turns) or `fanout` (a copy per consumer; capacity applies to the fullest line). Overflow: `reject`, `drop_newest` (producer told it succeeded), `drop_oldest`, `block` (producer waits; if it times out, its message is discarded). Backpressure is signalled at `highWatermark` (80%) and cleared at half that; it is a signal only and does not slow producers by itself. A failed message is redelivered up to `maxDeliveries`, then dead-lettered; a delivery that failed because the consumer was down does not count. A consumer that goes down fails the message it was processing, which returns to the queue. A consumer fed by several queues offers each freed worker to them in turn; calls already waiting at the consumer go first. A connector from one queue to another is not simulated and the configuration is refused (`sim.queue_chain`).

## Cache

A service with connectors to both a cache and a database uses cache-aside: read the cache, on a miss read the database, then store. A cache with its own connector to a database is read-through. Writes go to the database and then invalidate the key. Entries expire after `ttlMs` plus up to `ttlJitterMs`. `prewarm` starts with every key present. `invalidations` remove one key or all at set times. A broken cache falls back to the database. There is no size limit and no eviction.

Stampede: `cache.stampede` is recorded when `stampedeThreshold` fetches of one key run at once. Mitigations: `coalesce` (later misses wait for the fetch in progress), `stale_while_revalidate` (serve the expired value; one caller refreshes in the background), and TTL jitter.

## Replication

A replica follows the database connected to it, otherwise the first database. Writes reach it after `lagMs` (plus any `replica_lag` failure), in order. Reads go to the replica when the caller has a connector to it (`readFrom: "primary"` turns this off); if the replica is unavailable they go to the primary. A read of a key with an unapplied write is a `replica.stale_read`. The replica shows `stale_replica` while a write older than `staleAfterMs` is unapplied. Writes made while it is down are applied after it returns. There is no failover, conflict handling or quorum.
