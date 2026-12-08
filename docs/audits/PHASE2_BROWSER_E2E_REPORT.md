# Phase 2 acceptance — browser end-to-end report (2026-12-08)

Production build served with its real headers and CSP, headless Chrome 158 on Windows 11, driven by `puppeteer-core`. The repository's browser tests ran separately and passed.

**Result: the main journeys complete, but the browser testing did not pass as a whole.** Two P0 and two P1 defects were found in real use.

| Journey | Steps run | Result |
| --- | --- | --- |
| A — architecture and diagnostics | Import draw.io, Mermaid and PlantUML; check counts; open diagnostics; focus a finding; Separate, Align, Move into view; undo; compare saved JSON | Passed, with G-1 (stale fix buttons after a failed animate) |
| B — themes | All seven themes; switch during playback, story and diagnostics; save, reopen, reload | Passed on its own. Failed with Simulate (H-1, H-2) |
| C — story | Six-chapter, 27 s story on an imported Mermaid diagram (client, gateway, auth, orders, database); reorder, captions, keyframes, preview, navigation | Passed for an unchanged source. Failed after source edits (I-1, I-2) and after a simulation (U-1) |
| D — export | WebM and MP4 from the real dialog, decoded in a separate page and compared with the preview | Passed; dialog figures wrong during chapter preview (E-1) |

Journey A asks to select and edit components on the diagram. The application has no direct canvas editor: diagrams are edited as source text, and canvas selection exists only for inspection during simulation. This is not a Phase 2 requirement in the earlier reports.

## Regression

- Phase 1: draw.io anchors, metadata and component-kind inference appear in the downloaded JSON; 11 non-sequence fixtures match their expected component, connector and group counts.
- Phase 3 and 3.1: start, pause, resume, step, stop, reset, instant run, failure injection, retry, circuit breaker, timeouts, parallel fan-out, inspection, component metrics and 12 library scenarios behaved as expected. Cancelling an instant run could not be tested because it finishes too fast.
- Combined with Phase 2, six defects (U-1, H-1, H-2, U-7, U-8, U-11).
- Not tested: a walkthrough story against an authored story across Back to editing; story mode on a draw.io import; undo of a layout fix after a simulation or story edit.

## Console, network and storage

- One uncaught page error, from I-6. No other console errors or failed requests.
- No requests after page load, and only the existing `archflow.*` preference keys in `localStorage`. The AI endpoint was never called.

## Robustness

Nine malformed inputs, a binary file and a file over 4 MB were refused with messages; the last valid animation stayed and recovery worked. Drag and drop was tested with a synthetic event.

## Not run

Real touch devices, other browsers, screen readers, the live deployment (`smoke:live`), and the AI instruction feature (not part of Phase 2).

## Retest after remediation (2026-12-08)

The affected journeys were retested with automated browser tests (`apps/web/test/phase2-remediation.browser.test.ts`) against the production build with its real CSP. No manual pass was repeated.

| Journey | Retested | Result |
| --- | --- | --- |
| A — diagnostics | Stale findings after a failed animate; findings during a simulation | Passed (G-1, U-7) |
| B — themes | Light and Midnight through instant run, live pause, resume, reset and a WebM export; live overlay after a theme change | Passed (H-1, H-2) |
| C — story | Source lines added and removed, undo, save and reopen, instant and live runs twice each, download during a live run, refused restart, short chapters | Passed (I-1, I-2, I-3, I-6, U-1, U-8) |
| D — export | Dialog figures after a chapter preview; leaving a simulation during an export | Passed (E-1) |

No console errors or warnings were recorded by these tests.
