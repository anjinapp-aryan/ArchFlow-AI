# Metrics and observability

`metrics.ts` builds every figure from recorded events, incrementally. Nothing is sampled or invented.

- Requests: total, succeeded, failed, shed, in flight, failure reasons, success rate (of ended requests), throughput (successes per elapsed second), latency average, P50, P95, P99, maximum of successful requests.
- Calls: attempts, outcomes, timeouts, retries, exhausted, short circuits, bulkhead refusals, late and lost.
- Circuit transitions; failure and recovery counts; recovery time (from a failure's end to the first successful request that started afterwards, on any path).
- Components: state, incoming calls, refusals, error rate, latency, availability (share of time not `unavailable`), time in each state, most calls waiting.
- Queues: enqueued, rejected, dropped, dispatched, acknowledged, redelivered, dead-lettered, depth, lag, backpressure signals, consumer throughput.
- Caches: hits, misses, stale hits, coalesced, hit ratio, fills, invalidations, stampedes, peak concurrent fetches.
- Replicas: writes, applied, reads, stale reads and ratio, replication lag.
- Time series: one-second buckets (widened beyond 600 buckets).

Percentiles use nearest rank. Empty sets and zero denominators give `null`, shown as a dash. `compareMetrics` has a fixed list of rows, each marked higher-is-better, lower-is-better or neutral; the UI warns when two runs differ in architecture, duration, seed or traffic.

Not provided: active-request counts over time and per-component charts. Charts are system-wide (outcomes per second, P95 latency, deepest queue).
