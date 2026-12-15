import {
  AdrSchema,
  AiReviewSchema,
  AlternativeSetSchema,
  ArchitectureProposalSchema,
  ChangeProposalSchema,
  ChatReplySchema,
  RequirementsSpecSchema,
  type BoundChangeProposal,
  type Recommendation,
} from "@archflow/architecture-intelligence";
import type { ArtifactKind, ProposalEntry, ProposalState } from "@archflow/workspace";
import {
  CHAT_KEEP,
  emptyState,
  type AssistantState,
  type ChangeSession,
  type ChatTurn,
  type Severity,
} from "./assistant-state.ts";

/**
 * Adapter between the Assistant tab's in-memory state (`AssistantUi.state`) and the project's
 * stored artifacts (Phase 6). Pure functions, unit tested in Node.
 *
 * Saving splits the state into typed artifact payloads (plain JSON, `undefined` dropped). Loading
 * is defensive: payloads may come from an imported bundle, so every value is checked against the
 * same closed schemas the assistant uses for server replies; anything that does not pass is
 * left out (the stage then simply starts empty) instead of reaching the renderers.
 */

/** Artifact kinds the assistant state is split into. */
export const ASSISTANT_KINDS = [
  "requirements",
  "adrs",
  "alternatives",
  "ai-conversation",
  "assistant-state",
] as const satisfies readonly ArtifactKind[];
export type AssistantKind = (typeof ASSISTANT_KINDS)[number];

export type ArtifactPayloads = Partial<Record<ArtifactKind, Record<string, unknown>>>;

const MAX_MESSAGE = 20_000;

/** Plain JSON copy: drops `undefined`, functions and class prototypes. */
export const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v ?? null)) as T;

/** The assistant state as artifact payloads (one per kind). */
export function assistantPayloads(
  s: AssistantState,
): Record<AssistantKind, Record<string, unknown>> {
  return {
    requirements: plain({
      // `requirements` at the top so that version comparison can pair entries
      requirements: s.spec?.requirements ?? [],
      spec: s.spec ?? null,
      text: s.requirementsText,
      specIssues: s.specIssues,
      resolvedGaps: s.resolvedGaps,
    }),
    adrs: plain({ adrs: s.adrs, adrIssues: s.adrIssues }),
    alternatives: plain({
      alternatives: s.alternatives ?? null,
      alternativeIssues: s.alternativeIssues,
      selectedAlternativeId: s.selectedAlternativeId ?? null,
    }),
    "ai-conversation": plain({
      messages: s.chat.slice(-CHAT_KEEP).map((t) => ({
        role: t.role,
        text: t.text.slice(0, MAX_MESSAGE),
        ...(t.reply ? { reply: t.reply } : {}),
      })),
    }),
    "assistant-state": plain({
      proposal: s.proposal ?? null,
      proposalIssues: s.proposalIssues,
      aiReview: s.aiReview ?? null,
      recommendations: s.recommendations ?? null,
      severities: s.severities,
      instruction: s.instruction,
      chatDraft: s.chatDraft,
      selected: s.selected,
      lastProposalSummary: s.lastProposalSummary,
    }),
  };
}

/** Requirements and ADRs as captured with a version (for version comparison). */
export function versionArtifacts(s: AssistantState): { requirements?: unknown; adrs?: unknown } {
  return {
    ...(s.spec ? { requirements: plain({ requirements: s.spec.requirements }) } : {}),
    ...(s.adrs.length ? { adrs: plain({ adrs: s.adrs }) } : {}),
  };
}

// --- loading --------------------------------------------------------------------------------

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown, max = 500): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, max) : [];
const str = (v: unknown, max = 20_000): string => (typeof v === "string" ? v.slice(0, max) : "");

function parse<T>(
  schema: { safeParse(v: unknown): { success: boolean; data?: unknown } },
  v: unknown,
): T | undefined {
  if (v === null || v === undefined) return undefined;
  const r = schema.safeParse(v);
  return r.success ? (r.data as T) : undefined;
}

const SEVERITIES: readonly Severity[] = ["error", "warning", "info"];
const ORIGINS = ["deterministic_rule", "ai_observation", "ai_inferred"];
const CONFIDENCE = ["high", "medium", "low"];

function recommendation(v: unknown): Recommendation | undefined {
  if (!isObj(v)) return undefined;
  if (
    typeof v.id !== "string" ||
    typeof v.title !== "string" ||
    typeof v.category !== "string" ||
    typeof v.explanation !== "string" ||
    !SEVERITIES.includes(v.severity as Severity) ||
    !ORIGINS.includes(v.origin as string) ||
    !CONFIDENCE.includes(v.confidence as string)
  )
    return undefined;
  for (const k of ["componentIds", "relationshipIds", "evidence", "requirementIds"])
    if (!Array.isArray(v[k]) || (v[k] as unknown[]).some((x) => typeof x !== "string"))
      return undefined;
  for (const k of ["ruleFindingId", "expectedBenefit", "drawbacks", "suggestedChange"])
    if (v[k] !== undefined && typeof v[k] !== "string") return undefined;
  return v as unknown as Recommendation;
}

function chatTurn(v: unknown): ChatTurn | undefined {
  if (!isObj(v) || (v.role !== "user" && v.role !== "assistant") || typeof v.text !== "string")
    return undefined;
  const reply = parse<ChatTurn["reply"]>(ChatReplySchema, v.reply);
  return { role: v.role, text: v.text.slice(0, MAX_MESSAGE), ...(reply ? { reply } : {}) };
}

export function boundProposal(v: unknown): BoundChangeProposal | undefined {
  if (!isObj(v) || typeof v.baseFingerprint !== "string") return undefined;
  const { baseFingerprint, ...rest } = v;
  const p = parse<BoundChangeProposal>(ChangeProposalSchema, rest);
  return p ? { ...p, baseFingerprint: baseFingerprint as string } : undefined;
}

/**
 * Rebuild an assistant state from stored payloads (missing kinds stay empty). Only values that
 * pass the assistant's schemas are taken.
 */
export function stateFromPayloads(
  payloads: Partial<Record<ArtifactKind, unknown>>,
  proposals?: unknown,
): AssistantState {
  const s = emptyState();
  const req = payloads.requirements;
  if (isObj(req)) {
    s.spec = parse(RequirementsSpecSchema, req.spec);
    s.requirementsText = str(req.text);
    s.specIssues = strings(req.specIssues);
    s.resolvedGaps = strings(req.resolvedGaps);
  }
  const adrs = payloads.adrs;
  if (isObj(adrs) && Array.isArray(adrs.adrs)) {
    s.adrs = adrs.adrs
      .map((a) => parse<AssistantState["adrs"][number]>(AdrSchema, a))
      .filter((a): a is AssistantState["adrs"][number] => a !== undefined);
    s.adrIssues = strings(adrs.adrIssues);
  }
  const alt = payloads.alternatives;
  if (isObj(alt)) {
    s.alternatives = parse(AlternativeSetSchema, alt.alternatives);
    s.alternativeIssues = strings(alt.alternativeIssues);
    s.selectedAlternativeId =
      typeof alt.selectedAlternativeId === "string" ? alt.selectedAlternativeId : undefined;
  }
  const conv = payloads["ai-conversation"];
  if (isObj(conv) && Array.isArray(conv.messages)) {
    s.chat = conv.messages
      .map(chatTurn)
      .filter((t): t is ChatTurn => t !== undefined)
      .slice(-CHAT_KEEP);
  }
  const st = payloads["assistant-state"];
  if (isObj(st)) {
    s.proposal = parse(ArchitectureProposalSchema, st.proposal);
    s.proposalIssues = strings(st.proposalIssues);
    s.aiReview = parse(AiReviewSchema, st.aiReview);
    if (Array.isArray(st.recommendations)) {
      const recs = st.recommendations.map(recommendation);
      s.recommendations = recs.every((r) => r !== undefined)
        ? (recs as Recommendation[])
        : undefined;
    }
    const sev = strings(st.severities).filter((x): x is Severity =>
      SEVERITIES.includes(x as Severity),
    );
    if (Array.isArray(st.severities)) s.severities = sev;
    s.instruction = str(st.instruction, 4000);
    s.chatDraft = str(st.chatDraft, 4000);
    if (isObj(st.selected)) {
      const sel: AssistantState["selected"] = {};
      if (typeof st.selected.componentId === "string") sel.componentId = st.selected.componentId;
      if (typeof st.selected.relationshipId === "string")
        sel.relationshipId = st.selected.relationshipId;
      s.selected = sel;
    }
    s.lastProposalSummary = str(st.lastProposalSummary, 400);
  }
  const change = latestSession(proposals);
  if (change) s.change = change;
  return s;
}

/** Replace the contents of a live state object (the assistant keeps its reference). */
export function replaceState(target: AssistantState, next: AssistantState): void {
  for (const k of Object.keys(target) as Array<keyof AssistantState>) delete target[k];
  Object.assign(target, next);
}

// --- AI change proposals ----------------------------------------------------------------------

/** What an `ai-proposal` entry stores in its `proposal` field. */
export interface StoredProposal {
  proposal: BoundChangeProposal;
  approved: string[];
  issues: string[];
}

export const MAX_PROPOSALS = 50;

const STATE_OF: Record<ChangeSession["status"], ProposalState> = {
  pending: "pending",
  applied: "applied",
  rejected: "rejected",
};

const sameProposal = (a: BoundChangeProposal, b: BoundChangeProposal): boolean =>
  a.id === b.id && a.baseFingerprint === b.baseFingerprint && a.summary === b.summary;

/** An entry id usable as a version's `aiProposalId` (`[A-Za-z0-9_.:-]{1,64}`). */
export function entryId(proposalId: string, nowMs: number): string {
  const base = proposalId.replace(/[^A-Za-z0-9_.:-]+/g, "-").slice(0, 40) || "proposal";
  return `${base}.${nowMs.toString(36)}`;
}

/**
 * Bring the proposal ledger up to date with the assistant's current change session: add a new
 * entry for a new proposal (with the version it was made against), or update the approval state
 * of the known one. An entry already marked applied keeps its state and resulting version.
 */
export function syncProposals(
  entries: readonly ProposalEntry[],
  session: ChangeSession | undefined,
  ctx: { nowIso: string; nowMs: number; baseVersionId: string | null },
): { entries: ProposalEntry[]; current: ProposalEntry | undefined } {
  const list = [...entries];
  if (!session) return { entries: list, current: undefined };
  const stored: StoredProposal = plain({
    proposal: session.proposal,
    approved: session.approved,
    issues: session.issues,
  });
  const i = list.findIndex((e) => {
    const p = boundProposal((e.proposal as StoredProposal | undefined)?.proposal);
    return p !== undefined && sameProposal(p, session.proposal);
  });
  if (i < 0) {
    const entry: ProposalEntry = {
      id: entryId(session.proposal.id, ctx.nowMs),
      proposal: stored,
      baseVersionId: ctx.baseVersionId,
      state: STATE_OF[session.status],
      resultVersionId: null,
      createdAt: ctx.nowIso,
      decidedAt: session.status === "pending" ? null : ctx.nowIso,
    };
    list.push(entry);
    return { entries: list.slice(-MAX_PROPOSALS), current: entry };
  }
  const old = list[i]!;
  const state = old.state === "applied" ? "applied" : STATE_OF[session.status];
  const next: ProposalEntry = {
    ...old,
    proposal: stored,
    state,
    decidedAt: state === "pending" ? null : (old.decidedAt ?? ctx.nowIso),
  };
  list[i] = next;
  return { entries: list, current: next };
}

/** Mark an entry applied, linking the version that the application created. */
export function markApplied(
  entries: readonly ProposalEntry[],
  id: string,
  resultVersionId: string,
  nowIso: string,
): ProposalEntry[] {
  return entries.map((e) =>
    e.id === id ? { ...e, state: "applied", resultVersionId, decidedAt: nowIso } : e,
  );
}

/** Entries of a stored `ai-proposal` payload that look valid; others are dropped. */
export function proposalEntries(payload: unknown): ProposalEntry[] {
  if (!isObj(payload) || !Array.isArray(payload.entries)) return [];
  return payload.entries.filter(
    (e): e is ProposalEntry =>
      isObj(e) &&
      typeof e.id === "string" &&
      typeof e.createdAt === "string" &&
      ["pending", "approved", "rejected", "applied"].includes(e.state as string),
  );
}

/** The latest stored proposal as a change session for the Changes stage. */
function latestSession(payload: unknown): ChangeSession | undefined {
  const last = proposalEntries(payload).at(-1);
  if (!last) return undefined;
  const stored = last.proposal as Partial<StoredProposal> | undefined;
  const proposal = boundProposal(stored?.proposal);
  if (!proposal) return undefined;
  const ops = new Set(proposal.operations.map((o) => o.opId));
  return {
    proposal,
    approved: strings(stored?.approved).filter((id) => ops.has(id)),
    status:
      last.state === "applied" ? "applied" : last.state === "rejected" ? "rejected" : "pending",
    issues: strings(stored?.issues),
  };
}

// --- simulation and preferences ---------------------------------------------------------------

export const MAX_SIM_CONFIG = 48 * 1024;

/**
 * The simulation configuration (the JSON the Simulate tab shows) and its last summary text.
 * Run histories are never stored (the artifact refuses them).
 */
export function simulationPayload(
  configJson: string,
  scenarioId: string,
  summary: string,
): Record<string, unknown> | undefined {
  if (!configJson || configJson.length > MAX_SIM_CONFIG) return undefined;
  let config: unknown;
  try {
    config = JSON.parse(configJson);
  } catch {
    return undefined;
  }
  if (!isObj(config)) return undefined;
  for (const k of ["runs", "history", "events", "trace", "timeline"]) delete config[k];
  return plain({
    config,
    scenarioId: scenarioId.slice(0, 120),
    summary: summary.replace(/\s+/g, " ").trim().slice(0, 4000),
  });
}

/** The configuration JSON to put back into the Simulate tab, or undefined. */
export function simulationConfigText(payload: unknown): string | undefined {
  if (!isObj(payload) || !isObj(payload.config)) return undefined;
  const text = JSON.stringify(payload.config, null, 2);
  return text.length <= MAX_SIM_CONFIG ? text : undefined;
}

export interface Preferences {
  speed: string;
  loop: boolean;
  autoCamera: boolean;
}

export function preferencesFrom(payload: unknown): Preferences | undefined {
  if (!isObj(payload)) return undefined;
  const speed =
    typeof payload.speed === "string" && /^\d+(\.\d+)?$/.test(payload.speed) ? payload.speed : "1";
  return {
    speed,
    loop: payload.loop === true,
    autoCamera: payload.autoCamera !== false,
  };
}
