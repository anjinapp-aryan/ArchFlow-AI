import { describe, expect, it } from "vitest";
import {
  buildReviewList,
  validateArchitecture,
  type AiObservation,
  type AiReview,
} from "../src/index.ts";
import { deepFreeze, doc, edge, node } from "./fixtures.ts";

const obs = (o: Partial<AiObservation> & { id: string }): AiObservation => ({
  severity: "warning",
  category: "reliability",
  title: "t",
  componentIds: [],
  relationshipIds: [],
  evidence: [],
  explanation: "e",
  expectedBenefit: "b",
  drawbacks: "d",
  suggestedChange: "s",
  confidence: "medium",
  requirementIds: [],
  basis: "observed",
  ...o,
});
const review = (observations: AiObservation[]): AiReview => ({
  schema: "archflow.review/1",
  summary: "s",
  observations,
});

// a -> b with an orphan "lonely" component (Phase 4 rules flag it)
const d = () =>
  deepFreeze(doc([node("a"), node("b", "db"), node("lonely")], [edge("a", "b", { id: "e1" })]));

describe("buildReviewList", () => {
  it("maps deterministic findings without an AI review", () => {
    const list = buildReviewList(d());
    const rules = validateArchitecture(d()).findings;
    expect(list.length).toBe(Math.min(25, rules.length));
    expect(list.every((r) => r.origin === "deterministic_rule" && r.ruleFindingId)).toBe(true);
    expect(list.some((r) => r.componentIds.includes("lonely"))).toBe(true);
  });

  it("drops AI observations citing unknown ids", () => {
    const list = buildReviewList(
      d(),
      review([
        obs({ id: "x", componentIds: ["ghost"] }),
        obs({ id: "y", relationshipIds: ["nope"] }),
        obs({ id: "ok", componentIds: ["a"], category: "performance" }),
      ]),
    );
    expect(list.map((r) => r.id)).toContain("ai:ok");
    expect(list.map((r) => r.id)).not.toContain("ai:x");
    expect(list.map((r) => r.id)).not.toContain("ai:y");
  });

  it("dedupes AI observations that restate a rule finding", () => {
    const list = buildReviewList(
      d(),
      review([obs({ id: "dup", componentIds: ["lonely"], category: "structure" })]),
    );
    expect(list.some((r) => r.id === "ai:dup")).toBe(false);
  });

  it("labels origins and inferred basis", () => {
    const list = buildReviewList(
      d(),
      review([
        obs({ id: "o", componentIds: ["a"], category: "performance" }),
        obs({
          id: "i",
          componentIds: ["b"],
          category: "performance",
          basis: "inferred",
          severity: "error",
        }),
      ]),
    );
    expect(list.find((r) => r.id === "ai:o")?.origin).toBe("ai_observation");
    const inf = list.find((r) => r.id === "ai:i");
    expect(inf?.origin).toBe("ai_inferred");
    expect(list[0]).toBe(inf);
  });

  it("sorts by severity then confidence and caps at 25", () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      obs({
        id: `o${i}`,
        componentIds: ["a"],
        category: "performance",
        severity: i % 2 ? "info" : "warning",
        confidence: i % 3 === 0 ? "high" : "low",
      }),
    );
    const list = buildReviewList(d(), review(many));
    expect(list).toHaveLength(25);
    const sev = { error: 0, warning: 1, info: 2 } as const;
    for (let i = 1; i < list.length; i++)
      expect(sev[list[i - 1]!.severity]).toBeLessThanOrEqual(sev[list[i]!.severity]);
  });

  it("is deterministic and does not mutate input", () => {
    const r = review([obs({ id: "o", componentIds: ["a"], category: "performance" })]);
    expect(buildReviewList(d(), deepFreeze(r))).toEqual(buildReviewList(d(), r));
  });
});
