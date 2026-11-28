import { readFileSync, readdirSync } from "node:fs";
import { textToAnimation } from "@archflow/scenario-synthesizer";
import { toEngineDocument } from "@archflow/renderer-adapter";
import {
  renderInstructions,
  scenarioComponents,
  validateScenario,
  type InstructionPath,
  type InstructionScenario,
  type InstructionStep,
  type StepKind,
} from "../src/index.ts";

/**
 * Scores an LLM reply against a golden evaluation case
 * (`packages/llm-instructions/evaluation/cases/*.json`). Each case names the components a
 * correct answer needs as *roles* (aliases matched as whole words in component names), the
 * scenarios it must contain (matched by name keywords), and per scenario the steps that must
 * appear in this order (other steps may sit in between), steps that must or must not appear,
 * and label keywords. Six dimensions, each 0..1:
 *
 *   technicalCorrectness   label facts, forbidden/required steps, no unexplained components
 *   componentCompleteness  required roles present
 *   eventOrdering          longest in-order match of each scenario's expected steps
 *   scenarioCompleteness   expected scenarios present
 *   semanticConsistency    strict validation, one name per component, requests answered
 *   rendererCompatibility  instructions -> parser -> synthesizer -> canonical validator ->
 *                          engine document, one packet per step, scenario flows, labels shown
 */

export const CASES_DIR = new URL("../evaluation/cases/", import.meta.url);

type RoleRef = string | string[];
export interface StepPattern {
  from: RoleRef;
  to: RoleRef;
  kind?: StepKind[];
  /** Any of these substrings (case-insensitive). */
  label?: string[];
  /**
   * The label must also match this regular expression (case-insensitive), e.g. that a command
   * carries all of its arguments. Generic: the case data, not the scorer, knows the technology.
   */
  labelRegex?: string;
}
export interface ScenarioExpectation {
  name: string[];
  steps: StepPattern[];
  require?: StepPattern[];
  forbid?: ({ touches: string } | StepPattern)[];
}
export interface EvalCase {
  id: string;
  version: string;
  question: string;
  expect: {
    domains: string[];
    roles: Record<string, string[]>;
    requiredRoles?: string[];
    /** Every component must play one of the roles. */
    closed?: boolean;
    scenarios: ScenarioExpectation[];
  };
  reference: unknown;
}

export const DIMENSIONS = [
  "technicalCorrectness",
  "componentCompleteness",
  "eventOrdering",
  "scenarioCompleteness",
  "semanticConsistency",
  "rendererCompatibility",
] as const;
export type Dimension = (typeof DIMENSIONS)[number];

export interface EvalResult {
  caseId: string;
  scores: Record<Dimension, number>;
  overall: number;
  passed: boolean;
  /** Why points were lost, for people reading the report. */
  findings: string[];
}

export function loadCases(): EvalCase[] {
  return readdirSync(CASES_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(new URL(f, CASES_DIR), "utf8")) as EvalCase);
}

const word = (alias: string) =>
  new RegExp(`(?<![a-z0-9])${alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`, "i");
/** Label facts are substrings, case-insensitive ("order" in "OrderCreated", "200" in "HTTP 200"). */
const hasAny = (text: string, keys: readonly string[] | undefined): boolean =>
  !keys?.length || keys.some((k) => text.toLowerCase().includes(k.toLowerCase()));
const labelOk = (text: string, p: StepPattern): boolean =>
  hasAny(text, p.label) && (!p.labelRegex || new RegExp(p.labelRegex, "i").test(text));
const describeLabel = (p: StepPattern): string =>
  [p.label?.join("/"), p.labelRegex && `/${p.labelRegex}/`].filter(Boolean).join(" and ");
const asList = (r: RoleRef): string[] => (Array.isArray(r) ? r : [r]);

/** First role (in case order) whose alias occurs in the component name. */
function roleOf(c: EvalCase, component: string): string | undefined {
  for (const [role, aliases] of Object.entries(c.expect.roles))
    if (aliases.some((a) => word(a).test(component))) return role;
  return undefined;
}

function matches(c: EvalCase, st: InstructionStep, p: StepPattern, withLabel: boolean): boolean {
  const from = roleOf(c, st.from);
  const to = roleOf(c, st.to);
  return (
    from !== undefined &&
    to !== undefined &&
    asList(p.from).includes(from) &&
    asList(p.to).includes(to) &&
    (!p.kind || p.kind.includes(st.kind)) &&
    (!withLabel || labelOk(st.label, p))
  );
}

/**
 * Longest in-order match of expected patterns to actual steps (by components and kind); among
 * equally long matches, the one where most labels also match. Returns the matched pairs.
 */
function alignment(c: EvalCase, steps: InstructionStep[], want: StepPattern[]): [number, number][] {
  const n = want.length;
  const m = steps.length;
  const BIG = 1000;
  const gain = (i: number, j: number): number =>
    matches(c, steps[j]!, want[i]!, false)
      ? BIG + (matches(c, steps[j]!, want[i]!, true) ? 1 : 0)
      : -1;
  const L = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) {
      const g = gain(i, j);
      L[i]![j] = Math.max(L[i + 1]![j]!, L[i]![j + 1]!, g > 0 ? g + L[i + 1]![j + 1]! : 0);
    }
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < n && j < m;) {
    const g = gain(i, j);
    if (g > 0 && L[i]![j] === g + L[i + 1]![j + 1]!) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (L[i + 1]![j]! >= L[i]![j + 1]!) i++;
    else j++;
  }
  return pairs;
}

const DESCRIPTORS = new Set(
  "cache service server cluster instance node broker app application api system".split(" "),
);
const mean = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 1);
const round = (x: number): number => Math.round(x * 1000) / 1000;

/** Expected scenarios matched to reply scenarios (distinct; in case order). */
function pairScenarios(c: EvalCase, s: InstructionScenario): (InstructionPath | undefined)[] {
  const used = new Set<number>();
  return c.expect.scenarios.map((e) => {
    const i = s.scenarios.findIndex(
      (p, k) => !used.has(k) && (e.name.length === 0 || e.name.some((n) => word(n).test(p.name))),
    );
    if (i < 0) return undefined;
    used.add(i);
    return s.scenarios[i];
  });
}

function renderer(s: InstructionScenario, findings: string[]): number {
  const checks: boolean[] = [];
  const r = textToAnimation(renderInstructions(s));
  checks.push(r.ok);
  if (!r.ok) {
    findings.push(`renderer: ${r.errors.map((e) => e.code).join(", ")}`);
    return 0;
  }
  checks.push(r.warnings.length === 0);
  if (r.warnings.length)
    findings.push(`renderer warnings: ${r.warnings.map((w) => w.code).join(", ")}`);
  const scenario = r.document.scenario!;
  const packets = scenario.events.filter((e) => e.type === "packet" && e.variant !== "probe");
  const expected = s.scenarios.reduce(
    (n, p) => n + p.steps.length + p.failures.reduce((k, f) => k + f.retries, 0),
    0,
  );
  checks.push(packets.length === expected);
  if (packets.length !== expected)
    findings.push(`renderer: ${packets.length} packets for ${expected} steps and failed attempts`);
  const flowLabels = new Set(scenario.flows.map((f) => f.label));
  for (const p of s.scenarios) if (p.name) checks.push(flowLabels.has(p.name));
  // every step's label is visible: on its packet, or on the connector it travels
  const edgeLabel = new Map(r.document.diagram.edges.map((e) => [e.id, e.label ?? ""]));
  const shown = new Set(
    packets.map((p) =>
      p.type === "packet" ? (p.label ?? edgeLabel.get(p.edgeId ?? "") ?? "") : "",
    ),
  );
  for (const p of s.scenarios)
    for (const st of p.steps) {
      const ok = !st.label || shown.has(st.label);
      checks.push(ok);
      if (!ok) findings.push(`renderer: label "${st.label}" is never shown`);
    }
  const engine = toEngineDocument(r.document);
  checks.push(engine.ok);
  if (!engine.ok) findings.push(`engine: ${engine.errors.map((e) => e.code).join(", ")}`);
  return mean(checks.map(Number));
}

/** Score one reply (the parsed JSON object the model returned). */
export function evaluateReply(c: EvalCase, reply: unknown): EvalResult {
  const findings: string[] = [];
  const v = validateScenario(reply);
  if (!v.ok) {
    findings.push(...v.problems.map((p) => `invalid: ${p}`));
    const scores = Object.fromEntries(DIMENSIONS.map((d) => [d, 0])) as Record<Dimension, number>;
    return { caseId: c.id, scores, overall: 0, passed: false, findings };
  }
  const s = v.scenario;
  const components = scenarioComponents(s);
  const monitorSources = new Set(s.monitors.map((m) => m.from.toLowerCase()));
  const roles = new Set(components.map((n) => roleOf(c, n)).filter((r) => r !== undefined));

  // components
  const required = c.expect.requiredRoles ?? Object.keys(c.expect.roles);
  const missingRoles = required.filter((r) => !roles.has(r));
  if (missingRoles.length) findings.push(`missing components: ${missingRoles.join(", ")}`);
  const componentCompleteness = (required.length - missingRoles.length) / required.length;

  // scenarios and ordering
  const paired = pairScenarios(c, s);
  paired.forEach((p, i) => {
    if (!p) findings.push(`missing scenario: ${c.expect.scenarios[i]!.name.join("/") || "(any)"}`);
  });
  const scenarioCompleteness = paired.filter(Boolean).length / paired.length;
  const technical: boolean[] = [];
  const ordering = paired.map((p, i) => {
    const e = c.expect.scenarios[i]!;
    if (!p) {
      technical.push(...e.steps.filter((x) => x.label || x.labelRegex).map(() => false));
      return 0;
    }
    const pairs = alignment(c, p.steps, e.steps);
    const matched = new Map(pairs);
    e.steps.forEach((want, k) => {
      if (!want.label && !want.labelRegex) return;
      const j = matched.get(k);
      const ok = j !== undefined && labelOk(p.steps[j]!.label, want);
      technical.push(ok);
      if (!ok)
        findings.push(
          `"${p.name}": no ${asList(want.from)}->${asList(want.to)} step labelled ${describeLabel(want)}`,
        );
    });
    if (pairs.length < e.steps.length)
      findings.push(`"${p.name}": ${pairs.length} of ${e.steps.length} expected steps in order`);
    for (const want of e.require ?? []) {
      const ok = p.steps.some((st) => matches(c, st, want, true));
      technical.push(ok);
      if (!ok) findings.push(`"${p.name}": missing ${asList(want.from)}->${asList(want.to)} step`);
    }
    for (const f of e.forbid ?? []) {
      const bad = p.steps.some((st) =>
        "touches" in f
          ? roleOf(c, st.from) === f.touches || roleOf(c, st.to) === f.touches
          : matches(c, st, f, true),
      );
      technical.push(!bad);
      if (bad) findings.push(`"${p.name}": forbidden step ${JSON.stringify(f)}`);
    }
    return pairs.length / e.steps.length;
  });
  if (c.expect.closed)
    for (const n of components) {
      if (monitorSources.has(n.toLowerCase())) continue;
      const ok = roleOf(c, n) !== undefined;
      technical.push(ok);
      if (!ok) findings.push(`unexpected component: ${n}`);
    }

  // semantics beyond the validator: one name per component, every request answered
  const semantic: boolean[] = [true];
  const tokens = components
    .filter((n) => !monitorSources.has(n.toLowerCase()))
    .map((n) => ({ n, t: new Set(n.toLowerCase().match(/[a-z0-9]+/g) ?? []) }));
  /** "Redis" / "Redis Cache": one name extends the other only by a generic descriptor word. */
  const sameThing = (x: Set<string>, y: Set<string>): boolean => {
    if (![...x].every((w) => y.has(w))) return false;
    const extra = [...y].filter((w) => !x.has(w));
    return extra.length > 0 && extra.every((w) => DESCRIPTORS.has(w));
  };
  for (const a of tokens)
    for (const b of tokens)
      if (a.n < b.n && (sameThing(a.t, b.t) || sameThing(b.t, a.t))) {
        semantic.push(false);
        findings.push(`one component under two names? "${a.n}" / "${b.n}"`);
      }
  for (const p of s.scenarios) {
    let open = 0;
    for (const st of p.steps) open += st.kind === "request" ? 1 : st.kind === "response" ? -1 : 0;
    semantic.push(open === 0);
    if (open !== 0) findings.push(`"${p.name}": ${open} request(s) never answered`);
    // calls close innermost first: nobody responds while its own requests are unanswered
    const waiting = new Map<string, number>();
    let early = 0;
    for (const st of p.steps) {
      const a = st.from.toLowerCase();
      const b = st.to.toLowerCase();
      if (st.kind === "request") waiting.set(a, (waiting.get(a) ?? 0) + 1);
      if (st.kind === "response") {
        waiting.set(b, (waiting.get(b) ?? 0) - 1);
        if ((waiting.get(a) ?? 0) > 0) {
          early++;
          findings.push(
            `"${p.name}": "${st.from}" answers "${st.to}" before its own calls are answered`,
          );
        }
      }
    }
    semantic.push(early === 0);
  }

  const scores: Record<Dimension, number> = {
    technicalCorrectness: round(mean(technical.map(Number))),
    componentCompleteness: round(componentCompleteness),
    eventOrdering: round(mean(ordering)),
    scenarioCompleteness: round(scenarioCompleteness),
    semanticConsistency: round(mean(semantic.map(Number))),
    rendererCompatibility: round(renderer(s, findings)),
  };
  const overall = round(mean(Object.values(scores)));
  const passed =
    overall >= 0.85 && scores.rendererCompatibility === 1 && scores.semanticConsistency >= 0.75;
  return { caseId: c.id, scores, overall, passed, findings };
}
