# Phase 3 — State-driven simulation: implementation baseline

Written before any Phase 3 code. It records what exists, what Phase 3 can reuse, and how the work is divided.

## 1. Repository state

- Branch `main`, HEAD `869a3aa` ("fixing issues"), working tree clean at the start.
- Phase 2 is **committed** (in `869a3aa`): geometry diagnostics (`apps/web/src/geometry*.ts`, `quality-ui.ts`), themes and contrast (`renderer-adapter/src/{themes,contrast}.ts`), story mode (`renderer-adapter/src/story.ts`, `apps/web/src/{story-ui,overlay}.ts`), export hardening (`apps/web/src/export.ts`). Canonical schema `archflow/canonical@1`, minor 4.
- A1 (connection points), A2/A3 (draw.io semantics) are committed in `05c4b1e` and earlier.
- Baseline CI (Phase 2 final report): 1,050 tests passed, 1 skipped. Re-run at the start of Phase 3; result recorded in the final report.

## 2. Phase 2 readiness

| Capability | Status | Where |
| --- | --- | --- |
| Geometry diagnostics and fixes | present | `apps/web/src/geometry.ts`, `geometry-fix.ts` |
| Editorial themes, contrast checks | present | `renderer-adapter/src/themes.ts`, `contrast.ts` |
| Story chapters, captions, camera keyframes, highlights | present | `renderer-adapter/src/story.ts`, `apps/web/src/story-ui.ts` |
| Story playback and export | present | `apps/web/src/player.ts`, `overlay.ts`, `export.ts` |

Nothing from Phase 2 needs to be rebuilt. Phase 3 reuses story chapters for its walkthrough and the existing export path for video.

## 3. Simulation-related code that already exists

- `scenario-synthesizer` builds an animation *script* from a diagram: deterministic rules, no randomness, fixed 800 ms packets, configured failures (timeout or error with N retries, last attempt always succeeds), health checks, routing rules. It is a choreography generator, not a simulator: there is no time-advancing state, no load, no capacity, no queue depth, no cache, no circuit breaker, no metrics.
- The canonical scenario (packets, node states, timeouts, notes) is the renderer contract. Its validator already encodes request/response, retry, timeout and recovery semantics, which a simulation visualisation must satisfy.
- The application owns its playback clock (`player.ts`); speed, pause, step and seek are exact. Export renders frame by frame from the same document.

No discrete-event engine, scheduler, seeded random generator or metrics code exists anywhere in the repository.

## 4. Reuse decisions

| Need | Decision |
| --- | --- |
| Rendering simulation output | **Reuse** the canonical scenario → renderer adapter → WASM engine → painter chain. The simulation produces a validated canonical scenario from its recorded event log; no second renderer, no second clock. |
| Playback, speed, step, seek, export | **Reuse** `Player` and `export.ts` unchanged. Speed only changes presentation. |
| Walkthrough | **Reuse** canonical `story` chapters and `StoryEditor`; the simulation proposes chapters from its recorded events. |
| Note placement | **Reuse** `placeNote` from `scenario-synthesizer/src/notes.ts`. |
| Connector meaning | **Reuse** `edgeInteraction`-style rules: monitoring connectors are never traffic hops. |
| Priority queue, seeded random | **Build** (about 60 lines). A binary heap and a 32-bit seeded generator are smaller than any dependency and must serialise into snapshots. |
| Discrete-event simulation library | **Rejected.** Maintained JS libraries (SimPy-like ports, `js-simulator`) are unmaintained, untyped, not snapshot-serialisable, or GPL. None models retries, circuit breakers or caches; all would be wrapped anyway. |
| Charts | **Build** small canvas sparklines; there is no chart library in the app and adding one is not justified. |

No new npm dependency is needed. One new **workspace** package (`@archflow/simulation`, MIT, private) is added; it depends only on `@archflow/canonical-model` and `zod` (already used).

## 5. Missing functionality (all of Phase 3)

Simulation domain model and schema; deterministic kernel and scheduler; traffic generation; failure injection and propagation; retry, backoff, jitter, timeout, circuit breaker, bulkhead; queues and backpressure; cache, stampede and mitigations; replica lag; metrics; scenario library; Simulate tab UI; inspection; comparison; story integration.

## 6. Constraints that shape the design

- Canonical scenarios are limited to 5,000 events and 600 s. The visualisation samples requests deterministically when a run is larger, and says so; metrics always cover the whole run.
- Retry packets must reference a failed packet with the same endpoints (`variant: "error"` or a timeout waiting for it). The visualisation marks failed attempts accordingly.
- A component may have only one state at a time (`state.contradictory_overlap`). The kernel keeps one derived display state per component.
- CSP forbids inline styles; the UI uses classes and canvas, as the rest of the app does.
- The importer bundle budget (64,000 gzip bytes) is not affected: the simulation is not part of the importer bundle.
- No schema change to the canonical model is planned: simulation configurations are their own versioned format (`archflow.simulation/1`), downloaded and loaded separately.

## 7. Risks

- Scope is very large; the risk is breadth without depth. Mitigation: one kernel with real behaviour for every area, each covered by integration tests, rather than separate demos.
- Visual density: hundreds of requests cannot all be drawn legibly. Mitigation: time scaling and deterministic request sampling, both reported in the UI.
- `apps/web/src/main.ts` is a shared, large file. Only the lead edits it.

## 8. Ownership

| Workstream | Owner | Files |
| --- | --- | --- |
| Contracts, kernel, scheduler, traffic, failures, resilience, queue, cache, replica (A–E) | Lead | `packages/simulation/src/*` except `metrics.ts` |
| Metrics (F) | Metrics agent, reviewed by lead | `packages/simulation/src/metrics.ts`, its tests |
| Scenario library and catalog (G, content) | Lead | `packages/simulation/src/scenarios.ts` |
| UI and integration (G) | Lead | `apps/web/src/simulate-ui.ts`, `main.ts`, `index.html`, `styles.css` |
| Independent QA and determinism review (H) | QA agent (read-only review, then tests in its own files) | `packages/simulation/test/qa-*.test.ts` |
| Reuse and architecture review (I) | done in this document by the lead | — |

The contracts (`model.ts`, `kernel.ts` types) are written first and owned by the lead; agents implement against the written contract, never a speculative one.
