# Event scheduler, clock and determinism

- The clock is the time of the task being processed. Nothing reads wall-clock time or browser timers.
- `scheduler.ts` is a binary heap held as plain data. Order: simulation time, then scheduling order. Tasks can be cancelled by handle (used for timeouts).
- `rng.ts` holds seven seeded streams (traffic, data, network, service, failure, retry, cache). Changing a retry policy or a mitigation does not change arrivals or keys, so runs with one seed stay comparable. Other effects of the change (for example how many service-time draws happen) can still differ.
- Event ids are `e<seq>`; request, call, work and message ids come from one counter.
- Bounds: `maxProcessedEvents` (default 2,000,000; stops with `sim.limit`), `maxHistory` (200,000; later events are not kept, metrics still count them), `maxInFlight` (20,000; new requests are shed), duration at most 600 s, rate at most 200 requests per second, at most 32 hops on a chain and no component twice on one chain.
- Lifecycle: `ready`, `running`, `paused`, `finished`, `stopped`. `advanceTo` works only while running; `step` also works while paused. Results do not depend on how a run is split into steps or batches.
