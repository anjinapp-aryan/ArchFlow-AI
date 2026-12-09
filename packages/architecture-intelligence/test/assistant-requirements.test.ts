import { describe, expect, it } from "vitest";
import {
  decideAssumption,
  requirementsToMarkdown,
  sanitizeRequirementsSpec,
  type RequirementsSpec,
} from "../src/index.ts";
import { SPEC } from "./assistant-b-fixtures.ts";

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

describe("sanitizeRequirementsSpec", () => {
  it("keeps a clean specification unchanged", () => {
    const r = sanitizeRequirementsSpec(SPEC);
    expect(r.issues).toEqual([]);
    expect(r.spec).toEqual(SPEC);
  });

  it("drops duplicate ids and dangling references", () => {
    const s = clone(SPEC);
    s.requirements.push({ ...s.requirements[0]!, description: "dup" });
    s.requirements[1]!.dependsOn = ["REQ-001", "REQ-999", "REQ-002"];
    s.assumptions = [
      { id: "ASM-001", text: "x", requirementIds: ["REQ-001", "NOPE"], status: "proposed" },
    ];
    s.gaps = [{ id: "GAP-001", question: "q", whyItMatters: "w", defaultAssumptionId: "ASM-404" }];
    const { spec, issues } = sanitizeRequirementsSpec(s);
    expect(spec.requirements).toHaveLength(3);
    expect(spec.requirements[1]!.dependsOn).toEqual(["REQ-001"]);
    expect(spec.assumptions[0]!.requirementIds).toEqual(["REQ-001"]);
    expect(spec.gaps[0]!.defaultAssumptionId).toBeUndefined();
    expect(issues.length).toBeGreaterThanOrEqual(4);
  });

  it("downgrades inferred requirements without a supporting assumption", () => {
    const s = clone(SPEC);
    s.requirements[0]!.origin = "inferred";
    s.requirements[0]!.sourceText = "";
    const { spec } = sanitizeRequirementsSpec(s);
    expect(spec.requirements[0]).toMatchObject({ confidence: "low", priority: "could" });
    expect(spec.requirements[0]!.openQuestions.join()).toMatch(/Unconfirmed/);
  });

  it("keeps an inferred requirement that a live assumption supports", () => {
    const s = clone(SPEC);
    s.requirements[1]!.origin = "inferred";
    s.requirements[1]!.sourceText = "";
    s.assumptions = [{ id: "ASM-001", text: "a", requirementIds: ["REQ-002"], status: "proposed" }];
    expect(sanitizeRequirementsSpec(s).spec.requirements[1]).toMatchObject({
      priority: "should",
      confidence: "high",
    });
  });

  it("treats an explicit requirement without source text as inferred", () => {
    const s = clone(SPEC);
    s.requirements[2]!.sourceText = "";
    const { spec, issues } = sanitizeRequirementsSpec(s);
    expect(spec.requirements[2]!.origin).toBe("inferred");
    expect(spec.requirements[2]!.confidence).toBe("low");
    expect(issues.join()).toMatch(/without source text/);
  });

  it("lowers confidence when the source text is not in the user's input", () => {
    const s = clone(SPEC);
    s.requirements[0]!.sourceText = "quantum blockchain ledger";
    const { spec } = sanitizeRequirementsSpec(s, "I want an online shop with requirement 1");
    expect(spec.requirements[0]!.confidence).toBe("low");
    expect(spec.requirements[1]!.confidence).toBe("high");
  });

  it("strips control characters and does not mutate the input", () => {
    const s = clone(SPEC);
    s.title = "Shop\u0000\u0007 title";
    const before = JSON.stringify(s);
    expect(sanitizeRequirementsSpec(s).spec.title).toBe("Shop title");
    expect(JSON.stringify(s)).toBe(before);
  });
});

describe("decideAssumption", () => {
  const withAsm = (): RequirementsSpec => {
    const s = clone(SPEC);
    s.requirements[1]!.origin = "inferred";
    s.requirements[1]!.sourceText = "";
    s.assumptions = [
      { id: "ASM-001", text: "peak 1k rps", requirementIds: ["REQ-002"], status: "proposed" },
    ];
    return s;
  };
  it("accepts, modifies and rejects", () => {
    const s = withAsm();
    expect(decideAssumption(s, "ASM-001", { status: "accepted" }).assumptions[0]!.status).toBe(
      "accepted",
    );
    const m = decideAssumption(s, "ASM-001", { status: "modified", text: "peak 5k rps" });
    expect(m.assumptions[0]).toMatchObject({ status: "modified", text: "peak 5k rps" });
    expect(s.assumptions[0]!.status).toBe("proposed");
  });
  it("downgrades requirements that only a rejected assumption supported", () => {
    const r = decideAssumption(withAsm(), "ASM-001", { status: "rejected" });
    expect(r.requirements[1]).toMatchObject({ confidence: "low", priority: "could" });
  });
  it("ignores unknown ids and empty modified text", () => {
    const s = withAsm();
    expect(decideAssumption(s, "ASM-9", { status: "accepted" })).toBe(s);
    expect(decideAssumption(s, "ASM-001", { status: "modified", text: "  " })).toBe(s);
  });
});

describe("requirementsToMarkdown", () => {
  it("lists requirements by priority and escapes markup", () => {
    const s = clone(SPEC);
    s.requirements[0]!.description = "<script>alert(1)</script>\n# fake heading";
    const md = requirementsToMarkdown(s);
    expect(md).toContain("### Must");
    expect(md).toContain("### Should");
    expect(md).not.toContain("<script>");
    expect(md).not.toMatch(/^# fake/m);
  });
});
