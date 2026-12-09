import type {
  AdrSet,
  AiReview,
  AlternativeSet,
  ArchitectureProposal,
  AssistantContext,
  ChangeProposal,
  ChatReply,
  RequirementsSpec,
} from "@archflow/architecture-intelligence";

/** Shared assistant fixtures: a small shop, valid replies for every workflow. Mocked providers only. */

export const USER_TEXT =
  "Customers place orders online and the shop must stay available during sales. A small team runs it.";

export const SPEC: RequirementsSpec = {
  schema: "archflow.requirements/1",
  title: "Online shop",
  summary: "Customers order online; the shop has to stay up during sales.",
  requirements: [
    {
      id: "REQ-001",
      description: "Customers can place orders online.",
      category: "functional",
      kind: "functional",
      priority: "must",
      sourceText: "Customers place orders online",
      confidence: "high",
      origin: "explicit",
      dependsOn: [],
      openQuestions: [],
    },
    {
      id: "REQ-002",
      description: "The shop stays available during sales.",
      category: "availability",
      kind: "non_functional",
      priority: "must",
      sourceText: "the shop must stay available during sales",
      confidence: "medium",
      origin: "explicit",
      dependsOn: [],
      openQuestions: ["What availability target is expected?"],
    },
    {
      id: "REQ-003",
      description: "Orders are not lost when a server restarts.",
      category: "reliability",
      kind: "non_functional",
      priority: "should",
      sourceText: "",
      confidence: "medium",
      origin: "inferred",
      dependsOn: ["REQ-001"],
      openQuestions: [],
    },
  ],
  assumptions: [
    {
      id: "ASM-001",
      text: "Orders must be stored durably.",
      requirementIds: ["REQ-003"],
      status: "proposed",
    },
  ],
  gaps: [
    {
      id: "GAP-001",
      question: "How many orders per day are expected?",
      whyItMatters: "It decides whether one database is enough.",
      defaultAssumptionId: "ASM-001",
    },
  ],
  conflicts: [],
};

export const CONTEXT: AssistantContext = {
  documentName: "Shop",
  fingerprint: "abc123",
  components: [
    { id: "web", label: "Web", kind: "client" },
    { id: "api", label: "Orders API", kind: "service", technology: "Node" },
    { id: "db", label: "Orders DB", kind: "db" },
  ],
  relationships: [
    { id: "e1", from: "web", to: "api", interaction: "sync_request" },
    { id: "e2", from: "api", to: "db", interaction: "sync_request" },
  ],
  boundaries: [{ id: "b1", label: "Backend" }],
  requirements: [{ id: "REQ-001", description: "Customers can place orders.", priority: "must" }],
  adrs: [
    { id: "ADR-001", title: "Use one database", status: "accepted", decision: "One Postgres." },
  ],
};

const rating = (rating: "low" | "medium" | "high", note: string) => ({ rating, note });

export function proposal(
  id: string,
  style: ArchitectureProposal["style"],
  labels: string[],
): ArchitectureProposal {
  const comps = labels.map((label, i) => ({
    id: `c${i + 1}`,
    label,
    kind:
      i === 0
        ? ("client" as const)
        : i === labels.length - 1
          ? ("db" as const)
          : ("service" as const),
    responsibility: `${label} does its part of ordering.`,
    requirementIds: ["REQ-001"],
    rationale: "Needed to take and store orders.",
  }));
  return {
    schema: "archflow.architecture/1",
    id,
    name: `${style} shop`,
    style,
    overview: "Customers order through a web front end.",
    styleRationale: "Fits a small team and a modest feature set.",
    boundaries: [],
    components: comps,
    relationships: comps.slice(1).map((c, i) => ({
      id: `r${i + 1}`,
      from: comps[i]!.id,
      to: c.id,
      interaction: "sync_request" as const,
    })),
    flows: [],
    coverage: [
      { requirementId: "REQ-001", status: "covered", componentIds: comps.map((c) => c.id) },
    ],
    assumptions: ["Traffic stays moderate."],
    limitations: ["Scaling needs more work later."],
    advantages: ["Simple to run."],
    disadvantages: ["Less independent scaling."],
    costDrivers: ["Database hosting."],
    tradeoffs: {
      complexity: rating("low", "Few moving parts."),
      scalability: rating("medium", "Vertical first."),
    },
    scalability: "Scale the application and database separately when needed.",
    reliability: "Single database is a point of failure unless replicated.",
    security: "TLS between tiers.",
    operationalComplexity: "Low.",
    dataStorage: "One relational database.",
    communication: "Synchronous HTTP.",
  };
}

export const PROPOSAL = proposal("ALT-A", "three_tier", ["Web", "Orders API", "Orders DB"]);

export const ALTERNATIVES: AlternativeSet = {
  schema: "archflow.alternatives/1",
  alternatives: [
    proposal("ALT-A", "modular_monolith", ["Web", "Shop app", "Shop DB"]),
    proposal("ALT-B", "event_driven", [
      "Web",
      "Order API",
      "Order queue",
      "Order worker",
      "Order store",
    ]),
  ],
  recommendation: {
    alternativeId: "ALT-A",
    why: "A small team gets availability with the least operational cost.",
    sacrifices: "Independent scaling of order processing.",
    keyAssumptions: ["Traffic stays moderate."],
    betterAlternativeWhen: ["Order volume grows far beyond one database."],
  },
};

export const ADRS: AdrSet = {
  schema: "archflow.adr/1",
  adrs: [
    {
      id: "ADR-001",
      title: "One relational database",
      status: "proposed",
      context: "The diagram stores orders in one database.",
      problem: "Where should orders live?",
      decision: "Keep orders in one relational database.",
      alternatives: [{ name: "Document store", pros: ["Flexible"], cons: ["Weaker joins"] }],
      consequences: ["Simple operations", "Single point of failure without replication"],
      assumptions: ["The reason was not stated in the diagram."],
      requirementIds: ["REQ-001"],
      componentIds: ["db"],
      relationshipIds: ["e2"],
    },
  ],
};

export const REVIEW: AiReview = {
  schema: "archflow.review/1",
  summary: "The database is a single point of failure.",
  observations: [
    {
      id: "OBS-001",
      severity: "warning",
      category: "reliability",
      title: "Single database",
      componentIds: ["db"],
      relationshipIds: ["e2"],
      evidence: ["Orders API connects to one Orders DB."],
      explanation: "No replica is shown.",
      expectedBenefit: "Survives a database failure.",
      drawbacks: "Adds replication to operate.",
      suggestedChange: "Add a replica.",
      confidence: "medium",
      requirementIds: ["REQ-001"],
      basis: "observed",
    },
  ],
};

export const CHANGE: ChangeProposal = {
  schema: "archflow.change/1",
  id: "CHG-001",
  summary: "Add a cache between the API and the database.",
  operations: [
    {
      op: "add_node",
      opId: "op1",
      reason: "Reduce database reads.",
      requirementIds: ["REQ-001"],
      adrIds: [],
      node: { id: "cache", label: "Cache", kind: "cache" },
    },
    {
      op: "add_edge",
      opId: "op2",
      reason: "The API reads through the cache.",
      requirementIds: [],
      adrIds: [],
      edge: { id: "e3", from: "api", to: "cache", interaction: "sync_request" },
    },
  ],
  expectedBenefits: ["Fewer database reads."],
  risks: ["Stale data."],
};

export const CHAT: ChatReply = {
  schema: "archflow.chat/1",
  answer: "The web client calls the Orders API, which stores orders in the Orders DB.",
  componentIds: ["web", "api", "db"],
  relationshipIds: ["e1", "e2"],
  requirementIds: [],
  adrIds: [],
  basis: "source",
  wantsChange: false,
  followUps: ["What happens if the database is down?"],
};

export type Workflow =
  "requirements" | "architecture" | "alternatives" | "decisions" | "review" | "change" | "chat";

/** A valid request input and a valid reply for each workflow. */
export const CASES: Record<Workflow, { input: Record<string, unknown>; reply: unknown }> = {
  requirements: { input: { text: USER_TEXT }, reply: SPEC },
  architecture: { input: { spec: SPEC }, reply: PROPOSAL },
  alternatives: { input: { spec: SPEC, count: 2 }, reply: ALTERNATIVES },
  decisions: { input: { spec: SPEC, context: CONTEXT }, reply: ADRS },
  review: { input: { context: CONTEXT }, reply: REVIEW },
  change: {
    input: { instruction: "Add a cache in front of the database", context: CONTEXT },
    reply: CHANGE,
  },
  chat: { input: { question: "How do orders flow?", history: [], context: CONTEXT }, reply: CHAT },
};

export const requestBody = (workflow: Workflow, input?: Record<string, unknown>): string =>
  JSON.stringify({ workflow, input: input ?? CASES[workflow].input });
