import { describe, expect, it } from "vitest";
import type { Change, Finding } from "@archflow/architecture-intelligence";
import {
  EXPLAIN_MODE_LABEL,
  KIND_NAME,
  categoryCounts,
  changeOnCanvas,
  elementLabel,
  evidenceWhere,
  explainBlocked,
  explainFocus,
  filterChanges,
  filterFindings,
  findingsAsIssues,
  importSummary,
  page,
  reviewLine,
  splitRefs,
  stepIndex,
  summaryParts,
} from "../src/analyze-model.ts";
import { describeIssue } from "../src/diagnostics.ts";
import { EXPLAIN_MODES } from "../src/explain.ts";
import { prepare } from "../src/pipeline.ts";

/** Pure parts of the Analyze tab and the import summary (the DOM is covered by phase4.browser). */

const COMPOSE = `services:
  web:
    image: nginx
    depends_on: [api]
  api:
    image: example/api
    environment:
      DATABASE_URL: postgres://db:5432/app
  db:
    image: postgres:16
`;

const finding = (over: Partial<Finding>): Finding => ({
  id: "r:a",
  ruleId: "r",
  severity: "warning",
  category: "resilience",
  title: "t",
  nodeIds: [],
  edgeIds: [],
  evidence: [],
  explanation: "",
  remediation: "",
  confidence: "high",
  ...over,
});
const change = (over: Partial<Change>): Change => ({
  id: "component:added:x",
  kind: "added",
  target: "component",
  category: "component",
  label: "x",
  details: [],
  ...over,
});

describe("import summary", () => {
  it("counts components by kind and explicit/inferred relationships", async () => {
    const r = await prepare("compose", COMPOSE, {}, undefined, {}, { fileName: "compose.yaml" });
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    const s = importSummary(r.diagram, "compose", 2);
    expect(s.format).toBe("Docker Compose");
    expect(s.components).toBe(r.diagram.diagram.nodes.length);
    expect(s.byKind.reduce((n, k) => n + k.count, 0)).toBe(s.components);
    expect(s.explicit + s.inferred).toBe(s.relationships);
    expect(s.inferred).toBe(r.diagram.diagram.edges.filter((e) => e.provenance?.inferred).length);
    const parts = summaryParts(s);
    expect(parts[0]).toMatch(/^\d+ components \(/);
    expect(parts[1]).toMatch(/relationships? \(\d+ explicit, \d+ inferred\)/);
    expect(parts[3]).toBe("2 warnings");
    expect(KIND_NAME.compose).toBe("Docker Compose");
  });
});

describe("findings", () => {
  const fs = [
    finding({ id: "1", severity: "info", category: "structure" }),
    finding({ id: "2", severity: "error", category: "security" }),
    finding({ id: "3", severity: "warning", category: "security" }),
  ];
  it("filters by severity and category, most severe first", () => {
    expect(filterFindings(fs).map((f) => f.id)).toEqual(["2", "3", "1"]);
    expect(filterFindings(fs, { severities: ["info", "warning"] }).map((f) => f.id)).toEqual([
      "3",
      "1",
    ]);
    expect(filterFindings(fs, { category: "security" }).map((f) => f.id)).toEqual(["2", "3"]);
    expect(categoryCounts(fs)).toEqual([
      ["structure", 1],
      ["security", 2],
    ]);
  });
  it("summarises for the Diagnostics tab without mixing into source messages", () => {
    expect(reviewLine(fs)).toBe("Architecture review: 1 error · 1 warning · 1 note");
    expect(reviewLine([])).toBe("");
    const issues = findingsAsIssues(fs);
    expect(issues[1]).toMatchObject({ level: "error", code: "architecture.r" });
    expect(describeIssue(issues[1]!).title).toBe("Architecture review");
  });
  it("names where evidence comes from", () => {
    expect(evidenceWhere({ file: "main.tf", line: 12 })).toBe("main.tf:12");
    expect(evidenceWhere({ file: "main.tf" })).toBe("main.tf");
    expect(evidenceWhere({ line: 3 })).toBe("line 3");
    expect(evidenceWhere({})).toBe("");
  });
});

describe("comparison helpers", () => {
  it("filters changes", () => {
    const cs = [
      change({ id: "a", kind: "added" }),
      change({ id: "b", kind: "removed", category: "relationship", target: "relationship" }),
    ];
    expect(filterChanges(cs, { kind: "removed" }).map((c) => c.id)).toEqual(["b"]);
    expect(filterChanges(cs, { category: "component" }).map((c) => c.id)).toEqual(["a"]);
    expect(filterChanges(cs).length).toBe(2);
  });
  it("finds what to highlight on the canvas, or says it is not in this version", () => {
    const added = change({ kind: "added", afterId: "n2" });
    expect(changeOnCanvas(added, "after")).toMatchObject({ nodeIds: ["n2"], missing: false });
    expect(changeOnCanvas(added, "before").missing).toBe(true);
    const removed = change({ kind: "removed", beforeId: "n1" });
    expect(changeOnCanvas(removed, "after").missing).toBe(true);
    expect(changeOnCanvas(removed, "before").nodeIds).toEqual(["n1"]);
    const edge = change({
      kind: "modified",
      target: "relationship",
      afterId: "e1",
      beforeId: "e0",
    });
    expect(changeOnCanvas(edge, "after").edgeIds).toContain("e1");
  });
  it("steps through a list with wrap-around", () => {
    expect(stepIndex(-1, 3, 1)).toBe(0);
    expect(stepIndex(-1, 3, -1)).toBe(2);
    expect(stepIndex(2, 3, 1)).toBe(0);
    expect(stepIndex(0, 3, -1)).toBe(2);
    expect(stepIndex(0, 0, 1)).toBe(-1);
  });
  it("pages long lists", () => {
    const items = Array.from({ length: 250 }, (_, i) => i);
    expect(page(items, 100)).toMatchObject({ rest: 150 });
    expect(page(items, 100).items.length).toBe(100);
    expect(page(items, 300).rest).toBe(0);
  });
});

describe("explain helpers", () => {
  it("labels every mode in plain words and knows which need a focus", () => {
    for (const m of EXPLAIN_MODES) expect(EXPLAIN_MODE_LABEL[m]).toMatch(/^[A-Z]/);
    expect(explainFocus("component")).toBe("node");
    expect(explainFocus("flow")).toBe("node");
    expect(explainFocus("relationship")).toBe("edge");
    expect(explainFocus("architecture")).toBe("none");
    expect(explainBlocked("component", { hasComparison: false })).toMatch(/component/);
    expect(explainBlocked("component", { focusId: "a", hasComparison: false })).toBeUndefined();
    expect(explainBlocked("changes", { hasComparison: false })).toMatch(/Compare/);
    expect(explainBlocked("walkthrough", { hasComparison: false })).toBeUndefined();
  });
  it("resolves element refs and labels", async () => {
    const r = await prepare("compose", COMPOSE);
    if (!r.ok) throw new Error("compose");
    const doc = r.document;
    const n = doc.diagram.nodes[0]!;
    const e = doc.diagram.edges[0]!;
    expect(splitRefs(doc, [n.id, e.id, "nope"])).toEqual({ nodeIds: [n.id], edgeIds: [e.id] });
    expect(elementLabel(doc, n.id)).toBe(n.label);
    expect(elementLabel(doc, e.id)).toContain("→");
    expect(elementLabel(doc, "nope")).toBe("nope");
  });
});
