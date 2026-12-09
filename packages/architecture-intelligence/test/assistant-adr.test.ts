import { describe, expect, it } from "vitest";
import {
  ADR_SCHEMA,
  AdrSetSchema,
  adrToMarkdown,
  adrsToJson,
  adrsToMarkdown,
  canSetAdrStatus,
  sanitizeAdrs,
  setAdrStatus,
  type Adr,
  type AdrSet,
} from "../src/index.ts";

const ctx = {
  requirementIds: ["REQ-001"],
  componentIds: ["app", "db"],
  relationshipIds: ["r1"],
};
const adr = (id: string, extra: Partial<Adr> = {}): Adr => ({
  id,
  title: `Decision ${id}`,
  status: "proposed",
  context: "We need storage.",
  problem: "Which database?",
  decision: "Use PostgreSQL.",
  alternatives: [
    { name: "PostgreSQL", pros: ["mature"], cons: ["ops"] },
    { name: "DynamoDB", pros: [], cons: ["lock-in"] },
  ],
  consequences: ["Needs backups"],
  assumptions: ["Relational data"],
  requirementIds: ["REQ-001"],
  componentIds: ["db"],
  relationshipIds: ["r1"],
  ...extra,
});
const set = (adrs: Adr[]): AdrSet => ({ schema: ADR_SCHEMA, adrs });

describe("sanitizeAdrs", () => {
  it("keeps valid records", () => {
    const r = sanitizeAdrs(set([adr("ADR-001")]), ctx);
    expect(r.issues).toEqual([]);
    expect(r.adrs).toEqual([adr("ADR-001")]);
  });
  it("drops duplicate ids and unknown references", () => {
    const r = sanitizeAdrs(
      set([
        adr("ADR-001", { componentIds: ["db", "ghost"], requirementIds: ["REQ-9"] }),
        adr("ADR-001"),
      ]),
      ctx,
    );
    expect(r.adrs).toHaveLength(1);
    expect(r.adrs[0]!.componentIds).toEqual(["db"]);
    expect(r.adrs[0]!.requirementIds).toEqual([]);
    expect(r.issues.length).toBe(3);
  });
  it("repairs inconsistent superseded status", () => {
    const r = sanitizeAdrs(
      set([
        adr("ADR-001", { status: "superseded" }),
        adr("ADR-002", { status: "superseded", supersededBy: "ADR-002" }),
        adr("ADR-003", { status: "superseded", supersededBy: "ADR-404" }),
        adr("ADR-004", { status: "accepted", supersededBy: "ADR-001" }),
        adr("ADR-005", { status: "superseded", supersededBy: "ADR-006" }),
        adr("ADR-006", { status: "superseded", supersededBy: "ADR-005" }),
        adr("ADR-007", { status: "superseded", supersededBy: "ADR-004" }),
      ]),
      ctx,
    );
    const by = Object.fromEntries(r.adrs.map((a) => [a.id, a]));
    for (const id of ["ADR-001", "ADR-002", "ADR-003"]) expect(by[id]!.status).toBe("proposed");
    expect(by["ADR-004"]!.status).toBe("accepted");
    expect(by["ADR-004"]!.supersededBy).toBeUndefined();
    expect(by["ADR-005"]!.status).toBe("proposed");
    expect(by["ADR-007"]).toMatchObject({ status: "superseded", supersededBy: "ADR-004" });
  });
  it("returns nothing for schema-invalid input", () => {
    expect(sanitizeAdrs({ schema: "x" } as unknown as AdrSet, ctx).adrs).toEqual([]);
  });
});

describe("setAdrStatus", () => {
  const list = [adr("ADR-001"), adr("ADR-002")];
  it("accepts and supersedes without mutating", () => {
    const a = setAdrStatus(list, "ADR-001", "accepted");
    expect(a[0]!.status).toBe("accepted");
    expect(list[0]!.status).toBe("proposed");
    const b = setAdrStatus(a, "ADR-001", "superseded", "ADR-002");
    expect(b[0]).toMatchObject({ status: "superseded", supersededBy: "ADR-002" });
    const c = setAdrStatus(b, "ADR-001", "accepted");
    expect(c[0]!.supersededBy).toBeUndefined();
    expect(AdrSetSchema.safeParse(set(b)).success).toBe(true);
  });
  it("refuses invalid transitions", () => {
    expect(() => setAdrStatus(list, "ADR-001", "superseded")).toThrow(/replacement/);
    expect(() => setAdrStatus(list, "ADR-001", "superseded", "ADR-001")).toThrow(/itself/);
    expect(() => setAdrStatus(list, "ADR-001", "superseded", "ADR-9")).toThrow(/does not exist/);
    expect(() => setAdrStatus(list, "ADR-9", "accepted")).toThrow(/unknown ADR/);
    expect(() => setAdrStatus(list, "ADR-001", "accepted", "ADR-002")).toThrow(/only allowed/);
    const sup = setAdrStatus(list, "ADR-001", "superseded", "ADR-002");
    expect(canSetAdrStatus(sup, "ADR-002", "superseded", "ADR-001")).toMatchObject({ ok: false });
  });
});

describe("ADR export", () => {
  it("renders the MADR layout", () => {
    const md = adrToMarkdown(adr("ADR-001", { status: "superseded", supersededBy: "ADR-002" }));
    for (const h of [
      "# ADR-001: Decision ADR-001",
      "* Status: superseded by ADR-002",
      "## Context and Problem Statement",
      "## Considered Options",
      "## Decision Outcome",
      "### Consequences",
      "## Pros and Cons of the Options",
      "* Good, because mature",
      "* Bad, because lock-in",
      "* Components: db",
    ])
      expect(md).toContain(h);
  });
  it("escapes markup and heading injection", () => {
    const md = adrToMarkdown(adr("ADR-001", { decision: "<img src=x onerror=1>\n# Injected" }));
    expect(md).not.toContain("<img");
    expect(md).not.toMatch(/^# Injected/m);
  });
  it("renders an index and round-trips JSON", () => {
    const list = [adr("ADR-001"), adr("ADR-002", { status: "accepted" })];
    const md = adrsToMarkdown(list);
    expect(md).toContain("* ADR-002: Decision ADR-002 (accepted)");
    expect(md.match(/^---$/gm)).toHaveLength(2);
    expect(adrsToMarkdown([])).toContain("No decisions");
    const parsed = AdrSetSchema.safeParse(JSON.parse(adrsToJson(list)));
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.adrs).toEqual(list);
  });
});
