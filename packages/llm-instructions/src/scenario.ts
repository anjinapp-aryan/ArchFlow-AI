import * as z from "zod/mini";

/**
 * The structured scenario the LLM must return, its strict validation, and its rendering as the
 * editable multi-line instructions read by ArchFlow's own "Describe" parser
 * (`parseDescription` in @archflow/scenario-synthesizer). The LLM reply is untrusted data: only
 * values that pass these checks reach the instructions, and the instructions still go through
 * the normal parser, canonical validator and renderer when the user generates the diagram.
 *
 * Two reply shapes are accepted:
 * - `archflow.instructions/2` (current): named scenarios whose steps say whether they are a
 *   request, a response or an asynchronous message, plus optional failures and health checks.
 * - `archflow.instructions/1` (legacy, prompt 0.1.0): `{title, request, steps}`. It still
 *   renders exactly the instructions it rendered before, so earlier results stay reproducible.
 */

export const OUTPUT_SCHEMA_V1 = "archflow.instructions/1";
export const OUTPUT_SCHEMA_V2 = "archflow.instructions/2";
export type OutputSchemaId = typeof OUTPUT_SCHEMA_V1 | typeof OUTPUT_SCHEMA_V2;

export type StepKind = "request" | "response" | "async";

export interface InstructionStep {
  from: string;
  to: string;
  kind: StepKind;
  /** May be empty. */
  label: string;
}

export interface InstructionFailure {
  from: string;
  to: string;
  mode: "timeout" | "error";
  retries: number;
}

export interface InstructionPath {
  /** Empty only for a legacy (schema 1) reply: then no `scenario:` line is written. */
  name: string;
  steps: InstructionStep[];
  failures: InstructionFailure[];
}

export interface InstructionMonitor {
  from: string;
  to: string[];
  label: string;
}

export interface InstructionScenario {
  /** Shape the reply used. */
  schema: OutputSchemaId;
  title: string;
  /** What the first component sends, e.g. "GET /api/products/101"; empty when not applicable. */
  request: string;
  scenarios: InstructionPath[];
  monitors: InstructionMonitor[];
}

export const SCENARIO_LIMITS = {
  maxScenarios: 4,
  maxStepsPerScenario: 16,
  maxSteps: 40,
  maxFailuresPerScenario: 3,
  maxRetries: 3,
  maxMonitors: 3,
  maxMonitorTargets: 6,
  maxComponents: 20,
  maxName: 60,
  maxLabel: 120,
  maxTitle: 120,
  maxRequest: 120,
} as const;

export type ScenarioResult =
  { ok: true; scenario: InstructionScenario } | { ok: false; problems: string[] };

// --- structure (Zod, the same library and style as the canonical model) ----------------------

const text = z.optional(z.nullable(z.string()));
const LegacyStep = z.strictObject({ from: z.unknown(), to: z.unknown(), label: z.unknown() });
const ReplyV1 = z.strictObject({
  title: z.unknown(),
  request: z.unknown(),
  steps: z.array(z.unknown()),
});
const StepV2 = z.strictObject({
  from: z.string(),
  to: z.string(),
  kind: z.enum(["request", "response", "async"]),
  label: text,
});
const FailureV2 = z.strictObject({
  from: z.string(),
  to: z.string(),
  mode: z.enum(["timeout", "error"]),
  retries: z.int().check(z.gte(1), z.lte(SCENARIO_LIMITS.maxRetries)),
});
const PathV2 = z.strictObject({
  name: z.string(),
  steps: z.array(StepV2).check(z.minLength(1), z.maxLength(SCENARIO_LIMITS.maxStepsPerScenario)),
  failures: z.optional(
    z.array(FailureV2).check(z.maxLength(SCENARIO_LIMITS.maxFailuresPerScenario)),
  ),
});
const MonitorV2 = z.strictObject({
  from: z.string(),
  to: z.array(z.string()).check(z.minLength(1), z.maxLength(SCENARIO_LIMITS.maxMonitorTargets)),
  label: text,
});
const ReplyV2 = z.strictObject({
  title: z.string(),
  request: text,
  scenarios: z.array(PathV2).check(z.minLength(1), z.maxLength(SCENARIO_LIMITS.maxScenarios)),
  monitors: z.optional(z.array(MonitorV2).check(z.maxLength(SCENARIO_LIMITS.maxMonitors))),
});

/** Zod issues as short sentences about the reply (paths like `scenarios[0].steps[2].kind`). */
function issueText(issues: readonly z.core.$ZodIssue[]): string[] {
  return issues.slice(0, 8).map((i) => {
    const path = i.path
      .map((p, n) => (typeof p === "number" ? `[${p}]` : `${n ? "." : ""}${String(p)}`))
      .join("");
    const at = path || "reply";
    switch (i.code) {
      case "unrecognized_keys":
        return i.keys.map((k) => `${at} has an unexpected field "${k}"`).join("; ");
      case "invalid_type":
        return i.input === undefined ? `${at} is missing` : `${at} must be ${i.expected}`;
      case "invalid_value":
        return `${at} must be one of ${i.values.map((v) => JSON.stringify(v)).join(", ")}`;
      case "too_small":
        return i.origin === "array" ? `${at} is empty` : `${at} is below ${String(i.minimum)}`;
      case "too_big":
        return i.origin === "array"
          ? `${at} has more than ${String(i.maximum)} entries`
          : `${at} is above ${String(i.maximum)}`;
      default:
        return `${at} is invalid`;
    }
  });
}

// --- values (grammar of the instruction text) ------------------------------------------------

// Characters with a meaning in the description grammar (arrows, fan-out, labels, statements).
const NAME_FORBIDDEN = /[:,<>=~→←↔⇢—;|"`\\{}[\]]|--|\.\.|\.-/;
const LABEL_FORBIDDEN = /[→←↔⇢`]/;
const CONTROL = /\p{Cc}/u;
const KEYWORD = /^(title|request|entry|fail|failure|monitor|scenario)$/i;

/** Collapse spaces and drop sentence-ending punctuation (the parser splits sentences on it). */
function tidy(s: string): string {
  return s
    .replace(/ +/g, " ")
    .replace(/[.!?]+(?= |$)/g, "")
    .trim();
}

function field(
  value: unknown,
  path: string,
  max: number,
  problems: string[],
  required: boolean,
): string {
  if (value === undefined || value === null || value === "") {
    if (required) problems.push(`${path} is missing`);
    return "";
  }
  if (typeof value !== "string") {
    problems.push(`${path} must be a string`);
    return "";
  }
  if (CONTROL.test(value)) {
    problems.push(`${path} contains line breaks or control characters`);
    return "";
  }
  const t = tidy(value);
  if (required && !t) problems.push(`${path} is empty`);
  if (t.length > max) problems.push(`${path} is longer than ${max} characters`);
  return t;
}

function name(value: unknown, path: string, problems: string[]): string {
  const n = field(value, path, SCENARIO_LIMITS.maxName, problems, true);
  if (n && NAME_FORBIDDEN.test(n))
    problems.push(`${path} "${n}" contains characters reserved by the syntax`);
  if (n && KEYWORD.test(n)) problems.push(`${path} "${n}" is a keyword`);
  // the parser strips list markers ("1.", "-", "*") from the start of a line
  if (n && /^[-*•\d.)]/.test(n)) problems.push(`${path} "${n}" starts with a list marker or digit`);
  return n;
}

function label(value: unknown, path: string, problems: string[], required = false): string {
  const l = field(value, path, SCENARIO_LIMITS.maxLabel, problems, required);
  if (l && LABEL_FORBIDDEN.test(l))
    problems.push(`${path} contains characters reserved by the syntax`);
  return l;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const lower = (s: string): string => s.toLowerCase();

/**
 * Semantic checks shared by both shapes: steps never connect a component to itself, responses
 * answer a call, requests do not travel back along an unanswered call (the animation would show
 * them as its response), a pair of components is either synchronous or asynchronous, failures
 * sit on a request of their scenario, and health checks probe components of the scenarios.
 */
function checkSemantics(s: InstructionScenario, problems: string[], legacy: boolean): void {
  const pairKind = new Map<string, "sync" | "async">();
  const components = new Set<string>();
  const names = new Set<string>();
  s.scenarios.forEach((path, i) => {
    const at = legacy ? "" : `scenarios[${i}].`;
    if (!legacy) {
      if (names.has(lower(path.name))) problems.push(`${at}name "${path.name}" is used twice`);
      names.add(lower(path.name));
    }
    const open = new Map<string, number>();
    const requests = new Set<string>();
    path.steps.forEach((st, j) => {
      const p = `${at}steps[${j}]`;
      const a = lower(st.from);
      const b = lower(st.to);
      if (!a || !b) return;
      components.add(a).add(b);
      if (a === b) {
        problems.push(`${p} connects "${st.from}" to itself`);
        return;
      }
      const pair = a < b ? `${a}|${b}` : `${b}|${a}`;
      const style = st.kind === "async" ? "async" : "sync";
      const before = pairKind.get(pair);
      if (before && before !== style)
        problems.push(
          `${p}: "${st.from}" and "${st.to}" are both synchronous and asynchronous; use one style per pair`,
        );
      pairKind.set(pair, before ?? style);
      if (legacy || st.kind === "async") return;
      const back = open.get(`${b}>${a}`) ?? 0;
      if (st.kind === "response") {
        if (back > 0) open.set(`${b}>${a}`, back - 1);
        else
          problems.push(
            `${p} is a response, but "${st.to}" has no unanswered request to "${st.from}" in this scenario`,
          );
      } else {
        if (back > 0)
          problems.push(
            `${p} goes back to "${st.to}", which is waiting for "${st.from}": make it a response`,
          );
        open.set(`${a}>${b}`, (open.get(`${a}>${b}`) ?? 0) + 1);
        requests.add(`${a}>${b}`);
      }
    });
    const failed = new Set<string>();
    path.failures.forEach((f, j) => {
      const key = `${lower(f.from)}>${lower(f.to)}`;
      if (!requests.has(key))
        problems.push(
          `${at}failures[${j}]: "${f.from}" sends no request to "${f.to}" in this scenario`,
        );
      if (failed.has(key)) problems.push(`${at}failures[${j}] repeats a failure of the same call`);
      failed.add(key);
    });
  });
  s.monitors.forEach((m, i) => {
    if (components.has(lower(m.from)))
      problems.push(
        `monitors[${i}].from "${m.from}" also sends or receives requests; use a dedicated health-check component`,
      );
    for (const t of m.to)
      if (!components.has(lower(t)))
        problems.push(`monitors[${i}] checks "${t}", which takes part in no scenario`);
  });
  const all = new Set([...components, ...s.monitors.map((m) => lower(m.from))]);
  if (all.size > SCENARIO_LIMITS.maxComponents)
    problems.push(`more than ${SCENARIO_LIMITS.maxComponents} components`);
}

function validateLegacy(raw: Record<string, unknown>, problems: string[]): InstructionScenario {
  const shape = ReplyV1.safeParse(raw, { reportInput: true });
  if (!shape.success) problems.push(...issueText(shape.error.issues));
  const title = field(raw["title"], "title", SCENARIO_LIMITS.maxTitle, problems, true);
  const request = field(raw["request"], "request", SCENARIO_LIMITS.maxRequest, problems, false);
  if (KEYWORD.test(title)) problems.push("title is a keyword");
  const stepsRaw = raw["steps"];
  const steps: InstructionStep[] = [];
  if (!Array.isArray(stepsRaw)) problems.push("steps must be an array");
  else if (!stepsRaw.length) problems.push("steps is empty");
  else if (stepsRaw.length > SCENARIO_LIMITS.maxSteps)
    problems.push(`more than ${SCENARIO_LIMITS.maxSteps} steps`);
  else {
    // a step travelling back along an unanswered call answers it (what the animation shows)
    const open = new Map<string, number>();
    stepsRaw.forEach((s: unknown, i) => {
      const p = `steps[${i}]`;
      if (!isRecord(s)) {
        problems.push(`${p} must be an object`);
        return;
      }
      const st = LegacyStep.safeParse(s);
      if (!st.success)
        for (const issue of st.error.issues)
          if (issue.code === "unrecognized_keys")
            problems.push(...issue.keys.map((k) => `${p} has an unexpected field "${k}"`));
      const from = name(s["from"], `${p}.from`, problems);
      const to = name(s["to"], `${p}.to`, problems);
      const l = label(s["label"], `${p}.label`, problems);
      const a = lower(from);
      const b = lower(to);
      const back = open.get(`${b}>${a}`) ?? 0;
      if (back > 0) open.set(`${b}>${a}`, back - 1);
      else open.set(`${a}>${b}`, (open.get(`${a}>${b}`) ?? 0) + 1);
      steps.push({ from, to, kind: back > 0 ? "response" : "request", label: l });
    });
  }
  return {
    schema: OUTPUT_SCHEMA_V1,
    title,
    request,
    scenarios: [{ name: "", steps, failures: [] }],
    monitors: [],
  };
}

function validateV2(raw: Record<string, unknown>, problems: string[]): InstructionScenario {
  const shape = ReplyV2.safeParse(raw, { reportInput: true });
  if (!shape.success) {
    problems.push(...issueText(shape.error.issues));
    return { schema: OUTPUT_SCHEMA_V2, title: "", request: "", scenarios: [], monitors: [] };
  }
  const r = shape.data;
  const title = field(r.title, "title", SCENARIO_LIMITS.maxTitle, problems, true);
  if (KEYWORD.test(title)) problems.push("title is a keyword");
  const request = field(r.request, "request", SCENARIO_LIMITS.maxRequest, problems, false);
  const total = r.scenarios.reduce((n, s) => n + s.steps.length, 0);
  if (total > SCENARIO_LIMITS.maxSteps)
    problems.push(`more than ${SCENARIO_LIMITS.maxSteps} steps`);
  const scenarios = r.scenarios.map((s, i): InstructionPath => {
    const at = `scenarios[${i}]`;
    const pathName = label(s.name, `${at}.name`, problems, true);
    if (pathName.length > SCENARIO_LIMITS.maxName)
      problems.push(`${at}.name is longer than ${SCENARIO_LIMITS.maxName} characters`);
    return {
      name: pathName,
      steps: s.steps.map((st, j) => ({
        from: name(st.from, `${at}.steps[${j}].from`, problems),
        to: name(st.to, `${at}.steps[${j}].to`, problems),
        kind: st.kind,
        label: label(st.label, `${at}.steps[${j}].label`, problems),
      })),
      failures: (s.failures ?? []).map((f, j) => ({
        from: name(f.from, `${at}.failures[${j}].from`, problems),
        to: name(f.to, `${at}.failures[${j}].to`, problems),
        mode: f.mode,
        retries: f.retries,
      })),
    };
  });
  const monitors = (r.monitors ?? []).map((m, i) => ({
    from: name(m.from, `monitors[${i}].from`, problems),
    to: m.to.map((t, j) => name(t, `monitors[${i}].to[${j}]`, problems)),
    label: label(m.label, `monitors[${i}].label`, problems, true),
  }));
  return { schema: OUTPUT_SCHEMA_V2, title, request, scenarios, monitors };
}

/** Closed, strict check of the reply; nothing is repaired by guessing. */
export function validateScenario(raw: unknown): ScenarioResult {
  if (!isRecord(raw)) return { ok: false, problems: ["the reply is not a JSON object"] };
  const problems: string[] = [];
  const legacy = !("scenarios" in raw) && "steps" in raw;
  const scenario = legacy ? validateLegacy(raw, problems) : validateV2(raw, problems);
  if (!problems.length) checkSemantics(scenario, problems, legacy);
  if (problems.length) return { ok: false, problems: [...new Set(problems)] };
  return { ok: true, scenario };
}

/**
 * Replies sometimes wrap the JSON in a code fence or a sentence: take the outermost object.
 * Anything that is not valid JSON is a bad reply.
 */
export function parseModelReply(content: string): unknown {
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(content.slice(start, end + 1)) as unknown;
  } catch {
    return undefined;
  }
}

const arrow = (k: StepKind): string => (k === "async" ? "..>" : "->");

/**
 * The editable instructions, in the syntax of the "Describe" source format: one `scenario:`
 * section per named path, `fail:` lines inside their section, `monitor:` lines in the header,
 * dashed arrows for asynchronous steps.
 */
export function renderInstructions(s: InstructionScenario): string {
  const head = [
    `title: ${s.title}`,
    ...(s.request ? [`request: ${s.request}`] : []),
    ...s.monitors.map((m) => `monitor: ${m.from} -> ${m.to.join(", ")} : ${m.label}`),
  ];
  const sections = s.scenarios.map((p) =>
    [
      ...(p.name ? [`scenario: ${p.name}`] : []),
      ...p.steps.map((x) => `${x.from} ${arrow(x.kind)} ${x.to}${x.label ? ` : ${x.label}` : ""}`),
      ...p.failures.map((f) => `fail: ${f.from} -> ${f.to} ${f.mode} retries ${f.retries}`),
    ].join("\n"),
  );
  return `${head.join("\n")}\n\n${sections.join("\n\n")}\n`;
}

/** Every component name, in first-use order (scenarios share them). */
export function scenarioComponents(s: InstructionScenario): string[] {
  const seen = new Map<string, string>();
  for (const p of s.scenarios)
    for (const st of p.steps)
      for (const n of [st.from, st.to]) if (!seen.has(lower(n))) seen.set(lower(n), n);
  for (const m of s.monitors)
    for (const n of [m.from, ...m.to]) if (!seen.has(lower(n))) seen.set(lower(n), n);
  return [...seen.values()];
}
