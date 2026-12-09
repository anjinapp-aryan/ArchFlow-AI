import {
  LIMITS,
  StorySchema,
  validateCanonical,
  type CanonicalDocument,
  type Chapter,
  type Story,
} from "@archflow/canonical-model";
import type {
  ArchitectureInsight,
  Change,
  Comparison,
  Finding,
} from "@archflow/architecture-intelligence";

/**
 * "Explain with AI" (Phase 4), browser side. On an explicit click it builds a bounded,
 * secret-free summary of the document and the analysis results, POSTs it to the same-origin
 * `/api/explain` endpoint (no credentials, no cache) and treats the reply as untrusted data:
 * shape and lengths are re-checked here, references to elements that do not exist are dropped
 * and markup is removed. Labels are drawn on canvas or set as text, never inserted as HTML.
 * Provider keys and the prompt stay on the server (never import @archflow/llm-instructions here).
 */

export const EXPLAIN_ENDPOINT = "/api/explain";
/** Generous: the server tries up to three providers, each with its own timeout. */
export const EXPLAIN_TIMEOUT_MS = 150_000;
/** Serialized context budget (the server accepts bodies up to 24 KB). */
export const CONTEXT_MAX_BYTES = 20_000;

export const EXPLAIN_MODES = [
  "architecture",
  "component",
  "relationship",
  "flow",
  "dependencies",
  "patterns",
  "findings",
  "improvements",
  "changes",
  "walkthrough",
] as const;
export type ExplainMode = (typeof EXPLAIN_MODES)[number];

export interface ExplainInput {
  mode: ExplainMode;
  /** Node or edge id for `component` / `relationship` / `flow`. */
  focusId?: string;
  doc: CanonicalDocument;
  insight?: ArchitectureInsight;
  findings?: readonly Finding[];
  /** For `changes`: the comparison and the earlier version. */
  comparison?: Comparison;
  before?: CanonicalDocument;
}

export interface ExplanationPoint {
  text: string;
  /** `source`: stated by the diagram / its source; `inferred`: the model's conclusion. */
  basis: "source" | "inferred";
  /** Node / edge ids the point is about (all exist in the document). */
  refs: string[];
}

export interface WalkthroughStep {
  title: string;
  text: string;
  nodeIds: string[];
  edgeIds: string[];
}

export interface Explanation {
  title: string;
  summary: string;
  sections: { heading: string; points: ExplanationPoint[] }[];
  walkthrough?: WalkthroughStep[];
  provider: string;
  model: string;
  /** Points removed because they referred to elements that do not exist. */
  dropped: number;
  /** e.g. "prompt 1.5.0" (empty when unknown). */
  version?: string;
  /** True when the context sent was shortened to fit the size limit. */
  truncated?: boolean;
}

export type ExplainResult = { ok: true; explanation: Explanation } | { ok: false; message: string };

// --- context ----------------------------------------------------------------------------------

/** The request context: mirrors the server's closed schema (`ExplainContextSchema`). */
export interface ExplainContext {
  name?: string;
  truncated: boolean;
  counts?: { components: number; relationships: number; boundaries?: number };
  components: {
    id: string;
    label: string;
    kind: string;
    role?: string;
    type?: string;
    boundary?: string;
    attrs?: Record<string, string>;
  }[];
  relationships: {
    id: string;
    from: string;
    to: string;
    label?: string;
    interaction?: string;
    protocol?: string;
    explicit: boolean;
  }[];
  boundaries?: { id: string; label: string; nodeIds?: string[] }[];
  patterns?: {
    id: string;
    name: string;
    confidence?: "high" | "medium" | "low";
    nodeIds?: string[];
  }[];
  findings?: {
    id: string;
    title: string;
    severity: "error" | "warning" | "info";
    nodeIds?: string[];
    edgeIds?: string[];
  }[];
  changes?: {
    id: string;
    kind: Change["kind"];
    target: Change["target"];
    label: string;
    beforeId?: string;
    afterId?: string;
    details?: { field: string; before?: string; after?: string }[];
  }[];
}

/** Same bounds as the server. */
const CAP = {
  components: 150,
  relationships: 300,
  boundaries: 50,
  patterns: 20,
  findings: 50,
  changes: 100,
  attrs: 12,
  ids: 50,
  details: 6,
} as const;

/** Attribute keys that may hold credentials or connection details: never sent. */
const SECRET_KEY =
  /pass(word|wd|phrase)?|secret|token|api[-_]?key|access[-_]?key|private|credential|auth|cert|signature|session|cookie|dsn|connection[-_]?string|salt|otp/i;
/** Values that are redacted, look like URLs with credentials, or like key material. */
const SECRET_VALUE =
  /\[redacted\]|:\/\/[^/\s]*@|-----BEGIN|\b(?:AKIA|ASIA)[A-Z0-9]{12,}|\b(?:sk|pk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{8,}|\beyJ[A-Za-z0-9_-]{10,}\./i;

const clip = (s: string, max: number): string =>
  s
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const ids = (list: readonly string[] | undefined): string[] | undefined => {
  const out = (list ?? []).filter((i) => ID_RE.test(i)).slice(0, CAP.ids);
  return out.length ? out : undefined;
};
const opt = <K extends string, V>(key: K, v: V | undefined): { [P in K]?: V } =>
  (v === undefined || v === "" ? {} : { [key]: v }) as { [P in K]?: V };

/** True when an attribute (key or value) must not leave the browser. */
export function isSecretAttr(key: string, value: string): boolean {
  return SECRET_KEY.test(key) || SECRET_VALUE.test(value);
}

/** Same set as `FORBIDDEN_JSON_KEYS` on the server (not imported: server-only package). */
const UNSENDABLE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function safeAttrs(attrs: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!attrs) return undefined;
  const out: Record<string, string> = {};
  for (const k of Object.keys(attrs).sort()) {
    const v = attrs[k] ?? "";
    // the server refuses these keys anywhere in a request (prototype-pollution guard)
    if (!k || k.length > 64 || UNSENDABLE_KEYS.has(k) || isSecretAttr(k, v)) continue;
    out[k] = clip(v, 200);
    if (Object.keys(out).length >= CAP.attrs) break;
  }
  return Object.keys(out).length ? out : undefined;
}

const SEVERITY_ORDER = { error: 0, warning: 1, info: 2 } as const;
const bytes = (v: unknown): number => new TextEncoder().encode(JSON.stringify(v)).byteLength;

/**
 * Compact, bounded, secret-free summary of the architecture. Deterministic: the same input
 * always gives the same context. When it exceeds `maxBytes`, attributes go first, then lists
 * are shortened from the end (the focused element is kept first), and `truncated` is set.
 */
export function buildExplainContext(
  input: ExplainInput,
  maxBytes: number = CONTEXT_MAX_BYTES,
): ExplainContext {
  const { doc, insight } = input;
  const d = doc.diagram;
  const groups = new Map(d.groups.map((g) => [g.id, g.label]));
  const info = new Map((insight?.components ?? []).map((c) => [c.id, c]));
  const rel = new Map((insight?.relationships ?? []).map((r) => [r.id, r]));
  let truncated = false;

  const focusFirst = <T extends { id: string }>(list: T[]): T[] => {
    const i = list.findIndex((x) => x.id === input.focusId);
    return i > 0 ? [list[i]!, ...list.slice(0, i), ...list.slice(i + 1)] : list;
  };

  let components: ExplainContext["components"] = focusFirst(
    d.nodes.map((n) => {
      const c = info.get(n.id);
      const boundary = c?.boundary ?? (n.groupId ? groups.get(n.groupId) : undefined);
      return {
        id: n.id,
        label: clip(n.label, 200),
        kind: clip(c?.kind ?? n.kind, 40),
        ...opt("role", c?.role),
        ...opt("type", (c?.type ?? n.provenance?.type)?.slice(0, 100)),
        ...opt("boundary", boundary === undefined ? undefined : clip(boundary, 200)),
        ...opt("attrs", safeAttrs(n.provenance?.attrs)),
      };
    }),
  );
  let relationships: ExplainContext["relationships"] = focusFirst(
    d.edges.map((e) => {
      const r = rel.get(e.id);
      return {
        id: e.id,
        from: e.from,
        to: e.to,
        ...opt("label", e.label === undefined ? undefined : clip(e.label, 200)),
        ...opt("interaction", r?.interaction ?? e.interaction),
        ...opt("protocol", r?.protocol?.slice(0, 40)),
        explicit: r ? r.explicit : e.provenance?.inferred !== true,
      };
    }),
  );
  let boundaries: NonNullable<ExplainContext["boundaries"]> = d.groups.map((g) => ({
    id: g.id,
    label: clip(g.label, 200),
    ...opt("nodeIds", ids(d.nodes.filter((n) => n.groupId === g.id).map((n) => n.id))),
  }));
  let patterns: NonNullable<ExplainContext["patterns"]> = (insight?.patterns ?? []).map((p) => ({
    id: clip(p.id, 40),
    name: clip(p.name, 100),
    confidence: p.confidence,
    ...opt("nodeIds", ids(p.nodeIds)),
  }));
  let findings: NonNullable<ExplainContext["findings"]> = [...(input.findings ?? [])]
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    .map((f) => ({
      id: clip(f.id, 300),
      title: clip(f.title, 200),
      severity: f.severity,
      ...opt("nodeIds", ids(f.nodeIds)),
      ...opt("edgeIds", ids(f.edgeIds)),
    }));
  let changes: NonNullable<ExplainContext["changes"]> =
    input.mode === "changes"
      ? (input.comparison?.changes ?? []).map((c) => {
          const details = c.details
            .filter(
              (f) =>
                !isSecretAttr(f.field, `${f.before ?? ""} ${f.after ?? ""}`) && f.field.length > 0,
            )
            .slice(0, CAP.details)
            .map((f) => ({
              field: clip(f.field, 64),
              ...opt("before", f.before === undefined ? undefined : clip(f.before, 200)),
              ...opt("after", f.after === undefined ? undefined : clip(f.after, 200)),
            }));
          return {
            id: clip(c.id, 300),
            kind: c.kind,
            target: c.target,
            label: clip(c.label, 200),
            ...opt("beforeId", c.beforeId && ID_RE.test(c.beforeId) ? c.beforeId : undefined),
            ...opt("afterId", c.afterId && ID_RE.test(c.afterId) ? c.afterId : undefined),
            ...opt("details", details.length ? details : undefined),
          };
        })
      : [];

  // hard caps (the server refuses anything longer)
  const cap = <T>(list: T[], n: number): T[] => {
    if (list.length <= n) return list;
    truncated = true;
    return list.slice(0, n);
  };
  components = cap(components, CAP.components);
  relationships = cap(relationships, CAP.relationships);
  boundaries = cap(boundaries, CAP.boundaries);
  patterns = cap(patterns, CAP.patterns);
  findings = cap(findings, CAP.findings);
  changes = cap(changes, CAP.changes);

  const assemble = (): ExplainContext => ({
    ...opt("name", clip(d.name, 200)),
    truncated,
    counts: {
      components: d.nodes.length,
      relationships: d.edges.length,
      boundaries: d.groups.length,
    },
    components,
    relationships,
    ...(boundaries.length ? { boundaries } : {}),
    ...(patterns.length ? { patterns } : {}),
    ...(findings.length ? { findings } : {}),
    ...(changes.length ? { changes } : {}),
  });

  let ctx = assemble();
  if (bytes(ctx) <= maxBytes) return ctx;
  truncated = true;
  // 1. attributes
  components = components.map(({ attrs: _attrs, ...c }) => c);
  ctx = assemble();
  // 2. shorten the longest list by a tenth (at least one item) until it fits
  while (bytes(ctx) > maxBytes) {
    const lists = [
      ["relationships", relationships.length],
      ["components", components.length],
      ["changes", changes.length],
      ["findings", findings.length],
      ["boundaries", boundaries.length],
      ["patterns", patterns.length],
    ] as const;
    const [name, len] = [...lists].sort((a, b) => b[1] - a[1])[0]!;
    if (len === 0) break;
    const keep = len - Math.max(1, Math.ceil(len / 10));
    if (name === "relationships") relationships = relationships.slice(0, keep);
    else if (name === "components") components = components.slice(0, keep);
    else if (name === "changes") changes = changes.slice(0, keep);
    else if (name === "findings") findings = findings.slice(0, keep);
    else if (name === "boundaries") boundaries = boundaries.slice(0, keep);
    else patterns = patterns.slice(0, keep);
    ctx = assemble();
  }
  return ctx;
}

// --- reply ------------------------------------------------------------------------------------

const NOT_AVAILABLE =
  "AI explanation is not available on this site: it needs the server (npm run web:serve " +
  "locally) with an LLM provider configured. The analysis panels still work without it.";

/** Plain text only; mirrors the server's sanitizer. */
export function plainText(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/<[^>]*>?/g, " ")
    .replace(/[<>`]/g, " ")
    .replace(/\b(?:javascript|vbscript|data)\s*:/gi, " ")
    .replace(/\b(?:https?|ftp|file):\/\/\S*/gi, " ")
    .replace(/\bwww\.\S+/gi, " ")
    .replace(/\bfunction\s*\*?\s*\w*\s*\(/gi, " ")
    .replace(/=>/g, " ")
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const str = (v: unknown, max: number): string | undefined =>
  typeof v === "string" && v.length <= max ? plainText(v) || undefined : undefined;
const idList = (v: unknown, max: number): string[] | undefined =>
  Array.isArray(v) && v.length <= max && v.every((x) => typeof x === "string")
    ? [...new Set(v as string[])]
    : undefined;
const rec = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/**
 * Interpret the endpoint's reply against the known element ids. Anything unexpected becomes a
 * clear message, never a crash; points and steps citing unknown ids are dropped and counted.
 */
export function readExplainResponse(
  status: number,
  data: unknown,
  known: { nodes: ReadonlySet<string>; edges: ReadonlySet<string> },
): ExplainResult {
  const body = rec(data) ?? {};
  const unexpected: ExplainResult = {
    ok: false,
    message: "The AI service sent an unexpected reply.",
  };
  if (body["ok"] === true) {
    const e = rec(body["explanation"]);
    if (status !== 200 || !e) return unexpected;
    const title = str(e["title"], 120);
    const summary = str(e["summary"], 1200);
    if (!title || !summary || !Array.isArray(e["sections"]) || e["sections"].length > 8)
      return unexpected;
    const isKnown = (id: string) => known.nodes.has(id) || known.edges.has(id);
    let dropped = typeof body["dropped"] === "number" ? Math.max(0, body["dropped"]) : 0;
    const sections: Explanation["sections"] = [];
    for (const raw of e["sections"] as unknown[]) {
      const s = rec(raw);
      const heading = s && str(s["heading"], 120);
      const points = s?.["points"];
      if (!heading || !Array.isArray(points) || points.length > 12) return unexpected;
      const kept: ExplanationPoint[] = [];
      for (const rp of points as unknown[]) {
        const p = rec(rp);
        const text = p && str(p["text"], 600);
        const refs = p && idList(p["refs"], 12);
        const basis = p?.["basis"];
        if (!text || !refs || (basis !== "source" && basis !== "inferred")) return unexpected;
        if (!refs.every(isKnown)) {
          dropped++;
          continue;
        }
        kept.push({ text, basis: basis === "source" && refs.length ? "source" : "inferred", refs });
      }
      if (kept.length) sections.push({ heading, points: kept });
    }
    let walkthrough: WalkthroughStep[] | undefined;
    if (e["walkthrough"] !== undefined) {
      if (!Array.isArray(e["walkthrough"]) || e["walkthrough"].length > 12) return unexpected;
      walkthrough = [];
      for (const rs of e["walkthrough"] as unknown[]) {
        const st = rec(rs);
        const stepTitle = st && str(st["title"], 120);
        const text = st && str(st["text"], 500);
        const nodeIds = st && idList(st["nodeIds"], 12);
        const edgeIds = st && idList(st["edgeIds"], 12);
        if (!stepTitle || !text || !nodeIds || !edgeIds) return unexpected;
        if (
          !nodeIds.every((i) => known.nodes.has(i)) ||
          !edgeIds.every((i) => known.edges.has(i))
        ) {
          dropped++;
          continue;
        }
        walkthrough.push({ title: stepTitle, text, nodeIds, edgeIds });
      }
    }
    if (!sections.length && !walkthrough?.length) return unexpected;
    const meta = rec(body["meta"]);
    const version =
      meta && typeof meta["promptVersion"] === "string" && meta["promptVersion"].length <= 40
        ? `prompt ${meta["promptVersion"]}`
        : "";
    return {
      ok: true,
      explanation: {
        title,
        summary,
        sections,
        ...(walkthrough?.length ? { walkthrough } : {}),
        provider: str(body["provider"], 40) ?? "AI",
        model: str(body["model"], 120) ?? "",
        dropped,
        version,
      },
    };
  }
  const message =
    typeof body["message"] === "string" && body["message"].length <= 600
      ? body["message"]
      : undefined;
  if (message && body["ok"] === false) return { ok: false, message };
  if (status === 404 || status === 405 || status === 501)
    return { ok: false, message: NOT_AVAILABLE };
  if (status === 413) return { ok: false, message: "The architecture is too large to explain." };
  return { ok: false, message: `The AI service failed (HTTP ${status}).` };
}

/** Explicit user action only: builds the context, POSTs it and checks the reply. */
export async function requestExplanation(
  input: ExplainInput,
  fetchImpl: typeof fetch = fetch,
): Promise<ExplainResult> {
  const context = buildExplainContext(input);
  const known = {
    nodes: new Set(input.doc.diagram.nodes.map((n) => n.id)),
    edges: new Set(input.doc.diagram.edges.map((e) => e.id)),
  };
  if (input.mode === "changes" && input.before) {
    for (const n of input.before.diagram.nodes) known.nodes.add(n.id);
    for (const e of input.before.diagram.edges) known.edges.add(e.id);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), EXPLAIN_TIMEOUT_MS);
  try {
    const res = await fetchImpl(EXPLAIN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        mode: input.mode,
        ...(input.focusId ? { focusId: input.focusId } : {}),
        context,
      }),
      credentials: "omit",
      cache: "no-store",
      signal: ctrl.signal,
    });
    const data: unknown = await res.json().catch(() => undefined);
    const r = readExplainResponse(res.status, data, known);
    return r.ok && context.truncated
      ? { ok: true, explanation: { ...r.explanation, truncated: true } }
      : r;
  } catch {
    return ctrl.signal.aborted
      ? { ok: false, message: "The AI service did not answer in time. Try again." }
      : { ok: false, message: NOT_AVAILABLE };
  } finally {
    clearTimeout(timer);
  }
}

// --- walkthrough -> story ---------------------------------------------------------------------

export const WALKTHROUGH_CHAPTER_MS = 5000;

/** A validated Story built from walkthrough steps (undefined when it would be invalid). */
export function walkthroughToStory(
  doc: CanonicalDocument,
  steps: readonly WalkthroughStep[],
): Story | undefined {
  const nodes = new Set(doc.diagram.nodes.map((n) => n.id));
  const edges = new Set(doc.diagram.edges.map((e) => e.id));
  const chapters: Chapter[] = steps.slice(0, LIMITS.maxChapters).map((s, i) => {
    const n = [...new Set(s.nodeIds)].filter((id) => nodes.has(id)).slice(0, LIMITS.maxRefs);
    const e = [...new Set(s.edgeIds)].filter((id) => edges.has(id)).slice(0, LIMITS.maxRefs);
    const text = plainText(s.text).slice(0, 500);
    return {
      id: `ai-ch-${i + 1}`,
      title: plainText(s.title).slice(0, LIMITS.maxLabelLength) || `Step ${i + 1}`,
      ...(text ? { description: text } : {}),
      fromMs: 0,
      durationMs: WALKTHROUGH_CHAPTER_MS,
      ...(n.length ? { nodes: n } : {}),
      ...(e.length ? { edges: e } : {}),
      ...(text
        ? {
            captions: [
              { id: `ai-cap-${i + 1}`, atMs: 0, durationMs: WALKTHROUGH_CHAPTER_MS, text },
            ],
          }
        : {}),
    };
  });
  if (!chapters.length) return undefined;
  const parsed = StorySchema.safeParse({ title: "AI walkthrough", chapters });
  if (!parsed.success) return undefined;
  const v = validateCanonical({ ...doc, story: parsed.data });
  const storyProblem = v.errors.some(
    (err) => err.code.startsWith("story.") || err.path.startsWith("/story"),
  );
  return storyProblem ? undefined : parsed.data;
}
