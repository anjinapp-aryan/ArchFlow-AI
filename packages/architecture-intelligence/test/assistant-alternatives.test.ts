import { describe, expect, it } from "vitest";
import { sanitizeAlternatives, tradeoffMatrix, type AlternativeSet } from "../src/index.ts";
import { SPEC, STYLE_FIXTURES, alternativeSet } from "./assistant-b-fixtures.ts";

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

describe("sanitizeAlternatives", () => {
  it("accepts a valid set", () => {
    const r = sanitizeAlternatives(alternativeSet(), SPEC);
    if (!r.ok) throw new Error(r.errors.join());
    expect(r.set.alternatives).toHaveLength(2);
    expect(r.set.alternatives[0]!.coverage.length).toBe(3);
  });

  it("drops an invalid alternative but keeps the others", () => {
    const s = clone(alternativeSet());
    s.alternatives[1]!.components = [];
    s.alternatives.push(clone(STYLE_FIXTURES.serverless!));
    const r = sanitizeAlternatives(s, SPEC);
    if (!r.ok) throw new Error(r.errors.join());
    expect(r.set.alternatives.map((a) => a.id)).toEqual(["ALT-MONO", "ALT-SLS"]);
    expect(r.issues.join()).toMatch(/ALT-MS rejected/);
  });

  it("fails when the recommended alternative was dropped or does not exist", () => {
    const s = clone(alternativeSet());
    s.recommendation.alternativeId = "ALT-NONE";
    expect(sanitizeAlternatives(s).ok).toBe(false);
    const t = clone(alternativeSet());
    t.alternatives[0]!.components = [];
    expect(sanitizeAlternatives(t).ok).toBe(false);
  });

  it("drops duplicate alternative ids and rejects bad shapes", () => {
    const s = clone(alternativeSet());
    s.alternatives[1] = { ...clone(STYLE_FIXTURES.serverless!), id: "ALT-MONO" };
    const r = sanitizeAlternatives(s);
    if (!r.ok) throw new Error();
    expect(r.set.alternatives).toHaveLength(1);
    expect(sanitizeAlternatives({ nope: 1 } as unknown as AlternativeSet).ok).toBe(false);
    expect(sanitizeAlternatives({ ...alternativeSet(), alternatives: [] }).ok).toBe(false);
  });

  it("notes alternatives that share a style", () => {
    const s = clone(alternativeSet());
    s.alternatives[1] = { ...clone(STYLE_FIXTURES.monolith!), id: "ALT-TWO" };
    const r = sanitizeAlternatives(s);
    if (!r.ok) throw new Error();
    expect(r.issues.join()).toMatch(/same style/);
  });
});

describe("tradeoffMatrix", () => {
  it("shows only rated criteria and marks gaps unrated", () => {
    const m = tradeoffMatrix(alternativeSet());
    expect(m.criteria).toEqual(["complexity", "scalability", "infrastructure_cost"]);
    expect(m.rows.map((r) => r.alternativeId)).toEqual(["ALT-MONO", "ALT-MS"]);
    expect(m.rows[0]!.cells.complexity).toEqual({ rating: "low", note: "few parts" });
    expect(m.rows[1]!.cells.scalability).toEqual({ rating: "unrated", note: "" });
    expect(m.rows[1]!.cells.infrastructure_cost!.rating).toBe("high");
  });
  it("is empty when nothing is rated", () => {
    const s = clone(alternativeSet());
    for (const a of s.alternatives) a.tradeoffs = {};
    expect(tradeoffMatrix(s).criteria).toEqual([]);
  });
});
