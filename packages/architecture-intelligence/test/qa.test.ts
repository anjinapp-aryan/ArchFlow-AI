import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { CanonicalDocument } from "@archflow/canonical-model";
import { detectFormat, importCompose, importDiagram } from "@archflow/diagram-importers";
import { compareArchitectures } from "../src/compare.ts";
import { understandArchitecture } from "../src/understand.ts";
import { validateArchitecture } from "../src/validate.ts";
import { bigDoc, composeDoc, deepFreeze, doc, edge, node, prov, threeTierDoc } from "./fixtures.ts";

/**
 * Adversarial QA of architecture intelligence (Phase 4): no false positives on the hand-drawn
 * corpus, determinism, inputs never mutated, hostile attribute keys and dangling references
 * handled, bounded time on the largest allowed documents.
 */

const FIXTURES = new URL("../../../fixtures/", import.meta.url);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const SECURITY_RULES = [
  "security.public_exposure",
  "security.unauthenticated_api",
  "security.privileged_workload",
  "security.inline_secret",
  "security.unencrypted_store",
];

async function handDrawn(): Promise<[string, CanonicalDocument][]> {
  const out: [string, CanonicalDocument][] = [];
  for (const f of readdirSync(new URL("diagrams/", FIXTURES)).sort()) {
    if (f.endsWith(".json")) continue;
    const text = readFileSync(new URL(`diagrams/${f}`, FIXTURES), "utf8");
    const fmt = detectFormat(text, f);
    if (!fmt) continue;
    const r = await importDiagram(text, fmt, { fileName: f });
    if (r.ok) out.push([f, r.document]);
  }
  for (const f of readdirSync(new URL("scenarios/", FIXTURES)).sort())
    if (f.endsWith(".canonical.json"))
      out.push([
        f,
        JSON.parse(readFileSync(new URL(`scenarios/${f}`, FIXTURES), "utf8")) as CanonicalDocument,
      ]);
  return out;
}

describe("hand-drawn corpus (fixtures/diagrams, fixtures/scenarios)", () => {
  it("no errors, no security findings (nothing is stated, so nothing is guessed); deterministic", async () => {
    const docs = await handDrawn();
    expect(docs.length).toBeGreaterThan(30);
    for (const [name, d] of docs) {
      const before = JSON.stringify(d);
      const a = validateArchitecture(d);
      const b = validateArchitecture(clone(d));
      expect(JSON.stringify(b), name).toBe(JSON.stringify(a));
      expect(JSON.stringify(d), name).toBe(before);
      expect(a.counts.error, name).toBe(0);
      for (const f of a.findings) {
        expect(SECURITY_RULES, `${name}: ${f.id}`).not.toContain(f.ruleId);
        expect(f.category, `${name}: ${f.id}`).not.toBe("security");
        // only warnings that are about the drawing itself (e.g. a truly isolated box)
        if (f.severity === "warning") expect(f.ruleId, name).toBe("structure.orphan_component");
      }
    }
  });

  it("comparing every fixture with itself (or a reordered copy) reports no change", async () => {
    for (const [name, d] of await handDrawn()) {
      const same = compareArchitectures(d, clone(d));
      expect(same.changes, name).toEqual([]);
      const r = clone(d);
      r.diagram.nodes.reverse();
      r.diagram.edges.reverse();
      r.diagram.groups.reverse();
      expect(compareArchitectures(d, r).changes, name).toEqual([]);
    }
  });
});

describe("inputs are never mutated", () => {
  it("understand / validate / compare work on deeply frozen documents", () => {
    const a = deepFreeze(composeDoc());
    const b = deepFreeze(composeDoc({ api: { public: "true", privileged: "true" } }));
    const t = deepFreeze(threeTierDoc());
    const snapshot = JSON.stringify([a, b, t]);
    expect(() => {
      understandArchitecture(a);
      validateArchitecture(b);
      compareArchitectures(a, b);
      compareArchitectures(b, a);
      compareArchitectures(t, a);
    }).not.toThrow();
    expect(JSON.stringify([a, b, t])).toBe(snapshot);
  });

  it("comparison is deterministic and symmetric in counts", () => {
    const a = composeDoc();
    const b = composeDoc({ api: { replicas: "3" }, pg: { encrypted: "false" } });
    b.diagram.nodes = b.diagram.nodes.filter((n) => n.id !== "redis");
    b.diagram.edges = b.diagram.edges.filter((e) => e.to !== "redis");
    const one = compareArchitectures(a, b);
    expect(JSON.stringify(compareArchitectures(clone(a), clone(b)))).toBe(JSON.stringify(one));
    const back = compareArchitectures(b, a);
    expect(back.summary.added).toBe(one.summary.removed);
    expect(back.summary.removed).toBe(one.summary.added);
    expect(new Set(one.changes.map((c) => c.id)).size).toBe(one.changes.length);
  });
});

describe("hostile documents", () => {
  it("prototype-named attribute keys and ids are plain data", () => {
    const attrs = JSON.parse(
      '{"__proto__": "1", "constructor": "x", "toString": "y", "public": "true"}',
    ) as Record<string, string>;
    const d = doc(
      [
        node("constructor", "service", {
          provenance: prov("compose", "service:constructor", "compose.service", attrs),
        }),
        node("__proto__", "db", {
          provenance: prov("compose", "service:__proto__", "compose.service", attrs),
        }),
        node("toString"),
      ],
      [edge("constructor", "__proto__", { id: "hasOwnProperty" }), edge("toString", "constructor")],
    );
    const v = validateArchitecture(d);
    const u = understandArchitecture(d);
    const c = compareArchitectures(d, clone(d));
    expect(c.changes).toEqual([]);
    expect(u.components.map((x) => x.id).sort()).toEqual(["__proto__", "constructor", "toString"]);
    expect(v.findings.every((f) => typeof f.id === "string")).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.keys(Object.prototype)).toEqual([]);
  });

  it("dangling references, self-loops and duplicate ids are reported, never thrown", () => {
    const d = doc(
      [node("a"), node("b"), node("a")],
      [edge("a", "ghost"), edge("nobody", "b"), edge("a", "a"), edge("a", "b")],
    );
    const v = validateArchitecture(d);
    const rules = new Set(v.findings.map((f) => f.ruleId));
    expect(rules.has("ref.dangling_edge")).toBe(true);
    expect(() => understandArchitecture(d)).not.toThrow();
    expect(() => compareArchitectures(d, threeTierDoc())).not.toThrow();
    expect(() => compareArchitectures(threeTierDoc(), d)).not.toThrow();
  });

  it("an imported Compose file with a literal secret is flagged without echoing the secret", () => {
    const r = importCompose(
      "services:\n  api:\n    image: shop/api\n    environment:\n      DB_PASSWORD: hunter2-literal\n    ports: ['8080:8080']\n  db:\n    image: postgres\n",
    );
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    const v = validateArchitecture(r.document);
    expect(v.findings.some((f) => f.ruleId === "security.inline_secret")).toBe(true);
    expect(JSON.stringify(v)).not.toContain("hunter2-literal");
  });
});

describe("performance at the canonical limits", () => {
  it("500 components / 1500 relationships: understand, validate and compare in bounded time", () => {
    const a = bigDoc();
    const b = bigDoc();
    b.diagram.nodes = b.diagram.nodes.slice(0, 450);
    b.diagram.edges = b.diagram.edges.slice(0, 1300);
    const t0 = performance.now();
    understandArchitecture(a);
    validateArchitecture(a);
    compareArchitectures(a, b);
    compareArchitectures(a, clone(a));
    const ms = performance.now() - t0;
    process.stderr.write(`[perf] architecture-intelligence 500/1500 x4: ${ms.toFixed(0)} ms\n`);
    expect(ms).toBeLessThan(10_000);
  });

  it("a dense strongly connected graph (every node in one cycle) stays fast", () => {
    const n = 500;
    const nodes = Array.from({ length: n }, (_, i) => node(`n${i}`));
    const edges = [];
    for (let i = 0; i < n; i++) {
      edges.push(edge(`n${i}`, `n${(i + 1) % n}`, { id: `r${i}` }));
      edges.push(edge(`n${i}`, `n${(i + 7) % n}`, { id: `s${i}` }));
      edges.push(edge(`n${i}`, `n${(i * 13 + 5) % n}`, { id: `t${i}` }));
    }
    const d = doc(nodes, edges);
    const t0 = performance.now();
    const v = validateArchitecture(d);
    expect(performance.now() - t0).toBeLessThan(10_000);
    expect(v.findings.some((f) => f.ruleId === "dependency.cycle")).toBe(true);
  });
});
