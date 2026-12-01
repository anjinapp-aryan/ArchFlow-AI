# Audit: four architecture-diagram agent skills, and what ArchFlow should adopt

**Date:** 2026-11-30
**Status:** research and proposal only. Nothing in this report is implemented, and each item needs explicit approval.
**Method:**
- Four parallel sub-audits, one per repository, read the source in shallow clones taken on 2026-11-30.
- They read only. Nothing from these repositories was installed, built or run.
- They compared against the ArchFlow baseline, which was verified in this repository on the same day.

## 0. Repositories audited

The request gave the four URLs only as `https://github.com`, so each was identified by name, choosing the best match on GitHub.

| Name in request | Repository | Commit | Licence | Stars |
| --- | --- | --- | --- | --- |
| archify | [tt-a1i/archify](https://github.com/tt-a1i/archify) | `2e11f96` | Apache-2.0; older contributions and `modules/code-analysis` are MIT | ~101k |
| architecture-diagram-skill | [konraddzbik/architecture-diagram-skill](https://github.com/konraddzbik/architecture-diagram-skill) | `e0e4328` (v1.5.0) | MIT | ~180 |
| drawio-skill | [Agents365-ai/drawio-skill](https://github.com/Agents365-ai/drawio-skill) | `3079997` | MIT; the shape index is Apache-2.0 data | ~11k |
| diagram-design | [cathrynlavery/diagram-design](https://github.com/cathrynlavery/diagram-design) | `795eec4` (v2.6) | MIT; fonts are OFL 1.1 | ~76k |

`architecture-diagram-skill` is ambiguous. konraddzbik's repository was chosen because its description, "click-through, animated system architecture diagrams as a single HTML file", matches the request's focus on step-through playback. `Cocoon-AI/architecture-diagram-generator` is the more popular static alternative.

## 1. Executive summary

None of the four is an engine. They are prompt packs plus tooling: an agent writes either HTML/SVG or a JSON spec, and scripts check the result. ArchFlow is the only one of the five with:
- a closed, validated model;
- a deterministic clock that it owns;
- real request, response, failure and retry packet semantics;
- frame-exact WebM and MP4 export.

All four score 1 or 2 on failure simulation. **ArchFlow stays the foundation. The value to take from these repositories is in five areas:**

1. **Editorial quality.** From diagram-design and archify: role-based tokens, a "one accent" rule, type ramps per export preset, contrast and geometry gates.
2. **Story and export polish.** From archify: chapters, captions, camera keyframes, a synthesised audio bed, range export and streaming to disk.
3. **Import intelligence.** From drawio-skill:
   - draw.io port pins;
   - semantic `UserObject` attributes (`timeout`, `async`, `isolates_failure`);
   - keyword-based kind inference;
   - infrastructure importers (Terraform, Kubernetes, OpenAPI, Compose).
4. **Didactic step grammar.** From architecture-diagram-skill:
   - participant and preview states;
   - a per-step payload panel with latency and size chips;
   - modes such as dev/prod;
   - jumping from a node click.
5. **A state-driven simulation layer.** None of the four has one. This is ArchFlow's chance to stand apart: fault toggles, load, queue backpressure, circuit breakers and replica lag, all compiled down to ArchFlow's existing deterministic event timeline.

## 2. Deep-dive per repository

### 2.1 archify (tt-a1i/archify)

- **Rendering:**
  - The agent writes a JSON spec that must validate against `archify/schemas/*.schema.json`; there are 10 diagram types.
  - `archify finalize` (`archify/bin/archify.mjs`) compiles it with a deterministic per-type renderer (`renderers/<type>/render-*.mjs`).
  - The renderer produces pure SVG inside one prebuilt viewer shell, `assets/template.html` (16,684 lines).
  - The result is a single offline file. It has two inline scripts, so it is not compatible with a strict CSP.
- **Timeline:**
  - The "Live" mode is decorative only: a looping dash-offset "comet" on every edge (`viewer/motion-governor.js:284-432`).
  - "Story" mode is a real seekable timeline. `seek(t)` is a pure function of time, covering the active shot, camera interpolation and caption opacity (`story/story.js:380-436`).
  - Story steps: `enter`, `connect`, `fade`, `relabel`, `focus`, `trace` (sequential or `parallel`), `metrics` (before → after) and `detail`.
  - There are no conditional branches.
- **Visual grammar:**
  - Numeric layout rules (`references/authoring-defaults.md:19-27`):
    - fan-out budget of `32 + 14×(k−1)` px;
    - label gap of `6.5px × chars + 21px`;
    - canvas width caps.
  - Machine gates:
    - exact crossing detection (`renderers/shared/route-crossings.mjs`);
    - orthogonal A* routing quality (`route-quality.mjs`);
    - a 6 px projected-text floor (`desktop-readability.mjs`).
  - Diagnostics carry stable codes and `supportedFixes[]`, and the agent gets at most two repair rounds (`diagnostics.mjs:24`).
- **Code analysis.** `modules/code-analysis/` handles TS, JS, Python, Java, Go and Rust. It builds a module graph and finds cycles and coupling. `drift` compares two commits against a diagram, and "delta" `changeStatus` marks additions and removals.
- **Export.** This is the best of the four (`story/story-export.js`):
  - WebCodecs at 1080p60, VP9/Opus WebM or H.264/AAC MP4;
  - its own container writer;
  - procedurally synthesised music and cue sounds (`story-audio.js`);
  - range export `{start, seconds}`;
  - streaming to disk with `showSaveFilePicker`;
  - encoder-queue back-pressure;
  - animated SVG output that GitHub can display.

  It captures frames by snapshotting the DOM into an SVG `foreignObject`. That approach is less deterministic than ArchFlow's direct canvas painter.
- **Limits:**
  - 15 or more services means splitting into drill-down files; there is no automatic clustering.
  - Cycles get placement advice only.
  - Failure exists only as a static lifecycle state, with no failure dynamics.

### 2.2 architecture-diagram-skill (konraddzbik)

- **Rendering:**
  - The agent hand-edits one 2,509-line template (`assets/template.html`).
  - Nodes are absolutely positioned HTML divs. Wires are SVG quadratic Béziers (`computeWireGeometry`, 1503-1584).
  - Packets move along wires with SMIL `<animateMotion>` (1640-1646).
  - There is no spec compiler, and the CSP requires `'unsafe-inline'`.
- **Timeline:**
  - Flat state `{mode, flow, step, playing, stepMs:1800}`, driven by `setTimeout` against the wall clock.
  - Linear `steps[]` with `from`, `to`, `title`, `route`, `desc`, `payload` and `chips`.
  - `{parallel:[]}` is documented in the skill but not implemented in the template.
  - There is no scrubbing or speed control.
- **Key idea.** `applyStep` (1715-1897) puts every node into one of four classes:
  - `active`;
  - `active-from`;
  - `participant`: part of this flow but idle now;
  - `dimmed`.

  Wires get three classes: `active`, `preview` (the rest of the path, dashed at 50%) or `muted`. With this, viewers see the whole path on the first frame.
- **Visual grammar:**
  - A fixed percentage grid: columns at 2/26/52/78%, rows at 8/38/70%, at most 12 nodes.
  - Wires bend to the right of their direction of travel, so a request and its response separate.
  - Repeated wires between the same pair get wider lanes.
  - At most 7 colour roles.
- **QA.** Four layers:
  - in-page `validateDiagram()`, including "this step can never play in any mode";
  - a Node static check;
  - headless screenshots per flow;
  - CI UI tests for overlap and clipping, sanitizer fuzzing and WCAG 4.5:1 contrast.

  There are also `claude plugin eval` grounding evals ("no invented stores").
- **Limits:**
  - At most 12 nodes.
  - No failure, timeout or retry primitives: the skill says to "mention it in the description".
  - No export.

### 2.3 drawio-skill (Agents365-ai)

- **Rendering.** There is no renderer of its own:
  - about 45 stdlib Python scripts, behind `scripts/diagramctl.py`;
  - a loose Diagram IR (`scripts/diagram_ir.py`, 1,480 lines; schema `additionalProperties: true`);
  - layout from Graphviz `dot -Tplain` (`autolayout.py:152-181`);
  - PNG, SVG and PDF from the draw.io desktop CLI.
- **Timeline.** Effectively none:
  - the `flowAnimation=1` edge flag;
  - "marching ants" SVG (`svgflow.py`);
  - a topological-order "build-up" player of PNG frames (`buildup.py:123-160`);
  - a git-history timelapse;
  - a Prev/Next story over nodes in document order.
- **Visual grammar:**
  - Grid and spacing that grow with node count: 200/150, 280/200 or 350/250 px, plus an 80 px routing corridor (`references/xml-authoring.md:183-195`).
  - Always orthogonal edges, with `exitX`/`entryX` pinned when a node has two or more edges.
  - The last segment before an arrowhead must be at least 20 px.
  - Ports are fanned to evenly spaced slots on a side (`edgeports.py`).
- **Validation.** `validate.py` reports stable codes such as `E-DANGLING-END`, with fix hints. Its score is 20×through + 10×cross + 5×overlap, and `autolayout --tune` tries both top-to-bottom and left-to-right layouts and keeps the better score.
- **Code analysis.** The broadest of the four:
  - Python, JS, Go and Rust imports;
  - Terraform (with transitive reduction) and Kubernetes object references;
  - Compose, SQL ERD, OpenAPI, AsyncAPI, Protobuf, GraphQL and CI files;
  - live `terraform show -json` and `kubectl -o json`.

  Stable semantic IDs survive re-sync, and `reconcile` keeps hand-made geometry.
- **Failure.** `whatif --fail X` is a breadth-first reachability colouring that stops at edges marked `isolates_failure`. It is static, with no time dimension.
- **Limits:**
  - Every export depends on the Electron draw.io CLI.
  - No headless edge rerouting.
  - Video is GIF only.

### 2.4 diagram-design (cathrynlavery)

- **Rendering:**
  - The agent writes inline SVG coordinate by coordinate.
  - Starting templates are in `assets/template*.html`.
  - Python tools cover import digests, Playwright export and about 40 `verify-*.py` CI gates.
- **Timeline.** Optional reveal only:
  - modes `none`, `reveal`, `step` and `loop`;
  - at most 8 steps of at most 2 items each;
  - one CSS clock;
  - no packets (`references/animation.md`).
- **Visual grammar.** The strongest editorial taste of the four:
  - **Six connector rules** (`SKILL.md:228-233`):
    - orthogonal elbows, r=8;
    - masked labels, 14 characters or fewer, uppercase;
    - parallel routes 12 px or more apart, with a hop where they cross;
    - fanned attach points at `L·k/(N+1)`;
    - no passing behind a node that is not the edge's endpoint;
    - no label mask covered by a later node.

    `verify_geometry.py:472-526` enforces these rules.
  - **Role tokens:** paper, ink, muted, soft, accent (`#bf4520`) and link, each with a dark pair. A WCAG contract is enforced by `verify-contrast.py`.
  - **Type ramp per canvas preset:** slide 1280×720, social-og 1200×632 and social-square 1080×1080, each with safe areas.
  - **An "AI slop" anti-pattern list** (`SKILL.md:154-172`): glow, shadows, accent on every node.
- **Density.**
  - Target density is 4/10; more than 9 nodes means two diagrams.
  - Large imports go through a degrade ladder: duplicates become `Worker ×N`, then leaf clusters, then degree-1 sinks.
  - Each import reports a "fidelity ledger" of what was merged.
- **Limits:**
  - Not deterministic: the same prompt can lay out differently.
  - No code analysis, failure handling or video.

## 3. Head-to-head comparison matrix

Scores run from 1 to 5. ArchFlow is scored on the same scale for reference, from the verified baseline in section 4.

| Dimension | archify | arch-diagram-skill | drawio-skill | diagram-design | **ArchFlow today** |
| --- | --- | --- | --- | --- | --- |
| Interactivity and step-through playback | 4 | 4 | 2 | 2 | **5** |
| Visual clarity and editorial quality | 5 | 4 | 4 | 5 | **3** |
| Failure and chaos simulation | 1 | 1 | 2 | 1 | **3** |
| Codebase analysis and sync depth | 4 | 1 | 5 | 1 | **1** |
| Extensibility for telemetry and controls | 2 | 2 | 2 | 1 | **2** |
| Video and social export readiness | 5 | 1 | 2 | 2 | **4** |

Why ArchFlow scores as it does:
- **Playback, 5:** play, pause, step by event and by frame, seek, speed and loop, on an app-owned clock.
- **Editorial quality, 3:** five themes, auto camera and dim-inactive. There are no measured geometry or contrast gates, and no type ramp per preset.
- **Failure simulation, 3:** request, response, retry, error, timeout and probe packets, and the node states down/warn/busy. Failure, however, is a regenerate-time option (one failing pair, mode and retries), not a live toggle or propagation model.
- **Code analysis, 1:** ArchFlow imports diagrams, not code.
- **Telemetry, 2:** no metrics or load model.
- **Export, 4:** frame-exact WebM and MP4 export. There is no audio, captions, range export or social presets.

## 4. Architectural gap analysis

### 4.1 Where click-through animation falls short of state-driven simulation

All five tools, ArchFlow included, play a **pre-authored script**: a linear or parallel list of "packet goes from A to B". A real system-design explanation needs **cause and effect**: change a condition, and the consequences follow. Here is what is missing everywhere:

| Phenomenon | What a script can show | What a simulation needs |
| --- | --- | --- |
| Failure injection | One pre-chosen failing edge | Toggle any node or edge at any time; the failure spreads along dependencies and stops at isolation points (breaker, bulkhead, async boundary). |
| Retries and timeouts | Fixed retry packets | Per-edge `timeout`, retry policy (count, backoff, jitter) and idempotency, so a retry storm can emerge. |
| Circuit breaker | A static icon | A state machine (closed → open → half-open) driven by error rate over a window. |
| Cache stampede | Hand-drawn burst | TTL expiry plus N concurrent readers; a miss spike reaches the database, then a coalescing fix. |
| Queue backpressure | A queue icon | Arrival rate against consumer rate gives a depth that grows over time, the producer then blocks or messages are dropped, and consumer lag is visible. |
| Read-replica lag | A note | A replication delay window, so a stale read visibly returns an old value. |
| Load (RPS) | Not modelled | Arrival rate per entry point gives per-node utilisation and latency (queueing). |
| Consensus | Possible as a script, laborious | Role states (leader, follower, candidate), terms, quorum, and a partition toggle. |

The key design point for ArchFlow is to **keep the deterministic timeline and compile simulations into it.** A seeded discrete-event simulation turns `(topology, policies, faults, load, seed)` into the same canonical `events[]` that the engine already plays. Live toggles re-run the simulation from the current time. Export and goldens stay deterministic because the seed and inputs are part of the document. This avoids the trap the other tools fell into: wall-clock `setTimeout` or SMIL timing that cannot be scrubbed or exported frame by frame.

### 4.2 Scaling bottlenecks from 4 nodes to production architectures

- **Layout.** Every audited tool caps density: 9, 12 or about 15 nodes, then it splits or degrades. ArchFlow keeps the author's geometry, which is right for imports. Synthesised and text-generated diagrams, however, rely on `diagram-importers/src/layout.ts`, which has no readability score.
- **Routing.**
  - Shared attach points, stacked parallel edges and edges passing through nodes are the common defects.
  - drawio-skill and diagram-design solve them with fanned ports (`k/(N+1)`), lanes and a crossing penalty.
  - ArchFlow's draw.io importer ignores `exitX/exitY/entryX/entryY` pins, as verified with grep on `packages/diagram-importers/src/drawio.ts`. Packets therefore leave from computed points rather than the author's ports.
- **Navigation.** At 30–50 nodes, viewers need grouping. They need collapsed groups (`Service ×N`), a drill-down per zone, and a camera that frames the active set. ArchFlow has an auto camera, but no collapse or zone views.
- **State.** Linear `steps[]` cannot express concurrency, branching or feedback loops. ArchFlow's event list with timestamps already handles parallelism. Branching ("what if the cache misses?") needs either alternative scenarios or the simulation layer above.
- **Readability.** No tool except archify measures projected text size in an export. A 1080×1080 social export of a 30-node diagram is unreadable without a camera tour and a type ramp tied to the preset.

## 5. Recommended hybrid blueprint

### 5.1 Base skeleton: ArchFlow itself

None of the four should be the foundation:
- **architecture-diagram-skill and diagram-design** are hand-edited HTML. They are not deterministic, need inline scripts and have no model.
- **drawio-skill** depends on the draw.io desktop CLI and Graphviz, and its IR is open.
- **archify** is the strongest of the four: spec, compiler, gates and video. But its viewer is a 16k-line inline-script template, and it exports by capturing the DOM.

ArchFlow already has the hardest parts:
- a closed Zod canonical model with migrations;
- validated imports;
- a pinned deterministic engine;
- an app-owned clock;
- canvas export;
- a strict CSP;
- an LLM path behind a rate-limited Worker.

Ideas are ported, not code. Where code is ported, it is MIT or Apache-2.0, needs a notice in `THIRD_PARTY_NOTICES.md` and must pass `licenses:check`.

### 5.2 What to extract, and from where

| # | Item | Source | Lands in ArchFlow | Value | Effort |
| --- | --- | --- | --- | --- | --- |
| A1 | Honour draw.io port pins `exitX/Y`, `entryX/Y` | drawio-skill `validate.py:153-170` | `diagram-importers/src/drawio.ts` | High: packets start and end where the author drew them | S |
| A2 | Read `UserObject` semantic attributes (`timeout`, `async`, `isolates_failure`, `kind`) | drawio-skill `diagram_ir.py:285-320` | `drawio.ts` to canonical model, then `scenario-synthesizer` | High: realistic retry timing, queues and breakers from existing diagrams | S–M |
| A3 | Keyword kind inference (kafka/sqs → queue, ingress → gateway…) | drawio-skill `diagram_ir.py:67-87` | `drawio.ts`, `common.ts` | Medium | S |
| A4 | Participant and preview state grammar (rest of the path dashed) | arch-diagram-skill `applyStep` | `renderer-adapter/src/dim.ts` | High: the whole path is readable on frame 0 | S–M |
| A5 | Per-step payload panel and latency/size chips | arch-diagram-skill | canonical-model `note`/step fields; a DOM side panel (text only, no HTML injection) | High for teaching | M |
| A6 | "Editorial" theme: role tokens and a one-accent rule | diagram-design `style-guide.md:17-29, 199-211` | `renderer-adapter/src/themes.ts` | High: publication-grade videos | S–M |
| A7 | Token contrast unit test (rgba composited over the background, 4.5:1 text, 3:1 strokes) | diagram-design `verify-contrast.py` | new unit test over `THEME_IDS` | Medium: guards every theme | S |
| A8 | Geometry lint with stable codes: crossings, shared ports, edge through node, label collision, projected text under N px | archify `route-crossings.mjs`, `desktop-readability.mjs`; diagram-design `verify_geometry.py` | `canonical-model` validator warnings and `diagnostics.ts` | High: also feeds the LLM a bounded repair round | M |
| A9 | Fanned ports and the right-hand lane rule for request/response pairs | diagram-design `L·k/(N+1)`; arch-diagram-skill lanes | `renderer-adapter/src/connector-style.ts`, `layout.ts` | Medium | M |
| A10 | Layout score and TB/LR tuning for generated diagrams | drawio-skill `autolayout.py:345-410` | `diagram-importers/src/layout.ts` | Medium | S–M |
| A11 | Export presets with a type ramp and safe areas (1280×720, 1080×1080, 1200×632, 1080×1920) | diagram-design `output-spec.md` | `apps/web/src/export.ts`, `camera.ts` | High for sharing | S–M |
| A12 | Story layer: chapters, captions tied to time, camera keyframes per step | archify `story-choreography.schema.json`, `story.js:380` | canonical-model (minor 3), camera, export | High: narrated explainers | M–L |
| A13 | Export hardening: range export, streaming to disk, encoder back-pressure, keyframe every 2 s | archify `story-export.js:56-112` | `apps/web/src/export.ts` | Medium: long or 4K exports without running out of memory | S–M |
| A14 | Synthesised audio bed and cues (`AudioEncoder`) | archify `story-audio.js` | `export.ts` | Medium (social) | M |
| A15 | Build-up intro in topological order | drawio-skill `buildup.py:123-160` | engine `effect` steps | Medium (social) | S |
| A16 | Collapse duplicates (`Service ×N`), zones and a fidelity ledger for 15+ node imports | diagram-design `output-spec.md:186-200` | `pipeline.ts`, `summary.ts` | Medium | M |
| A17 | Grounding eval case ("no invented components") | arch-diagram-skill `evals/grounded-from-doc` | `llm-instructions/evaluation/cases` | Medium: LLM quality | S |
| A18 | Infrastructure importers: Terraform, K8s, Compose, OpenAPI to canonical model | drawio-skill `tfimports.py`, `k8simports.py` | new `diagram-importers` modules (browser, parse only) | High reach, but large scope | L |
| A19 | Architecture delta (added, modified, removed) with a before/after animation | archify `delta/`, drawio-skill `reconcile` | canonical-model and renderer | Medium | M–L |

What **not** to adopt:
- agent-hand-written HTML;
- SMIL or `setTimeout` timing;
- `'unsafe-inline'` CSP;
- DOM-to-`foreignObject` frame capture;
- runtime Google Fonts (self-host OFL fonts if needed);
- the draw.io desktop or Graphviz binaries.

### 5.3 Proposed structure

Only additions are shown. Everything existing stays.

```
packages/
  canonical-model/src/
    schema.ts          # minor 3: edge policies, story, simulation, metrics (below)
    lint/geometry.ts   # A8: crossings, shared ports, through-node, label collision
  scenario-synthesizer/src/
    simulate/          # NEW: seeded discrete-event simulation -> canonical events[]
      engine.ts        #   event queue, seeded PRNG, time in ms
      policies.ts      #   retry/backoff/jitter, timeout, circuit breaker state machine
      models.ts        #   queue (arrival vs service rate), cache (TTL, stampede), replica lag
      propagate.ts     #   failure spread along dependencies, stops at isolation
  renderer-adapter/src/
    themes.ts          # + "editorial" (A6)
    dim.ts             # + participant / preview grammar (A4)
    story.ts           # NEW: chapters -> camera keyframes, caption cues (A12)
  diagram-importers/src/
    drawio.ts          # + ports, UserObject attrs, kind inference (A1-A3)
    iac/               # later: terraform.ts, k8s.ts, compose.ts, openapi.ts (A18)
apps/web/src/
  controls.ts          # NEW: fault toggles, RPS slider, policy knobs -> re-simulate
  metrics-panel.ts     # NEW: per-node gauges (utilisation, p95, queue depth, breaker state)
  export.ts            # + presets, range, streaming, audio (A11, A13, A14)
```

### 5.4 State schema: canonical minor 3 (sketch)

This sketch is additive and optional. It needs a migration from minor 2 in `migrate.ts`. Every new field is closed and strict, and is validated like the rest.

```jsonc
{
  "schema": "archflow/canonical@1",
  "nodes": [
    { "id": "api", "kind": "service", "label": "Orders API",
      "capacity": { "concurrency": 50, "serviceMs": 20 } },
    { "id": "cache", "kind": "cache", "label": "Redis",
      "cache": { "ttlMs": 30000, "hitRatio": 0.9 } },
    { "id": "q", "kind": "queue", "label": "orders",
      "queue": { "maxDepth": 1000, "onFull": "block" } },
    { "id": "db-r", "kind": "db", "label": "Replica",
      "replica": { "of": "db", "lagMs": 800 } }
  ],
  "edges": [
    { "id": "e1", "from": "api", "to": "cache", "interaction": "sync_request",
      "policy": { "timeoutMs": 200,
                  "retry": { "max": 2, "backoff": "exponential", "baseMs": 50, "jitter": true },
                  "breaker": { "errorRate": 0.5, "windowMs": 10000, "openMs": 5000 },
                  "isolatesFailure": true } }
  ],
  "simulation": {
    "seed": 42,
    "durationMs": 20000,
    "load": [ { "entry": "client", "rps": 40, "rampMs": 2000 } ],
    "faults": [
      { "atMs": 6000, "target": "cache", "mode": "down", "untilMs": 12000 },
      { "atMs": 9000, "target": "e1", "mode": "latency", "addMs": 300 }
    ],
    "sampleEveryMs": 250
  },
  "metrics": {                     // produced by the simulator, never authored
    "series": { "api.p95Ms": [/* per sample */], "q.depth": [], "e1.breaker": [] }
  },
  "story": {
    "chapters": [
      { "id": "c1", "title": "Happy path", "fromMs": 0, "toMs": 5000,
        "focus": ["client", "api", "cache"],
        "captions": [ { "atMs": 500, "text": "Reads hit Redis first" } ],
        "camera": "focus" },
      { "id": "c2", "title": "Cache down: stampede", "fromMs": 6000, "toMs": 12000,
        "focus": ["api", "db"], "camera": "follow" }
    ]
  },
  "events": [ /* compiled by simulate/: packets, node_state, timeout, note; played as today */ ]
}
```

Rules that keep it safe and deterministic:
- `events[]` is still the only input the engine sees.
- The simulator is a pure function of `(nodes, edges, simulation)`, so the same seed gives byte-identical events. Goldens and exports stay stable.
- Live controls only edit `simulation.faults`, `load` or `policy`, then re-run the simulation from the current time.
- The LLM may propose `simulation` and `story` blocks. They pass the same strict validator as everything else.

### 5.5 Implementation roadmap

**Phase 1: quality and fidelity (MVP, about 2–3 weeks; no schema break).**
- Importer fidelity:
  - A1 ports;
  - A2 attributes, read into today's existing fields (timeout, async) where possible;
  - A3 kind inference.
- Visual quality:
  - A4 participant and preview states;
  - A6 editorial theme;
  - A7 contrast test;
  - A11 export presets with a type ramp.
- Export: A13 export hardening.
- LLM quality: A17 grounding eval.

Exit criteria: browser goldens updated and reviewed, `npm run ci` green, and no new runtime dependency.

**Phase 2: story and layout intelligence (about 3–5 weeks; canonical minor 3 part 1).**
- A12 story layer: chapters, captions and camera keyframes, burned into video and available as SRT/VTT.
- A8 geometry lint with stable codes. It feeds the "Convert to Instructions" flow a single bounded repair round. Prompt changes go through `scripts/prompt-manifest.mjs`.
- Layout: A9 ports and lanes, A10 layout score.
- Polish: A15 build-up intro, A5 payload panel, A16 collapse and zones for large imports.
- Optional: A14 audio.

**Phase 3: state-driven simulation (about 6–8 weeks; canonical minor 3 part 2).**
- `scenario-synthesizer/src/simulate/`: a seeded discrete-event core, with retry, timeout and breaker policies and failure propagation (the A2 attributes feed it).
- Queue, cache-stampede and replica-lag models.
- `controls.ts` (fault toggles, RPS slider) and `metrics-panel.ts` (gauges drawn on canvas or in DOM text, with no new network).
- Preset "lessons": cache stampede, retry storm, breaker recovery, backpressure, stale read.
- Later: A18 infrastructure importers and A19 architecture delta; consensus (Raft) as a dedicated model.

## 6. Risks and open questions

- **Licences.** Porting code requires MIT or Apache notices. Fonts (OFL) must be self-hosted to keep the rule of no network after page load.
- **Determinism.** The simulator must use seeded randomness only, never `Math.random` or wall time. Add a golden for each preset lesson.
- **Free-plan Worker CPU (10 ms).** The simulation runs in the browser, not the Worker. If the LLM proposes simulation blocks, prompt size grows, so the 4 KB request cap and output schema need review.
- **Scope.** Phase 3 is the differentiator, but also the largest. Phase 1 alone fixes the most visible gaps (ports, editorial look, social presets).
- **Status of earlier proposals.** `RECOMMENDED_ARCHFLOW_IMPROVEMENTS.md` came from an earlier audit. Its auto camera, themes and dim-inactive are now implemented. Its narration cues (P2) overlap A12 here.
