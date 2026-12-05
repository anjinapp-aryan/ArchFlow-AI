# Phase 3 — State-driven simulation: final completion report

## A. Overall verdict: PASS WITH LIMITATIONS

The simulation engine, scenario library, Simulate tab, comparison, story and export integration are implemented and the full CI passes. Phase 3 is **not** marked complete, because some requested items are missing or work differently. The most important:

1. The interface computes the whole run first. Start is **Run simulation**; pause, resume, step, speed and seek act on the recorded run through the existing playback bar. Stop exists only as **Cancel** during computation. The engine itself supports start, pause, resume, step and stop.
2. There is one per-attempt timeout; no separate connection or processing timeout.
3. No per-component charts and no active-requests-over-time metric.
4. Components are inspected from a list or the timeline, not by clicking the canvas.
5. The requested nine-agent split did not happen (section C).

See section F for the rest.

## B. Work items

| Item | Status | Delivered | Modules (`packages/simulation/src` unless noted) | Tests |
| --- | --- | --- | --- | --- |
| L1 Domain model | Done | `archflow.simulation/1`, closed and bounded schema, stable `sim.*` codes | `model.ts`, `events.ts`, `state.ts`, `topology.ts` | determinism (invalid input), web unit |
| L2 Engine and scheduler | Done in engine; interface differs (A1) | Binary-heap scheduler, seeded streams, lifecycle, step, advance, snapshot, restore, history, replay | `kernel.ts`, `scheduler.ts`, `rng.ts` | determinism, invariants |
| L3 Traffic | Done | Fixed, Poisson, burst, spike, concurrency, correlation ids, latency, four presets | `kernel.ts`, web `simulate-model.ts` | behaviour, web unit |
| L4 Failure and recovery | Done, with modelling limits | Nine failure types (a database outage is `unavailable` on the database; dependency failures propagate), instant or gradual recovery | `failures.ts`, `kernel.ts` | behaviour, invariants |
| L5 Resilience | Mostly done | Retry, backoff, jitter, timeout, circuit breaker, bulkhead; one timeout only | `resilience.ts`, `kernel.ts` | behaviour, regressions |
| L6 Queues | Done | Competing and fan-out consumers, reject, drop newest, drop oldest, block, redelivery, dead letter, backpressure signal | `kernel.ts` | behaviour, invariants, regressions |
| L7 Cache and replication | Done; no eviction | Hit, miss, fill, TTL, invalidation, stampede, coalescing, TTL jitter, stale-while-revalidate, replica lag and stale reads | `kernel.ts` | behaviour, regressions |
| L8 Metrics | Mostly done | Requests, P50/P95/P99, per component, queue, cache, replica, resilience, comparison rows | `metrics.ts` | metrics |
| L9 Scenarios and learning | Done | 18 scenarios with objective, requirements, configuration, expectations, state changes, metrics and explanation | `scenarios.ts`, `explain.ts` | behaviour, visualize |
| L10 Simulate mode | Partly done (A1, A3, A4) | Simulate tab: scenario selector, forms and JSON settings, run, cancel, reset, event navigation, auto-pause, inspector, timeline, charts, failure injection | web `simulate-ui.ts`, `main.ts`, `index.html`, `styles.css` | browser |
| L11 Comparison | Done | Two runs side by side with comparability warnings | web `simulate-model.ts`, `metrics.ts` | web unit, browser |
| L12 Story and export | Done | Recorded run becomes a canonical document; existing renderer, player, story editor and export; no second renderer or clock | `visualize.ts` | visualize, browser |
| L13 Limits, security, tests, docs | Done, with stated gaps | Resource limits, no code execution, 193 new tests, eleven documents | `model.ts`, `docs/` | all |

## C. Agent execution

| Agent | Responsibility | Delivered | Integration |
| --- | --- | --- | --- |
| Lead | Contracts, engine, traffic, failures, resilience, queues, cache, replication, scenarios, interface, documents, reuse review (workstreams A to E, G, I) | Everything not listed below | — |
| Metrics agent (F) | `metrics.ts` and its tests | 25 tests | Lead resolved three mismatches between the event contract and the metrics (reply direction, queue field on redelivery, stampede size) |
| QA agent (H) | Independent review, tests in its own files | 129 tests, 7 defects, 3 further observations | Lead fixed the defects and widened the random generator |

Only two agents ran. The other workstreams were done by the lead, not by separate agents. No agent work was rejected.

## D. Validation

Details are in `PHASE3_TEST_AND_PERFORMANCE_REPORT.md`.

- `npm run ci`: exit 0. Typecheck clean, ESLint and Prettier clean, 76 test files passed and 1 skipped, 1,243 tests passed, 1 skipped, 0 failed.
- `npm run build`, `npm run web:build`, `npm run worker:build`: exit 0.
- Interface and integration: 11 browser tests against the production build.
- Determinism: covered by 60 dedicated tests; goldens unchanged.
- Performance: built-in scenarios run in under 25 ms each; 100 requests per second for 600 simulated seconds in 0.6 to 2.7 s in Node, depending on the diagram.
- Bundle: application JavaScript about 138,500 to 171,472 gzip bytes; engine unchanged at 161,713.
- Dependencies and licences: no new third-party dependency, exceptions unchanged at 5.
- Canonical schema: unchanged (minor 4), so no migration or fixture change.

## E. Product experience

The **Simulate** tab sits beside Diagram, Scenario and Story. Choosing a scenario shows what it teaches; **Run simulation** replaces the canvas with the same architecture animated from the recorded run, and states how many requests are drawn and how much slower playback is than simulated time. **Back to editing** restores the user's diagram.

Screenshots written by the browser tests (in the git-ignored `artifacts/phase3/`):

- `database-outage.png`: database shown unavailable, scenario explanation, playback bar.
- `walkthrough-story.png`: generated story chapters and captions.
- `queue-saturation.png`: a full queue and its figures.
- `cache-stampede.png`: cache figures during a stampede.

## F. Limitations

Interface:

- Items 1, 3 and 4 in section A.
- Bulkhead, backoff type and base delay, burst, Poisson and entry settings, fan-out delivery, high watermark and cache invalidations are set only in the JSON box.
- Snapshot and restore are engine functions; the interface repeats a run from its configuration.
- Choosing a library scenario replaces the editor text without asking.
- Runs and generated stories are kept in memory only.
- Phone widths were not checked.
- No AI generation of scenarios.

Model:

- One entry component. A component calls its dependencies one after another; no parallel synchronous fan-out and no routing by path. Health-check connectors are ignored.
- A caller's timeout does not cancel the callee, and retries already scheduled lower down still run after an upstream caller gave up.
- No cache eviction or size limit.
- Recovery time is measured for the run, not attributed to one component.
- A queue feeding another queue is refused (`sim.queue_chain`), so dead-letter queues drawn as components cannot be simulated; dead-lettering itself is.
- A cache fill that times out after it reached the cache can release another fetch's lock early. The effect is an extra backend fetch, not a stuck request.
- The model is educational. It does not predict real performance.

Visualisation and scale:

- Playback is stretched, only a sample of requests is drawn (at most 120), and packets move more slowly than simulated. Metrics always cover the whole run.
- History keeps 200,000 events; a run stops at 2,000,000 tasks, so maximum rate and duration cannot be combined on every diagram.
- A snapshot of a large run is about 39 MB.
- The application bundle grew by about 33 KB gzip.
- Performance was measured in Node only.

## G. Repository state

- Branch `main`, HEAD `869a3aa`. **No commit, push or deploy was made.**
- Modified: `CLAUDE.md`, `apps/web/index.html`, `apps/web/package.json`, `apps/web/src/main.ts`, `apps/web/src/styles.css`, `docs/architecture/WEB_APP.md`, `package-lock.json`.
- New: `packages/simulation/` (`package.json`; `src/`: `events`, `explain`, `failures`, `index`, `kernel`, `metrics`, `model`, `resilience`, `rng`, `scenarios`, `scheduler`, `state`, `topology`, `visualize`; `test/`: `helpers`, `metrics`, `qa-behaviour`, `qa-bugs`, `qa-determinism`, `qa-invariants`, `visualize`), `apps/web/src/simulate-model.ts`, `apps/web/src/simulate-ui.ts`, `apps/web/test/simulate.test.ts`, `apps/web/test/simulate.browser.test.ts`.
- New documents: `docs/audits/PHASE3_IMPLEMENTATION_BASELINE.md`, this report, `PHASE3_TEST_AND_PERFORMANCE_REPORT.md`; `docs/architecture/PHASE3_{SIMULATION_ARCHITECTURE,SIMULATION_DOMAIN_MODEL,EVENT_SCHEDULER,FAILURE_AND_RESILIENCE,QUEUE_CACHE_REPLICATION,METRICS_AND_OBSERVABILITY}.md`; `docs/guides/PHASE3_{SIMULATION_USER_GUIDE,SCENARIO_CATALOG}.md`.
- A1 to A3 and Phase 2 behaviour preserved: their tests pass and goldens are unchanged.
- No unrelated project, Cloudflare setting or secret was touched; no network request was added; no unapproved dependency or licence exception; no worktree and no destructive command.
