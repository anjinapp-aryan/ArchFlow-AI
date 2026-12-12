/**
 * Shared contracts of architecture intelligence (Phase 4): understanding, validation and
 * comparison of canonical documents. Pure data, no DOM, deterministic (same input, same output,
 * same order). Every conclusion carries evidence that points back at document elements and,
 * where the importer recorded it, at the source (`provenance`). Inputs are never mutated.
 */

export type Confidence = "high" | "medium" | "low";

/** One piece of support for a conclusion. */
export interface Evidence {
  /** Plain-language statement of the fact, e.g. `orders -> orders-db (depends_on)`. */
  text: string;
  nodeIds?: string[];
  edgeIds?: string[];
  /** Source identities (`provenance.ref`) involved. */
  refs?: string[];
  file?: string;
  line?: number;
  /** True when the fact is itself a conclusion (inferred relationship, name heuristic). */
  inferred: boolean;
}

// --- understanding --------------------------------------------------------------------------

export type ComponentRole =
  | "compute"
  | "data_store"
  | "queue"
  | "cache"
  | "gateway"
  | "load_balancer"
  | "external"
  | "client"
  | "storage"
  | "network"
  | "security"
  | "configuration"
  | "api"
  | "other";

export interface ComponentInfo {
  id: string;
  label: string;
  kind: string;
  role: ComponentRole;
  /** From provenance, when the document was imported from infrastructure source. */
  format?: string;
  type?: string;
  ref?: string;
  /** Label of the innermost boundary (group) containing it. */
  boundary?: string;
  inbound: number;
  outbound: number;
  /** How the role was decided: provenance type / canonical kind (explicit) or a name heuristic (inferred). */
  roleBasis: "type" | "kind" | "name";
}

export interface RelationshipInfo {
  id: string;
  from: string;
  to: string;
  interaction: "sync_request" | "async_message" | "monitoring" | "response";
  /** e.g. HTTP, gRPC, SQL, AMQP, Kafka, TCP; only when stated or strongly implied. */
  protocol?: string;
  protocolBasis?: "explicit" | "inferred";
  /** False when the relationship was inferred by the importer (`provenance.inferred`). */
  explicit: boolean;
  evidence: Evidence;
}

export interface BoundaryInfo {
  id: string;
  label: string;
  kind: "network" | "namespace" | "module" | "subnet" | "account" | "tag" | "other";
  nodeIds: string[];
  /** True when the boundary enforces access (network policy, security group, private subnet). */
  security: boolean;
  evidence: Evidence[];
}

export interface DependencyInfo {
  nodeId: string;
  /** Direct callees (sync and async), sorted. */
  dependsOn: string[];
  /** Direct callers, sorted. */
  dependents: string[];
  /** Everything reachable downstream. */
  transitive: number;
  /** Longest downstream chain (cycles cut). */
  depth: number;
}

export const PATTERN_IDS = [
  "three_tier",
  "microservices",
  "event_driven",
  "api_gateway",
  "cqrs",
  "event_sourcing",
  "service_discovery",
  "cache_aside",
  "read_replicas",
  "load_balancing",
] as const;
export type PatternId = (typeof PATTERN_IDS)[number];

export interface PatternFinding {
  id: PatternId;
  name: string;
  confidence: Confidence;
  explanation: string;
  nodeIds: string[];
  evidence: Evidence[];
}

export interface ArchitectureInsight {
  summary: {
    components: number;
    relationships: number;
    dataStores: number;
    queues: number;
    caches: number;
    externals: number;
    boundaries: number;
    explicitRelationships: number;
    inferredRelationships: number;
    /** Source format(s) recorded in provenance; empty for hand-drawn diagrams. */
    formats: string[];
  };
  components: ComponentInfo[];
  relationships: RelationshipInfo[];
  boundaries: BoundaryInfo[];
  dependencies: DependencyInfo[];
  patterns: PatternFinding[];
  /** Entry points: components nobody calls that call others (clients, gateways, ingresses). */
  entryPoints: string[];
}

// --- validation -----------------------------------------------------------------------------

export type Severity = "error" | "warning" | "info";
/**
 * What kind of statement a finding is: a validated structural `fact` about the diagram, a
 * deterministic architecture `check`, an `advisory` (Well-Architected-inspired) recommendation, or
 * `unknown` deployment configuration the diagram cannot show. Findings are design-review aids,
 * never a security audit.
 */
export type FindingNature = "fact" | "check" | "advisory" | "unknown";
export type FindingCategory =
  | "reference"
  | "structure"
  | "dependency"
  | "coupling"
  | "resilience"
  | "security"
  | "infrastructure";

export interface Finding {
  /** Stable: `<ruleId>:<sorted affected ids>`; identical input gives identical ids. */
  id: string;
  ruleId: string;
  severity: Severity;
  category: FindingCategory;
  title: string;
  nodeIds: string[];
  edgeIds: string[];
  evidence: Evidence[];
  explanation: string;
  remediation: string;
  confidence: Confidence;
  /** Always set by `validateArchitecture` (rules without one report `check`). */
  nature?: FindingNature;
}

export interface RuleContext {
  doc: import("@archflow/canonical-model").CanonicalDocument;
  insight: ArchitectureInsight;
}

export interface ValidationRule {
  id: string;
  category: FindingCategory;
  severity: Severity;
  title: string;
  /** Default nature of this rule's findings (default `check`). */
  nature?: FindingNature;
  /** What the rule checks and what it deliberately does not (false-positive safeguards). */
  description: string;
  run(ctx: RuleContext): Omit<Finding, "id" | "ruleId" | "category">[];
}

export interface ValidationReport {
  findings: Finding[];
  rulesRun: string[];
  counts: Record<Severity, number>;
  /** Always present: this is a design review aid, not a complete security audit. */
  disclaimer: string;
}

// --- comparison -----------------------------------------------------------------------------

export type ChangeKind = "added" | "removed" | "modified" | "renamed";
export type ChangeTarget = "component" | "relationship" | "boundary";
export type ChangeCategory =
  "component" | "relationship" | "configuration" | "infrastructure" | "dependency" | "api";

export interface FieldChange {
  field: string;
  before?: string;
  after?: string;
}

export interface Change {
  /** Stable: `<target>:<kind>:<identity>`. */
  id: string;
  kind: ChangeKind;
  target: ChangeTarget;
  category: ChangeCategory;
  /** Element id in the before / after document. */
  beforeId?: string;
  afterId?: string;
  label: string;
  details: FieldChange[];
  /** How the two versions were matched. */
  match?: "provenance" | "id" | "label" | "structure";
  /** True when the match was not unique; `candidates` lists the other after-ids considered. */
  ambiguous?: boolean;
  candidates?: string[];
  /**
   * Elements to highlight (filled by `compareArchitectures`; read through `changeFocus`):
   * relationship endpoints, boundary members, ambiguous candidates.
   */
  focus?: ChangeFocus;
}

export interface ChangeFocus {
  before: { nodeIds: string[]; edgeIds: string[] };
  after: { nodeIds: string[]; edgeIds: string[] };
}

export interface Comparison {
  changes: Change[];
  summary: Record<ChangeKind, number> & { unchanged: number; ambiguous: number };
  /** before-id -> after-id for every matched component (for canvas highlighting). */
  nodeMatches: Record<string, string>;
}
