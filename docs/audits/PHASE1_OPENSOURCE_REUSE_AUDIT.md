# Phase 1: open-source reuse-first audit

**Date:** 2026-11-30
**Status:** read-only audit. Nothing is installed or implemented, and every recommendation needs explicit approval.
**Strategy applied:** REUSE → ADAPT → INTEGRATE → IMPROVE → BUILD only if necessary.
**Inputs:**
- `docs/research/ARCHITECTURE_SKILLS_AUDIT.md` (items A1–A19).
- The earlier decisions in `docs/architecture/DEPENDENCY_DECISIONS.md`, `docs/research/REUSE_AUDIT.md` and `docs/research/IMPORTER_FIDELITY.md`.

## Method and boundaries

- **How the code was read.**
  - Shallow clones under the system temp folder (`/tmp/arch-audit/`).
  - Metadata only, from `gh api` and `npm view`.
  - Four parallel read-only sub-audits.
- **What was not done.**
  - No package was installed, and no script from any candidate was run.
  - No ArchFlow source, `package.json`, lockfile or configuration was changed.
- **DrawCMS (AGPL-3.0):** only file and function names were looked at, never implementation bodies, to keep ArchFlow's clean-room position.
- **One sub-audit error, corrected here.** One sub-audit said ArchFlow's draw.io importer "already does exitX/UserObject". That is wrong. A grep of `packages/diagram-importers/src/drawio.ts` at `6ec970e` finds no `exitX`/`entryX` handling. Only `id`, `label` and `placeholders` are read from `UserObject` wrappers (see `PHASE1_BATCH1_DRAWIO_BASELINE.md` §5). This report uses the verified state.

## 1. Executive summary

**Verdict: ArchFlow should adopt very few dependencies. Most value comes from REFERENCE: porting specific, attributed algorithms.**

The audit covered 10 required repositories and 20 or more discovered libraries. Three facts settle most of it:

1. **The big diagram stacks can't be imported into ArchFlow:**
   - maxGraph and draw.io need a browser DOM, and their codec carries `eval`.
   - ELK.js is `EPL-2.0 OR GPL-3.0` and 1.6 MB.
   - libavoid-js is LGPL, and its released build contains `new Function`.
   - DrawCMS is AGPL-3.0.
2. **Every animation, timeline or export candidate brings its own clock or engine:** GSAP (banned), SMIL, Motion Canvas, Theatre.js, or ffmpeg on a server. ArchFlow's app-owned clock, pinned engine and frame-exact WebCodecs export are already ahead, so these are kept.
3. **No maintained, permissive, deterministic JS/TS discrete-event or resilience *simulation* library exists.**
   - cockatiel and opossum use real timers, `Date.now()` and `Math.random()`.
   - simscript yields on the wall clock and writes `innerHTML`.
   - SimJS ports have no licence or unclear provenance.
   - So L–O must be built, small and in-house.

**Top 5 reuse opportunities:**

| # | Opportunity | Decision | Why |
| --- | --- | --- | --- |
| 1 | **Mediabunny** replaces the deprecated `webm-muxer`/`mp4-muxer` (same author) | ADAPT | Our muxers are formally deprecated ("superseded by Mediabunny"). Mediabunny adds streaming to disk with backpressure (fixes the in-memory MP4) and audio tracks. **Requires the owner to approve an MPL-2.0 licence exception.** |
| 2 | **draw.io connection-point semantics** (`mxGraph.getConnectionConstraint`, `Graph.getLegacyConnectionPoint`, perimeters, `getJettySize`) | REFERENCE (port about 150 lines, Apache-2.0 attribution) | The exact, authoritative semantics for A1, which nobody else implements correctly. |
| 3 | **draw.io sidebar style names** (`Sidebar-AWS4.js`, GCP2, Azure, Kubernetes) | REFERENCE (names only) | The authoritative dictionary for A3 icon → kind inference. Stencils and icons must not be copied (extra terms beyond Apache-2.0). |
| 4 | **anidiagram** `routing.py` (A* orthogonal router) and `quality_geometry.py` (segment/rect checks) | ADAPT (TypeScript port, MIT attribution) | The only permissive, small, readable router and geometry-check implementations found. The router is conditional: only for re-routing connectors without waypoints. |
| 5 | **pure-rand** seeded PRNG for the future simulator | REUSE (or a 10-line mulberry32) | MIT, no dependencies, pure; also used by fast-check. |

Optional later: `culori/fn` (OKLCH palettes, MIT) for editorial themes, and `bezier-easing` (MIT) for camera easing.

## 2. Current ArchFlow architecture and capabilities (verified at `6ec970e`)

| Area | Current implementation | Evidence |
| --- | --- | --- |
| Canonical model | Zod mini, strict, schema `archflow/canonical@1` minor 2, migrations | `packages/canonical-model/src/schema.ts`, `migrate.ts` |
| draw.io import | saxes XML (DOCTYPE refused), `DecompressionStream('deflate-raw')` with a 16 MB cap, `UserObject` unwrap, absolute geometry, groups, waypoints. 12/12 on the fidelity corpus. | `packages/diagram-importers/src/drawio.ts` |
| Port pins | **Not read.** Ports are derived only from axis-aligned first/last waypoints of orthogonal edges. | `renderer-adapter/src/adapt.ts:135-158`, `canonical-model/src/connector-geometry.ts:23` |
| UserObject attributes | **Dropped silently**, except `label` and `placeholders` | `drawio.ts:160-169` |
| Kind inference | Importer: generic shapes only (`kindFromStyle`). Text parser: keyword table (`KIND_RULES`). | `drawio.ts:465-475`, `scenario-synthesizer/src/text.ts:82-103` |
| Layout and routing | dagre 3.1.3 ranks, plus ArchFlow's own ports, tracks, label placement and corridor avoidance. Zero crossings, byte-identical reruns. | `diagram-importers/src/layout.ts`, `apps/web/test/routing.test.ts` |
| Themes and contrast | 5 themes, WCAG 2 `contrastRatio` | `renderer-adapter/src/themes.ts` |
| Camera | Auto camera, engine-matching easing | `renderer-adapter/src/camera.ts` |
| Timeline | App-owned clock; exact seek, step and speed | `apps/web/src/player.ts` |
| Export | WebCodecs, `webm-muxer` 5.1.4 / `mp4-muxer` 5.2.2, `ArrayBufferTarget`, MP4 `fastStart: "in-memory"`, exact frame times, H.264 timing repair; no audio | `apps/web/src/export.ts` |
| Failure and retry | Deterministic synthesizer: `FailureSpec` (timeout/error), retries (`attempt`, `retryOf`), probes, global `timeoutMs` | `scenario-synthesizer/src/synthesize.ts:95-130` |
| Licence gate | Allow-list: MIT, ISC, BSD-2/3, Apache-2.0, 0BSD, BlueOak, Unlicense, CC0, Python-2.0, Zlib. Copyleft (EPL, LGPL, MPL) fails unless an exception is recorded. | `scripts/check-licenses.mjs:15-59`, `scripts/license-exceptions.json` |

## 3. Repository-by-repository research

| Repository | Commit / version | Licence | Maintenance | What is real (code-verified) | Verdict |
| --- | --- | --- | --- | --- | --- |
| [maxGraph](https://github.com/maxGraph/maxGraph) | `8ffd8cfb` (2026-11-30), v0.25.2 (2026-11-20) | Apache-2.0 + NOTICE | Active; 8 releases in 18 months; 102 Jest files; CI `build.yml` | `ModelXmlSerializer` (`@experimental`, `DOMParser`); `ConnectionsMixin.ts:159-320` connection points; perimeters `view/style/perimeter/*.ts`; `Orthogonal.ts`, `Manhattan.ts` (A* that needs a live `Graph`) | **REFERENCE only.** Needs a DOM (`Client.ts` static fields read `navigator`/`document`). `eval` in `internal/utils.ts:25-28` is bundled and would trip `apps/web/build.mjs:54`. Exports only `"."`. Has two divergences from draw.io in connection-point code. |
| [draw.io](https://github.com/jgraph/drawio) | `44dc33fb` (32.7.7, 2026-11-25) | Apache-2.0; **stencils and icons have extra terms** (README 11-17); trademark restricted (README 53) | Very active | `mxGraph.js:7330-7354` `getConnectionConstraint`; `Graph.js:43307-43340`, `45710+` connection points; `mxEdgeStyle.js:981-1002` jetty, `1141+` OrthConnector, `600` SegmentConnector; `Graph.js:3871-3886` decompress; `Sidebar-AWS4.js` style names | **REFERENCE** (authoritative semantics). No tests in the sources we would read. |
| [ELK.js](https://github.com/kieler/elkjs) | `42a52f15`; npm 0.12.2 (gitHead `4ef2a1de`) | `EPL-2.0 OR GPL-3.0-or-later` (GitHub: NOASSERTION) | Active; mocha tests; CI | Layered layout, port constraints, orthogonal routing | **REJECTED** (again). Licence fails the gate; `elk-worker.min.js` is 1.63 MB (476 KB gzipped), about 33× dagre; GWT code designed for a worker. |
| [CogniFlow](https://github.com/PrashobhPaul/CogniFlow) | `a92cd4df` (2026-09-04), unchanged since the earlier audit | MIT | Dormant; 0 stars; 1 test file | draw.io import refuses compressed pages (`drawio.ts:33-52`); `classify.ts:238` regex kinds; `video.ts` muxers with drifting timestamps; `dangerouslySetInnerHTML` | **REFERENCE only.** ArchFlow is ahead on A, D and K. The Phase 0 "ADAPT parts" verdict is now outdated. |
| [anidiagram](https://github.com/coolbat/anidiagram) | `283a40c3`, v0.2.0 | MIT | Active (2026-10); Python matrix CI | `routing.py:66,154` A* orthogonal router with port claiming and congestion cost (184 lines); `quality_geometry.py:33,88,174` geometry checks (245 lines); `tokens.py:198,212` WCAG; runtime is **GSAP**; export uses Playwright + ffmpeg | **ADAPT** router and geometry checks (TypeScript port). Runtime and export rejected (GSAP, server-side). |
| [DrawCMS](https://github.com/drawcms/drawcms) | `c53c914d`, editor 0.20.0 | **AGPL-3.0-only** (CLA, dual licence) | Active; 56 test files; CI | (names only) draw.io parse with fflate, exitX handling, story playback, html-to-image MP4; GSAP in 9 files | **REJECTED.** AGPL §13 would oblige ArchFlow, a public web app, to offer its full source under AGPL. GSAP is a second blocker. |
| [archify](https://github.com/tt-a1i/archify) | `2e11f96b` | Apache-2.0 (older code MIT) | Very active | Story layer, WebCodecs 1080p60 export, audio bed, layout diagnostics with fix codes | **REFERENCE** (story schema, export hardening, diagnostic-code pattern). Its viewer is an inline-script template that captures the DOM. |
| [architecture-diagram-skill](https://github.com/konraddzbik/architecture-diagram-skill) | `e0e43282` (v1.5.0) | MIT | Small | Participant/preview state grammar, lane rule, "step can never play" lint | **REFERENCE** (patterns only). |
| [drawio-skill](https://github.com/Agents365-ai/drawio-skill) | `3079997f` | MIT (shape index Apache-2.0 data) | Active | Python; `validate.py` scoring, `edgeports.py` fanned ports, `infer_kind`, IaC importers | **REFERENCE.** It depends on the draw.io desktop CLI and Graphviz. |
| [diagram-design](https://github.com/cathrynlavery/diagram-design) | `795eec47` (v2.6) | MIT; fonts OFL | Active | Role tokens, type ramp per preset, `verify_geometry.py`, `verify-contrast.py` | **REFERENCE** (tokens and rules). |

### Discovered libraries

| Library | Version (date) | Licence | Size (unpacked) | Finding | Verdict |
| --- | --- | --- | --- | --- | --- |
| **mediabunny** | 1.66.5 (2026-11-26) | MPL-2.0 | 11.9 MB package; README "as small as 5 kB gzipped" tree-shaken | No runtime dependencies; vitest node + browser tests; CI. `StreamTarget(WritableStream)` with backpressure; `EncodedVideoPacketSource`, `CanvasSource`, `AudioBufferSource`. No `new Function`. | **ADAPT** (needs an MPL exception) |
| webm-muxer / mp4-muxer | 5.1.4 / 5.2.2 (2025-07) | MIT | 148 / 156 KB | **Deprecated** on npm and in the README in favour of Mediabunny | replace |
| @dagrejs/dagre | 3.1.3 (in use) | MIT | about 62 KB with graphlib | Deterministic, no eval, compound groups | **keep (REUSE)** |
| libavoid-js | 0.5.0 (2026-11-26) | LGPL-2.1-or-later | about 1 MB (0.48 MB WASM) | Released `dist/index.js` has 2 × `new Function` (embind); the CSP-safe build (`60c61e3f`) is unreleased | **REJECTED**; REFERENCE algorithm |
| WebCola | 3.4.0 (npm 2022) | MIT | 2.1 MB | d3 v1 dependencies; force-based, not layered; stale | REJECTED |
| d3-dag | 2.0.0 (2026-11-23) | MIT | 560 KB | No compound groups; release under 2 weeks old | REJECTED |
| @antv/layout | 2.1.0 | MIT | 11.5 MB | Old dagre 0.8.5 + comlink workers | REJECTED |
| libavoided-js | 0.1.3 | MIT (claimed) | – | 0 stars, created 2026-02, "libavoid-compatible": clean-room provenance unclear | REJECTED |
| @flatten-js/core | 1.6.16 | MIT | 1.31 MB | General 2D geometry; overkill for axis-aligned checks | REFERENCE |
| rbush | 4.0.1 | MIT | 49 KB | R-tree; only if pairwise checks become slow | optional REUSE |
| cockatiel | 4.0.0 (2026-05) | MIT | 262 KB | `setTimeout`, `Date.now()`, `Math.random()` jitter; no clock injection | REFERENCE (state machines) |
| opossum | 10.0.0 (2026-06) | Apache-2.0 | 392 KB | Wall-time timers, Node `events` | REFERENCE |
| simscript | 1.0.37 (2022) | ISC/MIT | 91 KB | Yields on `Date.now()`, `innerHTML`, typedoc/typescript as runtime dependencies | REJECTED |
| simjs / despy / uia-simjs | old | unclear / none / Apache | – | Dead or unlicensed | REJECTED |
| pure-rand | 8.4.2 (2026-07) | MIT | 64 KB | Pure, seeded, no dependencies, CI | **REUSE** (when L is built) |
| seedrandom | 3.0.5 (2022) | MIT | 374 KB | Dormant; can auto-seed from global entropy | REJECTED |
| culori | 4.0.2 | MIT | 1.1 MB (`culori/fn` tree-shakes) | WCAG, OKLCH, interpolation | optional REUSE (H) |
| colorjs.io | 0.7.1 | MIT | 15.8 MB, pre-1.0 | Feature-rich | REJECTED in favour of culori |
| apca-w3 / colorparsley | 0.1.9 (2022) | **"Limited W3 License"** (field-of-use restriction) | – | Non-OSI | **HARD REJECT** |
| wcag-contrast | 3.0.0 | BSD-2 | 25 KB | Duplicates existing `contrastRatio` | REJECTED |
| bezier-easing / d3-ease | 3.2.0 / 3.0.2 | MIT / BSD-3 | 18 / 20 KB | Pure; both recently republished after years without releases: diff the tarballs before pinning | optional REUSE / REFERENCE |
| Motion Canvas / Theatre.js | 3.17.2 (2024-12) / 0.7.2 (2024-05) | MIT / Apache-2.0 | about 0.9 MB each | Full frameworks with their own clock; stagnant | REJECTED |

## 4. Feature-by-feature reuse matrix

| Feature | Decision | Source (commit, path) | Alternatives investigated and why rejected |
| --- | --- | --- | --- |
| **A** draw.io XML parsing and decompression | **BUILD (keep existing)** | ArchFlow `drawio.ts` | maxGraph codec: DOM-bound, bundled `eval`, `@experimental`, produces a Cell graph rather than canonical. draw.io `Graph.decompress`: needs pako, no size cap. CogniFlow: refuses compressed pages. DrawCMS: AGPL. |
| **B** Connection points (exitX/Y, Dx/Dy, perimeter, rotation, flip, jetty) | **REFERENCE: port from draw.io** | draw.io `44dc33fb`: `mxgraph/src/view/mxGraph.js:7330-7354`, `js/grapheditor/Graph.js:43307-43340`, `45710+`, `mxgraph/src/view/mxGraphView.js:3429+, 3528-3575, 3861-3868`, `mxgraph/src/view/mxPerimeter.js:84-150`, `mxgraph/src/view/mxEdgeStyle.js:981-1002` | maxGraph `ConnectionsMixin.ts`: diverges (unset `anchorPointDirection` is treated as false; `alpha===0&&orth`), so port from draw.io. CogniFlow, anidiagram: none. DrawCMS: AGPL. |
| **C** UserObject semantic attributes | **BUILD** (about 40 lines); REFERENCE draw.io `Graph.js:17437+` (placeholders) and `Graph.js:40378` (`getAttributeForCell`) | – | No library; maxGraph `CellCodec.ts:118-133` only unwraps, as ArchFlow already does. DrawCMS skips UserObject. |
| **D** Component-kind inference | **BUILD** on ArchFlow's `KIND_RULES` (shared, stricter importer mode), plus **REFERENCE names** from draw.io `Sidebar-AWS4.js` (lines 11-16, 117-129), GCP2, Azure and Kubernetes sidebars | draw.io `44dc33fb` | CogniFlow `classify.ts:238`, anidiagram `type_semantics.py:30`, drawio-skill `infer_kind`: all simple regex tables, no better than the existing one. |
| **E** Layout | **REUSE (keep dagre 3.1.3)** | npm `@dagrejs/dagre` | ELK (licence, 1.6 MB), WebCola (stale, force-based), d3-dag (no groups), @antv/layout (11.5 MB), maxGraph layouts (DOM). |
| **F** Orthogonal routing and collision avoidance | **BUILD (keep `layout.ts` router)**; **ADAPT anidiagram `routing.py`** only if connectors without waypoints must be re-routed around obstacles; REFERENCE draw.io OrthConnector for jetty behaviour | anidiagram `283a40c3` `src/anidiagram/routing.py:66,154`; draw.io `mxEdgeStyle.js:1141+` | libavoid-js (LGPL, `new Function` in release), ELK routing (licence), maxGraph Manhattan (needs a live Graph), libavoided-js (provenance), GitHub search results (C#, AGPL, unlicensed). |
| **G** Geometry validation and readability | **BUILD** canonical validator warnings with stable codes; **ADAPT** checks from anidiagram `quality_geometry.py:33,88,174` and existing `layout.ts:672-690`; REFERENCE archify `route-crossings.mjs` and the `supportedFixes[]` pattern | anidiagram, archify `2e11f96b` | @flatten-js/core (size), sweepline-intersections (test tools as runtime dependencies), isect (no licence field). rbush optional for scale. |
| **H** Editorial themes, typography, contrast | **BUILD** (tokens in `themes.ts`); optional **REUSE `culori/fn`** for OKLCH; REFERENCE diagram-design `style-guide.md` tokens | diagram-design `795eec47` | apca-w3 (restrictive licence), colorjs.io (15.8 MB, pre-1.0), wcag-contrast (duplicate). |
| **I** Story, chapters, camera | **BUILD** on `camera.ts`; REFERENCE archify `story-choreography.schema.json`, `story.js:380-436`; optional `bezier-easing` | archify | Motion Canvas, Theatre.js (own clock, stagnant), GSAP-based runtimes (banned). |
| **J** Timeline and deterministic playback | **BUILD (already done)** | `player.ts` | Every candidate brings GSAP, SMIL or its own ticker. |
| **K** Frame-exact export, streaming, encoding, audio | **ADAPT: migrate to Mediabunny** (MPL exception); keep ArchFlow's frame loop via `EncodedVideoPacketSource`; REFERENCE archify `story-export.js:56-112` (range export, queue backpressure) | npm `mediabunny@1.66.5` | Stay on deprecated MIT muxers (no fixes, no streaming); CogniFlow (drifting timestamps); anidiagram (ffmpeg on a server); DrawCMS (AGPL). |
| **L** Event-driven simulation | **BUILD** (about 200-line binary-heap kernel, virtual time, `(t, seq)` tie-break); **REUSE pure-rand** if randomness is needed | npm `pure-rand@8.4.2` | simscript, SimJS ports, despy, uia-simjs (see §3). |
| **M** Failure injection and propagation | **BUILD** (extend the synthesizer's `FailureSpec`; graph propagation with isolation) | `synthesize.ts` | Only static colouring elsewhere (drawio-skill `whatif` BFS = REFERENCE). |
| **N** Retry, backoff, circuit breaker | **BUILD** pure state machines over virtual time; REFERENCE cockatiel (MIT) and opossum (Apache-2.0) semantics | – | Both libraries are wall-clock bound, with no clock or RNG injection. |
| **O** Backpressure, stampede, replica lag | **BUILD** on the L kernel | – | Nothing exists in JS. |

## 5. Exact projects and modules recommended

- **Completely reusable (REUSE):**
  - `@dagrejs/dagre@3.1.3` (already in use).
  - `pure-rand@8.4.2`, when the simulator is built.
  - Optional: `culori/fn@4.0.2`, `bezier-easing@3.2.0`, `rbush@4.0.1`.
- **Needs an adapter (ADAPT):**
  - `mediabunny@1.66.5`: `Output`, `Mp4OutputFormat`/`WebMOutputFormat`, `StreamTarget`/`BufferTarget`, `EncodedVideoPacketSource`, `AudioBufferSource`.
  - anidiagram `routing.py` and `quality_geometry.py`, as a TypeScript port.
- **Port with attribution (REFERENCE code):**
  - draw.io connection-point, perimeter and jetty functions.
  - Optionally draw.io `OrthConnector`/`SegmentConnector` as pure functions over `Rect`, cross-checked against maxGraph's `__tests__/view/style/edge/Segment.test.ts`.
- **Ideas only (REFERENCE):**
  - archify: story schema, export hardening, diagnostics with `supportedFixes`.
  - diagram-design: tokens, type ramp, geometry rules.
  - architecture-diagram-skill: participant/preview states, lane rule.
  - drawio-skill: validator scoring, fanned ports.
  - cockatiel / opossum: breaker and backoff semantics.

## 6. Licence and dependency assessment

| Item | Licence | Gate today | Obligation if adopted |
| --- | --- | --- | --- |
| mediabunny | MPL-2.0 | **Fails** (first shipped copyleft) | Owner-approved exception in `license-exceptions.json` scoped to the product; `licenses/` text; `THIRD_PARTY_NOTICES.md`; any *modified* MPL file must be published (use it unmodified) |
| draw.io ported functions | Apache-2.0 | n/a (code port) | File headers "derived from mxGraph/draw.io, Copyright JGraph Ltd", change notice (§4b), LICENSE in `licenses/`, notice entry. **No stencils, icons or trademark.** |
| maxGraph ported code (if used instead) | Apache-2.0 + NOTICE | n/a | As above, plus carry maxGraph's NOTICE (§4d). Prefer porting from draw.io. |
| anidiagram port | MIT | n/a | Keep the copyright and permission notice in the ported files and in `THIRD_PARTY_NOTICES.md` |
| pure-rand, culori, bezier-easing, rbush | MIT | Pass | Standard notice |
| ELK.js, libavoid-js, DrawCMS, apca-w3 | EPL/GPL, LGPL, AGPL, restrictive | Fail | Not adopted |

## 7. Compatibility and integration risks

1. **Connection points need a canonical field.** draw.io projects pins onto the shape perimeter by default (`exitPerimeter` defaults to true) and supports any point, including interior and corner points. The existing canonical representation (orthogonal end waypoints → side ports) can carry only pins on a rectangle's side for orthogonal connectors. Faithful A1 therefore needs a small additive schema change (minor 3), for example optional `fromAnchor`/`toAnchor` as normalised `{x, y}` with an explicit side. The adapter's `portFor` would then use it directly, and the engine already supports ports for every routing (`ComputeEdgeGeometry`: `raw_start = port`). **This is a decision for the owner;** the earlier batch brief disallowed new fields unless necessary.
2. **Engine parity.** Any ported router must feed the `enginePath`/`sidePort` contract (`connector-geometry.ts`), or packets will not follow the drawn line.
3. **Mediabunny migration.** Re-verify:
   - H.264 B-frame timing and avcC repair (they may become unnecessary);
   - that `web:build` finds no eval or `new Function`;
   - that no Worker is spawned (CSP `worker-src`);
   - export golden hashes, which are not used as a determinism test (only frame correctness).
4. **Kind inference false positives,** for example "User Service" → `user`. Mitigate with a stricter importer mode (unique match, role-word veto, explicit kind first), and leave the text-parser behaviour unchanged.
5. **Recently republished packages** (d3-ease, bezier-easing; d3-dag 2.0.0 is under 2 weeks old). Diff the tarballs and follow the project's two-week pinning rule.

## 8. Bundle size and browser runtime impact

| Change | Estimated shipped delta | Runtime |
| --- | --- | --- |
| draw.io connection-point port (about 150 lines) | about 3–5 KB minified | Pure functions; importer only |
| Kind keyword tables | about 2 KB | Importer only |
| anidiagram router and geometry port | about 6–10 KB minified | Only when re-routing or validating |
| Mediabunny (muxing subset only) | to measure with esbuild. README claims about 5 KB gzipped minimum; realistically tens of KB for MP4 + WebM muxing. **Replaces** webm-muxer and mp4-muxer, so the net change may be small. | Same WebCodecs path; adds optional streaming to disk (`showSaveFilePicker`) |
| pure-rand | about 3–5 KB for one generator | Simulator only |
| Simulation kernel and models (built) | about 10–20 KB | Browser; never in the Worker (free-plan CPU) |
| Rejected: ELK.js | +1.63 MB | – |
| Rejected: libavoid-js | +0.5 MB WASM | – |

## 9. Recommended architecture after integration

Nothing structural changes. The canonical model, importers, synthesizer, pinned engine, app clock, painter, CSP and LLM path all stay. Additions:

```
canonical-model     + (minor 3, if approved) edge fromAnchor/toAnchor; kind keyword table (shared)
                    + geometry lint warnings with stable codes (G)
diagram-importers   drawio.ts: draw.io-faithful connection points (ported, attributed),
                    UserObject attributes, strict kind inference with icon-name dictionary
renderer-adapter    portFor() takes explicit anchors
scenario-synthesizer simulate/: own DES kernel + pure-rand; failure propagation, retry/backoff,
                    breaker, queue/cache/replica models -> canonical events (deterministic)
apps/web export.ts  Mediabunny Output + StreamTarget (+ audio later); same frame loop
```

## 10. Implementation roadmap (maximum reuse, minimum risk)

| Step | Work | Reuse level | Effort | Risk |
| --- | --- | --- | --- | --- |
| 1 | **A2 + A3** (kinds and semantic attributes against existing fields: `kind`, `interaction`; stable warnings for `timeout`/`isolates_failure`) | BUILD on existing `KIND_RULES`, plus draw.io sidebar names | 1–2 days | Low |
| 2 | **A1** connection points: port the draw.io semantics. **Decision needed:** (a) a canonical `fromAnchor`/`toAnchor` field (faithful, all routings), or (b) orthogonal-only stub waypoints with no schema change (partial) | REFERENCE (draw.io) | (a) 2–3 days, (b) 1–2 days | Low–medium |
| 3 | Export: migrate to Mediabunny, add streaming to disk and range export | ADAPT | 2–4 days | Medium (MPL approval, encoder parity) |
| 4 | G geometry lint and diagnostics codes (+ LLM repair round later) | ADAPT anidiagram + existing helpers | 3–4 days | Low |
| 5 | H editorial theme, contrast test, export presets | BUILD (+ optional culori) | 2–3 days | Low |
| 6 | I story layer (chapters, captions, camera keyframes) | BUILD, REFERENCE archify | 1–2 weeks | Medium |
| 7 | L–O simulation kernel and models | BUILD + pure-rand | 4–6 weeks | Medium–high |
| 8 | F obstacle-aware re-routing (only if needed) | ADAPT anidiagram router | 3–5 days | Medium |

## 11. Features that genuinely need new development

- **C:** UserObject attribute mapping. Small, and no library exists.
- **D:** stricter importer kind inference. It extends the existing table.
- **G:** validator integration with stable codes. The checks are ported, the integration is new.
- **H:** editorial tokens and presets. Values come from the references.
- **I:** story/chapter schema, captions, camera keyframes.
- **L–O:** deterministic simulation kernel, failure propagation with isolation, retry/backoff/jitter, circuit breaker, bounded queues and backpressure, cache stampede, replica lag. **Investigated alternatives:** cockatiel, opossum, simscript, SimJS ports, despy, uia-simjs, GitHub-wide DES search (best TypeScript result had 3 stars). All are rejected for wall-clock timing, missing licences, dormancy, DOM writes or broken manifests.

## 12. Rejected alternatives (summary)

| Candidate | Reason |
| --- | --- |
| maxGraph as a dependency | DOM required at import time; bundled `eval`; deep imports not exported; diverges from draw.io connection semantics |
| draw.io code as a dependency | Not a package; stencils and icons under extra terms; trademark |
| ELK.js | `EPL-2.0 OR GPL-3.0`; 1.63 MB; GWT worker |
| libavoid-js | LGPL-2.1; released build uses `new Function`; 0.5 MB WASM |
| DrawCMS | AGPL-3.0 network clause; GSAP |
| CogniFlow modules | ArchFlow is ahead on every overlapping feature; dormant; `dangerouslySetInnerHTML` |
| anidiagram runtime/export | GSAP (banned), CDN or inline scripts; ffmpeg on a server |
| Motion Canvas, Theatre.js | Own clock and scene graph; stagnant |
| cockatiel, opossum (as simulators) | Real timers, `Date.now()`, `Math.random()`; no injection |
| simscript, SimJS, despy | Wall-clock yield + innerHTML; unlicensed or dead |
| apca-w3 | Restrictive field-of-use licence |
| WebCola, d3-dag, @antv/layout, colorjs.io, seedrandom, sweepline-intersections, @flatten-js/core | Stale, missing features, too large or packaging defects (see §3) |

## Approvals needed before implementation

1. A1 representation: canonical `fromAnchor`/`toAnchor` (minor 3), or orthogonal-only stubs.
2. The MPL-2.0 exception for Mediabunny, the first shipped copyleft dependency.
3. Porting draw.io (Apache-2.0) and anidiagram (MIT) code with attribution into `THIRD_PARTY_NOTICES.md`.
4. The order of the roadmap steps.
