import { describe, expect, it } from "vitest";
import type {
  BoundChangeProposal,
  Recommendation,
  RequirementsSpec,
} from "@archflow/architecture-intelligence";
import {
  ASSISTANT_EXPORT_SCHEMA,
  CHAT_HISTORY_SENT,
  CHAT_KEEP,
  History,
  architectureBlocked,
  chatHistoryForRequest,
  emptyState,
  exportAssistantJson,
  filterRecommendations,
  fixInstruction,
  hasAnythingToExport,
  newChangeSession,
  openGaps,
  proposedAssumptions,
  pushChat,
  toggleApproved,
} from "../src/assistant-state.ts";

const spec: RequirementsSpec = {
  schema: "archflow.requirements/1",
  title: "Shop",
  summary: "s",
  requirements: [
    {
      id: "REQ-001",
      description: "d",
      category: "functional",
      kind: "functional",
      priority: "must",
      sourceText: "d",
      confidence: "high",
      origin: "explicit",
      dependsOn: [],
      openQuestions: [],
    },
  ],
  assumptions: [
    { id: "ASM-001", text: "a", requirementIds: [], status: "proposed" },
    { id: "ASM-002", text: "b", requirementIds: [], status: "accepted" },
  ],
  gaps: [
    { id: "GAP-001", question: "q", whyItMatters: "w" },
    { id: "GAP-002", question: "q2", whyItMatters: "w" },
  ],
  conflicts: [],
};

describe("assistant state", () => {
  it("starts empty with nothing to export", () => {
    const s = emptyState();
    expect(hasAnythingToExport(s)).toBe(false);
    expect(architectureBlocked(s.spec)).toMatch(/Extract requirements first/);
  });

  it("counts undecided assumptions and open gaps", () => {
    expect(proposedAssumptions(spec)).toBe(1);
    expect(openGaps(spec, ["GAP-001"]).map((g) => g.id)).toEqual(["GAP-002"]);
    expect(architectureBlocked(spec)).toBeUndefined();
    expect(architectureBlocked({ ...spec, requirements: [] })).toMatch(/no requirements/);
  });

  it("approves operations one by one", () => {
    const bound = {
      schema: "archflow.change/1",
      id: "CHG-1",
      summary: "s",
      operations: [
        { op: "remove_node", opId: "op1", id: "a", reason: "r", requirementIds: [], adrIds: [] },
        { op: "remove_node", opId: "op2", id: "b", reason: "r", requirementIds: [], adrIds: [] },
      ],
      expectedBenefits: [],
      risks: [],
      baseFingerprint: "f",
    } as unknown as BoundChangeProposal;
    const session = newChangeSession(bound, []);
    expect(session.approved).toEqual(["op1", "op2"]);
    expect(session.status).toBe("pending");
    expect(toggleApproved(session.approved, "op1")).toEqual(["op2"]);
    expect(toggleApproved(["op2"], "op1")).toEqual(["op2", "op1"]);
  });

  it("bounds the chat history sent and kept", () => {
    let chat = emptyState().chat;
    for (let i = 0; i < CHAT_KEEP + 10; i++)
      chat = pushChat(chat, { role: i % 2 ? "assistant" : "user", text: "x".repeat(900) + i });
    expect(chat).toHaveLength(CHAT_KEEP);
    const sent = chatHistoryForRequest(chat);
    expect(sent).toHaveLength(CHAT_HISTORY_SENT);
    expect(sent.every((t) => t.text.length <= 600)).toBe(true);
  });

  it("filters recommendations by severity and builds a fix instruction", () => {
    const mk = (severity: Recommendation["severity"]): Recommendation => ({
      id: severity,
      origin: "deterministic_rule",
      severity,
      category: "structure",
      title: `T-${severity}`,
      componentIds: [],
      relationshipIds: [],
      evidence: [],
      explanation: "e",
      confidence: "high",
      requirementIds: [],
      suggestedChange: "Add a replica.",
    });
    const all = [mk("error"), mk("warning"), mk("info")];
    expect(filterRecommendations(all, ["error", "info"]).map((r) => r.id)).toEqual([
      "error",
      "info",
    ]);
    expect(fixInstruction(all[0]!)).toContain("Add a replica.");
  });

  it("history is bounded and last-in first-out", () => {
    const h = new History<number>(3);
    for (let i = 1; i <= 5; i++) h.push(`s${i}`, i);
    expect(h.size).toBe(3);
    expect(h.peek()?.label).toBe("s5");
    expect(h.pop()?.value).toBe(5);
    expect(h.pop()?.value).toBe(4);
    expect(h.pop()?.value).toBe(3);
    expect(h.pop()).toBeUndefined();
  });

  it("exports requirements and decisions as one JSON document", () => {
    const s = emptyState();
    s.spec = spec;
    expect(hasAnythingToExport(s)).toBe(true);
    const out = JSON.parse(exportAssistantJson(s, "Shop")) as Record<string, unknown>;
    expect(out["schema"]).toBe(ASSISTANT_EXPORT_SCHEMA);
    expect((out["requirements"] as RequirementsSpec).title).toBe("Shop");
    expect(out["architecture"]).toBeNull();
    expect(out["adrs"]).toEqual([]);
  });
});
