import type { CanonicalDocument } from "@archflow/canonical-model";
import {
  changeFocus,
  type Change,
  type ChangeCategory,
  type ChangeKind,
  type ComponentRole,
  type Confidence,
  type Evidence,
  type Finding,
  type FindingCategory,
  type Severity,
} from "@archflow/architecture-intelligence";
import type { ExplainMode } from "./explain.ts";
import type { InfraKind, Issue, SourceKind } from "./pipeline.ts";

/**
 * Pure helpers of the Analyze tab and the import summary (no DOM; tested in Node): wording,
 * counting, filtering and paging of analysis results. The analysis itself lives in
 * `@archflow/architecture-intelligence`; this module only decides what the workspace shows.
 */

export const FORMAT_NAME: Record<InfraKind, string> = {
  terraform: "Terraform",
  kubernetes: "Kubernetes",
  compose: "Docker Compose",
  openapi: "OpenAPI",
  cloudformation: "CloudFormation",
};

const KIND_WORD: Record<string, [string, string]> = {
  service: ["service", "services"],
  client: ["client", "clients"],
  gateway: ["gateway", "gateways"],
  balancer: ["load balancer", "load balancers"],
  external: ["external system", "external systems"],
  user: ["user", "users"],
  db: ["database", "databases"],
  queue: ["queue", "queues"],
  cache: ["cache", "caches"],
  document: ["document", "documents"],
  cloud: ["cloud resource", "cloud resources"],
  decision: ["decision", "decisions"],
};

export const plural = (n: number, one: string, many = `${one}s`): string =>
  `${n} ${n === 1 ? one : many}`;

export interface ImportSummary {
  format: string;
  components: number;
  /** Components by canonical kind, most frequent first (ties by name). */
  byKind: { kind: string; count: number; name: string }[];
  relationships: number;
  explicit: number;
  inferred: number;
  boundaries: number;
  warnings: number;
}

/** What an infrastructure import produced, for the summary under the editor. */
export function importSummary(
  doc: CanonicalDocument,
  kind: InfraKind,
  warnings: number,
): ImportSummary {
  const counts = new Map<string, number>();
  for (const n of doc.diagram.nodes) counts.set(n.kind, (counts.get(n.kind) ?? 0) + 1);
  const byKind = [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, count]) => {
      const w = KIND_WORD[k] ?? [k, `${k}s`];
      return { kind: k, count, name: count === 1 ? w[0] : w[1] };
    });
  const inferred = doc.diagram.edges.filter((e) => e.provenance?.inferred === true).length;
  return {
    format: FORMAT_NAME[kind],
    components: doc.diagram.nodes.length,
    byKind,
    relationships: doc.diagram.edges.length,
    explicit: doc.diagram.edges.length - inferred,
    inferred,
    boundaries: doc.diagram.groups.length,
    warnings,
  };
}

/** One line: "5 components (3 services, 1 database, 1 cache) · 4 relationships (3 explicit, 1 inferred) · …". */
export function summaryParts(s: ImportSummary): string[] {
  const kinds = s.byKind.map((k) => `${k.count} ${k.name}`).join(", ");
  return [
    `${plural(s.components, "component")}${kinds ? ` (${kinds})` : ""}`,
    `${plural(s.relationships, "relationship")} (${s.explicit} explicit, ${s.inferred} inferred)`,
    plural(s.boundaries, "boundary", "boundaries"),
    plural(s.warnings, "warning"),
  ];
}

export const ROLE_NAME: Record<ComponentRole, string> = {
  compute: "Compute",
  data_store: "Data store",
  queue: "Queue",
  cache: "Cache",
  gateway: "Gateway",
  load_balancer: "Load balancer",
  external: "External",
  client: "Client",
  storage: "Storage",
  network: "Network",
  security: "Security",
  configuration: "Configuration",
  api: "API",
  other: "Other",
};

export const CATEGORY_NAME: Record<FindingCategory, string> = {
  reference: "References",
  structure: "Structure",
  dependency: "Dependencies",
  coupling: "Coupling",
  resilience: "Resilience",
  security: "Security",
  infrastructure: "Infrastructure",
};

export const SEVERITY_WORD: Record<Severity, string> = {
  error: "Error",
  warning: "Warning",
  info: "Information",
};

export const CONFIDENCE_WORD: Record<Confidence, string> = {
  high: "High confidence",
  medium: "Medium confidence",
  low: "Low confidence",
};

export const CHANGE_WORD: Record<ChangeKind, string> = {
  added: "Added",
  removed: "Removed",
  modified: "Modified",
  renamed: "Renamed",
};

export const CHANGE_CATEGORY_NAME: Record<ChangeCategory, string> = {
  component: "Components",
  relationship: "Relationships",
  configuration: "Configuration",
  infrastructure: "Infrastructure",
  dependency: "Dependencies",
  api: "API",
};

/** "main.tf:12", "main.tf", "line 12" or "" — where a piece of evidence comes from. */
export function evidenceWhere(e: Pick<Evidence, "file" | "line">): string {
  if (e.file && e.line) return `${e.file}:${e.line}`;
  if (e.file) return e.file;
  if (e.line) return `line ${e.line}`;
  return "";
}

const SEVERITY_ORDER: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

export interface FindingFilter {
  severities?: readonly Severity[];
  category?: FindingCategory | "";
}

/** Findings shown with the dashboard filters: most severe first, then by title (stable). */
export function filterFindings(findings: readonly Finding[], f: FindingFilter = {}): Finding[] {
  return findings
    .filter((x) => !f.severities || f.severities.includes(x.severity))
    .filter((x) => !f.category || x.category === f.category)
    .map((x, i) => ({ x, i }))
    .sort((a, b) => SEVERITY_ORDER[a.x.severity] - SEVERITY_ORDER[b.x.severity] || a.i - b.i)
    .map((a) => a.x);
}

/** Categories present, with counts, in a fixed order. */
export function categoryCounts(findings: readonly Finding[]): [FindingCategory, number][] {
  const order = Object.keys(CATEGORY_NAME) as FindingCategory[];
  return order
    .map((c): [FindingCategory, number] => [c, findings.filter((f) => f.category === c).length])
    .filter(([, n]) => n > 0);
}

/**
 * Architecture findings as diagnostics. Used only for the one summary line in the Diagnostics
 * tab: architecture findings are design review advice, not reasons the animation cannot be made,
 * so they are never mixed into the source messages (an architecture "error" would otherwise turn
 * the editor status into "Cannot animate").
 */
export function findingsAsIssues(findings: readonly Finding[]): Issue[] {
  return findings.map((f) => ({
    level: f.severity,
    code: `architecture.${f.ruleId}`,
    message: f.title,
    ...(f.nodeIds[0] ? { source: f.nodeIds[0] } : {}),
  }));
}

/** "Architecture review: 1 error · 2 warnings · 1 note" (empty when there is nothing). */
export function reviewLine(findings: readonly Finding[]): string {
  const n = (s: Severity) => findings.filter((f) => f.severity === s).length;
  const parts = [
    n("error") && plural(n("error"), "error"),
    n("warning") && plural(n("warning"), "warning"),
    n("info") && plural(n("info"), "note"),
  ].filter(Boolean);
  return parts.length ? `Architecture review: ${parts.join(" · ")}` : "";
}

export interface ChangeFilter {
  kind?: ChangeKind | "";
  category?: ChangeCategory | "";
}

export function filterChanges(changes: readonly Change[], f: ChangeFilter = {}): Change[] {
  return changes.filter(
    (c) => (!f.kind || c.kind === f.kind) && (!f.category || c.category === f.category),
  );
}

/** Which side of a comparison the canvas shows: the current document is AFTER unless swapped. */
export type CanvasSide = "before" | "after";

/** Elements of `change` on the canvas; `missing` when the change is not in this version. */
export function changeOnCanvas(
  change: Change,
  side: CanvasSide,
): { nodeIds: string[]; edgeIds: string[]; missing: boolean } {
  const f = changeFocus(change)[side];
  const own = side === "after" ? change.afterId : change.beforeId;
  const nodeIds = [...f.nodeIds];
  const edgeIds = [...f.edgeIds];
  if (own && nodeIds.length === 0 && edgeIds.length === 0) {
    if (change.target === "relationship") edgeIds.push(own);
    else if (change.target === "component") nodeIds.push(own);
  }
  const absent =
    (side === "after" && change.kind === "removed") ||
    (side === "before" && change.kind === "added");
  return { nodeIds, edgeIds, missing: absent || (nodeIds.length === 0 && edgeIds.length === 0) };
}

/** Next index in a list of `n` items (wraps), for prev/next navigation; -1 when empty. */
export function stepIndex(index: number, n: number, dir: 1 | -1): number {
  if (n <= 0) return -1;
  if (index < 0) return dir > 0 ? 0 : n - 1;
  return (index + dir + n) % n;
}

/** First `shown` items and how many are left (lists of large architectures are paged). */
export function page<T>(items: readonly T[], shown: number): { items: T[]; rest: number } {
  return { items: items.slice(0, shown), rest: Math.max(0, items.length - shown) };
}
export const PAGE = 100;

export const EXPLAIN_MODE_LABEL: Record<ExplainMode, string> = {
  architecture: "The whole architecture",
  component: "One component",
  relationship: "One connection",
  flow: "A request flow from a component",
  dependencies: "Dependencies",
  patterns: "Patterns used",
  findings: "Review findings",
  improvements: "Suggested improvements",
  changes: "Changes between versions",
  walkthrough: "Guided walkthrough (Story)",
};

/** What the focus picker offers for a mode. */
export function explainFocus(mode: ExplainMode): "node" | "edge" | "none" {
  return mode === "component" || mode === "flow"
    ? "node"
    : mode === "relationship"
      ? "edge"
      : "none";
}

/** Why a mode cannot run now (undefined: it can). */
export function explainBlocked(
  mode: ExplainMode,
  state: { focusId?: string; hasComparison: boolean },
): string | undefined {
  if (explainFocus(mode) !== "none" && !state.focusId)
    return explainFocus(mode) === "edge"
      ? "Choose the connection to explain."
      : "Choose the component to explain.";
  if (mode === "changes" && !state.hasComparison)
    return "Compare with another version first (Compare section).";
  return undefined;
}

/** Plain name of a source kind for the header facts and the gallery. */
export const KIND_NAME: Record<SourceKind, string> = {
  text: "Description",
  mermaid: "Mermaid",
  drawio: "draw.io",
  plantuml: "PlantUML",
  json: "ArchFlow JSON",
  ...FORMAT_NAME,
};

/** Label of a node or edge for buttons and lists ("A → B" for connectors). */
export function elementLabel(doc: CanonicalDocument, id: string): string {
  const n = doc.diagram.nodes.find((x) => x.id === id);
  if (n) return n.label;
  const e = doc.diagram.edges.find((x) => x.id === id);
  if (!e) return id;
  const name = (ref: string) => doc.diagram.nodes.find((x) => x.id === ref)?.label ?? ref;
  return `${name(e.from)} → ${name(e.to)}${e.label ? ` (${e.label})` : ""}`;
}

/** Split element refs into node and edge ids of `doc` (unknown ids are dropped). */
export function splitRefs(
  doc: CanonicalDocument,
  refs: readonly string[],
): { nodeIds: string[]; edgeIds: string[] } {
  const nodes = new Set(doc.diagram.nodes.map((n) => n.id));
  const edges = new Set(doc.diagram.edges.map((e) => e.id));
  return {
    nodeIds: refs.filter((r) => nodes.has(r)),
    edgeIds: refs.filter((r) => edges.has(r) && !nodes.has(r)),
  };
}
