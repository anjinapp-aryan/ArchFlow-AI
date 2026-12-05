# Phase 3.1 — implementation baseline

Date: 2026-12-05. Branch `main`, HEAD `869a3aa`. The whole of Phase 3 was uncommitted in the working tree and is the base of this work; `HEAD` does not contain it.

## Baseline figures

Taken from `PHASE3_TEST_AND_PERFORMANCE_REPORT.md`, recorded on the same tree and machine before any Phase 3.1 change. The suite was not re-run before editing.

- `npm run ci`: exit 0; 76 test files passed, 1 skipped; 1,243 tests passed, 1 skipped.
- Application JavaScript 171,472 gzip bytes; CSS 6,437; engine 161,713.
- Built-in scenarios: 2.2 to 23.4 ms each in Node.
- Browser performance and phone widths: not measured, so there is no browser baseline.

## Starting scope

The limitations of `PHASE3_FINAL_COMPLETION_REPORT.md`: no live execution controls; one per-attempt timeout; one entry component; only sequential dependency calls; no per-component charts or active-requests series; no canvas inspection; performance measured in Node only; phone widths unchecked.

## File ownership

| Owner | Files |
| --- | --- |
| Lead | `kernel.ts`, `events.ts`, `model.ts`, `state.ts`, `explain.ts` (all shared contracts), the web application, browser tests, documents |
| Metrics agent | `metrics.ts`, `metrics-phase31.test.ts` |
| QA agent | `qa-phase31.test.ts` |
