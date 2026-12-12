# AWS Phase 5: Story Mode and simulation integration

Verdict: delivered for fixtures A-E. Story chapters and simulation presets are pure, deterministic, validate against the
canonical schema and are labelled as simulated everywhere they surface. No contract file was changed. 3D was deliberately
not implemented (see the decision note).

## Story Mode (`packages/aws-architecture/src/story.ts`)

`buildAwsStory(id, doc)`, `awsStoryFor(doc)`, `withAwsStory(doc)`, `awsFixtureIdOf(doc)` (fixtures are recognised by diagram
id). Chapter times come from the scenario events of each flow, so the story follows the fixture if its timing changes.

| Fixture | Chapters |
|---|---|
| A | overview, request in zone a, instance failure and failover to zone b, zone-loss (held frame, first zone outlined) |
| B | overview, request through three tiers, Multi-AZ replication, web instance failover, zone-loss |
| C | overview, static page load, authorized API call |
| D | overview, place order, fulfillment failure caught by the dead-letter queue, notifications fan-out |
| E | overview, cache miss, cache hit |

The zone-loss chapters hold the frame where the instance is down, outline every component of the first Availability Zone and
point to the Availability Zone failure preset. The scripted scenarios of the fixtures show an instance failure, not a zone
failure; the zone failure is shown by the simulation preset.

The example samples in `apps/web/src/samples.ts` now carry the story (`withAwsStory`), the only change outside the owned files.

## Simulation presets (`packages/aws-architecture/src/simulation.ts`)

`AWS_SIMULATION_PRESETS`, `awsSimulationPresetsFor(doc)`, `awsSimulationDocument(doc)`, `awsMetricRows(metrics)`.
Applicability is decided from the structure of the diagram, so imported AWS diagrams work too.

Service to role mapping: Elastic Load Balancing, ALB, NLB -> balancer; API Gateway, CloudFront, internet and NAT gateway,
EventBridge, SNS -> gateway; SQS -> queue; ElastiCache -> cache; RDS -> db (standby or replica role -> replica); users and
clients -> client; EC2, Fargate, Lambda and the rest -> service. Per-service work time and parallelism are illustrative.

Presets: steady traffic, traffic spike, instance failure behind a load balancer, Availability Zone failure, Multi-AZ database
failover, dead-letter queue fallback (D), cold and warm cache (E), slow database. Retry (3 attempts, exponential) and a 2 s
timeout apply to every connector. Seeds are fixed per preset.

Modelling notes:

- EventBridge and SNS are routers (gateway role) because the simulation refuses a queue feeding a queue.
- A dead-letter connector (SQS to SQS) is turned into a monitoring connector in `awsSimulationDocument`; the simulation
  dead-letters messages itself after `maxDeliveries` (3) and counts them in the queue metrics.
- The simulation has no standby promotion. A Multi-AZ failover is modelled as a short unavailability window of the primary
  (6 s) during which callers retry; databases and caches in a failed zone use the same short window.
- ASG replicas are separate nodes behind a balancer (A) or one node standing for the group (B, E); Auto Scaling scale-out
  is not simulated.

## Labelling as simulated

Every simulation name starts with "Simulated: ", every description ends with `AWS_SIMULATION_NOTICE`, every preset summary
starts with "Simulated", every metric row label starts with "Simulated", and walkthrough titles and captions generated from a
run are prefixed (`labelSimulatedStory` in `apps/web/src/aws-story.ts`). The fixture story carries `AWS_STORY_NOTICE` and the
first caption of every chapter starts with "Simulated example". Tests assert all of this. Any UI that shows these figures
must show the labels and the notice unchanged.

## Web glue (`apps/web/src/aws-story.ts`)

Pure: `awsPresetOptions(doc)`, `runAwsPreset(doc, presetId)` (runs the kernel, visualises, builds and labels the walkthrough,
validates), `labelSimulatedStory`. No DOM. A picker in the UI (Simulate tab or editor) is not wired: that belongs with the
editor work in `main.ts`; `runAwsPreset` returns the animation document, the story and the labelled rows ready to `show`.

## 3D decision

3D (isometric or WebGL presentation) is not implemented. The Phase 0 reuse audit found no candidate that is suitable,
permissively licensed and small, and the official AWS icons must be used unmodified (no rotation, skew or perspective), which
rules out an isometric rendering of them. A hand-built 3D renderer would be a large new surface (CSP, bundle size,
determinism for export) for no verified requirement. Revisit only with a concrete candidate and an owner decision.

## Tests

`packages/aws-architecture/test/story.test.ts` (schema, hierarchy, labels, references, determinism, chapter content),
`packages/aws-architecture/test/aws-simulation.test.ts` (every applicable preset on every fixture runs, is labelled, is
deterministic and animates to a valid document; role agreement with the simulation topology; behavioural checks),
`apps/web/test/aws-story.test.ts` (glue).

## Limitations

- Figures are illustrative model output, not AWS measurements; real failover times, scaling and limits differ.
- No Auto Scaling scale-out, no standby promotion, no per-AZ network partition; zone loss is a set of unavailable components.
- Story chapters for A and B describe a zone failure but the scripted animation shows an instance failure.
- A failure that the balancer routes around (instance failure in A) shows no failed requests: that is the correct model, and
  the effect is visible only in the animation and the component states.
- No UI picker yet; no browser test of the walkthrough export.
