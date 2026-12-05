# Phase 3 — Test and performance report

## 1. Environment

Windows 11 (10.0.26300), Intel Core Ultra 7 265K, 32 GB, Node v24.23.0, Chrome 158.0.8127.108. Baseline commit `869a3aa`, changes uncommitted.

## 2. Full CI on the final tree

`npm run ci` (typecheck, ESLint, Prettier check, all tests, licence check), exit code 0:

```
All matched files use Prettier code style!
 Test Files  76 passed | 1 skipped (77)
      Tests  1243 passed | 1 skipped (1244)
[licenses] 287 packages scanned
[licenses] OK (exceptions: 5)
```

Baseline at the start of Phase 3: 68 files passed and 1 skipped; 1,050 tests passed and 1 skipped. Phase 3 adds 8 test files and 193 tests. The skipped test was already skipped at the baseline.

`npm run build`, `npm run web:build` and `npm run worker:build` each exit 0. `git status fixtures/golden` is empty.

## 3. New tests

| File | Tests | What it proves |
| --- | --- | --- |
| `packages/simulation/test/metrics.test.ts` | 25 | Percentiles, counters, queue, cache, replica and resilience metrics, comparison rows |
| `packages/simulation/test/qa-behaviour.test.ts` | 38 | Request path, outage and recovery, timeouts and retries, breaker cycle, queue policies, fan-out, dead letter, stampede and mitigations, replica lag, every built-in scenario finishes |
| `packages/simulation/test/qa-determinism.test.ts` | 60 | Same and different seeds, reset, stepping and batching, snapshot and restore, scheduler, invalid configurations, limits |
| `packages/simulation/test/qa-invariants.test.ts` | 19 | Seeded random configurations over ten topologies: bookkeeping, queue conservation, retry bounds, full drain |
| `packages/simulation/test/qa-bugs.test.ts` | 12 | Regression tests for the defects in section 4 |
| `packages/simulation/test/visualize.test.ts` | 22 | Every scenario produces a valid, renderable canonical document; sampling, retry links, down states, markers, determinism |
| `apps/web/test/simulate.test.ts` | 6 | Application pipeline to simulation, cancellation, error codes, inspector, comparison warnings, presets |
| `apps/web/test/simulate.browser.test.ts` | 11 | Production build in headless Chrome: run a scenario, timeline and inspection, play and pause, comparison, story, return to editing, manual failure and invalid configuration, injection, queue and cache figures, WebM export of a run, 1280×720 layout without console errors |

Integration tests run the real kernel; no simulation behaviour is mocked.

## 4. Defects found by independent QA and fixed

A separate QA agent reviewed the kernel and wrote failing tests. All were fixed and the tests now pass as ordinary tests.

| Severity | Defect | Fix |
| --- | --- | --- |
| High | A cache miss reached by a plain call (for example through a balancer, with no data store behind the cache) never released the fill lock; coalesced lookups waited forever | The lock is released when such a miss is answered |
| High | A consumer fed by two queues, or also called directly, left messages queued | Every freed worker is offered to all feeding queues in turn |
| High | A bulkhead refusal used up a half-open trial and left the breaker half open for the rest of the run | The trial is returned |
| Medium | Components or connectors named `constructor` or `__proto__` crashed or misbehaved | State maps use own-property reads and writes |
| Low to medium | Blocked producers that had timed out accumulated | Removed when the attempt ends |
| Low | `advanceTo(NaN)` ran the whole simulation | Does nothing |
| Low | `restore` accepted an incomplete snapshot | Every part of the run state is checked |

Two further points found by reading were also changed: a queue feeding another queue silently lost messages and is now refused with `sim.queue_chain`; the stale-replica threshold has a small floating-point tolerance. The declared but never set `SimEvent.parentId` field was removed. One observation is left unfixed (see Limitations in the completion report): a cache fill that times out after reaching the cache can release a second lock early.

After the fixes the random-configuration generator was widened to include the shapes it had avoided; all pass.

## 5. Determinism

Tested: identical configuration and seed give identical event logs and metrics; batch size, single stepping and pause do not change the result; reset reproduces it; a snapshot restored mid-run continues identically; different seeds differ; the visualisation is a pure function of the event log. The kernel uses no clock, timer or `Math.random`. Existing goldens are unchanged.

## 6. Performance

All figures are Node on the machine above, not a browser.

Built-in scenarios (18): 2.2 ms to 23.4 ms per complete run; 201 to 9,355 tasks.

A 10-component diagram (timeout 1,000 ms, 3 attempts, breaker, 20% writes, 100 keys), after the fixes:

| Rate, simulated time | Run | Tasks | Snapshot | Restore |
| --- | --- | --- | --- | --- |
| 10 /s, 60 s | 27 ms | 13,963 | 4.2 MB in 9 ms | 10 ms |
| 50 /s, 120 s | 109 ms | 51,575 | 16.9 MB in 37 ms | 40 ms |
| 100 /s, 600 s | 563 ms | 294,974 | 39.1 MB in 72 ms | 92 ms |
| 200 /s, 600 s | 803 ms | 388,531 | 38.9 MB in 76 ms | 94 ms |

The task counts at high rates are modest because this diagram overloads and many calls are refused or short-circuited early. The last two runs exceeded the 200,000-event history limit; metrics still counted everything.

The QA agent measured a heavier healthy 10-component diagram before the fixes: 100 /s for 600 s took 2.7 s (1.4 million tasks); 200 /s stopped at 495 simulated seconds on the 2,000,000-task limit after 4.3 s; the slowest batch of one simulated second took 19 ms; heap after collection grew from 17 MB to 61 MB and process memory to about 300 MB. So maximum rate and maximum duration cannot be combined on every diagram; the run reports the limit when this happens.

Not measured: browser run time and memory, frame rate during playback, peak memory during a run.

## 7. Bundle size

| Asset (gzip bytes) | Before Phase 3 | Now |
| --- | --- | --- |
| Application JavaScript | about 138,500 | 171,472 |
| Application CSS | not recorded | 6,437 |
| Engine | 161,713 | 161,713 |

The importer bundle sources are unchanged and the budget test (below 64,000) passes.

## 8. Dependencies and licences

No new third-party dependency. `package-lock.json` gains only workspace entries for `@archflow/simulation`. Licence exceptions remain 5.

## 9. Not tested

Phone-width layouts; browsers other than Chrome; MP4 export of a simulation run (WebM is tested); long interactive sessions with many repeated runs.
