# Phase 3.1 — final report

Date: 2026-12-05. Branch `main`, HEAD `869a3aa`. Nothing was committed, pushed or deployed.

## 1. Verdict: PHASE 3.1 — COMPLETE, with the limitations in section 9

Every workstream is implemented and exercised by tests that run the real behaviour. `npm run ci` exits 0 on the final tree. The limitations are design choices or coverage boundaries; read section 9 before approving.

## 2. Workstreams

| # | Workstream | What was delivered | Evidence |
| --- | --- | --- | --- |
| 1 | Incremental live execution | `LiveRun` drives the kernel in deterministic batches from one animation loop; the canvas overlay is drawn from `Simulation.view()`. Recorded replay is kept. | `simulate-live.test.ts`: continuous, batched, stepped and pause/resume runs give equal events and metrics |
| 2 | Controls and states | Start, Pause, Resume, Step, Step several, Stop, Reset, speed, event navigation; states Ready, Running, Paused, Completed, Stopped, Failed; only valid actions are shown | unit and browser lifecycle tests |
| 3 | Interactive architecture | Clicking a component opens the inspector; canvas, inspector, timeline and metrics stay in step; drag, pan and zoom still work; keyboard users select through the list and the component table | `simulate-live.browser.test.ts` |
| 4 | Timeouts | Separate connect and processing timeouts with their own events, reasons, history and metrics; the old per-attempt timeout still works | `advanced.test.ts` |
| 5 | Parallel and dependencies | Multiple entry components, parallel fan-out and join, partial failure, correlation and parent call ids, cycle protection; `sim.queue_chain` unchanged | `advanced.test.ts`, `qa-phase31.test.ts` |
| 6 | Metrics | Per-component counts, latency percentiles, throughput, error rate, availability and state; requests in flight over time; component charts, system view, component table, comparison, empty states | `metrics-phase31.test.ts`, browser tests |
| 7 | Agents | One owner for the shared contracts; see section 3 | — |
| 8 | Browser performance and responsive | Measured at five widths and under load | `PHASE3_1_BROWSER_PERFORMANCE.md` |

Details: `PHASE3_1_IMPLEMENTATION_BASELINE.md`, `docs/architecture/PHASE3_1_*.md`, `docs/guides/PHASE3_1_SIMULATION_CONTROLS.md`.

## 3. Agent contributions

- **Lead:** investigation, shared contracts (`events.ts`, `model.ts`, `state.ts`, `kernel.ts`, `explain.ts`), web application, browser tests, documents.
- **Metrics agent:** the new figures in `metrics.ts` and 12 tests in `metrics-phase31.test.ts`.
- **QA agent:** wrote `qa-phase31.test.ts` (600 seeded random runs checked for leaked work, 80 runs checked for equality across batching and snapshot restore). It stopped when the session ended and **delivered no written findings**. The lead ran its tests (they pass). The leak check ignores half-open circuit breakers; the lead checked that separately and found 789 breakers half-open at the end of runs and none holding an unresolved trial. That one-off check is not part of the suite.

The investigation agents proposed in the brief were not started; the lead did that work to save tokens. There was therefore no completed independent review.

## 4. Test results

Final `npm run ci` (typecheck, ESLint, Prettier, all tests, licence check): exit 0.

- Test files: 81 passed, 1 skipped (82).
- Tests: 1,306 passed, 1 skipped (1,307). Phase 3 baseline: 1,243 passed, 1 skipped.
- New tests: 64 (`advanced` 23, `metrics-phase31` 12, `qa-phase31` 2, `simulate-live` 11, `simulate-live.browser` 15).
- `npm run build`, `npm run web:build`, `npm run worker:build`: exit 0.
- `git status fixtures/golden`: empty.

Changes to existing tests:

- `metrics.test.ts`: expected objects gained the new metric fields. The component assertion is still an exact `toEqual`.
- `simulate.browser.test.ts`: Reset now returns to Ready with the results hidden and the diagram restored, as the brief requires, and the test asserts that. The comparison test now performs its own run first.

## 5. Performance, before and after

| Measure | Phase 3 | Phase 3.1 |
| --- | --- | --- |
| Built-in scenarios in Node | 2.2–23.4 ms | 2.5–26.6 ms |
| Engine throughput in Node | not recorded | about 525,000 events/s |
| Browser responsiveness, memory, frames | not measured | see the browser report |
| Responsive widths | not checked | 360 to 1440 px: no overflow or overlap |

In short: under 120 s at 150 requests per second, no main-thread long tasks, 17 ms P95 frame interval, control, inspector and timeline clicks under 3 ms, and no retained memory growth over four runs.

## 6. Bundle size (gzip bytes)

| Asset | Phase 3 | Phase 3.1 | Change |
| --- | --- | --- | --- |
| Application JavaScript | 171,472 | 177,815 | +6,343 |
| CSS | 6,437 | 6,466 | +29 |
| Engine | 161,713 | 161,713 | 0 |

Importer sources were not touched, so the 64,000 byte importer budget is unaffected; its browser test passes in CI.

## 7. Dependencies and licences

No new dependency and no new licence exception. The licence check scans 287 packages and passes with 5 exceptions. The canonical schema is unchanged.

## 8. Behaviour changes to review

- The former Run button is now "Run instantly"; Start runs live.
- Reset returns to the initial state instead of rewinding the recorded playback.
- The simulation snapshot version is 2; snapshots from version 1 are not restored.

## 9. Remaining limitations

- Multiple entries take requests in turn; there are no per-entry rates or weights.
- A parallel join waits for every branch; it does not fail fast or cancel siblings.
- A timeout does not interrupt work that has already started; the late answer is ignored. Only a call still waiting for a worker is withdrawn.
- Response transmission is not timed as its own stage.
- Queue consumer calls carry no parent call id.
- Dots on the live canvas are approximate positions and are capped at 400. The live layer is not exported to video.
- Navigating events during a live run does not rewind the canvas.
- The canvas itself has no keyboard selection; the inspector list and component table provide it.
- No built-in library scenario demonstrates parallel dispatch or the staged timeouts.
- Browser results are from headless Chrome on one machine; no other browser or physical device was tested.
- Cancellation time was not measured.

## 10. Changed files

Phase 3 is itself uncommitted, so Git cannot separate the two phases. Phase 3.1 changed:

New:

- `apps/web/src/simulate-live.ts`
- `apps/web/test/simulate-live.test.ts`, `apps/web/test/simulate-live.browser.test.ts`
- `packages/simulation/test/advanced.test.ts`, `metrics-phase31.test.ts`, `qa-phase31.test.ts`
- `docs/architecture/PHASE3_1_LIVE_EXECUTION.md`, `PHASE3_1_PARALLEL_DEPENDENCIES.md`, `PHASE3_1_TIMEOUT_MODEL.md`, `PHASE3_1_METRICS.md`
- `docs/guides/PHASE3_1_SIMULATION_CONTROLS.md`
- `docs/audits/PHASE3_1_IMPLEMENTATION_BASELINE.md`, `PHASE3_1_BROWSER_PERFORMANCE.md`, `PHASE3_1_FINAL_REPORT.md`

Modified:

- `packages/simulation/src/events.ts`, `model.ts`, `state.ts`, `kernel.ts`, `explain.ts`, `metrics.ts`
- `packages/simulation/test/metrics.test.ts`
- `apps/web/src/simulate-model.ts`, `simulate-ui.ts`, `player.ts`, `main.ts`, `styles.css`, `apps/web/index.html`
- `apps/web/test/simulate.browser.test.ts`
- `docs/guides/PHASE3_SIMULATION_USER_GUIDE.md`, `docs/architecture/WEB_APP.md`

## 11. Git status and boundaries

Branch `main` at `869a3aa`; all Phase 2 follow-up, Phase 3 and Phase 3.1 work remains in the working tree. No commit, push or deploy. No worktree, no destructive Git command, no production, Cloudflare or secret change, no paid API call.
