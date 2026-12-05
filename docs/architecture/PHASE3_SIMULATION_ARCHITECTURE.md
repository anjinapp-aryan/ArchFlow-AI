# State-driven simulation: architecture

Package `@archflow/simulation` (private, no new third-party dependency) plus the Simulate tab in `apps/web`.

## Data flow

```
canonical diagram + archflow.simulation/1 configuration
  -> model.ts (closed, bounded schema) + diagram checks (kernel.ts)
  -> topology.ts (roles and directed connectors)
  -> kernel.ts: scheduler.ts + rng.ts, calls, resilience.ts, failures.ts, queues, cache, replicas
  -> SimEvent log (events.ts)  -> metrics.ts   (metrics, series, comparison)
                               -> explain.ts   (sentences)
                               -> visualize.ts (canonical animation + story)
  -> existing renderer adapter -> existing engine, player, story mode and video export
```

## Boundaries

| Concern | Where | Rule |
| --- | --- | --- |
| Architecture | canonical model, unchanged (still schema minor 4) | the simulation only reads it |
| Scenario / configuration | `model.ts`, `scenarios.ts` | data only; unknown keys are errors |
| Engine | `kernel.ts` and helpers | no DOM, no wall clock, no `Math.random`, no UI state |
| Visualisation | `visualize.ts` | draws only recorded events and states |
| UI | `simulate-ui.ts` (DOM), `simulate-model.ts` (pure) | never changes simulation state |
| Playback and export | existing `player.ts`, `export.ts` | no second renderer, no second clock |

## How playback relates to the engine

The tab runs the whole simulation first (in batches of 20,000 events, cancellable), then plays the recorded result with the application's own player. Play, pause, speed, seek and "Previous / Next event" therefore move through a finished, deterministic record; they cannot change results. Injecting a failure "at the playhead" adds it to the configuration with that start time and runs again; everything before that instant is identical. The kernel itself also supports `start`, `pause`, `resume`, `step(n)`, `advanceTo`, `stop`, `reset`, `snapshot` and `restore`.

## Visualisation rules

- Time is stretched: animation length is three times the simulated length, kept between 20 and 90 seconds.
- A packet is drawn for 500 ms, longer than its stretched network time, and an effect is never drawn before its cause. Within a request chain, packets can therefore lag behind component state changes.
- Only a sample of requests is drawn: one per 1.5 s of animation, preferring one that failed, at most 120. The UI states how many. Metrics always cover every request.
- No LLM is involved anywhere in the simulation.

## Reuse decisions

See `docs/audits/PHASE3_IMPLEMENTATION_BASELINE.md`, section 4.
