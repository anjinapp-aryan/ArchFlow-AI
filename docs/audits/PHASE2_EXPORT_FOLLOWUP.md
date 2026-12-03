# Phase 2 — export audit and follow-up

**Audit: COMPLETE. Mediabunny migration: DEFERRED (needs your approval of an MPL-2.0 exception).**

## Current pipeline

WebCodecs encodes frames rendered from the engine; `webm-muxer` 5.1.4 and `mp4-muxer` 5.2.2 (MIT, both marked deprecated upstream) mux in memory. Frames are at exact instants. Verified earlier in Chrome and Edge, once in Firefox; Safari untested.

## Fixed in this phase

- Loading, restyling or fixing a diagram during an export replaced the engine document the export was reading, so the saved video could mix two diagrams. These actions are now refused while an export runs.
- A cancel during the final flush could still save a file.
- A late encoder failure was hidden behind the generic flush rejection.
- The real-time fallback labelled its file WebM even when the recorder chose another container, reported an empty recording as saved, left the stream running, and quoted a size and frame rate it had not used.

The first is covered by the browser test, the others by `export-safety.test.ts` with stand-ins for the media APIs; the fallback has not been tried in a real browser without WebCodecs.

## Still open

1. Background tabs probably stall exports (timer throttling). Reproduce first.
2. Memory: whole files are held in memory (estimated 2 to 5 times the file size); stories up to 600 s are allowed and there is no size warning.
3. Cancel is not checked while waiting for the encoder queue.
4. CI does not decode exported videos to check frame count or duration.
5. `scripts/export-validation.mjs` is manual, Windows-only and has a hard-coded user path.
6. `docs/architecture/WEB_APP.md` still calls Firefox untested.

## Mediabunny, if approved

Licence exception in `scripts/license-exceptions.json` (it would be the first shipped copyleft package), notices, replacement of the muxer setup while keeping the frame loop, re-verification across browsers. Streaming to disk is the real memory improvement and is Chromium-only through the file picker. The earlier audit estimated 2 to 4 days.
