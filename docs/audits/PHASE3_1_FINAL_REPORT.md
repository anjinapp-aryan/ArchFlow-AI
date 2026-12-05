# Phase 3.1 — final report

Date: 2026-12-05. Updated the same day by the final acceptance audit (sections 12 to 15). The implementation was written on top of `869a3aa`; it has since been committed as `08a752a`, and local `main` matches `origin/main`. Whether it has been deployed was not checked.

## 1. Verdict: PHASE 3.1 — ACCEPTED, with open defects (section 14) and the limitations in section 9

Every workstream is implemented and exercised by tests that run the real behaviour. `npm run ci` exits 0. The independent review found no high-severity defect. It did find defects in the engine that are not fixed, because the audit did not authorise application code changes.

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
- **QA agent:** wrote `qa-phase31.test.ts` (600 seeded random runs checked for leaked work, 80 runs checked for equality across batching and snapshot restore). It stopped when the session ended and **delivered no written findings**. The lead ran its tests (they pass). The leak check ignores half-open circuit breakers; the lead checked that separately and found 789 breakers half-open at the end of runs and none holding an unresolved trial. That one-off check was not part of the suite; section 13 replaces it with tests.

The investigation agents proposed in the brief were not started; the lead did that work to save tokens. There was therefore no completed independent review at that time; see section 14 for the one done during the acceptance audit.

## 4. Test results

Final `npm run ci` (typecheck, ESLint, Prettier, all tests, licence check): exit 0.

- Test files: 81 passed, 1 skipped (82).
- Tests: 1,306 passed, 1 skipped (1,307). Phase 3 baseline: 1,243 passed, 1 skipped.
- New tests in the implementation: 63 (`advanced` 23, `metrics-phase31` 12, `qa-phase31` 2, `simulate-live` 11, `simulate-live.browser` 15).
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
- The simulation snapshot version is 2; snapshots from version 1 are refused (section 12).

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

## 11. Git status and boundaries (at the time of implementation)

Branch `main` at `869a3aa`; all Phase 2 follow-up, Phase 3 and Phase 3.1 work remains in the working tree. No commit, push or deploy. No worktree, no destructive Git command, no production, Cloudflare or secret change, no paid API call.

## 12. Acceptance audit: test counts and snapshot compatibility

**Counts.** The report said 64 new tests. The correct number is 63: `advanced` 23, `metrics-phase31` 12, `qa-phase31` 2, `simulate-live` 11, `simulate-live.browser` 15. Vitest reports those per-file counts, and 1,306 − 1,243 = 63.

**Snapshot version 1: intentionally unsupported, no migration.**

- Version 1 never appeared in a commit: `SNAPSHOT_VERSION` first appears in `08a752a`, already as 2.
- The web application does not call `snapshot()` or `restore()` and stores no snapshots, so no user can hold one.
- A migration would have to reconstruct the version 1 shape without committed code to define or test it. It is not recommended.
- Refusal is explicit: `restore()` returns `sim.snapshot_invalid` with "unknown snapshot version" and leaves the current run unchanged. A new test pins this, and `PHASE3_SIMULATION_DOMAIN_MODEL.md` now states it.

**A test weakened by the version change, now repaired.** `qa-bugs.test.ts` "restore rejects an incomplete run state" still sent version 1, so since the version change it passed without reaching the completeness check. It now sends version 2 and asserts the message "incomplete snapshot".

## 13. Acceptance audit: circuit breaker regression tests

New file `packages/simulation/test/breaker-lifecycle.test.ts`, 4 tests on the real kernel:

- 600 seeded runs end with no request, call, work, scheduled event, bulkhead slot or busy component left, and no half-open breaker with a started but unresolved trial. The test requires more than 20 breakers to end half open, so the check cannot pass vacuously.
- Reset clears breakers, bulkheads and calls, and three repeated runs give a final snapshot equal to the first (10 seeds that end half open).
- Reset while a trial is pending returns the initial snapshot.
- A version 1 snapshot is refused (section 12).

These runs do not include the permanent saturation case of finding 1 below, in which a trial does stay unresolved.

## 14. Independent architecture review

One read-only agent (`cavecrew-reviewer`) reviewed the committed code and wrote probe scripts outside the repository. The lead re-ran its probes: findings 1 to 4 reproduce. Finding 5 comes from reading only. None is fixed.

| # | Severity | Finding | Evidence |
| --- | --- | --- | --- |
| 1 | Medium | A half-open trial queued at a callee with zero capacity (`saturation`, intensity 0) with no timeout never completes. The breaker stays half open and refuses every later call for as long as the callee stays saturated. | Probe: 149 calls short-circuited after 5 s in a 20 s run. When the saturation ends, the breaker closes. `kernel.ts` near line 895, `resilience.ts` `breakerAdmit` |
| 2 | Medium | A replica that is permanently unavailable retries every pending write every 200 ms and never drains. | Probe: 10,781 events healthy, 189,285 with the replica down. At higher rates this could reach the processed-event limit; that was not probed. `kernel.ts` `replicaApply` |
| 3 | Low | `restore()` checks only the top level of the run state. A snapshot with `components: {}` is accepted and the next `step()` throws `TypeError`. Only tests call `restore()`. | Probe. `kernel.ts` `completeRun` |
| 4 | Low | Shedding at `maxInFlight` sets `limitReached`, documented as why the run stopped early, although the run continues to its end. No `sim.limit` event is emitted. | Probe: `finished`, 3,000 ms, `sim.limit_in_flight`, 128 requests shed. `kernel.ts` `startRequest` |
| 5 | Low | With a consumer that refuses only some deliveries, a message may be refunded repeatedly and not reach the dead-letter queue promptly. | Reading only, not probed |

No defect was found in the live execution loop, event scheduling and determinism, pause, resume, stop and cancel, parallel fan-out and join, or the three timeouts.

Suggested follow-up, only if approved: findings 2, 3 and 4 are small and local. Finding 1 needs a decision first: whether a trial with no timeout should be allowed to block the breaker, as an untimed call would in a real system.

## 15. Final acceptance

- `npm run ci` exit 0: test files 82 passed, 1 skipped (83); tests 1,310 passed, 1 skipped (1,311); licence check 287 packages, 5 exceptions.
- 1,310 = 1,306 + the 4 tests of section 13.
- Changed by this audit, not committed: this report, `breaker-lifecycle.test.ts` (new), `qa-bugs.test.ts`, `PHASE3_SIMULATION_DOMAIN_MODEL.md`. No application code changed. No commit, push or deploy.
- Remaining limitations: section 9, plus the open findings in section 14.

## 16. Fixes for findings 2, 3 and 4

Approved by the owner after the audit. Findings 1 and 5 remain open. This section supersedes the "none is fixed" statement in section 14 and the "no application code changed" statement in section 15.

- **Finding 2, replica retries.** A write to a replica inside an `unavailable` failure with no duration (probability 1) is no longer retried; it stays pending, so lag is still visible. Outages that end behave as before. A long outage with a duration is still retried every 200 ms.
- **Finding 3, restore validation.** `restore()` now also checks, against a freshly reset run, the per-component, queue, cache and replica records, the metrics and scheduler fields, and the essential fields of works, calls and breakers. It is not a full schema: a wrong value deeper inside a record is still accepted.
- **Finding 4, limit wording.** `limitReached` keeps its values. Its documentation now says that in-flight shedding does not end the run, and the web application reports "Some requests were shed" for it in place of "Stopped early". No `sim.limit` event was added; each shed request already emits `request.shed`.

Tests: new `packages/simulation/test/audit-fixes.test.ts`, 12 tests. `npm run ci` exit 0: test files 83 passed, 1 skipped (84); tests 1,322 passed, 1 skipped (1,323); licence check passes with 5 exceptions. `build`, `web:build` and `worker:build` exit 0.

Changed, not committed: `kernel.ts`, `simulate-model.ts`, `simulate-ui.ts`, `audit-fixes.test.ts` and this report. No commit, push or deploy.
