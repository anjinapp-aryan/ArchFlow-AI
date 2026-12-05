# Simulation user guide

1. Animate a diagram as usual, or choose a built-in scenario in the **Simulate** tab. Choosing a scenario **replaces the text in the editor** with the scenario's architecture.
2. For your own diagram keep "Custom (current diagram)" and set Traffic, Failures, Resilience and Component settings. The JSON box holds every setting, including bulkheads, backoff type, fan-out delivery and cache invalidations.
3. Press **Run instantly** for the recorded run (or **Start** to watch it live, see [PHASE3_1_SIMULATION_CONTROLS.md](PHASE3_1_SIMULATION_CONTROLS.md)). The canvas shows a sample of the requests and the real component states.
4. Use the normal playback bar (play, pause, speed, seek). **Previous / Next event** steps through recorded events one at a time, for the chosen component if one is selected. **Pause at important moments** stops at failures, breaker changes, backpressure, stampedes and stale reads.
5. Choose a component under **Component** to see its figures at the playback position. Click a **Timeline** entry to jump to it.
6. **Keep as run A**, change something, run again: the Compare table shows both. Scenarios with a natural counterpart offer a one-click comparison.
7. **Make walkthrough story** creates story chapters with captions; tick "Explain story" in the Story tab. Video export (WebM or MP4) then follows it.
8. **Inject at playhead** adds a failure at the current moment and runs again.
9. **Back to editing** returns to your diagram.

Runs are kept only in memory. **Download results** saves the configuration and metrics; paste the `config` object into the JSON box to repeat the run.
