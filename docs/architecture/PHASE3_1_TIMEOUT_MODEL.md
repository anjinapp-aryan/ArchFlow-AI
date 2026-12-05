# Phase 3.1 — connect and processing timeouts

Per connector (or default) policy, each optional and per attempt:

| Field | Runs from | Until |
| --- | --- | --- |
| `connectTimeoutMs` | the caller sends | the callee **starts** on the call: network travel plus waiting for a free worker. For a queue: the call reaches the queue |
| `processingTimeoutMs` | that moment | the answer reaches the caller (processing, the callee's own calls and the answer's travel) |
| `timeoutMs` (existing) | the caller sends | the answer reaches the caller |

All three may be combined; the first to expire ends the attempt. Request transmission and response delivery are not timed separately: the model has one network delay in each direction and a caller cannot tell them apart.

## Events

- `call.connected`: emitted only when a staged timeout is configured, so older runs record the same events as before.
- `call.timeout` with `stage: "connect"` or `"processing"`; no `stage` for `timeoutMs`. The failure reason stays `timeout`, so `retryOn` and breakers treat all three alike.
- `call.cancelled`: a staged timeout withdrew a call still waiting for a worker.

## What expiry cancels

| Situation | Staged timeout | `timeoutMs` (unchanged) |
| --- | --- | --- |
| Not yet arrived | Never delivered | Never delivered |
| Waiting for a worker | Removed from the line | Stays and is processed |
| Being processed | Continues; the answer is `call.late` | Same |
| Producer blocked on a full queue | Removed | Removed |

Work already started is not interrupted, and its downstream calls and retries still run.

A lost call (network failure) is noticed by whichever of `timeoutMs` or `connectTimeoutMs` is set; with only `processingTimeoutMs` it is noticed after a network round trip.

## Compatibility

Existing configurations have neither field and behave as before. The canonical diagram schema is unchanged. Snapshot version is now 2: snapshots live only in memory, and older ones are refused.
