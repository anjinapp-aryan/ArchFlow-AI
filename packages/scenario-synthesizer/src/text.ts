import {
  CANONICAL_SCHEMA_ID,
  CANONICAL_SCHEMA_MINOR,
  LIMITS,
  looksLikeMonitoring,
  validateCanonical,
  type CanonicalDocument,
  type CanonicalEdge,
  type CanonicalNode,
} from "@archflow/canonical-model";
import { IdMapper, applyRoutes, layoutGraph } from "@archflow/diagram-importers";
import type { FailureSpec, SynthesisIssue, SynthesisOptions } from "./synthesize.ts";

/**
 * Text description -> diagram (+ synthesis options), with deterministic rules only.
 *
 * Accepted, one statement per line (or per sentence):
 *   User -> API Gateway -> Order Service : HTTPS         chains; `: label` labels every hop
 *   Kafka -> Consumer 1, Consumer 2 -> PostgreSQL        `,` = fan-out / fan-in
 *   A <-> B   A -- B   A ..> B (async)   A <- B (reverse)
 *   The API Gateway forwards the request to the Order Service.   (verb sentences)
 *   Consumer 1 consumes from Kafka.                              (consume = reverse, async)
 *   title: ...   entry: User   fail: Consumer 2 -> PostgreSQL timeout retries 2
 *   request: GET /api/orders    (what the entry sends; rule routers match its path and host)
 *   monitor: ALB Health Check -> Order API, Payment API : GET /health every 30s
 *       (health checks / probes: periodic monitoring, never part of request routing; connectors
 *        labelled like a health check, or starting at a "health check"/"monitor" component, are
 *        treated the same way and reported)
 *   Consumer 2 fails calling PostgreSQL and retries twice.
 * Anything not understood is reported as a warning, never guessed.
 *
 * Ordered interactions: when a description answers a call explicitly (`A -> B` and later
 * `B -> A`) or makes the same call twice with different labels, the lines are one request
 * lifecycle in the order written. Each direction between two components then gets its own
 * directed connector, and every line becomes one animated step on the connector that points the
 * way it travels (`options.sequence`), e.g.
 *   Spring Boot API -> Redis : GET product:101            (connector Spring Boot API -> Redis)
 *   Redis -> Spring Boot API : cache miss                 (connector Redis -> Spring Boot API)
 *   Spring Boot API -> Redis : SET product:101 {v} EX 300 (second call on the first connector)
 *   Redis -> Spring Boot API : OK                         (the acknowledgement travels back)
 * A connector that only carries answers to calls is a response connector (`interaction:
 * "response"`, drawn as a dashed return path). A connector keeps its label only when every step
 * on it has that label; otherwise each packet names its own step.
 * Descriptions without such lines keep the graph-routing behaviour.
 *
 * Named scenarios: `scenario: Cache hit` starts a named alternative path; the lines after it
 * (until the next `scenario:`) are its ordered steps, and `fail:` lines inside it apply to that
 * path only. Scenarios reuse the same components and connectors and play one after another.
 * A description with a `scenario:` line is always an ordered lifecycle. In ordered lifecycles a
 * step is asynchronous exactly when it is written with a dashed arrow (`A ..> B`).
 */

export interface DescriptionResult {
  ok: boolean;
  document?: CanonicalDocument;
  options: SynthesisOptions;
  warnings: SynthesisIssue[];
  errors: SynthesisIssue[];
}

const ARROWS: {
  re: RegExp;
  dir: CanonicalEdge["direction"];
  stroke: CanonicalEdge["stroke"];
  reverse?: boolean;
}[] = [
  { re: /^(<-->|<->|↔)$/, dir: "both", stroke: "solid" },
  { re: /^(\.\.>|~>|-\.->|⇢)$/, dir: "forward", stroke: "dashed" },
  { re: /^(-->|->|→|=>)$/, dir: "forward", stroke: "solid" },
  { re: /^(<--|<-|←)$/, dir: "forward", stroke: "solid", reverse: true },
  { re: /^(---|--|—)$/, dir: "none", stroke: "solid" },
];
const ARROW_SPLIT = /\s*(<-->|<->|↔|\.\.>|~>|-\.->|⇢|-->|->|→|=>|<--|<-|←|---|--|—)\s*/;

const VERB =
  /^(?:then\s+|and\s+)?(?:the\s+)?(.+?)\s+(sends?|calls?|forwards?|routes?|passes?|publish(?:es)?|writes?|reads?|quer(?:y|ies)|notif(?:y|ies)|emits?|pushes|posts?|requests?|validates?|checks?|stores?|saves?|produces?|consumes?|subscribes?|pulls?|fetch(?:es)?|delegates?|hands?)\b(.*?)\s+(?:to|into|in|from|on|with|via|against)\s+(?:the\s+)?(.+?)$/i;
const DIRECT =
  /^(?:then\s+|and\s+)?(?:the\s+)?(.+?)\s+(calls?|quer(?:y|ies)|invokes?|hits?|uses?|contacts?|reads?|updates?)\s+(?:the\s+)?(.+?)$/i;
const FAIL_SENTENCE =
  /^(?:the\s+)?(.+?)\s+(?:fails|times\s+out|errors?)\s+(?:when\s+)?(?:calling|writing\s+to|reading\s+from|talking\s+to|to\s+reach|reaching|on|to)\s+(?:the\s+)?(.+?)(?:\s+and\s+retries(?:\s+(once|twice|three\s+times|\d+\s+times))?)?$/i;

const KIND_RULES: [RegExp, CanonicalNode["kind"]][] = [
  [/\b(user|customer|person|actor|admin|operator)s?\b/i, "user"],
  [/\b(client|browser|mobile|frontend|front-end|web\s*app|spa|ui)\b/i, "client"],
  [/\bgateway\b/i, "gateway"],
  [/\b(load\s*balancer|lb|nginx|haproxy|alb|elb)\b/i, "balancer"],
  [
    /\b(kafka|queue|rabbit\s*mq|rabbitmq|sqs|sns|pub\s*\/?\s*sub|kinesis|event\s*(bus|hub)|topic|nats|broker)\b/i,
    "queue",
  ],
  [/\b(redis|memcached|cache)\b/i, "cache"],
  [
    /\b(postgres(ql)?|mysql|mariadb|mongo(db)?|dynamo(db)?|cassandra|sqlite|oracle|database|db|sql\s*server|elasticsearch|warehouse)\b/i,
    "db",
  ],
  [/\b(s3|bucket|blob|storage|cdn)\b/i, "cloud"],
  [/\b(stripe|paypal|twilio|sendgrid|third[- ]party|external)\b/i, "external"],
];

export function inferKind(label: string): CanonicalNode["kind"] {
  for (const [re, kind] of KIND_RULES) if (re.test(label)) return kind;
  return "service";
}

const clean = (s: string): string =>
  s
    .replace(/^(?:the|a|an)\s+/i, "")
    .replace(/[.;!]+$/, "")
    .replace(/\s+/g, " ")
    .trim();

function retriesWord(w: string | undefined): number {
  if (!w) return 1;
  if (/^once$/i.test(w)) return 1;
  if (/^twice$/i.test(w)) return 2;
  if (/^three/i.test(w)) return 3;
  const n = parseInt(w, 10);
  return Number.isFinite(n) ? n : 1;
}

export function parseDescription(text: string): DescriptionResult {
  const warnings: SynthesisIssue[] = [];
  const errors: SynthesisIssue[] = [];
  const options: SynthesisOptions = {};
  const failures: FailureSpec[] = [];
  let title = "Described architecture";
  if (typeof text !== "string" || text.trim() === "")
    return {
      ok: false,
      options,
      warnings,
      errors: [{ code: "text.empty", message: "the description is empty" }],
    };
  if (text.length > 200_000)
    return {
      ok: false,
      options,
      warnings,
      errors: [{ code: "text.too_large", message: "the description is too long" }],
    };

  const labels = new Map<string, string>(); // lowercase -> display label (first spelling wins)
  const order: string[] = [];
  const node = (raw: string): string | undefined => {
    const label = clean(raw);
    if (!label) return undefined;
    const key = label.toLowerCase();
    if (!labels.has(key)) {
      labels.set(key, label.slice(0, LIMITS.maxLabelLength));
      order.push(key);
    }
    return key;
  };
  const rawEdges: {
    from: string;
    to: string;
    label?: string;
    direction: CanonicalEdge["direction"];
    stroke: CanonicalEdge["stroke"];
    monitoring?: true;
  }[] = [];
  /** Every non-monitoring interaction in the order written (before connector de-duplication). */
  const steps: {
    from: string;
    to: string;
    label?: string;
    sync: boolean;
    async: boolean;
    scenario?: string;
  }[] = [];
  let monitoringStatement = false;
  /** Current `scenario:` section, and whether any was written. */
  let section: string | undefined;
  let sections = false;
  const edge = (
    a: string,
    b: string,
    label: string | undefined,
    direction: CanonicalEdge["direction"],
    stroke: CanonicalEdge["stroke"],
  ): void => {
    if (a === b) {
      warnings.push({
        code: "text.self_loop",
        message: `"${labels.get(a)}" connected to itself; ignored`,
      });
      return;
    }
    if (!monitoringStatement)
      steps.push({
        from: a,
        to: b,
        ...(label ? { label: label.slice(0, LIMITS.maxLabelLength) } : {}),
        sync: direction === "forward" && stroke === "solid",
        async: stroke !== "solid",
        ...(section ? { scenario: section } : {}),
      });
    if (rawEdges.some((e) => e.from === a && e.to === b && (e.label ?? "") === (label ?? "")))
      return;
    rawEdges.push({
      from: a,
      to: b,
      ...(label ? { label: label.slice(0, LIMITS.maxLabelLength) } : {}),
      direction,
      stroke,
      ...(monitoringStatement ? { monitoring: true as const } : {}),
    });
  };

  // statements: lines, and sentences within lines (". " followed by a capital letter)
  const statements = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .flatMap((l) => l.split(/(?<=[.!?])\s+(?=[A-Z0-9])/))
    .map((s) => s.trim().replace(/^[-*•\d.)\s]+(?=[A-Za-z])/, ""))
    .filter((s) => s && !s.startsWith("#") && !s.startsWith("//"));

  for (const statement of statements) {
    let m: RegExpExecArray | null;
    let st = statement;
    monitoringStatement = false;
    if ((m = /^(?:monitor(?:ing)?|health(?:s*-?s*checks?)?|probes?)s*:s*(.+)$/i.exec(st))) {
      monitoringStatement = true;
      st = m[1]!;
    }
    if ((m = /^title\s*:\s*(.+)$/i.exec(st))) {
      title = clean(m[1]!) || title;
      continue;
    }
    if (!monitoringStatement && (m = /^scenario\s*:\s*(.+)$/i.exec(st))) {
      section = clean(m[1]!).slice(0, LIMITS.maxLabelLength) || undefined;
      sections ||= section !== undefined;
      continue;
    }
    if ((m = /^entry\s*:\s*(.+)$/i.exec(st))) {
      options.entry = clean(m[1]!);
      continue;
    }
    if ((m = /^request\s*:\s*(.+)$/i.exec(st))) {
      options.request = m[1]!.trim().slice(0, LIMITS.maxLabelLength);
      continue;
    }
    if (
      (m =
        /^fail(?:ure)?\s*:\s*(.+?)\s*(?:->|→)\s*(.+?)(?:\s+(timeout|error))?(?:\s+retr(?:y|ies)\s*(\d+))?\s*$/i.exec(
          st,
        ))
    ) {
      failures.push({
        from: clean(m[1]!),
        to: clean(m[2]!),
        mode: (m[3]?.toLowerCase() as "timeout" | "error") ?? "timeout",
        retries: m[4] ? parseInt(m[4], 10) : 1,
        ...(section ? { scenario: section } : {}),
      });
      continue;
    }
    if ((m = FAIL_SENTENCE.exec(st.replace(/[.!]+$/, "")))) {
      failures.push({
        from: clean(m[1]!),
        to: clean(m[2]!),
        mode: /time/i.test(st) ? "timeout" : "error",
        retries: retriesWord(m[3]),
        ...(section ? { scenario: section } : {}),
      });
      continue;
    }
    // arrow chains
    if (ARROW_SPLIT.test(st)) {
      const [body, ...labelParts] = st.split(/\s:\s|:\s*(?=[^:]*$)/);
      const label = labelParts.length ? clean(labelParts.join(":")) : undefined;
      const parts = body!.split(ARROW_SPLIT);
      if (parts.length < 3 || parts.length % 2 === 0) {
        warnings.push({
          code: "text.unrecognised",
          message: `could not read: "${st.slice(0, 80)}"`,
        });
        continue;
      }
      let ok = true;
      for (let i = 0; i + 2 < parts.length; i += 2) {
        const op = ARROWS.find((a) => a.re.test(parts[i + 1]!.trim()));
        const left = parts[i]!.split(",")
          .map(node)
          .filter((x): x is string => !!x);
        const right = parts[i + 2]!.split(",")
          .map(node)
          .filter((x): x is string => !!x);
        if (!op || left.length === 0 || right.length === 0) {
          ok = false;
          break;
        }
        for (const a of left)
          for (const b of right)
            if (op.reverse) edge(b, a, label, op.dir, op.stroke);
            else edge(a, b, label, op.dir, op.stroke);
      }
      if (!ok)
        warnings.push({
          code: "text.unrecognised",
          message: `could not read: "${st.slice(0, 80)}"`,
        });
      continue;
    }
    // verb sentences
    if ((m = VERB.exec(st.replace(/[.!]+$/, "")))) {
      const verb = m[2]!.toLowerCase();
      const obj = clean(m[3] ?? "").replace(/^(a|an|the|it|them|its)\s+/i, "");
      const a = node(m[1]!);
      const b = node(m[4]!);
      if (!a || !b) continue;
      const reverse = /^(consume|subscribe|pull)/.test(verb);
      const async = /^(publish|emit|produce|consume|subscribe|notif|push)/.test(verb);
      const label = obj && obj.length <= 40 ? obj : undefined;
      if (reverse) edge(b, a, label, "forward", async ? "dashed" : "solid");
      else edge(a, b, label, "forward", async ? "dashed" : "solid");
      continue;
    }
    if ((m = DIRECT.exec(st.replace(/[.!]+$/, "")))) {
      const a = node(m[1]!);
      const b = node(m[3]!);
      if (a && b) edge(a, b, undefined, "forward", "solid");
      continue;
    }
    warnings.push({ code: "text.unrecognised", message: `could not read: "${st.slice(0, 80)}"` });
  }

  if (order.length === 0)
    return {
      ok: false,
      options,
      warnings,
      errors: [
        {
          code: "text.no_components",
          message: 'no components found; write e.g. "User -> API -> Database"',
        },
      ],
    };
  if (order.length > LIMITS.maxNodes)
    return {
      ok: false,
      options,
      warnings,
      errors: [{ code: "text.too_many", message: `more than ${LIMITS.maxNodes} components` }],
    };

  // an ordered lifecycle: one connector per direction, every line a step on it
  const pairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);
  const dirKey = (a: string, b: string): string => `${a}>${b}`;
  const sequential =
    (sections && steps.length > 0) ||
    steps.some((s, j) =>
      steps.some(
        (r, i) =>
          i < j &&
          ((s.sync && r.sync && r.from === s.to && r.to === s.from) ||
            (r.from === s.from && r.to === s.to && (r.label ?? "") !== (s.label ?? ""))),
      ),
    );
  /** Ordered lifecycle: directed connectors that only carry answers to calls. */
  const replyOnly = new Set<string>();
  if (sequential) {
    // which steps answer an unanswered call (per scenario section)
    const replies = new Map<string, boolean[]>();
    let open = new Map<string, number>();
    let current: string | undefined;
    for (const s of steps) {
      if (s.scenario !== current) {
        current = s.scenario;
        open = new Map();
      }
      const back = dirKey(s.to, s.from);
      const reply = s.sync && (open.get(back) ?? 0) > 0;
      if (reply) open.set(back, open.get(back)! - 1);
      else if (s.sync) open.set(dirKey(s.from, s.to), (open.get(dirKey(s.from, s.to)) ?? 0) + 1);
      const k = dirKey(s.from, s.to);
      replies.set(k, [...(replies.get(k) ?? []), reply]);
    }
    for (const [k, r] of replies) if (r.every(Boolean)) replyOnly.add(k);
    /** Labels written on each directed connector. */
    const stepLabels = new Map<string, Set<string>>();
    for (const s of steps) {
      const k = dirKey(s.from, s.to);
      stepLabels.set(k, (stepLabels.get(k) ?? new Set<string>()).add(s.label ?? ""));
    }
    const seen = new Set<string>();
    const kept = rawEdges.filter((e) => {
      if (e.monitoring) return true;
      // one connector per direction: an answer never rides backwards on its request's arrow
      const k = e.direction === "forward" ? dirKey(e.from, e.to) : pairKey(e.from, e.to);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    for (const e of kept)
      if (!e.monitoring && (stepLabels.get(dirKey(e.from, e.to))?.size ?? 0) > 1) delete e.label;
    rawEdges.splice(0, rawEdges.length, ...kept);
    options.sequence = steps.map((s) => ({
      from: labels.get(s.from)!,
      to: labels.get(s.to)!,
      ...(s.label ? { label: s.label } : {}),
      async: s.async,
      ...(s.scenario ? { scenario: s.scenario } : {}),
    }));
  }

  const ids = new IdMapper("node");
  const idOf = new Map(
    order.map((k) => [k, ids.assign(labels.get(k)!.replace(/\s+/g, "-").toLowerCase())]),
  );
  const nodes: CanonicalNode[] = order.map((k) => ({
    id: idOf.get(k)!,
    label: labels.get(k)!,
    kind: inferKind(labels.get(k)!),
    x: 0,
    y: 0,
    w: 120,
    h: 60,
  }));
  const inferred: string[] = [];
  const edges: CanonicalEdge[] = rawEdges.map((e, i) => {
    let interaction: CanonicalEdge["interaction"] = e.monitoring
      ? "monitoring"
      : e.stroke !== "solid"
        ? "async_message"
        : e.direction === "forward" && replyOnly.has(dirKey(e.from, e.to))
          ? "response"
          : "sync_request";
    // In an ordered lifecycle the connector carries written steps: a step labelled like a
    // health check (a Kafka "Heartbeat") is still traffic. Health-check components still count.
    const reason = e.monitoring
      ? undefined
      : looksLikeMonitoring(e.label, { label: labels.get(e.from)! });
    if (reason && !(sequential && reason === "label")) {
      interaction = "monitoring";
      inferred.push(`${labels.get(e.from)} -> ${labels.get(e.to)}`);
    }
    return {
      id: `e${i + 1}`,
      from: idOf.get(e.from)!,
      to: idOf.get(e.to)!,
      ...(e.label ? { label: e.label } : {}),
      direction: e.direction,
      arrowHead: e.direction === "none" ? "none" : "triangle",
      stroke: interaction === "monitoring" ? "dashed" : e.stroke,
      routing: "curved",
      interaction,
    };
  });
  if (inferred.length)
    warnings.push({
      code: "text.monitoring_inferred",
      message: `treated as health checks (monitoring, not request routing): ${inferred.slice(0, 5).join("; ")}${inferred.length > 5 ? "; …" : ""}. Write "monitor: A -> B" to say so explicitly.`,
    });
  const placed = layoutGraph(
    nodes.map((n) => ({ id: n.id, label: n.label, kind: n.kind })),
    [],
    edges.map((e) => ({
      id: e.id,
      from: e.from,
      to: e.to,
      ...(e.label ? { label: e.label } : {}),
      ...(e.interaction ? { interaction: e.interaction } : {}),
      arrowStart: e.direction === "backward" || e.direction === "both",
      arrowEnd: e.direction === "forward" || e.direction === "both",
    })),
    "LR",
  );
  for (const n of nodes) Object.assign(n, placed.nodes.get(n.id)!);
  applyRoutes(edges, placed.edges);
  if (failures.length) options.failures = failures;

  const doc: CanonicalDocument = {
    schema: CANONICAL_SCHEMA_ID,
    schemaMinor: CANONICAL_SCHEMA_MINOR,
    diagram: {
      id: "described",
      name: title.slice(0, LIMITS.maxLabelLength),
      nodes,
      edges,
      groups: [],
    },
  };
  const v = validateCanonical(doc);
  if (!v.ok)
    return {
      ok: false,
      options,
      warnings,
      errors: v.errors.map((e) => ({ code: `text.invalid_output.${e.code}`, message: e.message })),
    };
  return { ok: true, document: v.value, options, warnings, errors };
}
