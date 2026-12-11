import * as z from "zod/mini";
import {
  ConfigSchema,
  GROUP_KINDS,
  IdSchema,
  NODE_KINDS,
  ServiceIdSchema,
} from "@archflow/canonical-model";

/**
 * Phase 5 shared contracts (lead-owned). Every AI reply is untrusted data: it must parse against
 * one of these closed schemas before anything else touches it. They carry text and ids only: no
 * code, markup, URLs, coordinates or file paths. Geometry is always assigned by the app's layout,
 * and ids are re-validated against the canonical document before use.
 *
 * Schema ids: archflow.requirements/1, archflow.architecture/1, archflow.alternatives/1,
 * archflow.adr/1, archflow.review/1, archflow.change/1, archflow.chat/1.
 *
 * AWS revision (canonical minor 6): the architecture proposal, the change operations and the
 * context gained OPTIONAL typed fields (boundary `kind`, component `service` and `config`,
 * relationship `step`). They are additive within version 1, like canonical minor versions: every
 * reply that was valid before is still valid and means the same, and a reply without the new
 * fields maps to exactly the same document as before. Whether a `service` names a known AWS
 * service and whether the typed hierarchy is valid is checked after parsing (`./aws.ts`).
 */

export const ASSISTANT_LIMITS = {
  maxRequirements: 60,
  maxAssumptions: 30,
  maxComponents: 60,
  maxRelationships: 150,
  maxAlternatives: 3,
  maxAdrs: 20,
  maxRecommendations: 25,
  maxOperations: 40,
  maxText: 600,
  maxShort: 160,
  maxList: 12,
  maxPromptChars: 4000,
} as const;

const Short = z.string().check(z.minLength(1), z.maxLength(ASSISTANT_LIMITS.maxShort));
const Text = z.string().check(z.maxLength(ASSISTANT_LIMITS.maxText));
const TextList = z.array(Text).check(z.maxLength(ASSISTANT_LIMITS.maxList));
const IdList = z.array(IdSchema).check(z.maxLength(60));
/** Numbered traffic step of a relationship, shown as a badge (canonical `edge.step`). */
const StepSchema = z.int().check(z.gte(1), z.lte(99));
export const ConfidenceSchema = z.enum(["high", "medium", "low"]);

// --- requirements ------------------------------------------------------------------------------

export const REQUIREMENT_CATEGORIES = [
  "functional",
  "performance",
  "scalability",
  "availability",
  "reliability",
  "consistency",
  "security",
  "disaster_recovery",
  "observability",
  "cost",
  "data_retention",
  "deployment",
  "technology",
  "team",
  "regulatory",
  "other",
] as const;

export const RequirementSchema = z.strictObject({
  /** `REQ-001`, stable within one specification. */
  id: IdSchema,
  description: Text,
  category: z.enum(REQUIREMENT_CATEGORIES),
  kind: z.enum(["functional", "non_functional", "constraint"]),
  priority: z.enum(["must", "should", "could"]),
  /** Quoted or closely paraphrased text from the user's input; empty only when inferred. */
  sourceText: z.string().check(z.maxLength(ASSISTANT_LIMITS.maxText)),
  confidence: ConfidenceSchema,
  /** `explicit` = the user said it; `inferred` = the assistant concluded it (must link an assumption). */
  origin: z.enum(["explicit", "inferred"]),
  dependsOn: IdList,
  openQuestions: TextList,
});

export const AssumptionSchema = z.strictObject({
  id: IdSchema, // ASM-001
  text: Text,
  requirementIds: IdList,
  /** The user accepts, edits (text changes, status `modified`) or rejects each assumption. */
  status: z.enum(["proposed", "accepted", "modified", "rejected"]),
});

export const RequirementGapSchema = z.strictObject({
  id: IdSchema, // GAP-001
  question: Text,
  whyItMatters: Text,
  /** Assumption used when the user does not answer; answering is optional. */
  defaultAssumptionId: z.optional(IdSchema),
});

export const REQUIREMENTS_SCHEMA = "archflow.requirements/1";
export const RequirementsSpecSchema = z.strictObject({
  schema: z.literal(REQUIREMENTS_SCHEMA),
  title: Short,
  summary: Text,
  requirements: z.array(RequirementSchema).check(z.maxLength(ASSISTANT_LIMITS.maxRequirements)),
  assumptions: z.array(AssumptionSchema).check(z.maxLength(ASSISTANT_LIMITS.maxAssumptions)),
  gaps: z.array(RequirementGapSchema).check(z.maxLength(10)),
  conflicts: z.array(Text).check(z.maxLength(10)),
});
export type Requirement = z.infer<typeof RequirementSchema>;
export type Assumption = z.infer<typeof AssumptionSchema>;
export type RequirementGap = z.infer<typeof RequirementGapSchema>;
export type RequirementsSpec = z.infer<typeof RequirementsSpecSchema>;

// --- architecture proposal ---------------------------------------------------------------------

export const ARCHITECTURE_STYLES = [
  "monolith",
  "modular_monolith",
  "microservices",
  "event_driven",
  "three_tier",
  "serverless",
  "hybrid",
  "cloud_native",
] as const;
export const RELATION_INTERACTIONS = [
  "sync_request",
  "async_message",
  "event",
  "data_flow",
  "replication",
] as const;

export const ProposedComponentSchema = z.strictObject({
  id: IdSchema,
  label: Short,
  kind: z.enum(NODE_KINDS),
  technology: z.optional(Short),
  responsibility: Text,
  /** Boundary id (see `boundaries`). */
  boundaryId: z.optional(IdSchema),
  requirementIds: IdList,
  rationale: Text,
  /** AWS service id from the catalogue, e.g. `aws.rds` (canonical `node.service`). */
  service: z.optional(ServiceIdSchema),
  /** Small plain-string configuration, e.g. `{"multiAz": "true"}` (canonical `node.config`). */
  config: z.optional(ConfigSchema),
});
export const ProposedRelationshipSchema = z.strictObject({
  id: IdSchema,
  from: IdSchema,
  to: IdSchema,
  label: z.optional(Short),
  protocol: z.optional(Short),
  interaction: z.enum(RELATION_INTERACTIONS),
  rationale: z.optional(Text),
  /** Numbered traffic step, 1..99 (canonical `edge.step`). */
  step: z.optional(StepSchema),
});
/** A boundary of a proposal. `kind` makes it a typed AWS container (canonical `group.kind`). */
export const ProposedBoundarySchema = z.strictObject({
  id: IdSchema,
  label: Short,
  parentId: z.optional(IdSchema),
  kind: z.optional(z.enum(GROUP_KINDS)),
});
/** Boundaries per proposal: room for Cloud, Region, VPC and three AZs with three subnet tiers. */
export const MAX_PROPOSAL_BOUNDARIES = 40;
export const FlowDescriptionSchema = z.strictObject({
  id: IdSchema,
  name: Short,
  kind: z.enum(["request", "data", "event"]),
  /** Ordered relationship ids. */
  relationshipIds: IdList,
  description: Text,
});
export const CoverageSchema = z.strictObject({
  requirementId: IdSchema,
  status: z.enum(["covered", "partial", "not_covered"]),
  componentIds: IdList,
  note: z.optional(Text),
});
export const RatingSchema = z.strictObject({
  rating: z.enum(["low", "medium", "high"]),
  note: Text,
});
export const TRADEOFF_CRITERIA = [
  "complexity",
  "scalability",
  "availability",
  "performance",
  "consistency",
  "maintainability",
  "development_speed",
  "operational_overhead",
  "infrastructure_cost",
  "team_suitability",
] as const;

export const ARCHITECTURE_SCHEMA = "archflow.architecture/1";
export const ArchitectureProposalSchema = z.strictObject({
  schema: z.literal(ARCHITECTURE_SCHEMA),
  id: IdSchema, // ALT-A ...
  name: Short,
  style: z.enum(ARCHITECTURE_STYLES),
  overview: Text,
  styleRationale: Text,
  boundaries: z.array(ProposedBoundarySchema).check(z.maxLength(MAX_PROPOSAL_BOUNDARIES)),
  components: z.array(ProposedComponentSchema).check(z.maxLength(ASSISTANT_LIMITS.maxComponents)),
  relationships: z
    .array(ProposedRelationshipSchema)
    .check(z.maxLength(ASSISTANT_LIMITS.maxRelationships)),
  flows: z.array(FlowDescriptionSchema).check(z.maxLength(8)),
  coverage: z.array(CoverageSchema).check(z.maxLength(ASSISTANT_LIMITS.maxRequirements)),
  assumptions: TextList,
  limitations: TextList,
  advantages: TextList,
  disadvantages: TextList,
  costDrivers: TextList,
  /** Qualitative only; exact cost or performance numbers need evidence the user supplied. */
  tradeoffs: z.strictObject({
    complexity: z.optional(RatingSchema),
    scalability: z.optional(RatingSchema),
    availability: z.optional(RatingSchema),
    performance: z.optional(RatingSchema),
    consistency: z.optional(RatingSchema),
    maintainability: z.optional(RatingSchema),
    development_speed: z.optional(RatingSchema),
    operational_overhead: z.optional(RatingSchema),
    infrastructure_cost: z.optional(RatingSchema),
    team_suitability: z.optional(RatingSchema),
  }),
  scalability: Text,
  reliability: Text,
  security: Text,
  operationalComplexity: Text,
  dataStorage: Text,
  communication: Text,
});
export type ArchitectureProposal = z.infer<typeof ArchitectureProposalSchema>;
export type ProposedComponent = z.infer<typeof ProposedComponentSchema>;
export type ProposedRelationship = z.infer<typeof ProposedRelationshipSchema>;
export type ProposedBoundary = z.infer<typeof ProposedBoundarySchema>;

export const ALTERNATIVES_SCHEMA = "archflow.alternatives/1";
export const AlternativeSetSchema = z.strictObject({
  schema: z.literal(ALTERNATIVES_SCHEMA),
  alternatives: z.array(ArchitectureProposalSchema).check(z.minLength(1), z.maxLength(3)),
  recommendation: z.strictObject({
    alternativeId: IdSchema,
    why: Text,
    sacrifices: Text,
    keyAssumptions: TextList,
    betterAlternativeWhen: TextList,
  }),
});
export type AlternativeSet = z.infer<typeof AlternativeSetSchema>;

// --- decisions (ADR) ---------------------------------------------------------------------------

export const ADR_STATUSES = ["proposed", "accepted", "rejected", "superseded"] as const;
export const ADR_SCHEMA = "archflow.adr/1";
export const AdrSchema = z.strictObject({
  id: IdSchema, // ADR-001
  title: Short,
  status: z.enum(ADR_STATUSES),
  supersededBy: z.optional(IdSchema),
  context: Text,
  problem: Text,
  decision: Text,
  alternatives: z
    .array(z.strictObject({ name: Short, pros: TextList, cons: TextList }))
    .check(z.maxLength(6)),
  consequences: TextList,
  assumptions: TextList,
  requirementIds: IdList,
  componentIds: IdList,
  relationshipIds: IdList,
});
export const AdrSetSchema = z.strictObject({
  schema: z.literal(ADR_SCHEMA),
  adrs: z.array(AdrSchema).check(z.maxLength(ASSISTANT_LIMITS.maxAdrs)),
});
export type Adr = z.infer<typeof AdrSchema>;
export type AdrSet = z.infer<typeof AdrSetSchema>;

// --- change proposals --------------------------------------------------------------------------

const OpBase = {
  /** Unique within the proposal; the user approves or rejects per operation. */
  opId: IdSchema,
  reason: Text,
  requirementIds: IdList,
  adrIds: IdList,
  benefit: z.optional(Text),
  risk: z.optional(Text),
};
export const CHANGE_NODE_FIELDS = z.strictObject({
  label: z.optional(Short),
  subtitle: z.optional(Short),
  kind: z.optional(z.enum(NODE_KINDS)),
  groupId: z.optional(IdSchema),
  service: z.optional(ServiceIdSchema),
  config: z.optional(ConfigSchema),
});
export const ChangeOperationSchema = z.discriminatedUnion("op", [
  z.strictObject({
    ...OpBase,
    op: z.literal("add_node"),
    node: z.strictObject({
      id: IdSchema,
      label: Short,
      kind: z.enum(NODE_KINDS),
      subtitle: z.optional(Short),
      groupId: z.optional(IdSchema),
      service: z.optional(ServiceIdSchema),
      config: z.optional(ConfigSchema),
    }),
  }),
  z.strictObject({
    ...OpBase,
    op: z.literal("update_node"),
    id: IdSchema,
    set: CHANGE_NODE_FIELDS,
  }),
  z.strictObject({ ...OpBase, op: z.literal("remove_node"), id: IdSchema }),
  z.strictObject({
    ...OpBase,
    op: z.literal("add_edge"),
    edge: z.strictObject({
      id: IdSchema,
      from: IdSchema,
      to: IdSchema,
      label: z.optional(Short),
      interaction: z.optional(z.enum(RELATION_INTERACTIONS)),
      step: z.optional(StepSchema),
    }),
  }),
  z.strictObject({
    ...OpBase,
    op: z.literal("update_edge"),
    id: IdSchema,
    set: z.strictObject({
      label: z.optional(Short),
      from: z.optional(IdSchema),
      to: z.optional(IdSchema),
      interaction: z.optional(z.enum(RELATION_INTERACTIONS)),
      step: z.optional(StepSchema),
    }),
  }),
  z.strictObject({ ...OpBase, op: z.literal("remove_edge"), id: IdSchema }),
  z.strictObject({
    ...OpBase,
    op: z.literal("add_group"),
    group: z.strictObject({
      id: IdSchema,
      label: Short,
      parentId: z.optional(IdSchema),
      kind: z.optional(z.enum(GROUP_KINDS)),
    }),
  }),
]);

export const CHANGE_SCHEMA = "archflow.change/1";
export const ChangeProposalSchema = z.strictObject({
  schema: z.literal(CHANGE_SCHEMA),
  id: IdSchema,
  summary: Text,
  /** Set instead of operations when the instruction is ambiguous: ONE targeted question. */
  clarification: z.optional(Text),
  operations: z.array(ChangeOperationSchema).check(z.maxLength(ASSISTANT_LIMITS.maxOperations)),
  expectedBenefits: TextList,
  risks: TextList,
});
export type ChangeOperation = z.infer<typeof ChangeOperationSchema>;
export type ChangeProposal = z.infer<typeof ChangeProposalSchema>;
/** A proposal bound to the document it was made against (set by the app, never by the model). */
export interface BoundChangeProposal extends ChangeProposal {
  baseFingerprint: string;
}

// --- review ------------------------------------------------------------------------------------

export const REVIEW_CATEGORIES = [
  "structure",
  "scalability",
  "reliability",
  "performance",
  "security",
  "operations",
  "data",
] as const;
export const REVIEW_SCHEMA = "archflow.review/1";
export const AiObservationSchema = z.strictObject({
  id: IdSchema,
  severity: z.enum(["error", "warning", "info"]),
  category: z.enum(REVIEW_CATEGORIES),
  title: Short,
  componentIds: IdList,
  relationshipIds: IdList,
  evidence: z.array(Text).check(z.maxLength(6)),
  explanation: Text,
  expectedBenefit: Text,
  drawbacks: Text,
  suggestedChange: Text,
  confidence: ConfidenceSchema,
  requirementIds: IdList,
  /** `inferred` = a conclusion beyond what the diagram states. */
  basis: z.enum(["observed", "inferred"]),
});
export const AiReviewSchema = z.strictObject({
  schema: z.literal(REVIEW_SCHEMA),
  summary: Text,
  observations: z
    .array(AiObservationSchema)
    .check(z.maxLength(ASSISTANT_LIMITS.maxRecommendations)),
});
export type AiObservation = z.infer<typeof AiObservationSchema>;
export type AiReview = z.infer<typeof AiReviewSchema>;

/** One merged, prioritised list item: deterministic rules (Phase 4) and AI observations, labelled. */
export interface Recommendation {
  id: string;
  origin: "deterministic_rule" | "ai_observation" | "ai_inferred";
  ruleFindingId?: string;
  severity: "error" | "warning" | "info";
  category: string;
  title: string;
  componentIds: string[];
  relationshipIds: string[];
  evidence: string[];
  explanation: string;
  expectedBenefit?: string;
  drawbacks?: string;
  suggestedChange?: string;
  confidence: "high" | "medium" | "low";
  requirementIds: string[];
}

// --- chat --------------------------------------------------------------------------------------

export const CHAT_SCHEMA = "archflow.chat/1";
export const ChatReplySchema = z.strictObject({
  schema: z.literal(CHAT_SCHEMA),
  answer: z.string().check(z.maxLength(2000)),
  /** Ids from the supplied context only; unknown ids are dropped by the app. */
  componentIds: IdList,
  relationshipIds: IdList,
  requirementIds: IdList,
  adrIds: IdList,
  basis: z.enum(["source", "inferred", "general"]),
  /** True when the user is asking to modify the architecture; the app then runs `change`. */
  wantsChange: z.boolean(),
  followUps: z.array(Short).check(z.maxLength(3)),
});
export type ChatReply = z.infer<typeof ChatReplySchema>;

// --- workflows ---------------------------------------------------------------------------------

export const ASSISTANT_WORKFLOWS = [
  "requirements",
  "architecture",
  "alternatives",
  "decisions",
  "review",
  "change",
  "chat",
] as const;
export type AssistantWorkflow = (typeof ASSISTANT_WORKFLOWS)[number];
/** Endpoint: `POST /api/assistant` with `{ "workflow": ..., "input": {...} }`. */
export const ASSISTANT_ENDPOINT = "/api/assistant";

// --- bounded context sent to the server --------------------------------------------------------

/**
 * Built in the browser by `buildAssistantContext`; bounded, ids from the document, likely
 * credentials redacted (best-effort, `redactSecretText`).
 */
export const ASSISTANT_CONTEXT_LIMITS = {
  maxBodyBytes: 48 * 1024,
  maxComponents: 120,
  maxRelationships: 250,
} as const;
export const AssistantContextSchema = z.strictObject({
  documentName: z.string().check(z.maxLength(200)),
  fingerprint: z.string().check(z.maxLength(64)),
  components: z
    .array(
      z.strictObject({
        id: IdSchema,
        label: z.string().check(z.maxLength(200)),
        kind: z.enum(NODE_KINDS),
        technology: z.optional(z.string().check(z.maxLength(100))),
        boundaryId: z.optional(IdSchema),
        service: z.optional(ServiceIdSchema),
      }),
    )
    .check(z.maxLength(ASSISTANT_CONTEXT_LIMITS.maxComponents)),
  relationships: z
    .array(
      z.strictObject({
        id: IdSchema,
        from: IdSchema,
        to: IdSchema,
        label: z.optional(z.string().check(z.maxLength(200))),
        interaction: z.optional(z.string().check(z.maxLength(40))),
      }),
    )
    .check(z.maxLength(ASSISTANT_CONTEXT_LIMITS.maxRelationships)),
  boundaries: z
    .array(
      z.strictObject({
        id: IdSchema,
        label: z.string().check(z.maxLength(200)),
        /** Typed containers only (AWS diagrams): kind and parent, so the hierarchy is visible. */
        kind: z.optional(z.enum(GROUP_KINDS)),
        parentId: z.optional(IdSchema),
      }),
    )
    .check(z.maxLength(50)),
  selected: z.optional(
    z.strictObject({ componentId: z.optional(IdSchema), relationshipId: z.optional(IdSchema) }),
  ),
  requirements: z.optional(
    z
      .array(
        z.strictObject({
          id: IdSchema,
          description: z.string().check(z.maxLength(300)),
          priority: z.enum(["must", "should", "could"]),
        }),
      )
      .check(z.maxLength(ASSISTANT_LIMITS.maxRequirements)),
  ),
  adrs: z.optional(
    z
      .array(
        z.strictObject({
          id: IdSchema,
          title: z.string().check(z.maxLength(160)),
          status: z.enum(ADR_STATUSES),
          decision: z.string().check(z.maxLength(300)),
        }),
      )
      .check(z.maxLength(ASSISTANT_LIMITS.maxAdrs)),
  ),
  /** Phase 4 deterministic findings (id, severity, title, affected ids). */
  findings: z.optional(
    z
      .array(
        z.strictObject({
          id: z.string().check(z.maxLength(200)),
          severity: z.enum(["error", "warning", "info"]),
          title: z.string().check(z.maxLength(200)),
          nodeIds: IdList,
        }),
      )
      .check(z.maxLength(40)),
  ),
  patterns: z.optional(z.array(z.string().check(z.maxLength(60))).check(z.maxLength(20))),
  lastProposalSummary: z.optional(z.string().check(z.maxLength(400))),
});
export type AssistantContext = z.infer<typeof AssistantContextSchema>;

/** Server request inputs per workflow (the server validates the exact shape with Zod). */
export interface AssistantInputs {
  requirements: { text: string; existing?: RequirementsSpec };
  architecture: { spec: RequirementsSpec; preferredStyle?: (typeof ARCHITECTURE_STYLES)[number] };
  alternatives: { spec: RequirementsSpec; count?: 2 | 3 };
  decisions: { spec?: RequirementsSpec; context: AssistantContext; topics?: string[] };
  review: { context: AssistantContext };
  change: { instruction: string; context: AssistantContext };
  chat: {
    question: string;
    history: { role: "user" | "assistant"; text: string }[];
    context: AssistantContext;
  };
}
