# Simulation domain model

Source of truth: `packages/simulation/src/{model,events,state,topology}.ts`.

## Architecture entities

Components and connectors keep their canonical ids. Roles are derived from node kind and label, and can be overridden with `components.<id>.role`: `client`, `gateway`, `balancer`, `service`, `db`, `replica`, `cache`, `queue`, `external`.

Connectors carry traffic in the arrow direction (`backward` is reversed; `both` and `none` are used from `from` to `to`). `monitoring` and `response` connectors are never traffic hops. Dashed or dotted connectors are asynchronous.

## Configuration (`archflow.simulation/1`)

`schema`, `id`, `name`, `description?`, `seed`, `durationMs`, `traffic`, `network`, `defaults`, `components`, `failures`, `resilience` (all connectors), `links` (per connector id), `limits?`.

- `traffic`: `entry?`, `pattern` (fixed, burst, spike), `ratePerSec`, `arrival` (uniform, poisson), `burstSize`, `burstEveryMs`, `spike`, `writeRatio`, `keys`, `hotKeyShare`, `stopAtMs?`.
- `components.<id>`: `role`, `serviceMs`, `jitterMs`, `concurrency`, `waitLimit`, `queue`, `cache`, `replica`, `readFrom`.
- `failures[]`: `id`, `target` (component; a connector id for `network`), `type`, `startMs`, `durationMs?`, `probability?`, `intensity?`, `recovery`.
- Resilience policy: `timeoutMs`, `retry`, `circuitBreaker`, `bulkhead`, `optional`.

Limits are in `SIM_LIMITS`. Invalid input produces stable `sim.*` codes (`SIM_CODES`); structural errors are `sim.schema.<zod code>` with a JSON Pointer.

## Component states

`healthy`, `degraded`, `unavailable`, `recovering`, `saturated`, `circuit_open`, `circuit_half_open`, `queue_full`, `stale_replica`. `STATES_BY_ROLE` lists which roles can take which. The state is derived, not set: highest first, unavailable, breaker open, breaker half-open, queue full, queue backpressure, stale replica, saturated (workers full and calls waiting), recovering, degraded (an active failure, or a downstream call failed in the last 1.5 s), healthy. A breaker state is shown on the **caller**, which owns the breaker.

## Events

One flat record: `id`, `seq`, `t`, `type`, and the fields relevant to the type (`source`, `target`, `link`, `correlationId`, `callId`, `attempt`, `op`, `key`, `outcome`, `reason`, `durationMs`, `value`, `from`, `to`, `failureId`, `detail`). Types are listed in `SIM_EVENT_TYPES`. For `call.reply`, `source` is the callee. No payload data is stored.

## Snapshots

`snapshot()` serialises the whole run state (`RunState`) as JSON with a version and a fingerprint of the configuration and topology. `restore()` refuses a snapshot from another configuration or another snapshot version, and an incomplete one (`sim.snapshot_invalid`, the message says which); the current run is left unchanged. The version is 2. Version 1 existed only in uncommitted development builds and is not migrated. Snapshots are an engine API; the UI does not load snapshot files.
