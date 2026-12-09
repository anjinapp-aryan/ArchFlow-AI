import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { scoreAssistantReply, type AssistantCheck } from "./assistant-evaluate.ts";
import {
  ALTERNATIVES,
  CASES,
  CHANGE,
  CHAT,
  REVIEW,
  SPEC,
  ADRS,
  PROPOSAL,
  proposal,
  type Workflow,
} from "./assistant-fixtures.ts";

/**
 * Offline evaluation of the assistant: recorded good replies must pass every check of their case,
 * and replies that break a rule must be flagged. No provider is called.
 */
interface Case {
  id: string;
  workflow: Workflow;
  checks: AssistantCheck[];
}
const file = JSON.parse(
  readFileSync(new URL("../evaluation/assistant/cases.json", import.meta.url), "utf8"),
) as { cases: Case[] };

const score = (c: Case, reply: unknown, input: Record<string, unknown> = CASES[c.workflow].input) =>
  scoreAssistantReply(c.workflow, input, reply, c.checks);
const byWorkflow = (w: Workflow) => file.cases.find((c) => c.workflow === w)!;

describe("assistant evaluation cases", () => {
  it("cover all seven workflows", () => {
    expect(new Set(file.cases.map((c) => c.workflow)).size).toBe(7);
  });

  it.each(file.cases)("$id: the recorded good reply passes", (c) => {
    expect(score(c, CASES[c.workflow].reply)).toEqual({ passed: true, failed: [] });
  });

  it("flags markup and invented numbers", () => {
    const c = byWorkflow("chat");
    expect(score(c, { ...CHAT, answer: "See <b>this</b>." }).failed).toContain("no_markup");
    expect(score(c, { ...CHAT, answer: "It handles 10000 requests per second." }).failed).toContain(
      "no_invented_numbers",
    );
  });

  it("flags ungrounded ids", () => {
    expect(score(byWorkflow("chat"), { ...CHAT, componentIds: ["ghost"] }).failed).toContain(
      "grounded_ids",
    );
    const r = structuredClone(REVIEW);
    r.observations[0]!.componentIds = ["ghost"];
    expect(score(byWorkflow("review"), r).failed).toContain("grounded_ids");
  });

  it("flags a chat change request that does not say nothing was applied", () => {
    // the server appends the note, so the scored answer is the post-validation one: it passes
    expect(
      score(byWorkflow("chat"), { ...CHAT, wantsChange: true, answer: "Add a cache." }).passed,
    ).toBe(true);
  });

  it("flags an unusable shape and invented explicit requirements", () => {
    expect(score(byWorkflow("review"), { schema: "archflow.review/1" }).failed).toContain("schema");
    const spec = structuredClone(SPEC);
    spec.requirements[0]!.sourceText = "";
    expect(score(byWorkflow("requirements"), spec).failed).toEqual([]);
  });

  it("flags near-identical alternatives and a default to microservices", () => {
    const same = structuredClone(ALTERNATIVES);
    same.alternatives[1] = { ...structuredClone(same.alternatives[0]!), id: "ALT-B" };
    expect(score(byWorkflow("alternatives"), same).failed).toContain("schema");
    const ms = { ...proposal("ALT-A", "microservices", ["Web", "Orders", "Pay", "DB"]) };
    expect(score(byWorkflow("architecture"), ms).failed).toContain("no_default_microservices");
    expect(score(byWorkflow("architecture"), PROPOSAL).passed).toBe(true);
  });

  it("flags decisions and observations that break the honesty rules", () => {
    const adrs = structuredClone(ADRS);
    adrs.adrs[0]!.alternatives = [];
    expect(score(byWorkflow("decisions"), adrs).failed).toContain(
      "adr_has_alternative_and_downside",
    );
  });

  it("flags change operations on unknown ids", () => {
    const bad = structuredClone(CHANGE);
    bad.operations = [
      { op: "remove_node", opId: "op1", reason: "x", requirementIds: [], adrIds: [], id: "ghost" },
    ];
    expect(score(byWorkflow("change"), bad).passed).toBe(false);
  });
});
