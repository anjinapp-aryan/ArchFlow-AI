# Phase 1, Batch 1: draw.io import fidelity — baseline audit (read-only)

**Date:** 2026-11-30
**Scope:**
- A1: port pins `exitX/exitY/entryX/entryY`.
- A2: `UserObject` attributes `timeout`, `async`, `isolates_failure` and `kind`.
- A3: deterministic kind inference.

These items come from `docs/research/ARCHITECTURE_SKILLS_AUDIT.md` §5.2.

**Mode:** read-only. No source file was changed while this baseline was taken.

## 1. Repository state

- Branch: `main`, at commit `6ec970e` ("fixing llm issues"), the deployed commit.
- Working tree: clean, except the untracked research report `docs/research/ARCHITECTURE_SKILLS_AUDIT.md` from the previous task.

## 2. Files inspected

| Area | File |
| --- | --- |
| draw.io importer | `packages/diagram-importers/src/drawio.ts` (523 lines) |
| Importer plumbing, issues, validation hand-off | `packages/diagram-importers/src/common.ts` |
| Canonical schema (minor 2) | `packages/canonical-model/src/schema.ts` |
| Migrations | `packages/canonical-model/src/migrate.ts` |
| Connector geometry mirror of the engine | `packages/canonical-model/src/connector-geometry.ts` |
| Scenario synthesis | `packages/scenario-synthesizer/src/synthesize.ts`, `text.ts` |
| Renderer adapter (ports, edges, packets) | `packages/renderer-adapter/src/adapt.ts`, `engine-document.ts` |
| Pinned engine connector geometry | upstream `AnimatedDiagrams` `src/Engine/Engine.cpp` `ComputeEdgeGeometry` at the pinned revision `3ce17fc3` (read from GitHub; there is no local clone in `.tools/`) |
| Web pipeline | `apps/web/src/pipeline.ts` (`prepare`) |
| Tests and fixtures | `packages/diagram-importers/test/drawio.test.ts`, `robustness.test.ts`, `fixtures/diagrams/*.drawio`, `packages/importer-eval` |
| Docs | `docs/architecture/IMPORTERS.md`, `CANONICAL_MODEL.md`, `LAYOUT_AND_CONNECTORS.md` |

## 3. End-to-end flow (as of `6ec970e`)

```
draw.io XML
  -> importDrawio (drawio.ts)
       parseXml (saxes, DOCTYPE refused) -> optional page inflate
       collect cells: <mxCell>, or <UserObject>/<object> wrapping one <mxCell>
          wrapper: only `id`, `label` and `placeholders` are read; every other attribute is ignored silently
       parseStyle(style) -> Map (key=value) + Set (bare tokens)
       classify vertices: node / group / flat group / text / edge label
       absolute geometry (parent-relative -> absolute)
       nodes: kind = kindFromStyle(cell)        (style/shape only; no label inference)
       edges: from/to, direction from start/endArrow, arrowHead, stroke, routing, waypoints, label
          exitX/exitY/entryX/entryY are in the parsed style map but never read
  -> finish(): validateCanonical -> ImportResult (warnings with stable codes)
  -> pipeline.prepare: synthesizeScenario(document, options)
       uses edge.interaction / stroke (edgeInteraction), node.kind, node labels
  -> toEngineDocument (adapt.ts)
       orthogonal edge whose first/last waypoint is axis-aligned with a node side, off its
       centre line -> engine node port + edge fromPort/toPort
  -> engine (WASM) ComputeEdgeGeometry -> connector path; message packets travel that path
```

## 4. Existing canonical fields for the A1–A3 concepts

| Concept | Existing canonical representation | Notes |
| --- | --- | --- |
| Connector attachment point | **No explicit field.** It is represented indirectly: for `routing: "orthogonal"` edges, the first/last waypoint that is axis-aligned with a node side becomes an engine port (`adapt.ts:135-158`, `sidePort` in `connector-geometry.ts:23`). | `straight` and `curved` edges cannot carry an attachment point. The engine itself supports ports for all routings (`raw_start = port` in `ComputeEdgeGeometry`), but the canonical model has no field to carry one. |
| Timeout | **No diagram-level field.** Scenario `timeout` events have `durationMs`. The synthesizer has one global `SynthesisOptions.timeoutMs` (default 1500 ms) used for every injected timeout. | There is no per-connector or per-component timeout. |
| Asynchronous interaction | `edge.interaction` (minor 2): `sync_request`, `async_message`, `monitoring`, `response`. When it is absent, `edgeInteraction()` infers dashed/dotted = async, solid = sync. | The synthesizer also treats any call to or from a queue-like node as asynchronous (`synthesize.ts:420-422`, `isQueueLike` = kind `queue` or a queue keyword in the label). |
| Failure isolation | **None.** Failures are explicit `FailureSpec` pairs given to the synthesizer, and there is no propagation model. | There is nothing to stop. |
| Component kind | `node.kind`, one of `service, client, gateway, balancer, external, user, db, queue, cache, document, cloud, decision` (default `service`). | There is no orchestration or runtime kind (Kubernetes, ECS). |

## 5. Current defaulting and gaps (before the batch)

- **Port pins:**
  - `exitX/exitY/entryX/entryY` (and `exitDx/exitDy/entryDx/entryDy`, `exitPerimeter`) are parsed into the style map but ignored, **silently**.
  - Packets start from the border point the engine computes toward the first waypoint or the facing side, not where the author attached the connector.
- **`UserObject` attributes:**
  - Every attribute except `id`, `label` and `placeholders` is dropped **silently**, so `kind`, `async`, `timeout` and `isolates_failure` have no effect.
  - This contradicts the importer rule "anything that cannot be represented is dropped WITH a warning, never silently" (`drawio.ts:31`).
- **Kind:**
  - `kindFromStyle` maps only generic shapes: cylinder/datastore/database → `db`, rhombus → `decision`, document, cloud, actor → `user`, a shape name containing "queue" → `queue`.
  - Cloud-provider icon shapes (`mxgraph.aws4.*` with `resIcon`, `mxgraph.azure.*`, `mxgraph.gcp2.*`) and labels such as "Redis", "Kafka" or "PostgreSQL" in a plain rectangle all become `service`.
  - The synthesizer partly compensates for queues through `isQueueLike` (label keywords), but not for cache or db step looks (`synthesize.ts:713-718`).
- **Existing reusable logic:**
  - `KIND_RULES`/`inferKind` in `packages/scenario-synthesizer/src/text.ts:82-103` is the text-description parser's keyword table.
  - The importers cannot import it, because `scenario-synthesizer` depends on `diagram-importers`.
  - Its first-match order also maps "User Service" to `user`, which is too loose for imported diagrams.

## 6. Tests and fixtures at baseline

- Unit projects for the affected packages (canonical-model, diagram-importers, importer-eval, scenario-synthesizer, renderer-adapter, apps/web): **29 files, 629 tests passed**.
- Full `npm run ci` at baseline: see §8.
- draw.io fixtures:
  - `fixtures/diagrams/*.drawio`: 12 files covering structure, compression and real-world output. None uses port pins or `UserObject` attributes.
  - `drawio.test.ts` covers structure, pages and compression, shapes → kinds, arrowheads and robustness.
  - Truth files (`*.truth.json`) and the importer-eval scorer do not score `kind`.
- Goldens (`fixtures/golden/aws-alb`, `linear-3`, `order-flow`) are built from text or canonical sources, not draw.io, so importer changes cannot change them.

## 7. Baseline limitations relevant to the batch

1. **A1** can be carried only through the existing orthogonal end-waypoint → port mechanism. Pins on `straight` or `curved` connectors have no canonical representation.
2. **A2 `timeout` and `isolates_failure`** have no canonical field. Representing them needs a schema change (minor 3), which this batch does not authorise ("do not add new canonical fields merely because the source repository has them").
3. **A3:** there is no canonical kind for orchestration or runtime (Kubernetes, ECS). Such components must stay `service`.

## 8. Baseline verification

`npm run ci` at `6ec970e`, run before any change, exited with code 0:

- Typecheck passed; lint (ESLint and Prettier) passed.
- Tests: 52 files passed and 1 skipped (53). 848 tests passed and 1 skipped (849). The skipped file is `eval-live`, a manual real-API evaluation that is skipped by design.
- Licences OK: 287 packages scanned, 5 exceptions.
