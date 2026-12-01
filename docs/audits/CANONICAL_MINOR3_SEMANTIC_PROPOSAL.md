# Proposal: canonical semantics for connector timeouts and failure isolation

**Date:** 2026-11-30
**Status:** PROPOSAL ONLY. Nothing here is implemented. It needs the owner's approval before any schema, importer or synthesizer change.
**Context:**
- Phase 1, Batch 1 imports the draw.io `timeout` and `isolates_failure` attributes but only validates and reports them (`drawio.attribute_unsupported`). The canonical model has no field for either.
- See `PHASE1_BATCH1_A2_A3_IMPLEMENTATION.md`.

## 1. Summary

The proposal is to add two **optional, additive connector fields**:

| Field | Type | Meaning in one line |
| --- | --- | --- |
| `edge.timeoutMs` | number, 1 … 600 000 (ms) | How long the caller (`from`) waits for an answer on this connector before it gives up. |
| `edge.isolatesFailure` | boolean | A failure of the callee (`to`) does not travel back past this connector to the caller. The caller is protected, for example by a circuit breaker, bulkhead, fallback or asynchronous boundary. |

Both fields belong to the **connector**, not the component. The same service can call one dependency with a 200 ms timeout behind a breaker and another with a 5 s timeout and no protection.

Component-level values (a draw.io `timeout` on a shape) are **not** proposed. They stay reported as unsupported, because a per-component timeout is ambiguous: the component's own processing time, or what it waits for when calling others?

## 2. Field ownership and meaning

### 2.1 `edge.timeoutMs`

- **Owner:** the caller, at the connector's `from` end. It is the caller's patience for this one call.
- **Applies to:**

| `interaction` (effective, via `edgeInteraction`) | Meaning of `timeoutMs` | Validator |
| --- | --- | --- |
| `sync_request` | Caller waits at most `timeoutMs` for the response, then gives up (timeout), and retries if a retry is scripted. | OK |
| `monitoring` | The probe counts as failed when no answer arrives within `timeoutMs`. | OK |
| `async_message` | No one waits for an answer, so a timeout has no request/response meaning. A publish-acknowledgement timeout is out of scope. | **warning** `edge.timeout_on_async` (kept, ignored by the synthesizer) |
| `response` | A return path does not wait. | **error** `edge.timeout_on_response` |

- **Relation to scenario events.** The scenario's `timeout` event (`TimeoutEventSchema`) keeps its role: it is the moment the caller gives up.
  - `timeoutMs` on the diagram is the **default duration** the synthesizer uses when it generates such an event for this connector.
  - Hand-written or AI-written scenarios may still give any `durationMs`.
  - A **warning** `timeout.mismatch_edge` is raised when a `timeout` event waiting on a packet over this connector has a different duration.

### 2.2 `edge.isolatesFailure`

- **Owner:** the caller side of the connector. The protection lives in the caller: a breaker, a bulkhead, a fallback, or queueing.
- **Meaning:** when the callee (`to`) is `down` or its call fails, the caller does not become `down`/`warn` because of it.
  - The caller answers its own caller normally (fallback or degraded answer).
  - Failure propagation stops at this connector.
- **Default when absent:**

| Effective interaction | Implied isolation when the field is absent | Explicit `false` |
| --- | --- | --- |
| `sync_request` | `false`: the failure propagates to the caller | Same as absent |
| `async_message` | `true`: a queue or event boundary decouples the producer from consumer failures | Allowed: the producer is affected, for example by a blocking publish or a full broker |
| `monitoring` | n/a: probes never carry failures upstream | **warning** `edge.isolation_on_monitoring` |
| `response` | n/a | **error** `edge.isolation_on_response` |

## 3. Interaction with sync/async semantics

- `interaction` remains the single source of **what the connector is**. The two new fields describe **how failures behave on it**.
- An explicit `isolatesFailure: false` on an `async_message` connector is the only case that contradicts the default. It is accepted as written, because the author knows the producer blocks.
- The draw.io importer maps:
  - `async` to `interaction` (done in Batch 1);
  - `timeout` on a connector to `timeoutMs`;
  - `isolates_failure` on a connector to `isolatesFailure`.

  On a shape, `timeout` and `isolates_failure` stay `drawio.attribute_unsupported`.

## 4. Unit conventions

- Milliseconds, as every canonical time (`t`, `durationMs`).
- Range 1 … `LIMITS.maxDurationMs` (600 000).
- Must be finite and non-zero.
- Fractions are allowed but discouraged; importers round to an integer.
- Importers accept `250`, `250ms` and `1.5s` (`parseDurationMs`, already shipped). Bare numbers are milliseconds.
- Values outside the range are rejected with `drawio.attribute_invalid`, never clamped.

## 5. Migration behaviour

- Additive minor: `schemaMinor` 3, or 4 if connection anchors (A1) land in minor 3 first. The two changes can share one minor if they are approved together.
- No migration function is needed (as with minors 1 and 2): documents of earlier minors stay valid unchanged and **mean exactly what they meant before**. A missing field means today's behaviour.
- Documents that use the new fields must declare the new minor. Older ArchFlow builds reject them with `version.minor_newer` instead of silently dropping the fields. This is the existing rule.

## 6. Synthesizer behaviour

1. **Timeout duration.** When a failure is injected in `timeout` mode on a connector:
   - The `timeout` event duration is `edge.timeoutMs`, falling back to `SynthesisOptions.timeoutMs` (default 1500 ms).
   - The same applies to probe timeouts on `monitoring` connectors.
   - Precedence: explicit per-call option (none today), then `edge.timeoutMs`, then the global option.
2. **No other change in this step.** Retry counts, the error mode and routing are unchanged. Generated scenarios for documents without the field are byte-identical, so the goldens hold.
3. **Isolation without propagation.** Until failure propagation (roadmap item M) is approved, `isolatesFailure` is **stored, validated and shown** (diagnostics and connector tooltip text), but it does not change generated events. Today's synthesizer does not propagate failures at all, so there is nothing to stop yet. Stating this avoids a field that seems to do something it doesn't.

## 7. Failure propagation behaviour (with roadmap item M, separate approval)

This is defined now so that the field's meaning does not change later.

- A failure starts at a node that is `down`, or at a connector whose call fails.
- For each caller of the failed callee, over `sync_request` connectors:
  - **If `isolatesFailure` is true:** the caller's call ends in a fallback answer, shown as a `success` packet labelled "fallback". The caller stays `ok`, and propagation stops.
  - **Otherwise:** after `timeoutMs` (timeout mode) or at once (error mode), the caller becomes `warn`. Its own pending request toward its caller then fails in turn, which continues the propagation one hop up.
- Asynchronous connectors stop propagation by default (implied isolation). The messages are shown as queued or undelivered, not as errors to the producer.
- Propagation is deterministic: breadth-first in event-time order, ties broken by document order. There is no randomness.

## 8. Backward compatibility

| Area | Effect |
| --- | --- |
| Existing canonical documents (minor 0–2) | Valid and unchanged; same rendering and same generated scenarios |
| Goldens (display-list and pixels) | Unchanged: no fixture sets the new fields |
| Importers | draw.io only: `timeout` and `isolates_failure` on connectors are applied instead of reported as unsupported. Mermaid, PlantUML and text: unchanged |
| LLM path (`llm-instructions`) | Unchanged. The reply schema `archflow.instructions/2` does not emit canonical fields; prompts are not touched |
| Renderer adapter and engine | Unchanged (no visual encoding proposed; an optional label suffix such as "≤ 2 s" could be a later, separate decision) |
| Export | Unchanged |

## 9. Decisions requested

1. Approve the two fields (`edge.timeoutMs`, `edge.isolatesFailure`) and their connector ownership.
2. Approve the validator rules in §2: two warnings and two errors, plus the `timeout.mismatch_edge` warning.
3. Approve synthesizer step 1 (§6), which uses `timeoutMs` as the timeout duration, and confirm that isolation stays inert until item M.
4. Choose the minor: share minor 3 with A1 anchors, or use minor 4.
5. Confirm that shape-level `timeout` and `isolates_failure` stay unsupported.
