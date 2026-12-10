import { describe, expect, it } from "vitest";
import type { CanonicalDocument, CanonicalNode } from "@archflow/canonical-model";
import {
  documentFingerprint,
  previewChange,
  type AssistantContext,
  type ChangeProposal,
} from "@archflow/architecture-intelligence";
import type { Ctx } from "../src/assistant-dom.ts";
import { proposeChange } from "../src/assistant-changes.ts";
import { emptyState } from "../src/assistant-state.ts";

/**
 * Regression tests for the Phase 5 QA fix "proposal bound to a document the model never saw":
 * a change proposal is bound to the document that was sent to the AI and is discarded when the
 * editor's diagram changed while the request was in flight (`proposeChange`).
 */

const node = (id: string, label: string, kind: CanonicalNode["kind"]): CanonicalNode => ({
  id,
  label,
  kind,
  x: 0,
  y: 0,
  w: 120,
  h: 60,
});

function shop(dbLabel = "Orders DB"): CanonicalDocument {
  return {
    schema: "archflow/canonical@1",
    schemaMinor: 5,
    diagram: {
      id: "shop",
      name: "Shop",
      nodes: [
        node("web", "Web", "client"),
        node("api", "Orders API", "service"),
        node("db", dbLabel, "db"),
      ],
      edges: [
        {
          id: "e1",
          from: "web",
          to: "api",
          direction: "forward",
          arrowHead: "triangle",
          stroke: "solid",
          routing: "curved",
        },
        {
          id: "e2",
          from: "api",
          to: "db",
          direction: "forward",
          arrowHead: "triangle",
          stroke: "solid",
          routing: "curved",
        },
      ],
      groups: [],
    },
  };
}

const CONTEXT: AssistantContext = {
  documentName: "Shop",
  fingerprint: "sent",
  components: [
    { id: "web", label: "Web", kind: "client" },
    { id: "api", label: "Orders API", kind: "service" },
    { id: "db", label: "Orders DB", kind: "db" },
  ],
  relationships: [
    { id: "e1", from: "web", to: "api", interaction: "sync_request" },
    { id: "e2", from: "api", to: "db", interaction: "sync_request" },
  ],
  boundaries: [],
  requirements: [],
  adrs: [],
};

const CHANGE: ChangeProposal = {
  schema: "archflow.change/1",
  id: "CHG-001",
  summary: "Add a cache between the API and the database.",
  operations: [
    {
      op: "add_node",
      opId: "op1",
      reason: "Reduce database reads.",
      requirementIds: [],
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

/**
 * A Node-only stand-in for the Assistant tab context. `duringCall` runs while the mocked AI call
 * is in flight, so a test can change what the editor shows before the reply arrives.
 */
function fakeCtx(first: CanonicalDocument, duringCall?: () => CanonicalDocument) {
  let shown = first;
  const statuses: { text: string; level: string }[] = [];
  const calls: string[] = [];
  const ctx = {
    state: emptyState(),
    doc: () => shown,
    context: () => CONTEXT,
    busy: () => false,
    call: async (workflow: string) => {
      calls.push(workflow);
      await Promise.resolve();
      if (duringCall) shown = duringCall();
      return {
        ok: true,
        reply: structuredClone(CHANGE),
        provider: "mock",
        model: "m",
        version: "",
      };
    },
    status: (text: string, level = "") => statuses.push({ text, level }),
    render: () => {},
    go: () => {},
    focus: () => {},
  } as unknown as Ctx;
  return { ctx, statuses, calls, show: (d: CanonicalDocument) => (shown = d) };
}

describe("assistant change proposals: stale document race", () => {
  it("binds the proposal to the document that was sent when nothing changed", async () => {
    const sent = shop();
    const f = fakeCtx(sent);
    await proposeChange(f.ctx, "Add a cache in front of the database");
    expect(f.calls).toEqual(["change"]);
    const session = f.ctx.state.change;
    expect(session).toBeDefined();
    expect(session!.proposal.baseFingerprint).toBe(documentFingerprint(sent));
    expect(session!.approved).toEqual(["op1", "op2"]);
    expect(previewChange(sent, session!.proposal, session!.approved).ok).toBe(true);
  });

  it("discards the proposal when the diagram changed while the AI was working", async () => {
    const sent = shop();
    const replaced = shop("Customer DB");
    expect(documentFingerprint(replaced)).not.toBe(documentFingerprint(sent));
    const f = fakeCtx(sent, () => replaced);
    await proposeChange(f.ctx, "Add a cache in front of the database");
    expect(f.calls).toEqual(["change"]);
    // never bound to a document the model did not see
    expect(f.ctx.state.change).toBeUndefined();
    expect(f.ctx.state.lastProposalSummary).toBe("");
    const last = f.statuses.at(-1)!;
    expect(last.level).toBe("error");
    expect(last.text).toContain("changed while the AI was working");
  });

  it("flags a proposal stale when the diagram changes after the reply but before apply", async () => {
    const sent = shop();
    const f = fakeCtx(sent);
    await proposeChange(f.ctx, "Add a cache in front of the database");
    const session = f.ctx.state.change!;
    const later = shop("Customer DB");
    f.show(later);
    const r = previewChange(later, session.proposal, session.approved);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("change.stale");
  });
});
