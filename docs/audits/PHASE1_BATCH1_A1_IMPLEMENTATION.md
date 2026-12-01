# Phase 1, Batch 1 — A1 implementation: draw.io connection points (canonical schema minor 3)

Date: 2026-11-30. Base commit: `6ec970e`. Status: implemented and verified locally, **not committed, pushed or deployed**.

## 1. Summary

- Canonical schema `archflow/canonical@1` moves to **minor 3** with two optional edge fields, `fromAnchor` and `toAnchor`, which record where a connector attaches to its nodes.
- The draw.io importer turns `exitX/exitY/exitDx/exitDy/exitPerimeter` and `entryX/…` into anchors, following draw.io's own algorithm. This is an Apache-2.0 port from draw.io commit `44dc33fb1ec64c9675b4346e667191a4e0de24de`, with attribution. Cases it cannot reproduce faithfully produce stable warnings instead of invented geometry.
- The renderer adapter passes anchors to the pinned engine as node ports for `straight`, `curved` and `orthogonal` connectors. Anchored orthogonal connectors also get a 20 px perpendicular jetty and elbows that avoid their two end nodes.
- Documents without anchors produce the same engine document as before. All display-list goldens are byte-identical.
- Older documents (minor 0, 1 and 2) migrate explicitly to minor 3. The content is unchanged and only `schemaMinor` is restamped.
- Out of scope and not done:
  - `timeoutMs` and `isolatesFailure` remain a proposal only (`CANONICAL_MINOR3_SEMANTIC_PROPOSAL.md`);
  - the queue-like async behaviour is unchanged (documented in §10);
  - no Mediabunny, no MPL exception, and no new dependencies.
- Verdict: **PASS WITH LIMITATIONS** (§10).

## 2. Contract and examples

```ts
// packages/canonical-model/src/schema.ts
export const CANONICAL_SCHEMA_MINOR = 3;
export const ANCHOR_SIDES = ["top", "right", "bottom", "left"] as const;
export const AnchorSchema = z.strictObject({ side: z.enum(ANCHOR_SIDES), x: unit, y: unit }); // unit = finite 0..1
// EdgeSchema: fromAnchor?: Anchor, toAnchor?: Anchor
```

- `x` and `y` are normalised coordinates on the node's frame, measured from its top-left corner, so they scale with the node.
- The point must lie on the named side:
  - `left`: x = 0;
  - `right`: x = 1;
  - `top`: y = 0;
  - `bottom`: y = 1.
- A point that is not on its named side is rejected with the new error **`edge.anchor_off_side`**, on the path `/diagram/edges/<i>/fromAnchor|toAnchor`. A corner belongs to whichever side it names.
- The schema is strict, so unknown keys inside an anchor are rejected.
- When an anchor is absent, the attachment is computed exactly as in minor 2.

```json
{ "id": "e1", "from": "api", "to": "db", "routing": "orthogonal",
  "fromAnchor": { "side": "right", "x": 1, "y": 0.25 },
  "toAnchor":   { "side": "top",   "x": 0.5, "y": 0 } }
```

Spec: `docs/architecture/CANONICAL_MODEL.md` (anchor contract, minor migrations, and version history row 3).

## 3. Migration

- `packages/canonical-model/src/migrate.ts` gains `MINOR_MIGRATIONS = {0: →1, 1: →2, 2: →3}`. Each step is `d => ({ ...d, schemaMinor: n + 1 })`.
- The steps run after any major migrations, when the major version equals the current one, starting from `schemaMinor ?? 0`.
- A document already at minor 3 passes through untouched and reports `migrated: false`.
- A non-integer minor is not migrated and then fails validation.
- Tests (`packages/canonical-model/test/migrate.test.ts`, `anchors.test.ts`):
  - every older minor migrates with its content unchanged;
  - `aws-alb` at minor 2 still means the same thing;
  - the migration registry is complete;
  - a non-integer minor is rejected;
  - minor-2 documents round-trip.
- Behaviour change: reading a stored minor-2 document now returns `schemaMinor: 3`.
  - The golden input `fixtures/scenarios/aws-alb.canonical.json` was regenerated (`ARCHFLOW_REGRESSION_UPDATE=1`). Its only change is `"schemaMinor": 2` → `3`.
  - The display-list goldens are unchanged.
- One existing test was narrowed: the passthrough test now covers current-minor documents only. This is required by the approved explicit migration.

## 4. draw.io mapping and unsupported cases

Implementation: `packages/diagram-importers/src/drawio-anchors.ts`, used from `drawio.ts` for every emitted edge. It works on the absolute frame of the node, and uses the 120×60 fallback for nodes without geometry.

| draw.io                                                                 | ArchFlow                                                                                                                                  |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `exitX`+`exitY` / `entryX`+`entryY`                                     | `fromAnchor` / `toAnchor`                                                                                                                 |
| `exitDx`/`exitDy` (px)                                                  | added before projection, as in draw.io                                                                                                    |
| `exitPerimeter` (default 1)                                             | point projected onto the frame along the ray from the centre (`RectanglePerimeter`, including its corner rule TL→top, TR→right, BR/BL→bottom) |
| `exitPerimeter=0`, point on the frame                                   | kept as is                                                                                                                                |
| `direction` + `anchorPointDirection` (default 1)                        | r1 rotation and `rotate90` bounds for north/south                                                                                         |
| `flipH`/`flipV`                                                         | mirrored when perimeter=0 (swapped for north/south); cancel out for symmetric perimeters                                                  |
| `rotation` 0/180, or 90/270 on square shapes                            | applied; the result lands on the frame                                                                                                    |
| side and normalisation                                                  | side from the frame point; values snapped and rounded to 1e-4                                                                             |

Stable warnings (all carry the edge cell id). In each case the anchor is omitted rather than invented:

- `drawio.anchor_partial`: only one of X/Y is given.
- `drawio.anchor_invalid`: a non-numeric coordinate. A bad Dx/Dy counts as 0, as draw.io treats it.
- `drawio.anchor_unsupported`: rotation leaves the point off the frame (for example 30°, or 90° on a non-square shape), or `exitPerimeter=0` with an interior point.
- `drawio.anchor_approximated`: an ellipse, doubleEllipse, rhombus, triangle, hexagon or cloud shape, or another non-rectangle `perimeter`. The point is attached to the frame in the same direction. This warning is not raised at side midpoints, where the two shapes agree.
- `drawio.jetty_size_ignored` (once per import): an anchored orthogonal connector has a numeric `jettySize` other than 20.

Not reproduced (documented):

- `stencilFlip`;
- `perimeterSpacing`;
- rounded/outline perimeter points;
- draw.io pixel rounding;
- per-connector jetty sizes;
- the 10 px default jetty that draw.io uses when `jettySize` is unset (ArchFlow always uses draw.io's `auto` value of 20).

## 5. Renderer and engine integration

- **Engine behaviour.** The pinned engine is AnimatedDiagrams `3ce17fc3`, read-only. In `ComputeEdgeGeometry`, a `fromPort`/`toPort` replaces the computed border point for every routing type. Packets follow the same path.
- **Canonical helpers** (`connector-geometry.ts`):
  - `anchorOnSide` validates that a point lies on its side.
  - `anchorPort(rect, anchor)` returns the frame point plus the outward normal × `PORT_GAP` (4 px). This is the same distance a computed attachment has.
  - `enginePath(..., ports)` accepts optional ports.
- **Adapter** (`renderer-adapter/src/adapt.ts`):
  - `fromPort = fromAnchor ? addPort(anchorPort(...)) : (orthogonal ? existing portFor(...) : undefined)`, and the same for the target.
  - Identical anchors on parallel connectors share one port.
  - Without anchors, the code path is the previous one.
- **Anchored orthogonal routing** (`renderer-adapter/src/anchors.ts`, `anchoredOrthogonalRoute`):
  - Each anchored end gets a 20 px perpendicular jetty.
  - A single jetty turns once toward the other node, unless it already faces it.
  - Elbows are chosen from Z-horizontal, Z-vertical, H-then-V and V-then-H, taking the first one whose segments do not cross either end node.
  - Authored waypoints are kept between the jetties.
- **Engine and adapter unchanged.** Dagre and the rendering engine are not touched.

## 6. Tests and results

New and changed tests:

| File                                                     | Tests | Covers                                                                                                                                                                                       |
| -------------------------------------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/canonical-model/test/anchors.test.ts`          | new   | schema valid/invalid, `edge.anchor_off_side`, round-trip, minor-2 migration, `anchorPort`, `enginePath` with ports                                                                            |
| `packages/canonical-model/test/migrate.test.ts`          | upd.  | minor 3 constant, older minors migrate with content unchanged, registry complete, non-integer minor rejected                                                                                  |
| `packages/canonical-model/test/semantic.test.ts`         | upd.  | NEGATIVE case for `edge.anchor_off_side`                                                                                                                                                      |
| `packages/diagram-importers/test/drawio-anchors.test.ts` | 30    | every side, entry, Dx/Dy, projection, centre, corners, perimeter=0, partial/invalid, flips, rotation 180/90/30, direction west/south, `anchorPointDirection=0`, ellipse/rhombus, importer integration (minor 3, parallel/bidirectional, nested container, wrapped, missing end, unsupported end, jetty warning, fixture) |
| `packages/renderer-adapter/test/anchors.test.ts`         | new   | ports for straight/curved/orthogonal, jetty route, single anchor, shared/different ports, route shapes including end-node avoidance                                                           |
| `apps/web/test/drawio-anchors.test.ts`                   | 5     | full pipeline: engine ports equal `anchorPort`; all three routings anchored; orthogonal paths start/end at ports and are axis-aligned; A2/A3 kinds intact; queue-like async regression      |
| `apps/web/test/drawio-anchors.browser.test.ts`           | 1     | real WASM engine: each packet within 15 px of its start port at 5 % and of its end port at 95 % (all routings); within 3 px of the anchored path at 50 % (straight/orthogonal)                 |

- **Engine measurements.** A packet comes within about 1 px of a bare port, and within up to 13 px of an arrowhead end (the engine pulls the line back by its 12 px arrow length). Anchored ports are 34–86 px from node centres, so the test can tell anchored and centred paths apart.
- **Unchanged behaviour.** The goldens for documents without anchors (`aws-alb`, `order-flow`, `linear-3`) were recorded before minor 3 and are still required to be byte-identical.
- **Fixture.** `fixtures/drawio/connection-points.drawio` has these connectors:
  - `ortho`, `straight`, `curved`;
  - `offset` (exitDy 10 gives y 0.375);
  - `parallel` (bidirectional);
  - `wrapped` (`async="false"` into Kafka).

## 7. Full CI

`npm run ci` (typecheck, lint, all tests, licence check) on the final working tree:

```
Test Files  60 passed | 1 skipped (61)
     Tests  955 passed | 1 skipped (956)
[licenses] 287 packages scanned … OK (exceptions: 5)
exit=0
```

- Compared with the A2/A3 run: test files went from 55 to 60 and tests from 877 to 955.
- The skipped file is the pixel golden test, which only runs in the environment it was recorded in (unchanged).
- `git status fixtures/golden` is empty, so no golden changed.

## 8. Importer bundle size

The bundle is the esbuild IIFE of `packages/diagram-importers/src/index.ts`, gzipped. It contains no `eval` or `new Function`.

| State                   | gzip bytes | budget | use    |
| ----------------------- | ---------- | ------ | ------ |
| Baseline `6ec970e`      | 57,130     | 60,000 | 95.2 % |
| After A2/A3             | 59,973     | 60,000 | 99.96 % |
| After A1 (this change)  | **61,716** | 64,000 | **96.4 %** |

- The budget was raised once, to exactly 64,000 as approved, in `packages/diagram-importers/test/browser.browser.test.ts`. A comment there records the approval.
- About 2.3 KB of headroom remains.

## 9. Licence status

- draw.io is Apache-2.0, at commit `44dc33fb`. That commit has no NOTICE file.
- The licence text is kept at `scripts/license-sources/drawio-44dc33fb-LICENSE.txt` and copied to `licenses/drawio-Apache-2.0.txt` by `npm run licenses:collect`.
- `licenses/MANIFEST.json` was regenerated by that script.
- `THIRD_PARTY_NOTICES.md`, under "Reference data and ported algorithms", lists the ported functions and the files that contain them:
  - Ported functions: `mxGraph.getConnectionConstraint`, `Graph.getLegacyConnectionPoint`, `RectanglePerimeter`, `mxGraphView.getPerimeterPoint`, `mxUtils.getRotatedPoint`, `rotate90` and `getJettySize`.
  - Files: `drawio-anchors.ts`, `renderer-adapter/src/anchors.ts` and `kinds.ts`.
- `drawio-anchors.ts` has an Apache-2.0 header with the source paths and a modification notice.
- No new npm dependency was added. No MPL-2.0 exception was added. `licenses:check` passes with the same 5 exceptions as before.

## 10. Limitations and risks

1. **Round and other non-rectangular outlines.**
   - ArchFlow nodes are rectangular frames, so points on ellipse, rhombus, triangle, hexagon and cloud outlines are moved onto the frame along the same direction.
   - Each such point produces a warning; side midpoints are exact.
2. **Rotation.** Only rotations that land the point on the frame are supported: 0° and 180°, and 90° or 270° on square shapes. Any other rotation omits the anchor with a warning.
3. **draw.io features not reproduced:**
   - `stencilFlip`;
   - `perimeterSpacing`;
   - rounded or outline perimeter points;
   - pixel rounding.
4. **Jetty length.**
   - ArchFlow always uses a 20 px jetty, draw.io's `auto` value.
   - Without a `jettySize` style, draw.io uses 10 px, so ArchFlow's elbow positions can differ slightly. A custom size is reported.
5. **Routes can cross other nodes.** Anchored orthogonal routes avoid their own two end nodes but may still pass through other nodes. A general router is out of scope (no router redesign).
6. **Queue-like async behaviour is unchanged.**
   - A connector into a queue-like component stays asynchronous even when it declares `async="false"`: one `event` packet and no response.
   - The scenario synthesizer was not changed, as instructed. A regression test pins the current behaviour.
7. **Bundle headroom.** The importer bundle is at 96.4 % of its budget. Further importer features will need size work or a new decision.
8. **Stored documents are restamped.** Reading a stored minor-0, 1 or 2 document now stamps `schemaMinor: 3`. This is visible in re-saved files, such as the `aws-alb` fixture metadata. The meaning of the document is unchanged.
9. **Older readers.** A minor-3 document that uses anchors is rejected by an older ArchFlow build, because the schema is strict. This is the expected behaviour for additive minors.

## 11. Exact changed files (working tree vs `6ec970e`)

This list covers A1 together with the uncommitted A2/A3 batch and the audit documents.

**Modified (21):**

- `THIRD_PARTY_NOTICES.md`
- `docs/architecture/CANONICAL_MODEL.md`
- `docs/architecture/IMPORTERS.md`
- `docs/architecture/LAYOUT_AND_CONNECTORS.md`
- `fixtures/diagrams/results.json` (A2/A3)
- `fixtures/scenarios/aws-alb.canonical.json`
- `licenses/MANIFEST.json`
- `packages/canonical-model/src/codes.ts`
- `packages/canonical-model/src/connector-geometry.ts`
- `packages/canonical-model/src/migrate.ts`
- `packages/canonical-model/src/rules.ts`
- `packages/canonical-model/src/schema.ts`
- `packages/canonical-model/test/migrate.test.ts`
- `packages/canonical-model/test/semantic.test.ts`
- `packages/diagram-importers/src/drawio.ts` (A2/A3 + A1)
- `packages/diagram-importers/src/index.ts` (A2/A3)
- `packages/diagram-importers/test/browser.browser.test.ts`
- `packages/renderer-adapter/src/adapt.ts`
- `packages/scenario-synthesizer/src/text.ts` (A2/A3)
- `scripts/collect-licenses.mjs`
- `scripts/license-sources/README.md`

**New:**

- A1:
  - `packages/diagram-importers/src/drawio-anchors.ts`
  - `packages/renderer-adapter/src/anchors.ts`
  - `packages/canonical-model/test/anchors.test.ts`
  - `packages/diagram-importers/test/drawio-anchors.test.ts`
  - `packages/renderer-adapter/test/anchors.test.ts`
  - `apps/web/test/drawio-anchors.test.ts`
  - `apps/web/test/drawio-anchors.browser.test.ts`
  - `fixtures/drawio/connection-points.drawio`
  - `docs/audits/PHASE1_BATCH1_A1_IMPLEMENTATION.md`
- A2/A3:
  - `packages/diagram-importers/src/kinds.ts`
  - `packages/diagram-importers/test/kinds.test.ts`
  - `packages/diagram-importers/test/drawio-semantics.test.ts`
  - `apps/web/test/drawio-semantics.test.ts`
  - `fixtures/drawio/semantic-metadata.drawio`
  - `docs/audits/PHASE1_BATCH1_A2_A3_IMPLEMENTATION.md`
- Shared:
  - `licenses/drawio-Apache-2.0.txt`
  - `scripts/license-sources/drawio-44dc33fb-LICENSE.txt`
- Audits:
  - `docs/research/ARCHITECTURE_SKILLS_AUDIT.md`
  - `docs/audits/PHASE1_BATCH1_DRAWIO_BASELINE.md`
  - `docs/audits/PHASE1_OPENSOURCE_REUSE_AUDIT.md`
  - `docs/audits/CANONICAL_MINOR3_SEMANTIC_PROPOSAL.md`

Diff of the tracked files: 21 files changed, 477 insertions, 58 deletions. Nothing was deleted.

## 12. Git status and boundaries

- Branch `main` at `6ec970e`. All changes are uncommitted.
- **No commit, push or deploy was made.**
- Not touched:
  - Cloudflare settings and secrets;
  - LLM provider secrets;
  - Rentora;
  - the engine and `upstream.lock.json`;
  - dagre.
- No git worktree was created during A1.
- No destructive git commands were run, and no workspace directories were deleted or recreated.
- No secrets appear in the diff.

## 13. Re-verification, 2026-12-01

The owner asked on 2026-12-01 to proceed with A1 under the approved A1 authorization. A1 was already implemented in the working tree (sections 1–12), so it was not re-implemented: doing so would have overwritten the existing uncommitted A1–A3 work. Instead the existing tree was re-verified against the brief and against the updated implementation skill. No source, test, fixture, package file, lockfile or budget was changed.

**Starting state.** Branch `main` at `6ec970e`. The working tree holds A1 and A2/A3 exactly as listed in section 11. Since the first A1 run, only these non-application files changed: `.prettierignore` (now ignores `.claude`, approved 2026-12-01), the project skill under `.claude/skills/`, and the benchmark documents `docs/audits/SKILL_BENCHMARK_ROUND2.md` and `SKILL_BENCHMARK_ROUND2_REVIEW.html`.

**Full CI.** `npm run build && npm run ci`:

```
Test Files  60 passed | 1 skipped (61)
     Tests  955 passed | 1 skipped (956)
[licenses] 287 packages scanned … OK (exceptions: 5)
exit=0
```

These are the same counts as section 7. The skipped file is still the environment-bound pixel golden test. `git status fixtures/golden` is empty.

**Importer bundle.** Measured with the same esbuild options as `browser.browser.test.ts` (IIFE, minified, `es2022`, no legal comments): **61,716 B gzip**, 180,537 B raw, **96.4 %** of the 64,000 B budget, with 2,284 B of headroom. No `eval` or `new Function`. The budget line is still `toBeLessThan(64_000)`, with its approval comment.

**Canonical schema checklist (minor 2 → 3).** Every item of the skill's checklist is covered:

| Item                                    | Status                                                                                                                                                               |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Version table in `CANONICAL_MODEL.md`   | Row 3 (2026-11-30) present, and the spec header reads minor 3.                                                                                                       |
| Version constants                       | `CANONICAL_SCHEMA_MINOR = 3`. `migrate.test.ts:26` and `anchors.test.ts:34` pin it.                                                                                  |
| Migration and backward compatibility    | `MINOR_MIGRATIONS` 0→1→2→3, content unchanged. Documents without anchors produce the same engine document (goldens byte-identical).                                  |
| Stored fixtures                         | Only `aws-alb.canonical.json` carries `schemaMinor`, and it is restamped to 3. `linear-3` and `order-flow` have never carried the field and were left as they are, so they keep exercising migration from an absent minor. |
| Serialization and deserialization       | Anchors round-trip through validation and migration (`anchors.test.ts`), the draw.io importer (`drawio-anchors.test.ts`) and the adapter to engine ports (`apps/web/test/drawio-anchors.test.ts`). |
| Validation and migration tests, codes   | New stable code `edge.anchor_off_side`. Valid and invalid anchors, older minors and a non-integer minor are all tested.                                               |
| Goldens and expected outputs            | Unchanged. The only stored change is `aws-alb`'s `schemaMinor`, as recorded in section 3.                                                                            |

**Scope check.** `timeoutMs` and `isolatesFailure` are not in the schema. The queue-like async behaviour is unchanged and pinned by a test. There is no Mediabunny change, no new dependency, and no new licence exception (still 5).

**Verdict:** unchanged, **PASS WITH LIMITATIONS** (section 10). No commit, push or deploy was made. No worktree was created, no destructive command was run, and no secrets appear in the diff.
