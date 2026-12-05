# Phase 3.1 — live execution

## Two ways to see a run

| | Live run | Recorded run |
| --- | --- | --- |
| How it starts | **Start** or **Step** | **Run instantly**, or **Replay** of a completed live run |
| What is computed | Only the events up to the current simulated time | The whole run |
| What the canvas shows | The diagram with dots and labels drawn from the kernel's present state | The canonical animation made from the event record (sampled requests, stretched time) |
| Playback bar | Disabled | Play, pause, seek, speed |
| Video export | Not of the live layer | Yes |

Both use the same kernel, so the same configuration and seed give the same events and metrics.

## Parts

- `Simulation` (kernel): unchanged scheduler and clock. `advanceTo(t, maxEvents)` and `step(n)` already gave results independent of batch boundaries; `view()` is new and returns open calls, queued messages being consumed and component state from the run state.
- `LiveRun` (`apps/web/src/simulate-live.ts`): lifecycle without DOM or timers. States: ready, running, paused, completed, stopped, failed. `LIVE_ACTIONS` lists the actions each state accepts; others are refused.
- `SimulateUi`: one `requestAnimationFrame` loop. Each frame asks for `elapsed × speed` simulated milliseconds (elapsed capped at 100 ms) in at most 4,000 scheduler tasks. If the batch is not enough the rest is dropped from the request, not queued, so a heavy run goes slower than asked and the page stays usable. Panels refresh every 500 ms.
- `Player.layer`: a paint callback over each frame, never used by export.

The wall clock decides only how far each call advances. It is not an input of the simulation.

## Rules

- Pause, Stop and Reset act between frames, so no scheduled task is ever half processed.
- Stop keeps what was recorded; **Start** after Stop begins again from time 0.
- Step processes scheduled tasks (one, or ten), which may be fewer or more recorded events.
- A configuration change does not alter a live run in progress; reset or start again.
- **Inject at playhead** during a live run rebuilds the run to the same instant with the failure added, then pauses.
- An exception while processing puts the run in `failed` with its message.

## What a dot means

A dot is one open call attempt (or one queued message being consumed). While travelling its position is the time since it was sent over the configured network latency (jitter is not known to the view, so it is approximate); while being handled it rests near the callee; on the way back it moves to the caller. At most 400 are drawn.
