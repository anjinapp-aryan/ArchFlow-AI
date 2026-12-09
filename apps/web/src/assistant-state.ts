import type {
  Adr,
  AiReview,
  AlternativeSet,
  ArchitectureProposal,
  BoundChangeProposal,
  ChatReply,
  Recommendation,
  RequirementsSpec,
} from "@archflow/architecture-intelligence";

/**
 * Assistant session state (Phase 5). It lives in memory only: nothing is written to storage.
 * The only way to keep it is the explicit "Save assistant data" download (`exportAssistantJson`).
 * Pure data and functions, unit tested in Node.
 */

export const STAGES = [
  "requirements",
  "architecture",
  "alternatives",
  "decisions",
  "review",
  "changes",
  "chat",
] as const;
export type Stage = (typeof STAGES)[number];

export const STAGE_LABEL: Record<Stage, string> = {
  requirements: "Requirements",
  architecture: "Architecture",
  alternatives: "Alternatives",
  decisions: "Decisions",
  review: "Review",
  changes: "Changes",
  chat: "Chat",
};

export type Severity = "error" | "warning" | "info";

export interface ChatTurn {
  role: "user" | "assistant";
  text: string;
  /** Sanitized reply of an assistant turn (evidence chips, change offer). */
  reply?: ChatReply;
}

export interface ChangeSession {
  proposal: BoundChangeProposal;
  /** Operation ids the user has ticked; only these are applied. */
  approved: string[];
  status: "pending" | "applied" | "rejected";
  /** Notes from sanitizing (ids dropped, ...). */
  issues: string[];
}

export interface AssistantState {
  requirementsText: string;
  spec: RequirementsSpec | undefined;
  specIssues: string[];
  /** Gap ids the user has dealt with (answered via an assumption or default). */
  resolvedGaps: string[];
  proposal: ArchitectureProposal | undefined;
  proposalIssues: string[];
  alternatives: AlternativeSet | undefined;
  alternativeIssues: string[];
  selectedAlternativeId: string | undefined;
  adrs: Adr[];
  adrIssues: string[];
  aiReview: AiReview | undefined;
  recommendations: Recommendation[] | undefined;
  severities: Severity[];
  instruction: string;
  change: ChangeSession | undefined;
  chat: ChatTurn[];
  /** Unsent text of the chat box (kept across re-renders). */
  chatDraft: string;
  selected: { componentId?: string; relationshipId?: string };
  /** Short description of the last architecture/change, sent to the chat as context. */
  lastProposalSummary: string;
}

export function emptyState(): AssistantState {
  return {
    requirementsText: "",
    spec: undefined,
    specIssues: [],
    resolvedGaps: [],
    proposal: undefined,
    proposalIssues: [],
    alternatives: undefined,
    alternativeIssues: [],
    selectedAlternativeId: undefined,
    adrs: [],
    adrIssues: [],
    aiReview: undefined,
    recommendations: undefined,
    severities: ["error", "warning", "info"],
    instruction: "",
    change: undefined,
    chat: [],
    chatDraft: "",
    selected: {},
    lastProposalSummary: "",
  };
}

// --- requirements helpers -----------------------------------------------------------------------

/** Assumptions still waiting for a decision. */
export const proposedAssumptions = (spec: RequirementsSpec): number =>
  spec.assumptions.filter((a) => a.status === "proposed").length;

/** An architecture can be generated from a specification with at least one live requirement. */
export function architectureBlocked(spec: RequirementsSpec | undefined): string | undefined {
  if (!spec) return "Extract requirements first (stage 1).";
  if (!spec.requirements.length) return "The specification has no requirements.";
  return undefined;
}

/** Gaps not yet answered. */
export const openGaps = (spec: RequirementsSpec, resolved: readonly string[]) =>
  spec.gaps.filter((g) => !resolved.includes(g.id));

// --- change helpers -----------------------------------------------------------------------------

export function newChangeSession(proposal: BoundChangeProposal, issues: string[]): ChangeSession {
  return {
    proposal,
    approved: proposal.operations.map((o) => o.opId),
    status: "pending",
    issues,
  };
}

export function toggleApproved(approved: readonly string[], opId: string): string[] {
  return approved.includes(opId) ? approved.filter((x) => x !== opId) : [...approved, opId];
}

// --- chat ---------------------------------------------------------------------------------------

export const CHAT_HISTORY_SENT = 8;
export const CHAT_KEEP = 40;
const TURN_CHARS = 600;

/** The bounded history sent with a question: the last turns, each shortened. */
export function chatHistoryForRequest(
  chat: readonly ChatTurn[],
): { role: "user" | "assistant"; text: string }[] {
  return chat
    .filter((t) => t.text.trim().length > 0)
    .slice(-CHAT_HISTORY_SENT)
    .map((t) => ({ role: t.role, text: t.text.slice(0, TURN_CHARS) }));
}

export function pushChat(chat: readonly ChatTurn[], turn: ChatTurn): ChatTurn[] {
  return [...chat, turn].slice(-CHAT_KEEP);
}

// --- review -------------------------------------------------------------------------------------

export function filterRecommendations(
  list: readonly Recommendation[],
  severities: readonly Severity[],
): Recommendation[] {
  return list.filter((r) => severities.includes(r.severity));
}

export const ORIGIN_LABEL: Record<Recommendation["origin"], string> = {
  deterministic_rule: "Rule",
  ai_observation: "AI",
  ai_inferred: "Inferred",
};

/** An instruction that asks the change workflow to fix `r`. */
export function fixInstruction(r: Recommendation): string {
  const what = r.suggestedChange?.trim() || r.title;
  return `Fix this review finding: ${r.title}. ${what}`.slice(0, 1000);
}

// --- document history (one undo stack for assistant-applied and generated documents) -------------

/** A bounded stack of snapshots; the owner decides what a snapshot holds. */
export class History<T> {
  private readonly items: { label: string; value: T }[] = [];
  constructor(private readonly max = 20) {}
  push(label: string, value: T): void {
    this.items.push({ label, value });
    if (this.items.length > this.max) this.items.shift();
  }
  peek(): { label: string; value: T } | undefined {
    return this.items[this.items.length - 1];
  }
  pop(): { label: string; value: T } | undefined {
    return this.items.pop();
  }
  get size(): number {
    return this.items.length;
  }
  clear(): void {
    this.items.length = 0;
  }
}

// --- export -------------------------------------------------------------------------------------

export const ASSISTANT_EXPORT_SCHEMA = "archflow.assistant-export/1";

/** Everything worth keeping from a session, as one JSON document the user downloads. */
export function exportAssistantJson(state: AssistantState, documentName: string): string {
  const out = {
    schema: ASSISTANT_EXPORT_SCHEMA,
    document: documentName,
    requirements: state.spec ?? null,
    architecture: state.proposal ?? null,
    alternatives: state.alternatives ?? null,
    selectedAlternativeId: state.selectedAlternativeId ?? null,
    adrs: state.adrs,
    review: state.recommendations ?? null,
  };
  return JSON.stringify(out, null, 2) + "\n";
}

export function hasAnythingToExport(state: AssistantState): boolean {
  return Boolean(
    state.spec ||
    state.proposal ||
    state.alternatives ||
    state.adrs.length ||
    state.recommendations?.length,
  );
}
