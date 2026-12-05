# Phase 3.1 — browser performance and responsive layout

Date: 2026-12-05. Measured by `apps/web/test/simulate-live.browser.test.ts` against the production build, which writes `artifacts/phase3_1/browser-performance.json` and screenshots on every run. The figures below are from the final `npm run ci` run.

Environment: Windows 11, Intel Core Ultra 7 265K, 32 GB, Node v24.23.0, headless Chrome 158.0.8127.108. One machine, one browser. There was no browser measurement before Phase 3.1, so there is no browser before/after comparison.

## High-volume live run

120 simulated seconds at 150 requests per second on a five-component diagram.

| Measure | Value |
| --- | --- |
| Start click, including the automation round trip | 4 ms |
| Pause click, including the automation round trip | 8 ms |
| Simulated time reached after 3 s at 20x | 60 s |
| Wall time to completion (3 s at 20x, then 600x) | 3,554 ms |
| Instant run of the same configuration, with drawing | 366 ms |
| Frames observed; frame interval P50 / P95 | 213; 17 / 17 ms |
| Main-thread long tasks (over 50 ms) | 0 |
| JavaScript heap before / after | 6 / 100 MB |
| Heap after each of 4 repeated runs, reset and forced collection | 5, 5, 5, 5 MB |

The heap after a run holds the recorded events and results (about 90 to 100 MB for this run; it varied between runs). It is released by reset: four repeated runs retained no growth.

## Interaction times

A 60 s run at 150 requests per second with parallel fan-out. Click timings are the page's own handler plus the layout it forces; they do not include the next paint.

| Interaction | ms |
| --- | --- |
| Start | 1.7 |
| Pause | 2.3 |
| Step one event | 2.0 |
| Step several events | 1.9 |
| Resume | 0.2 |
| Stop | 1.6 |
| Reset | 1.4 |
| Select a component in the inspector | 2.6 |
| Next timeline event | 2.5 |
| Instant run until the results are shown (wall time) | 193 |
| Switch to a built-in scenario (wall time) | 7 |

Cancelling an instant computation is tested for behaviour (status "Cancelled.", no results, state Ready) but is not timed.

## Responsive layout

During a paused live run with the inspector open.

| Viewport | Horizontal overflow | Controls inside viewport | Overlapping controls | Canvas |
| --- | --- | --- | --- | --- |
| 360 × 740 | 0 | yes | none | 360 × 381 |
| 390 × 844 | 0 | yes | none | 390 × 454 |
| 768 × 1024 | 0 | yes | none | 768 × 622 |
| 1024 × 700 | 0 | yes | none | 678 × 571 |
| 1440 × 900 | 0 | yes | none | 1094 × 771 |

Screenshots: `artifacts/phase3_1/responsive-<width>.png`, `live-running.png`, `completed.png`, `canvas-selection.png`. The live-running and 360 px screenshots were also inspected by eye. The layout checks use emulated viewport sizes; no physical phone or touch input was tested.

## Node engine, for reference

The 18 built-in scenarios take 2.5 to 26.6 ms each (Phase 3 baseline: 2.2 to 23.4 ms). A run with 98,963 events took 188 ms, about 525,000 events per second. These were measured during implementation, not by the CI run.

## What the test asserts

The test bounds are deliberately loose (pause and each interaction within a few seconds, retained heap not growing across runs). They detect a frozen page or a leak, not a regression of a few milliseconds.
