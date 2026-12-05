# Simulation controls

Open the **Simulate** tab and choose a scenario or keep your own diagram.

## Watching a run live

| State | Buttons | What they do |
| --- | --- | --- |
| Ready | Start, Step, Step 10 | Start runs continuously; Step processes the next scheduled step and pauses |
| Running | Pause, Stop | Pause holds the exact state; Stop ends the run |
| Paused | Resume, Step, Step 10, Stop, Reset | |
| Completed | Replay, Reset | Replay animates the recorded run with the playback bar |
| Stopped | Start, Reset | Figures up to the stop remain; Start begins again |
| Failed | Reset | The status line says why; correcting a setting also returns to Ready |

**Live speed** sets how fast simulated time passes. It never changes results. A heavy run may go slower than chosen.

**Run instantly** computes the whole run and shows the recording, as before. **Cancel** appears while it computes. **Back to editing** restores your diagram.

On the canvas, dots are calls: blue going, amber retry, violet being handled, green answering. Labels under a component show its state, busy and waiting work and queue depth.

## Inspecting

Click a component on the diagram (or pick it from the list, or from the **Components** table). The inspector shows its figures, charts and recent events, the diagram outlines it and its timeline entries are underlined. A timeline entry or **Previous / Next event** moves to an event; during a live run this pauses it and does not rewind the canvas. With the keyboard, use the component list.

## Settings added

- Traffic: **Entry components** (none chosen means the first client).
- Resilience: **Connect timeout** and **Processing timeout**.
- Component settings: **Calls its dependencies** one after another or all at once.
