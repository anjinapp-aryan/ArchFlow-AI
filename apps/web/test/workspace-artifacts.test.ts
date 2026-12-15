import { validateArtifactPayload, type ProposalEntry } from "@archflow/workspace";
import { describe, expect, it } from "vitest";
import { emptyState, newChangeSession, type AssistantState } from "../src/assistant-state.ts";
import {
  ASSISTANT_KINDS,
  MAX_PROPOSALS,
  assistantPayloads,
  boundProposal,
  entryId,
  markApplied,
  preferencesFrom,
  proposalEntries,
  replaceState,
  simulationConfigText,
  simulationPayload,
  stateFromPayloads,
  syncProposals,
  versionArtifacts,
} from "../src/workspace-artifacts.ts";

const requirement = (id: string, description: string) => ({
  id,
  description,
  category: "functional",
  kind: "functional",
  priority: "must",
  sourceText: "",
  confidence: "high",
  origin: "explicit",
  dependsOn: [],
  openQuestions: [],
});

export const SPEC = {
  schema: "archflow.requirements/1",
  title: "Online shop",
  summary: "A shop that must not lose orders.",
  requirements: [requirement("REQ-001", "Orders are never lost")],
  assumptions: [],
  gaps: [],
  conflicts: [],
};

export const ADR = {
  id: "ADR-001",
  title: "Use a relational database for orders",
  status: "proposed",
  context: "Orders must not be lost.",
  problem: "Where to store orders durably.",
  decision: "Use one relational database.",
  alternatives: [{ name: "Document store", pros: ["flexible"], cons: ["weaker transactions"] }],
  consequences: ["Transactions are simple."],
  assumptions: [],
  requirementIds: ["REQ-001"],
  componentIds: ["db"],
  relationshipIds: [],
};

const CHANGE = {
  schema: "archflow.change/1",
  id: "CHG-1",
  summary: "Add a cache",
  operations: [
    {
      opId: "op1",
      reason: "speed",
      requirementIds: [],
      adrIds: [],
      op: "add_node",
      node: { id: "cache", label: "Cache", kind: "cache" },
    },
  ],
  expectedBenefits: ["Faster"],
  risks: [],
  baseFingerprint: "fp-1",
};

function seeded(): AssistantState {
  const s = emptyState();
  const restored = stateFromPayloads({
    requirements: { spec: SPEC, text: "An online shop", specIssues: [], resolvedGaps: ["GAP-1"] },
    adrs: { adrs: [ADR], adrIssues: [] },
  });
  replaceState(s, restored);
  s.chat = [
    { role: "user", text: "What stores orders?" },
    { role: "assistant", text: "The database." },
  ];
  return s;
}

describe("assistant state <-> artifacts", () => {
  it("round-trips requirements, ADRs and the conversation through valid artifact payloads", () => {
    const s = seeded();
    expect(s.spec?.title).toBe("Online shop");
    expect(s.adrs).toHaveLength(1);
    const p = assistantPayloads(s);
    for (const k of ASSISTANT_KINDS) expect(() => validateArtifactPayload(k, p[k])).not.toThrow();
    // version comparison pairs requirement entries through the top-level list
    expect((p.requirements as { requirements: unknown[] }).requirements).toHaveLength(1);
    const back = stateFromPayloads(p);
    expect(back.spec).toEqual(s.spec);
    expect(back.requirementsText).toBe("An online shop");
    expect(back.resolvedGaps).toEqual(["GAP-1"]);
    expect(back.adrs).toEqual(s.adrs);
    expect(back.chat).toEqual(s.chat);
  });

  it("drops values that do not pass the assistant's schemas (imported bundles are untrusted)", () => {
    const back = stateFromPayloads({
      requirements: { spec: { ...SPEC, schema: "evil" }, text: 42 },
      adrs: { adrs: [ADR, { id: "x" }] },
      "ai-conversation": {
        messages: [
          { role: "system", text: "x" },
          { role: "user", text: "ok" },
        ],
      },
      "assistant-state": {
        recommendations: [{ id: "r" }],
        severities: ["error", "nope"],
        selected: { componentId: 5, relationshipId: "e1" },
      },
    });
    expect(back.spec).toBeUndefined();
    expect(back.requirementsText).toBe("");
    expect(back.adrs).toHaveLength(1);
    expect(back.chat).toEqual([{ role: "user", text: "ok" }]);
    expect(back.recommendations).toBeUndefined();
    expect(back.severities).toEqual(["error"]);
    expect(back.selected).toEqual({ relationshipId: "e1" });
  });

  it("replaceState keeps the live object (the assistant holds its reference)", () => {
    const live = seeded();
    const ref = live;
    replaceState(live, emptyState());
    expect(ref.spec).toBeUndefined();
    expect(ref.chat).toEqual([]);
  });

  it("captures requirements and ADRs with a version only when present", () => {
    expect(versionArtifacts(emptyState())).toEqual({});
    const v = versionArtifacts(seeded());
    expect(Object.keys(v).sort()).toEqual(["adrs", "requirements"]);
  });
});

const VBASE = "v_0123456789ABCDEFGHJKMN";
const VOTHER = "v_NMKJHGFEDCBA9876543210";

describe("AI change proposals", () => {
  const proposal = boundProposal(CHANGE)!;
  it("accepts a bound proposal only when it passes the change schema", () => {
    expect(proposal.baseFingerprint).toBe("fp-1");
    expect(boundProposal({ ...CHANGE, operations: "x" })).toBeUndefined();
    expect(boundProposal({ ...CHANGE, baseFingerprint: undefined })).toBeUndefined();
  });

  it("records a new proposal with its base version, then its approval state", () => {
    const ctx = { nowIso: "2026-12-15T10:00:00.000Z", nowMs: 1, baseVersionId: VBASE };
    const session = newChangeSession(proposal, []);
    const a = syncProposals([], session, ctx);
    expect(a.entries).toHaveLength(1);
    expect(a.current?.state).toBe("pending");
    expect(a.current?.baseVersionId).toBe(VBASE);
    expect(a.current?.id).toMatch(/^[A-Za-z0-9_.:-]{1,64}$/);
    // same proposal again: updated, not appended
    session.status = "rejected";
    const b = syncProposals(a.entries, session, { ...ctx, baseVersionId: VOTHER });
    expect(b.entries).toHaveLength(1);
    expect(b.current?.state).toBe("rejected");
    expect(b.current?.baseVersionId).toBe(VBASE);
    expect(() => validateArtifactPayload("ai-proposal", { entries: b.entries })).not.toThrow();
  });

  it("an applied entry keeps its state and resulting version", () => {
    const ctx = { nowIso: "2026-12-15T10:00:00.000Z", nowMs: 2, baseVersionId: null };
    const session = newChangeSession(proposal, []);
    const a = syncProposals([], session, ctx);
    const applied = markApplied(a.entries, a.current!.id, "v_result", ctx.nowIso);
    expect(applied[0]).toMatchObject({ state: "applied", resultVersionId: "v_result" });
    session.status = "pending";
    const b = syncProposals(applied, session, ctx);
    expect(b.current).toMatchObject({ state: "applied", resultVersionId: "v_result" });
  });

  it("keeps the ledger bounded and restores the latest session", () => {
    let entries: ProposalEntry[] = [];
    for (let i = 0; i < MAX_PROPOSALS + 5; i++)
      entries = syncProposals(entries, newChangeSession({ ...proposal, id: `CHG-${i}` }, []), {
        nowIso: "2026-12-15T10:00:00.000Z",
        nowMs: i,
        baseVersionId: null,
      }).entries;
    expect(entries).toHaveLength(MAX_PROPOSALS);
    const s = stateFromPayloads({}, { entries });
    expect(s.change?.proposal.id).toBe(`CHG-${MAX_PROPOSALS + 4}`);
    expect(s.change?.status).toBe("pending");
    expect(proposalEntries({ entries: [{ id: 1 }] })).toEqual([]);
  });

  it("entry ids are safe version aiProposalIds", () => {
    expect(entryId("CHG 1/«x»", 35)).toBe("CHG-1-x-.z");
    expect(entryId("", 0)).toBe("proposal.0");
  });
});

describe("simulation and preferences", () => {
  it("stores the configuration and summary, never run histories", () => {
    const p = simulationPayload(
      JSON.stringify({ seed: 1, durationMs: 1000, events: [1, 2] }),
      "cache",
      "  p95  120 ms ",
    )!;
    expect(p).toEqual({
      config: { seed: 1, durationMs: 1000 },
      scenarioId: "cache",
      summary: "p95 120 ms",
    });
    expect(() => validateArtifactPayload("simulation", p)).not.toThrow();
    expect(simulationPayload("not json", "", "")).toBeUndefined();
    expect(simulationPayload("[1]", "", "")).toBeUndefined();
    expect(JSON.parse(simulationConfigText(p)!)).toEqual({ seed: 1, durationMs: 1000 });
    expect(simulationConfigText({ config: "x" })).toBeUndefined();
  });

  it("reads preferences defensively", () => {
    expect(preferencesFrom({ speed: "2", loop: true, autoCamera: false })).toEqual({
      speed: "2",
      loop: true,
      autoCamera: false,
    });
    expect(preferencesFrom({ speed: "<b>" })?.speed).toBe("1");
    expect(preferencesFrom(null)).toBeUndefined();
  });
});
