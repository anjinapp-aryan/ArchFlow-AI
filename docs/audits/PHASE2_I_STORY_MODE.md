# Phase 2 I — story mode

**Status: PASS WITH LIMITATIONS.** LLM story outlines are **DEFERRED**.

## What was built

- **Model** (canonical minor 4, optional `story`): title, description, caption visibility and ordered chapters with title, description, start and hold time in the animation, duration, component and connector references, captions (top, bottom or callout beside a component), camera keyframes, timed highlights and speaker notes. Fields and error codes are in `docs/architecture/CANONICAL_MODEL.md`.
- **Logic** (`renderer-adapter/src/story.ts`, pure): story time to animation time, the camera as an ordinary `CameraPlan`, a deterministic outline, editing helpers and removal of stale references.
- **Playback and export**: the existing player clock plays story time. `overlay.ts` paints highlights, chapter heading and captions for both preview and export, sized from the frame. There is no second animation engine, and the engine document is byte-identical with or without a story.
- **UI**: a Story tab to generate, add, reorder, delete, edit and undo chapters, pick components and connectors, add captions, keyframes and highlights, and preview one chapter or the whole story. Previous and next, and the timeline marks, follow chapters in story mode. Video export follows the story.

Every edit is checked by the canonical validator; an edit that would make the story invalid is refused with the reason.

## LLM outline: why deferred

The existing endpoint accepts one line of at most 300 characters and its reply schema has no captions or element references. A story outline would need a new request carrying component names, a new prompt set, manifest and Worker changes. Sending component names changes the privacy statement ("only the typed line leaves the device"). That needs your approval. The deterministic outline works without any network.

## Tests

`canonical-model/test/story.test.ts` (round trip, closed schema, order), error and warning cases in `semantic.test.ts`, `renderer-adapter/test/story.test.ts` (timing, captions, camera, outline, editing, engine independence), `apps/web/test/story.test.ts` (layout, overlay calls, export frame times, pipeline) and `story.browser.test.ts` (editor flow, identical pixels for the same instant, save, export).

Preview and export share code and tests compare the drawing calls; decoded video frames are not compared pixel by pixel with the preview.

## Limitations

- The camera frames components, connectors, groups or the whole diagram. There are no free pan or zoom keyframes; Fit and manual zoom remain playback-only.
- In the editor a keyframe targets one component, one group, the whole diagram or the chapter's current selection.
- Preview and export match exactly only at the same aspect ratio; the preview canvas usually differs from 16:9, so line breaks and framing can differ slightly. Fonts depend on the machine.
- Captions can cover components near the frame edge.
- The generated outline is mechanical: titles are "from → to" and need editing for a presentation.
- Stories are kept in memory per diagram for the session; only Download JSON saves them. Closing the tab without downloading loses the story, with no warning.
- If a source edit reuses a connector id for a different connector, a chapter reference follows the id. Missing ids are removed and listed.
- Keyframes and highlights have no ids of their own.
- Reordered chapters cut to a different instant of the animation; only the camera eases.
- Choosing another example while an export runs changes the source box but not the animation.
