/**
 * The Simulate tab. It owns the scenario configuration and the last run, builds its own DOM and
 * asks the application (`SimulateHost`) to show things. Playback is the application's own player,
 * so play, pause, speed and seek never change the simulated results.
 */
import type { CanonicalDocument, Story } from "@archflow/canonical-model";
import {
  buildTopology,
  explainEvent,
  FAILURE_TYPES,
  MARKER_TYPES,
  markers,
  resolveScenarioConfig,
  SCENARIOS,
  scenarioById,
  simulationStory,
  visualize,
  type FailureType,
  type LibraryScenario,
  type Marker,
  type SimEvent,
  type SimulationConfigInput,
  type Visualization,
} from "@archflow/simulation";
import {
  compareRuns,
  comparisonWarnings,
  componentRows,
  customConfig,
  FAILURE_LABELS,
  headline,
  inspect,
  limitNote,
  runSimulation,
  TRAFFIC_PRESETS,
  withPreset,
  type RunResult,
} from "./simulate-model.ts";
import {
  drawLive,
  geometry,
  hitComponent,
  LIVE_ACTIONS,
  liveBadges,
  liveDots,
  LiveRun,
  type Geometry,
  type LiveAction,
  type LiveState,
} from "./simulate-live.ts";

/** Canvas pixels per world unit and the position of the world origin. */
export interface CanvasMap {
  k: number;
  ox: number;
  oy: number;
}

export interface SimulateHost {
  /** The diagram being edited (never the simulation's animation). */
  diagram(): CanonicalDocument | undefined;
  /** Replace the source with this description and animate it. Resolves when shown. */
  loadArchitecture(text: string): Promise<boolean>;
  /** Show a simulation animation (and optionally its story) in the player. */
  show(document: CanonicalDocument, story: Story | undefined): boolean;
  /** Back to the edited diagram. */
  restore(): void;
  /** True (and the user is told) while the animation on screen must not be replaced. */
  blocked(): boolean;
  time(): number;
  seek(ms: number): void;
  pause(): void;
  isPlaying(): boolean;
  openStory(): void;
  play(): void;
  /** Paint this over every frame (cleared when another animation is loaded). */
  layer(paint: (ctx: CanvasRenderingContext2D, map: CanvasMap, dpr: number) => void): void;
  redraw(): void;
  /** Live execution owns the canvas: the playback bar has nothing to play. */
  setLive(on: boolean): void;
  /** The world point under a canvas position (CSS pixels). */
  world(x: number, y: number): { x: number; y: number } | undefined;
  /** Bring the Simulate panel into view. */
  openSimulate(): void;
  download(name: string, text: string): void;
}

const MAX_CONFIG_BYTES = 100_000;
const MAX_LISTED = 200;
/** How often the panels are redrawn while a live run is advancing, wall ms. */
const PANEL_MS = 500;
const BUTTONS: Record<LiveAction, string[]> = {
  start: ["sim-start"],
  pause: ["sim-pause"],
  resume: ["sim-resume"],
  step: ["sim-step", "sim-step-many"],
  stop: ["sim-stop"],
  reset: ["sim-reset"],
  replay: ["sim-replay"],
};

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { cls?: string; text?: string } = {},
  ...children: Node[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (props.cls) e.className = props.cls;
  if (props.text !== undefined) e.textContent = props.text;
  e.append(...children);
  return e;
}

const table = (rows: [string, string][]): HTMLTableElement =>
  el(
    "table",
    { cls: "sim-table" },
    ...rows.map(([k, v]) => el("tr", {}, el("th", { text: k }), el("td", { text: v }))),
  );

const secs = (ms: number): string => (ms / 1000).toFixed(2);

interface Line {
  values: (number | null)[];
  color: "--ok" | "--error" | "--warn" | "--accent";
}

/** A small line chart; the number at the top left is the highest value. */
function chart(id: string, lines: Line[]): void {
  const canvas = $<HTMLCanvasElement>(id);
  const g = canvas.getContext("2d");
  if (!g) return;
  const style = getComputedStyle(document.documentElement);
  const color = (name: string): string => style.getPropertyValue(name).trim() || "#888";
  const { width: w, height: h } = canvas;
  g.clearRect(0, 0, w, h);
  const max = Math.max(1, ...lines.flatMap((l) => l.values.map((v) => v ?? 0)));
  g.fillStyle = color("--muted");
  g.font = "11px sans-serif";
  g.fillText(String(Math.round(max)), 2, 11);
  for (const line of lines) {
    g.strokeStyle = g.fillStyle = color(line.color);
    g.lineWidth = 1.5;
    g.beginPath();
    let drawing = false;
    line.values.forEach((v, i) => {
      if (v === null) return void (drawing = false);
      const x = (i / Math.max(1, line.values.length - 1)) * (w - 4) + 2;
      const y = h - 3 - (v / max) * (h - 18);
      if (drawing) g.lineTo(x, y);
      else g.moveTo(x, y);
      drawing = true;
      // a single sample has no line to show it
      if (line.values.length === 1) g.fillRect(x, y - 1, 3, 3);
    });
    g.stroke();
  }
}

export class SimulateUi {
  private config: SimulationConfigInput = customConfig();
  private scenario: LibraryScenario | undefined;
  private run: RunResult | undefined;
  private baseline: { label: string; run: RunResult } | undefined;
  private view: Visualization | undefined;
  private marks: Marker[] = [];
  /** Ticket of the run in progress (0: none); a newer run or Cancel replaces it. */
  private running = 0;
  private tickets = 0;
  private cursor = -1;
  private inspected = "";
  private lastInspect = -1;
  private lastTime = 0;
  /** The application is loading a scenario's architecture: keep the chosen scenario. */
  private loading = false;
  private live: LiveRun | undefined;
  private shape: Geometry | undefined;
  private frame = 0;
  private lastFrame = 0;
  private lastPanel = 0;
  /** Events already checked for "pause at important moments". */
  private seen = 0;
  private failed = false;

  constructor(private readonly host: SimulateHost) {
    const select = $<HTMLSelectElement>("sim-scenario");
    select.append(new Option("Custom (current diagram)", ""));
    for (const group of [...new Set(SCENARIOS.map((s) => s.group))]) {
      const og = document.createElement("optgroup");
      og.label = group;
      for (const s of SCENARIOS.filter((x) => x.group === group))
        og.append(new Option(s.name, s.id));
      select.append(og);
    }
    select.addEventListener("change", () => void this.choose(select.value));
    const preset = $<HTMLSelectElement>("sim-preset");
    preset.append(new Option("Traffic preset…", ""));
    for (const [id, p] of Object.entries(TRAFFIC_PRESETS)) preset.append(new Option(p.label, id));
    preset.addEventListener("change", () => {
      this.edit(withPreset(this.config, preset.value));
      preset.value = "";
    });
    const types = $<HTMLSelectElement>("sim-failure-type");
    for (const t of FAILURE_TYPES) types.append(new Option(FAILURE_LABELS[t], t));

    for (const id of ["sim-seed", "sim-duration", "sim-rate", "sim-writes", "sim-hot"])
      $(id).addEventListener("change", () => this.readTraffic());
    for (const id of [
      "sim-timeout",
      "sim-connect",
      "sim-processing",
      "sim-retries",
      "sim-jitter",
      "sim-breaker",
      "sim-link",
    ])
      $(id).addEventListener("change", () => {
        if (id === "sim-link") this.fillResilience();
        else this.readResilience();
      });
    for (const id of ["sim-service", "sim-concurrency", "sim-extra", "sim-mode", "sim-dispatch"])
      $(id).addEventListener("change", () => this.readComponent());
    $("sim-component").addEventListener("change", () => this.fillComponent());
    $("sim-failure-add").addEventListener("click", () => this.addFailure(false));
    $("sim-failure-now").addEventListener("click", () => this.addFailure(true));
    $("sim-json-apply").addEventListener("click", () => this.applyJson());
    $("sim-run").addEventListener("click", () => void this.runInstantly());
    $("sim-start").addEventListener("click", () => this.startLive());
    $("sim-pause").addEventListener("click", () => this.pauseLive());
    $("sim-resume").addEventListener("click", () => this.resumeLive());
    $("sim-step").addEventListener("click", () => this.stepLive(1));
    $("sim-step-many").addEventListener("click", () => this.stepLive(10));
    $("sim-stop").addEventListener("click", () => this.stopLive());
    $("sim-replay").addEventListener("click", () => this.replay());
    $("sim-inspect-close").addEventListener("click", () => this.select(""));
    $("sim-entries").addEventListener("change", () => this.readEntries());
    $("sim-cancel").addEventListener("click", () => this.cancel());
    $("sim-reset").addEventListener("click", () => this.reset());
    $("sim-exit").addEventListener("click", () => this.exit());
    $("sim-prev").addEventListener("click", () => this.step(-1));
    $("sim-next").addEventListener("click", () => this.step(1));
    $("sim-inspect").addEventListener("change", () =>
      this.select($<HTMLSelectElement>("sim-inspect").value),
    );
    $("sim-keep").addEventListener("click", () => this.keepBaseline());
    $("sim-compare-with").addEventListener("click", () => void this.compareWithSibling());
    $("sim-story").addEventListener("click", () => this.makeStory());
    $("sim-download").addEventListener("click", () => this.downloadRun());
    this.fill();
  }

  /** True while the player shows a simulation instead of the edited diagram. */
  get active(): boolean {
    return this.view !== undefined || this.live !== undefined;
  }

  private get lifecycle(): LiveState {
    if (this.running !== 0) return "running";
    if (this.live) return this.live.state;
    if (this.view) return "completed";
    return this.failed ? "failed" : "ready";
  }

  /** Offer exactly the actions that apply now. */
  private controls(): void {
    const state = this.lifecycle;
    const computing = this.running !== 0;
    const offered = new Set<LiveAction>(computing ? [] : LIVE_ACTIONS[state]);
    for (const [action, ids] of Object.entries(BUTTONS))
      for (const id of ids) {
        const b = $<HTMLButtonElement>(id);
        b.hidden = !offered.has(action as LiveAction);
        b.disabled = !this.host.diagram();
      }
    $<HTMLButtonElement>("sim-run").disabled = !this.host.diagram() || computing;
    $("sim-run").hidden = state === "running" && !computing;
    $<HTMLButtonElement>("sim-cancel").hidden = !computing;
    $<HTMLButtonElement>("sim-cancel").disabled = !computing;
    $("sim-exit").hidden = !this.active;
    $("sim-state").textContent = computing ? "Computing" : state[0]!.toUpperCase() + state.slice(1);
    $("sim-state").dataset["state"] = state;
    $("sim-clock").hidden = !this.active;
  }

  /** The application animated a diagram: any simulation of the previous one no longer applies. */
  diagramChanged(): void {
    this.cancel();
    this.failed = false;
    this.clearRun();
    if (!this.loading) {
      this.scenario = undefined;
      this.config = customConfig();
    }
    this.fill();
  }

  private async choose(id: string): Promise<void> {
    const s = scenarioById(id);
    this.cancel();
    if (!s) {
      this.scenario = undefined;
      this.config = customConfig();
      this.exit();
      return this.fill();
    }
    this.loading = true;
    try {
      this.scenario = s;
      if (!(await this.host.loadArchitecture(s.architecture))) return;
      const doc = this.host.diagram();
      if (!doc) return;
      this.config = resolveScenarioConfig(s, doc.diagram.edges);
      this.fill();
      this.status(`Loaded "${s.name}". Press Start to watch it, or Run instantly.`);
    } finally {
      this.loading = false;
    }
  }

  // ---- configuration ------------------------------------------------------------------------

  private edit(next: SimulationConfigInput): void {
    this.config = next;
    this.failed = false;
    this.fill();
    this.status(this.active ? "Changed: reset or run again to see the effect." : "");
  }

  private fill(): void {
    const c = this.config;
    const doc = this.host.diagram();
    $<HTMLSelectElement>("sim-scenario").value = this.scenario?.id ?? "";
    $<HTMLInputElement>("sim-seed").value = String(c.seed);
    $<HTMLInputElement>("sim-duration").value = String(c.durationMs / 1000);
    $<HTMLInputElement>("sim-rate").value = String(c.traffic?.ratePerSec ?? 5);
    $<HTMLInputElement>("sim-writes").value = String(
      Math.round((c.traffic?.writeRatio ?? 0) * 100),
    );
    $<HTMLInputElement>("sim-hot").value = String(Math.round((c.traffic?.hotKeyShare ?? 0) * 100));
    this.renderLesson();
    const topology = doc ? buildTopology(doc) : undefined;
    const options = (id: string, first?: [string, string]): void => {
      const select = $<HTMLSelectElement>(id);
      const held = select.value;
      select.replaceChildren(
        ...(first ? [new Option(first[1], first[0])] : []),
        ...(topology?.components.map((x) => new Option(x.label, x.id)) ?? []),
      );
      if ([...select.options].some((o) => o.value === held)) select.value = held;
    };
    const entries = $<HTMLSelectElement>("sim-entries");
    const chosen = new Set(c.traffic?.entries ?? (c.traffic?.entry ? [c.traffic.entry] : []));
    entries.replaceChildren(
      ...(topology?.components
        .filter((x) => (topology.out.get(x.id)?.length ?? 0) > 0)
        .map((x) => new Option(x.label, x.id, false, chosen.has(x.id))) ?? []),
    );
    options("sim-component");
    options("sim-failure-target");
    options("sim-inspect", ["", "Choose a component…"]);
    const link = $<HTMLSelectElement>("sim-link");
    const held = link.value;
    link.replaceChildren(
      new Option("All connectors", ""),
      ...(topology?.links.map(
        (l) =>
          new Option(
            `${topology.byId.get(l.from)!.label} to ${topology.byId.get(l.to)!.label}`,
            l.id,
          ),
      ) ?? []),
    );
    if ([...link.options].some((o) => o.value === held)) link.value = held;
    this.fillResilience();
    this.fillComponent();
    this.renderFailures();
    $<HTMLTextAreaElement>("sim-json").value = JSON.stringify(c, null, 2);
    this.controls();
  }

  /** None chosen: the first client sends the traffic. Several take requests in turn. */
  private readEntries(): void {
    const chosen = [...$<HTMLSelectElement>("sim-entries").selectedOptions].map((o) => o.value);
    const traffic = { ...this.config.traffic };
    delete traffic.entry;
    delete traffic.entries;
    if (chosen.length > 0) traffic.entries = chosen;
    this.edit({ ...this.config, traffic });
  }

  private readTraffic(): void {
    const n = (id: string, fallback: number): number => {
      const v = Number($<HTMLInputElement>(id).value);
      return Number.isFinite(v) ? v : fallback;
    };
    this.edit({
      ...this.config,
      seed: Math.trunc(n("sim-seed", 1)),
      durationMs: Math.round(n("sim-duration", 20) * 1000),
      traffic: {
        ...this.config.traffic,
        ratePerSec: n("sim-rate", 5),
        writeRatio: n("sim-writes", 0) / 100,
        hotKeyShare: n("sim-hot", 0) / 100,
      },
    });
  }

  private policyTarget(): NonNullable<SimulationConfigInput["resilience"]> {
    const link = $<HTMLSelectElement>("sim-link").value;
    return (link ? this.config.links?.[link] : this.config.resilience) ?? {};
  }

  private fillResilience(): void {
    const p = this.policyTarget();
    $<HTMLInputElement>("sim-timeout").value = p.timeoutMs === undefined ? "" : String(p.timeoutMs);
    $<HTMLInputElement>("sim-connect").value = String(p.connectTimeoutMs ?? "");
    $<HTMLInputElement>("sim-processing").value = String(p.processingTimeoutMs ?? "");
    $<HTMLInputElement>("sim-retries").value = p.retry ? String(p.retry.maxAttempts) : "1";
    $<HTMLSelectElement>("sim-jitter").value = p.retry?.jitter ?? "none";
    $<HTMLInputElement>("sim-breaker").checked = p.circuitBreaker !== undefined;
  }

  private readResilience(): void {
    const link = $<HTMLSelectElement>("sim-link").value;
    const policy = { ...this.policyTarget() };
    const timeout = Number($<HTMLInputElement>("sim-timeout").value);
    if (timeout > 0) policy.timeoutMs = timeout;
    else delete policy.timeoutMs;
    for (const [id, key] of [
      ["sim-connect", "connectTimeoutMs"],
      ["sim-processing", "processingTimeoutMs"],
    ] as const) {
      const v = Number($<HTMLInputElement>(id).value);
      if (v > 0) policy[key] = v;
      else delete policy[key];
    }
    const attempts = Number($<HTMLInputElement>("sim-retries").value);
    const jitter = $<HTMLSelectElement>("sim-jitter").value as "none" | "full" | "equal";
    if (attempts > 1)
      policy.retry = {
        retryOn: ["timeout", "error", "unavailable", "rejected", "network"],
        ...policy.retry,
        maxAttempts: Math.trunc(attempts),
        jitter,
      };
    else delete policy.retry;
    if ($<HTMLInputElement>("sim-breaker").checked) policy.circuitBreaker ??= {};
    else delete policy.circuitBreaker;
    if (!link) return this.edit({ ...this.config, resilience: policy });
    const links = { ...this.config.links, [link]: policy };
    if (Object.keys(policy).length === 0) delete links[link];
    this.edit({ ...this.config, links });
  }

  private roleOf(id: string): string | undefined {
    const doc = this.host.diagram();
    return doc ? buildTopology(doc, this.config.components).byId.get(id)?.role : undefined;
  }

  /** The third field means something different per role. */
  private fillComponent(): void {
    const id = $<HTMLSelectElement>("sim-component").value;
    const role = this.roleOf(id);
    const c = this.config.components?.[id] ?? {};
    $<HTMLInputElement>("sim-service").value = c.serviceMs === undefined ? "" : String(c.serviceMs);
    $<HTMLInputElement>("sim-concurrency").value =
      c.concurrency === undefined ? "" : String(c.concurrency);
    const extra = $<HTMLInputElement>("sim-extra");
    const mode = $<HTMLSelectElement>("sim-mode");
    const label = { queue: "Queue capacity", cache: "TTL (ms)", replica: "Replication lag (ms)" };
    const modes: Record<string, string[]> = {
      queue: ["reject", "drop_newest", "drop_oldest", "block"],
      cache: ["none", "coalesce", "stale_while_revalidate"],
    };
    $("sim-extra-row").hidden = !(role && role in label);
    $("sim-mode-row").hidden = !(role && role in modes);
    $("sim-extra-label").textContent = label[role as keyof typeof label] ?? "";
    $("sim-mode-label").textContent = role === "queue" ? "When full" : "Stampede mitigation";
    mode.replaceChildren(
      ...(modes[role ?? ""] ?? []).map((m) => new Option(m.replaceAll("_", " "), m)),
    );
    const value =
      role === "queue" ? c.queue?.capacity : role === "cache" ? c.cache?.ttlMs : c.replica?.lagMs;
    extra.value = value === undefined ? "" : String(value);
    $<HTMLSelectElement>("sim-dispatch").value = c.dispatch ?? "sequential";
    if (role === "queue") mode.value = c.queue?.overflow ?? "reject";
    if (role === "cache") mode.value = c.cache?.mitigation ?? "none";
  }

  private readComponent(): void {
    const id = $<HTMLSelectElement>("sim-component").value;
    if (!id) return;
    const role = this.roleOf(id);
    const next = { ...this.config.components?.[id] };
    const read = (input: string): number | undefined => {
      const raw = $<HTMLInputElement>(input).value;
      return raw === "" ? undefined : Number(raw);
    };
    const service = read("sim-service");
    const concurrency = read("sim-concurrency");
    const extra = read("sim-extra");
    const mode = $<HTMLSelectElement>("sim-mode").value;
    if (service === undefined) delete next.serviceMs;
    else next.serviceMs = service;
    if (concurrency === undefined) delete next.concurrency;
    else next.concurrency = Math.trunc(concurrency);
    if ($<HTMLSelectElement>("sim-dispatch").value === "parallel") next.dispatch = "parallel";
    else delete next.dispatch;
    if (role === "queue")
      next.queue = {
        ...next.queue,
        ...(extra !== undefined ? { capacity: Math.trunc(extra) } : {}),
        overflow: mode as "reject",
      };
    if (role === "cache")
      next.cache = {
        ...next.cache,
        ...(extra !== undefined ? { ttlMs: extra } : {}),
        mitigation: mode as "none",
      };
    if (role === "replica" && extra !== undefined) next.replica = { ...next.replica, lagMs: extra };
    this.edit({ ...this.config, components: { ...this.config.components, [id]: next } });
  }

  private addFailure(now: boolean): void {
    const target = $<HTMLSelectElement>("sim-failure-target").value;
    if (!target) return;
    const type = $<HTMLSelectElement>("sim-failure-type").value as FailureType;
    const num = (id: string): number | undefined => {
      const raw = $<HTMLInputElement>(id).value;
      return raw === "" ? undefined : Number(raw);
    };
    let startMs = Math.round((num("sim-failure-start") ?? 0) * 1000);
    if (now) {
      if (!this.active) return this.status("Run a simulation first, then inject at the playhead.");
      startMs = Math.min(
        this.config.durationMs - 1,
        Math.round(this.live ? this.live.sim.now : this.host.time() / this.view!.timeScale),
      );
    }
    const wasLive = this.live !== undefined;
    const duration = num("sim-failure-duration");
    const intensity = num("sim-failure-intensity");
    const probability = num("sim-failure-probability");
    const taken = new Set(this.config.failures?.map((f) => f.id));
    let n = 1;
    while (taken.has(`f${n}`)) n++;
    this.edit({
      ...this.config,
      failures: [
        ...(this.config.failures ?? []),
        {
          id: `f${n}`,
          target,
          type,
          startMs,
          ...(duration !== undefined ? { durationMs: Math.round(duration * 1000) } : {}),
          ...(intensity !== undefined ? { intensity } : {}),
          ...(probability !== undefined ? { probability: probability / 100 } : {}),
          ...($<HTMLInputElement>("sim-failure-gradual").checked
            ? { recovery: { mode: "gradual" as const } }
            : {}),
        },
      ],
    });
    // injecting during a run re-runs it: everything before that instant stays the same
    if (!now) return;
    if (wasLive) this.relive(startMs);
    else void this.runInstantly(startMs);
  }

  private renderFailures(): void {
    const doc = this.host.diagram();
    const names = new Map(doc?.diagram.nodes.map((n) => [n.id, n.label]));
    $("sim-failures").replaceChildren(
      ...(this.config.failures ?? []).map((f) => {
        const remove = el("button", { cls: "link", text: "Remove" });
        remove.type = "button";
        remove.addEventListener("click", () =>
          this.edit({
            ...this.config,
            failures: this.config.failures!.filter((x) => x.id !== f.id),
          }),
        );
        const span =
          f.durationMs === undefined ? "to the end" : `for ${(f.durationMs / 1000).toFixed(1)} s`;
        return el(
          "li",
          {
            text: `${names.get(f.target) ?? f.target}: ${FAILURE_LABELS[f.type]} at ${(f.startMs / 1000).toFixed(1)} s, ${span} `,
          },
          remove,
        );
      }),
    );
  }

  private applyJson(): void {
    const raw = $<HTMLTextAreaElement>("sim-json").value;
    if (raw.length > MAX_CONFIG_BYTES) return this.status("The configuration is too large.", true);
    try {
      const parsed = JSON.parse(raw) as SimulationConfigInput;
      if (!parsed || typeof parsed !== "object" || typeof parsed.durationMs !== "number")
        return this.status("Not a simulation configuration.", true);
      this.edit(parsed);
      this.status("Configuration applied. It is checked when you run it.");
    } catch (e) {
      this.status(`Not valid JSON: ${(e as Error).message}`, true);
    }
  }

  private renderLesson(): void {
    const s = this.scenario;
    const box = $("sim-lesson");
    box.hidden = !s;
    if (!s) return;
    box.replaceChildren(
      el("h3", { text: s.name }),
      table([
        ["Objective", s.objective],
        ["Needs", s.requirements],
        ["Starts with", s.initial],
        ["Expect", s.expected],
        ["State changes", s.transitions],
        ["Watch", s.metrics.join(", ")],
        ["Why", s.explanation],
      ]),
    );
  }

  // ---- running ------------------------------------------------------------------------------

  private status(text: string, error = false): void {
    const e = $("sim-status");
    e.textContent = text;
    e.classList.toggle("error", error);
  }

  private cancel(): void {
    if (this.running === 0) return;
    this.running = 0;
    this.status("Cancelled.");
    this.controls();
  }

  private report(errors: { code: string; path?: string; message: string }[]): void {
    this.failed = true;
    this.controls();
    this.status(
      errors
        .slice(0, 3)
        .map((e) => `${e.code} ${e.path ?? ""}: ${e.message}`)
        .join("; "),
      true,
    );
  }

  // ---- live execution -----------------------------------------------------------------------

  /** A new live run of the current configuration, shown at time 0 on the diagram. */
  private prepareLive(): boolean {
    const doc = this.host.diagram();
    if (!doc || this.host.blocked()) return false;
    this.cancel();
    this.failed = false;
    const made = LiveRun.create(doc, this.config);
    if (!made.ok) {
      this.clearRun();
      this.host.restore(); // nothing replaces the simulation on screen: leave it
      this.report(made.errors);
      return false;
    }
    const still = visualize(doc, [], made.run.sim.config.durationMs);
    if (!still.ok) {
      this.status(`The diagram cannot be drawn: ${still.message}`, true);
      return false;
    }
    this.clearRun();
    if (!this.host.show(still.value.document, undefined)) {
      this.host.restore();
      this.status("The animation engine refused the diagram.", true);
      return false;
    }
    this.live = made.run;
    this.shape = geometry(still.value.document);
    this.seen = 0;
    this.host.setLive(true);
    this.paint();
    return true;
  }

  private paint(): void {
    this.host.layer((ctx, map, dpr) => {
      const shape = this.shape;
      if (!shape) return;
      const view = this.live?.sim.view();
      drawLive(ctx, map, dpr, {
        dots: view ? liveDots(shape, view, this.live!.sim.config.network.latencyMs) : [],
        badges: view ? liveBadges(shape, view) : [],
        selected: shape.boxes.get(this.inspected),
      });
    });
  }

  private startLive(): void {
    if (!this.prepareLive()) return;
    this.live!.start();
    this.status("Running live. Click a component on the diagram to inspect it.");
    this.publish();
    this.loop();
  }

  private pauseLive(): void {
    if (!this.live?.pause()) return;
    this.publish();
    this.status("Paused.");
  }

  private resumeLive(): void {
    if (!this.live?.resume()) return;
    this.status("Running live.");
    this.loop();
  }

  private stepLive(count: number): void {
    if (!this.live && !this.prepareLive()) return;
    const done = this.live!.step(count);
    this.publish();
    this.cursor = this.run!.events.length - 1;
    this.renderEvent(this.run!.events.at(-1));
    this.status(`Processed ${done} scheduled step${done === 1 ? "" : "s"}.`);
  }

  private stopLive(): void {
    if (!this.live?.stop()) return;
    this.publish();
    this.status("Stopped. The figures cover the run up to this moment.");
  }

  /** Rebuild a live run up to `atMs` (same seed, so the past is unchanged) and pause there. */
  private relive(atMs: number): void {
    if (!this.prepareLive()) return;
    const live = this.live!;
    live.start();
    while (live.state === "running" && live.sim.now < atMs)
      live.advance(atMs - live.sim.now, 50_000);
    live.pause();
    this.publish();
    this.status("Failure injected at the current time. Resume to see its effect.");
  }

  private loop(): void {
    this.controls();
    this.lastFrame = 0;
    cancelAnimationFrame(this.frame);
    const tick = (ts: number): void => {
      const live = this.live;
      if (!live || live.state !== "running") return;
      // the first frame only starts the clock; a hidden tab does not owe a long jump
      const elapsed = this.lastFrame ? Math.min(100, ts - this.lastFrame) : 0;
      this.lastFrame = ts;
      live.advance(elapsed * Number($<HTMLSelectElement>("sim-speed").value));
      const important = this.importantSince();
      if (important && $<HTMLInputElement>("sim-autopause").checked && live.pause()) {
        this.publish();
        this.cursor = this.run!.events.indexOf(important);
        this.renderEvent(important);
        return;
      }
      this.host.redraw();
      this.renderClock(live.sim.now);
      if (this.lifecycle !== "running") {
        this.publish();
        const failed = this.lifecycle === "failed";
        this.status(
          failed ? `The run failed: ${live.error}` : "Completed. Replay animates the recorded run.",
          failed,
        );
        return;
      }
      if (ts - this.lastPanel >= PANEL_MS) {
        this.lastPanel = ts;
        this.publish(false);
      }
      this.frame = requestAnimationFrame(tick);
    };
    this.frame = requestAnimationFrame(tick);
  }

  private importantSince(): SimEvent | undefined {
    const events = this.live!.sim.events();
    let found: SimEvent | undefined;
    for (; this.seen < events.length && !found; this.seen++)
      if (MARKER_TYPES.has(events[this.seen]!.type)) found = events[this.seen];
    return found;
  }

  /** Bring the panels up to date with the live run. */
  private publish(all = true): void {
    const doc = this.host.diagram();
    if (!doc || !this.live) return;
    this.run = this.live.result();
    this.markRun(doc);
    this.renderResults();
    this.renderClock(this.live.sim.now);
    if (all) this.controls();
    this.host.redraw();
  }

  private markRun(doc: CanonicalDocument): void {
    const names = new Map(doc.diagram.nodes.map((n) => [n.id, n.label]));
    this.marks = markers(this.run!.events, (id) => names.get(id) ?? id);
  }

  // ---- recorded runs ------------------------------------------------------------------------

  /** Compute the whole run, then animate the record of it. */
  private async runInstantly(resumeAtMs?: number): Promise<void> {
    const doc = this.host.diagram();
    if (!doc) return;
    const ticket = ++this.tickets;
    this.running = ticket;
    this.failed = false;
    this.controls();
    this.status("Simulating…");
    const out = await runSimulation(doc, this.config, {
      cancelled: () => this.running !== ticket,
      progress: (f) => this.status(`Simulating… ${Math.round(f * 100)}%`),
    });
    if (!out || this.running !== ticket) return;
    this.running = 0;
    if (!out.ok) return this.report(out.errors);
    this.showRecorded(doc, out.result, ticket, resumeAtMs);
    this.controls();
  }

  private showRecorded(
    doc: CanonicalDocument,
    run: RunResult,
    ticket: number,
    resumeAtMs?: number,
  ): boolean {
    const made = visualize(doc, run.events, run.config.durationMs);
    if (!made.ok) {
      this.status(`The run cannot be drawn: ${made.message}`, true);
      return false;
    }
    const view = made.value;
    view.document.diagram = {
      ...view.document.diagram,
      // a name per run: an older walkthrough must not attach itself to a newer run
      name: `${doc.diagram.name ?? "Diagram"} (simulation ${ticket})`,
    };
    this.endLive();
    if (!this.host.show(view.document, undefined)) {
      this.clearRun();
      this.host.restore();
      this.status("The animation engine refused the run.", true);
      return false;
    }
    this.run = run;
    this.view = view;
    this.shape = geometry(view.document);
    this.paint();
    this.markRun(doc);
    this.cursor = -1;
    this.lastInspect = -1;
    if (resumeAtMs !== undefined) this.host.seek(resumeAtMs * view.timeScale);
    this.lastTime = this.host.time();
    this.renderResults();
    this.renderEvent(undefined);
    this.renderClock(this.host.time() / view.timeScale);
    const notes = [
      `Showing ${view.shownRequests.length} of ${view.totalRequests} requests; metrics cover all of them.`,
      `Playback is ${view.timeScale.toFixed(1)}x slower than simulated time.`,
      limitNote(run.limit),
      run.historyTruncated ? "The event history is truncated." : "",
    ];
    this.status(notes.filter(Boolean).join(" "));
    return true;
  }

  /** Play the record of the finished run from the start. */
  private replay(): void {
    const doc = this.host.diagram();
    if (!doc) return;
    if (!this.view && this.run && !this.showRecorded(doc, this.run, ++this.tickets)) return;
    this.host.seek(0);
    this.host.play();
    this.controls();
  }

  /** Back to the initial state: nothing run, the diagram as edited. */
  private reset(): void {
    if (this.active && this.host.blocked()) return;
    this.cancel();
    this.failed = false;
    this.clearRun();
    this.host.restore(); // does nothing when the edited diagram is already shown
    this.cursor = -1;
    this.lastTime = 0;
    this.renderClock(0);
    this.renderEvent(undefined);
    this.controls();
    this.status("Ready.");
  }

  private endLive(): void {
    cancelAnimationFrame(this.frame);
    if (!this.live) return;
    this.live = undefined;
    this.host.setLive(false);
  }

  private clearRun(): void {
    this.endLive();
    this.run = undefined;
    this.view = undefined;
    this.shape = undefined;
    this.marks = [];
    $("sim-results").hidden = true;
  }

  private exit(): void {
    this.cancel();
    if (!this.active || this.host.blocked()) return;
    this.clearRun();
    this.host.restore();
    this.controls();
    this.status("Back to editing.");
  }

  // ---- selection ----------------------------------------------------------------------------

  /** A click on the canvas. Returns true when the simulation used it. */
  canvasClick(x: number, y: number): boolean {
    if (!this.active || !this.shape) return false;
    const p = this.host.world(x, y);
    const hit = p ? hitComponent(this.shape, p) : undefined;
    if (!hit) return this.live !== undefined;
    this.host.openSimulate();
    this.select(hit);
    $("sim-component-heading").scrollIntoView({ block: "nearest" });
    return true;
  }

  /** One selection, shared by the canvas, the inspector, the timeline and the metrics. */
  private select(id: string): void {
    this.inspected = id;
    $<HTMLSelectElement>("sim-inspect").value = id;
    this.cursor = -1;
    this.renderInspector(true);
    this.markTimeline();
    this.host.redraw();
  }

  private markTimeline(): void {
    for (const b of $("sim-timeline").querySelectorAll<HTMLElement>("[data-components]"))
      b.classList.toggle("mine", b.dataset["components"]!.split(" ").includes(this.inspected));
  }

  // ---- results ------------------------------------------------------------------------------

  private renderResults(): void {
    const run = this.run!;
    $("sim-results").hidden = false;
    $("sim-metrics").replaceChildren(table(headline(run.metrics)));
    $("sim-timeline").replaceChildren(
      ...this.marks.slice(0, MAX_LISTED).map((m) => {
        const b = el("button", {
          cls: `link sim-mark ${m.kind}`,
          text: `${secs(m.event.t)} s  ${m.text}`,
        });
        b.type = "button";
        b.dataset["components"] = [m.event.source, m.event.target].filter(Boolean).join(" ");
        b.addEventListener("click", () => this.goTo(m.event));
        return el("li", {}, b);
      }),
    );
    this.drawCharts();
    this.renderComponents();
    this.markTimeline();
    this.renderInspector(true);
    this.renderComparison();
    $<HTMLButtonElement>("sim-compare-with").hidden = !this.scenario?.compareWith;
    if (this.scenario?.compareWith)
      $("sim-compare-with").textContent =
        `Compare with "${scenarioById(this.scenario.compareWith)!.name}"`;
  }

  private goTo(event: SimEvent): void {
    const run = this.run;
    if (!run || !this.active) return;
    const focus = event.target ?? event.source;
    if (focus && run.componentIds.includes(focus)) {
      this.inspected = focus;
      $<HTMLSelectElement>("sim-inspect").value = focus;
    }
    this.showEvent(run.events.indexOf(event), event);
    this.markTimeline();
  }

  /** Point at one recorded event: a recorded run is also moved to that instant. */
  private showEvent(index: number, event: SimEvent): void {
    this.pauseLive();
    this.cursor = index;
    if (this.view) {
      this.host.pause();
      this.lastTime = event.t * this.view.timeScale;
      this.host.seek(this.lastTime);
    }
    this.renderEvent(event);
    this.renderInspector(true, event.t);
    this.host.redraw();
  }

  /** Step through the recorded events, one at a time (of the inspected component, if chosen). */
  private step(direction: 1 | -1): void {
    const run = this.run;
    if (!run || !this.active) return;
    const mine = (e: SimEvent): boolean =>
      !this.inspected || e.source === this.inspected || e.target === this.inspected;
    let i = this.cursor;
    if (i < 0) {
      const at = this.view ? this.host.time() / this.view.timeScale : this.live!.sim.now;
      i = run.events.findIndex((e) => e.t >= at);
      i = (i < 0 ? run.events.length : i) - (direction > 0 ? 1 : 0);
    }
    for (i += direction; i >= 0 && i < run.events.length; i += direction)
      if (mine(run.events[i]!)) break;
    const event = run.events[i];
    if (event) this.showEvent(i, event);
  }

  private renderEvent(event: SimEvent | undefined): void {
    const doc = this.host.diagram();
    const names = new Map(doc?.diagram.nodes.map((n) => [n.id, n.label]));
    $("sim-event").textContent = event
      ? `${secs(event.t)} s, event ${event.seq + 1}: ${explainEvent(event, (id) => names.get(id) ?? id)}`
      : "";
  }

  private renderInspector(force: boolean, atMs?: number): void {
    const doc = this.host.diagram();
    const run = this.run;
    if (!doc || !run || !this.active) return;
    const at = atMs ?? (this.view ? this.host.time() / this.view.timeScale : this.live!.sim.now);
    const bucket = Math.floor(at / 500);
    if (!force && bucket === this.lastInspect) return;
    this.lastInspect = bucket;
    this.renderClock(at);
    $("sim-inspect-close").hidden = !this.inspected;
    const found = this.inspected ? inspect(doc, run, this.inspected, at) : undefined;
    $("sim-inspector").replaceChildren(
      ...(found
        ? [
            el("p", { cls: "muted small", text: `${found.label} (${found.role})` }),
            table(found.facts),
            el("ul", { cls: "sim-list small" }, ...found.recent.map((r) => el("li", { text: r }))),
          ]
        : []),
    );
    const series = found?.series;
    const has = series !== undefined && series.ok.length > 0;
    $("sim-component-charts").hidden = !has;
    $("sim-component-empty").hidden = !found || has;
    if (!has) return;
    $("sim-component-bucket").textContent =
      `Each point covers ${series.bucketMs / 1000} s of simulated time.`;
    chart("sim-chart-calls", [
      { values: series.ok, color: "--ok" },
      { values: series.failed, color: "--error" },
      { values: series.retries, color: "--warn" },
    ]);
    chart("sim-chart-busy", [{ values: series.active, color: "--accent" }]);
    chart("sim-chart-time", [{ values: series.latency, color: "--accent" }]);
  }

  private renderClock(atMs: number): void {
    const total = this.run?.config.durationMs ?? this.config.durationMs;
    $("sim-clock").textContent =
      `Simulated time ${secs(Math.min(atMs, total))} s of ${secs(total)} s`;
  }

  /** Called on every playback frame. */
  tick(): void {
    const view = this.view;
    if (!view) return;
    const t = this.host.time();
    const before = this.lastTime;
    this.lastTime = t;
    if (
      this.host.isPlaying() &&
      $<HTMLInputElement>("sim-autopause").checked &&
      t > before &&
      t - before < 2000
    ) {
      const hit = this.marks.find((m) => {
        const at = m.event.t * view.timeScale;
        return at > before && at <= t;
      });
      if (hit) return this.goTo(hit.event);
    }
    if (this.host.isPlaying()) this.cursor = -1;
    this.renderInspector(false);
  }

  private drawCharts(): void {
    const series = this.run!.metrics.series.buckets;
    chart("sim-chart-traffic", [
      { values: series.map((b) => b.ok), color: "--ok" },
      { values: series.map((b) => b.failed), color: "--error" },
      { values: series.map((b) => b.retries), color: "--warn" },
    ]);
    chart("sim-chart-active", [{ values: series.map((b) => b.activeRequests), color: "--accent" }]);
    chart("sim-chart-latency", [{ values: series.map((b) => b.p95), color: "--accent" }]);
    const queued = series.some((b) => b.maxQueueDepth !== null);
    $("sim-chart-queue-box").hidden = !queued;
    if (queued)
      chart("sim-chart-queue", [{ values: series.map((b) => b.maxQueueDepth), color: "--warn" }]);
    const { active } = this.run!.metrics;
    $("sim-active-now").textContent =
      `Requests in flight: ${active.current} now, ${active.peak} at most; ` +
      `${active.completed} succeeded, ${active.failed} failed.`;
  }

  private renderComponents(): void {
    const names = new Map(this.host.diagram()?.diagram.nodes.map((n) => [n.id, n.label]));
    const rows = componentRows(this.run!, (id) => names.get(id) ?? id);
    const cell = (text: string): HTMLTableCellElement => el("td", { text });
    $("sim-components").replaceChildren(
      rows.length === 0
        ? el("p", { cls: "muted small", text: "No component has received a call yet." })
        : el(
            "table",
            { cls: "sim-table sim-compare" },
            el(
              "tr",
              {},
              ...["Component", "Calls", "Errors", "P95 ms", "Timeouts", "Peak"].map((t) =>
                el("th", { text: t }),
              ),
            ),
            ...rows.map((r) => {
              const pick = el("button", { cls: "link", text: r.label });
              pick.type = "button";
              pick.addEventListener("click", () => this.select(r.id));
              return el(
                "tr",
                {},
                el("th", {}, pick),
                cell(String(r.calls)),
                cell(r.errorRate === null ? "–" : `${Math.round(r.errorRate * 1000) / 10}%`),
                cell(r.p95 === null ? "–" : String(Math.round(r.p95))),
                cell(String(r.timeouts)),
                cell(String(r.peakActive)),
              );
            }),
          ),
    );
  }

  // ---- comparison, story, download ----------------------------------------------------------

  private keepBaseline(): void {
    if (!this.run) return;
    this.baseline = {
      label: `${this.run.config.name}, seed ${this.run.config.seed}`,
      run: this.run,
    };
    this.renderComparison();
    this.status("Kept as run A. Change something and run again to compare.");
  }

  private async compareWithSibling(): Promise<void> {
    const doc = this.host.diagram();
    const sibling = this.scenario?.compareWith
      ? scenarioById(this.scenario.compareWith)
      : undefined;
    if (!doc || !sibling || !this.run) return;
    const config = resolveScenarioConfig(sibling, doc.diagram.edges);
    // the same arrivals, so only the thing being tested differs where that makes sense
    const out = await runSimulation(doc, config);
    if (!out?.ok)
      return this.status(`"${sibling.name}" needs another architecture than this one.`, true);
    this.baseline = { label: sibling.name, run: out.result };
    this.renderComparison();
  }

  private renderComparison(): void {
    const box = $("sim-compare");
    if (!this.run || !this.baseline || this.baseline.run === this.run)
      return void box.replaceChildren();
    const a = this.baseline.run;
    const b = this.run;
    const cell = (v: number | null): string =>
      v === null ? "–" : String(Math.round(v * 1000) / 1000);
    const rows = compareRuns(a, b).filter((r) => r.a !== null || r.b !== null);
    box.replaceChildren(
      el("p", {
        cls: "small muted",
        text: `A: ${this.baseline.label} (seed ${a.config.seed}). B: ${b.config.name} (seed ${b.config.seed}).`,
      }),
      ...comparisonWarnings(a, b).map((w) => el("p", { cls: "small sim-warning", text: w })),
      el(
        "table",
        { cls: "sim-table sim-compare" },
        el("tr", {}, ...["Metric", "A", "B", "Better"].map((t) => el("th", { text: t }))),
        ...rows.map((r) =>
          el(
            "tr",
            {},
            el("th", { text: r.label }),
            el("td", { text: cell(r.a) }),
            el("td", { text: cell(r.b) }),
            el("td", {
              text:
                r.better === "a" ? "A" : r.better === "b" ? "B" : r.better === "same" ? "=" : "",
            }),
          ),
        ),
      ),
    );
  }

  private makeStory(): void {
    const doc = this.host.diagram();
    // a walkthrough narrates a recorded run: record it first if it was run live
    if (!this.view && this.run && doc && !this.showRecorded(doc, this.run, ++this.tickets)) return;
    const { run, view } = this;
    if (!run || !view) return;
    const story = simulationStory(view.document, run.events, view.timeScale, run.config.name);
    if (!this.host.show(view.document, story)) return;
    this.paint();
    this.host.openStory();
    this.status("Walkthrough created. Tick Explain story to play it; video export follows it.");
  }

  private downloadRun(): void {
    if (!this.run) return;
    this.host.download(
      `simulation-${this.run.config.id}.json`,
      `${JSON.stringify({ config: this.config, metrics: this.run.metrics }, null, 2)}\n`,
    );
  }
}
