# Phase 3.1 — component metrics and active requests

All figures are accumulated from recorded events; incremental and recomputed results are equal.

## Per component (calls made **to** it)

Calls in, succeeded, failed, error rate, average / P50 / P95 / P99 latency of attempts, throughput (successful calls per simulated second), availability, timeouts (total, connect, processing), retries, open attempts now and at peak, state. Entry components also have requests started, succeeded and failed.

## System

`active`: requests in flight now, at peak, succeeded and failed. Shed requests are not active. `calls` also counts connect and processing timeouts.

## Over time

Series use the existing buckets (1 s, widening so there are at most 600). Each bucket has the highest number of requests in flight; `componentSeries` has per component: succeeded, failed, timeouts, retries, peak open attempts, average latency of successful calls (empty when none).

A short circuit or bulkhead refusal ends a call that was never sent, so it does not change the open-attempt count.

## In the application

Component inspector: facts and three charts, or an explicit note when the component received no calls. **Components** table: calls, error rate, P95, timeouts and peak, busiest first; its names select the component. Results: requests in flight over time.

Charts use the application's own canvas drawing; no charting library was added.
