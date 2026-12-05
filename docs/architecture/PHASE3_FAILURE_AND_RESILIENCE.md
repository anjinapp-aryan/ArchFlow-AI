# Traffic, failures and resilience: behaviour and assumptions

## Requests

One entry component sends all requests. A component first does its own work (`serviceMs` plus jitter) while holding one of its workers, then calls its dependencies **one after another** in connector order, keeping the worker until they answer. A balancer calls one dependency in turn, skipping unavailable ones. Dashed connectors are fire and forget. There is no path-based routing and no parallel synchronous fan-out.

When all workers are busy, calls wait (`waitLimit`); beyond that they are rejected.

## Failures

| Type | Effect (default intensity or probability) |
| --- | --- |
| `unavailable` | calls are refused; waiting calls are dropped |
| `latency` | added processing time (500 ms) |
| `intermittent` / `error` | calls answered with an error (30% / 100%) |
| `network` | calls lost on the way (100%); without a timeout the caller notices after one round trip |
| `saturation` | capacity multiplied (0.1) |
| `connection_exhaustion` | at most N concurrent calls (1), no waiting |
| `degraded` | processing time multiplied (4) |
| `replica_lag` | added replication delay (3000 ms) |

"Database unavailable" and "dependency failure" are `unavailable` on that component. Propagation is not scripted: a caller fails only because a call it needs fails, unless the connector is `optional`. Gradual recovery weakens the effect in five steps over `rampMs`, then records `recovery.end`.

## Resilience (per connector)

- **Timeout**: per attempt, at the caller. It does not cancel the callee; the late answer is recorded (`call.late`) and ignored. There is no separate connection or processing timeout.
- **Retry**: `maxAttempts` includes the first; backoff none, fixed or capped exponential; jitter none, equal or full, from the seeded stream; `retryOn` defaults to timeout, unavailable, rejected and network (add `error` for error responses). Open breakers, bulkhead and full-queue refusals are not retried. A retry already scheduled is not cancelled if a caller further up gives up.
- **Circuit breaker**: closed, open, half open. Opens when the failure rate in the rolling window reaches the threshold with at least `minimumCalls`; after `openMs` allows `halfOpenTrials`; all succeeding closes it, one failing reopens it. Results of calls sent before a transition are ignored.
- **Bulkhead**: limit of concurrent calls on the connector.
