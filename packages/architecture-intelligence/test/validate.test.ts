import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { CanonicalDocument, CanonicalNode } from "@archflow/canonical-model";
import { importMermaid } from "@archflow/diagram-importers";
import type { ValidationRule } from "../src/types.ts";
import {
  VALIDATION_DISCLAIMER,
  VALIDATION_RULES,
  findingsToIssues,
  validateArchitecture,
} from "../src/validate.ts";
import { bigDoc, composeDoc, deepFreeze, doc, edge, node, prov, threeTierDoc } from "./fixtures.ts";

const run = (d: CanonicalDocument, rule: string) =>
  validateArchitecture(d).findings.filter((f) => f.ruleId === rule);

const infra = (
  id: string,
  kind: CanonicalNode["kind"],
  type: string,
  attrs: Record<string, string>,
) =>
  node(id, kind, {
    provenance: prov("terraform", `${type}.${id}`, type, attrs, { file: "main.tf", line: 7 }),
  });

describe("validateArchitecture: report", () => {
  it("always carries the disclaimer, rule list and counts", () => {
    const r = validateArchitecture(doc([], []));
    expect(r.disclaimer).toBe(VALIDATION_DISCLAIMER);
    expect(r.rulesRun).toEqual(VALIDATION_RULES.map((x) => x.id));
    expect(r.findings).toEqual([]);
    expect(r.counts).toEqual({ error: 0, warning: 0, info: 0 });
  });

  it("rule ids are unique and stable", () => {
    const idsList = VALIDATION_RULES.map((r) => r.id);
    expect(new Set(idsList).size).toBe(idsList.length);
    expect(idsList).toContain("security.public_exposure");
  });

  it("a clean three-tier hand-drawn diagram has no findings", () => {
    expect(validateArchitecture(threeTierDoc()).findings).toEqual([]);
  });

  it("supports disabling and adding rules", () => {
    const d = doc([node("a"), node("b"), node("c")], [edge("a", "b")]);
    expect(run(d, "structure.orphan_component")).toHaveLength(1);
    const r = validateArchitecture(d, { disabled: ["structure.orphan_component"] });
    expect(r.findings).toEqual([]);
    expect(r.rulesRun).not.toContain("structure.orphan_component");
    const custom: ValidationRule = {
      id: "custom.always",
      category: "structure",
      severity: "info",
      title: "Custom",
      description: "test",
      run: () => [
        {
          severity: "info",
          title: "Custom",
          nodeIds: ["b", "a"],
          edgeIds: [],
          evidence: [],
          explanation: "x",
          remediation: "y",
          confidence: "low",
        },
      ],
    };
    const c = validateArchitecture(d, { rules: [custom] });
    expect(c.findings[0]).toMatchObject({
      id: "custom.always:a,b",
      nodeIds: ["a", "b"],
      category: "structure",
    });
  });

  it("sorts by severity, rule, id and is deterministic; input not mutated", () => {
    const d = deepFreeze(
      doc(
        [
          infra("db", "db", "aws_db_instance", { public: "true", encrypted: "false" }),
          node("a"),
          node("lonely"),
        ],
        [
          edge("a", "db", { id: "a-db" }),
          edge("a", "ghost", { id: "a-ghost" }),
          edge("a", "a", { id: "a-a" }),
        ],
      ),
    );
    const r1 = validateArchitecture(d);
    const r2 = validateArchitecture(structuredClone(d));
    expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
    const order = { error: 0, warning: 1, info: 2 } as const;
    for (let i = 1; i < r1.findings.length; i++) {
      const a = r1.findings[i - 1]!;
      const b = r1.findings[i]!;
      expect(order[a.severity] * 1000 + (a.ruleId < b.ruleId ? 0 : 1)).toBeLessThanOrEqual(
        order[b.severity] * 1000 + 1,
      );
    }
    expect(r1.findings.map((f) => f.id)).toEqual([
      "ref.dangling_edge:a-ghost",
      "security.public_exposure:db",
      "security.unencrypted_store:db",
      "structure.orphan_component:lonely",
      "structure.self_or_invalid_relationship:a,a-a",
    ]);
    expect(r1.counts).toEqual({ error: 2, warning: 3, info: 0 });
  });

  it("findingsToIssues maps to Diagnostics issues", () => {
    const r = validateArchitecture(doc([node("a"), node("b"), node("c")], [edge("a", "b")]));
    expect(findingsToIssues(r.findings)).toEqual([
      {
        level: "warning",
        code: "arch.structure.orphan_component",
        message: expect.stringContaining("Component has no relationships"),
        source: "c",
      },
    ]);
  });

  it("validates 500 nodes / 1500 edges in under 500 ms", () => {
    const d = bigDoc();
    validateArchitecture(d);
    const t0 = performance.now();
    const r = validateArchitecture(d);
    expect(performance.now() - t0).toBeLessThan(500);
    expect(r.findings.length).toBeGreaterThan(0);
  });

  it("hand-drawn Mermaid diagram: works and stays quiet about security", () => {
    const res = importMermaid(readFileSync("fixtures/diagrams/02-branching.mmd", "utf8"));
    if (!res.ok) throw new Error("import failed");
    const r = validateArchitecture(res.document);
    expect(r.findings.filter((f) => f.category === "security")).toEqual([]);
    expect(r.findings.filter((f) => f.severity === "error")).toEqual([]);
  });
});

describe("structure and reference rules", () => {
  it("ref.dangling_edge", () => {
    const f = run(doc([node("a")], [edge("a", "x", { id: "ax" })]), "ref.dangling_edge");
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: "error", edgeIds: ["ax"], confidence: "high" });
    expect(run(doc([node("a"), node("x")], [edge("a", "x")]), "ref.dangling_edge")).toEqual([]);
  });

  it("structure.orphan_component skips edgeless diagrams and plumbing", () => {
    expect(run(doc([node("a"), node("b")], []), "structure.orphan_component")).toEqual([]);
    const d = doc(
      [
        node("a"),
        node("b"),
        node("sg", "service", {
          provenance: prov("terraform", "aws_security_group.x", "aws_security_group"),
        }),
      ],
      [edge("a", "b")],
    );
    expect(run(d, "structure.orphan_component")).toEqual([]);
  });

  it("structure.self_or_invalid_relationship", () => {
    const d = doc(
      [node("a"), node("b")],
      [edge("a", "a", { id: "aa" }), edge("b", "a", { id: "ba", interaction: "response" })],
    );
    const f = run(d, "structure.self_or_invalid_relationship");
    expect(f.map((x) => [x.id, x.severity])).toEqual([
      ["structure.self_or_invalid_relationship:a,aa", "warning"],
      ["structure.self_or_invalid_relationship:a,b,ba", "info"],
    ]);
    const ok = doc(
      [node("a"), node("b")],
      [edge("a", "b"), edge("b", "a", { interaction: "response" })],
    );
    expect(run(ok, "structure.self_or_invalid_relationship")).toEqual([]);
  });

  it("structure.duplicate_identity by source ref (warning) or label+kind (info)", () => {
    const p = prov("kubernetes", "Deployment/shop/api", "Deployment");
    const d = doc(
      [
        node("a1", "service", { provenance: p }),
        node("a2", "service", { provenance: p }),
        node("x", "db", { label: "Store" }),
        node("y", "db", { label: "store " }),
      ],
      [edge("a1", "x"), edge("a2", "y")],
    );
    const f = run(d, "structure.duplicate_identity");
    expect(f.map((x) => [x.id, x.severity])).toEqual([
      ["structure.duplicate_identity:a1,a2", "warning"],
      ["structure.duplicate_identity:x,y", "info"],
    ]);
    expect(f[0]!.evidence[0]).toMatchObject({ refs: ["Deployment/shop/api"] });
    const distinct = doc(
      [node("x", "db", { label: "Store" }), node("y", "cache", { label: "Store" })],
      [],
    );
    expect(run(distinct, "structure.duplicate_identity")).toEqual([]);
  });
});

describe("dependency and coupling rules", () => {
  it("dependency.cycle: sync cycles warn, async cycles inform, acyclic is silent", () => {
    const sync = doc(
      [node("a"), node("b"), node("c")],
      [edge("a", "b"), edge("b", "c"), edge("c", "a")],
    );
    expect(run(sync, "dependency.cycle")).toMatchObject([
      { severity: "warning", nodeIds: ["a", "b", "c"] },
    ]);
    const asyncLoop = doc(
      [node("a"), node("b")],
      [edge("a", "b"), edge("b", "a", { interaction: "async_message" })],
    );
    expect(run(asyncLoop, "dependency.cycle")).toMatchObject([{ severity: "info" }]);
    expect(run(threeTierDoc(), "dependency.cycle")).toEqual([]);
  });

  it("coupling fan-in / fan-out at the threshold of 8", () => {
    const callers = Array.from({ length: 8 }, (_, i) => node(`c${i}`));
    const fanIn = doc(
      [...callers, node("hub")],
      callers.map((c) => edge(c.id, "hub")),
    );
    expect(run(fanIn, "coupling.excessive_fan_in")).toMatchObject([{ nodeIds: ["hub"] }]);
    const seven = doc(
      [...callers.slice(1), node("hub")],
      callers.slice(1).map((c) => edge(c.id, "hub")),
    );
    expect(run(seven, "coupling.excessive_fan_in")).toEqual([]);
    const fanOut = doc(
      [...callers, node("hub")],
      callers.map((c) => edge("hub", c.id)),
    );
    expect(run(fanOut, "coupling.excessive_fan_out")).toHaveLength(1);
    const gw = doc(
      [...callers, node("hub", "gateway")],
      callers.map((c) => edge("hub", c.id)),
    );
    expect(run(gw, "coupling.excessive_fan_out")).toEqual([]);
  });
});

describe("resilience.single_point_of_failure", () => {
  it("stated single-instance store (with file/line evidence)", () => {
    const d = doc(
      [node("app"), infra("db", "db", "aws_db_instance", { multi_az: "false" })],
      [edge("app", "db")],
    );
    const f = run(d, "resilience.single_point_of_failure");
    expect(f).toMatchObject([{ severity: "warning", nodeIds: ["db"], confidence: "high" }]);
    expect(f[0]!.evidence[0]).toMatchObject({ file: "main.tf", line: 7 });
    const multi = doc(
      [node("app"), infra("db", "db", "aws_db_instance", { multi_az: "true" })],
      [edge("app", "db")],
    );
    expect(run(multi, "resilience.single_point_of_failure")).toEqual([]);
  });

  it("structural choke point: info/low on hand-drawn, silent when redundancy stated or below the cut", () => {
    const leaves = ["a", "b", "c", "d"];
    const d = doc(
      [node("client", "client"), node("hub"), ...leaves.map((l) => node(l))],
      [edge("client", "hub"), ...leaves.map((l) => edge("hub", l))],
    );
    expect(run(d, "resilience.single_point_of_failure")).toMatchObject([
      { severity: "info", nodeIds: ["hub"], confidence: "low" },
    ]);
    const redundant = doc(
      [
        node("client", "client"),
        node("hub", "service", {
          provenance: prov("kubernetes", "Deployment/x/hub", "Deployment", { replicas: "3" }),
        }),
        ...leaves.map((l) => node(l)),
      ],
      [edge("client", "hub"), ...leaves.map((l) => edge("hub", l))],
    );
    expect(run(redundant, "resilience.single_point_of_failure")).toEqual([]);
    expect(run(threeTierDoc(), "resilience.single_point_of_failure")).toEqual([]);
  });
});

describe("infrastructure.inconsistency", () => {
  it("replicas=0 on a dependency", () => {
    const d = composeDoc({ worker: { replicas: "0" } });
    expect(
      run(d, "infrastructure.inconsistency").find((f) => f.nodeIds[0] === "worker"),
    ).toMatchObject({
      severity: "warning",
    });
  });

  it("missing health check when peers of the same type have one", () => {
    const f = run(composeDoc(), "infrastructure.inconsistency");
    expect(f.map((x) => x.id)).toEqual([
      "infrastructure.inconsistency:pg",
      "infrastructure.inconsistency:redis",
      "infrastructure.inconsistency:worker",
    ]);
    expect(f[0]).toMatchObject({ severity: "info", confidence: "medium" });
    // Nobody declares a health check: silent.
    expect(run(composeDoc({ api: { healthcheck: "" } }), "infrastructure.inconsistency")).toEqual(
      [],
    );
  });
});

describe("security rules (evidence-only)", () => {
  const app = node("app");
  it("security.public_exposure", () => {
    const db = doc(
      [app, infra("db", "db", "aws_db_instance", { public: "true" })],
      [edge("app", "db")],
    );
    expect(run(db, "security.public_exposure")).toMatchObject([
      { severity: "error", nodeIds: ["db"] },
    ]);
    const behindLb = doc(
      [node("lb", "balancer"), infra("api", "service", "aws_instance", { public: "true" })],
      [edge("lb", "api")],
    );
    expect(run(behindLb, "security.public_exposure")).toMatchObject([{ severity: "warning" }]);
    const noTls = doc([infra("lb", "balancer", "aws_lb", { public: "true", tls: "false" })], []);
    expect(run(noTls, "security.public_exposure")).toHaveLength(1);
    const entry = doc([infra("lb", "balancer", "aws_lb", { public: "true" })], []);
    expect(run(entry, "security.public_exposure")).toEqual([]);
    const priv = doc(
      [app, infra("db", "db", "aws_db_instance", { public: "false" })],
      [edge("app", "db")],
    );
    expect(run(priv, "security.public_exposure")).toEqual([]);
  });

  it("security.unauthenticated_api", () => {
    const d = doc([infra("api", "service", "openapi.api", { auth: "none", public: "true" })], []);
    expect(run(d, "security.unauthenticated_api")).toMatchObject([{ severity: "warning" }]);
    const internal = doc([infra("api", "service", "openapi.api", { auth: "none" })], []);
    expect(run(internal, "security.unauthenticated_api")).toMatchObject([{ severity: "info" }]);
    const secured = doc([infra("api", "service", "openapi.api", { auth: "bearer" })], []);
    expect(run(secured, "security.unauthenticated_api")).toEqual([]);
  });

  it("security.privileged_workload", () => {
    expect(
      run(
        doc([infra("w", "service", "Deployment", { privileged: "true" })], []),
        "security.privileged_workload",
      ),
    ).toHaveLength(1);
    expect(
      run(
        doc([infra("w", "service", "Deployment", { privileged: "false" })], []),
        "security.privileged_workload",
      ),
    ).toEqual([]);
  });

  it("security.inline_secret", () => {
    const f = run(
      doc([infra("w", "service", "compose.service", { secrets_inline: "true" })], []),
      "security.inline_secret",
    );
    expect(f).toMatchObject([{ severity: "error", id: "security.inline_secret:w" }]);
    expect(
      run(doc([infra("w", "service", "compose.service", {})], []), "security.inline_secret"),
    ).toEqual([]);
  });

  it("security.unencrypted_store only on stores with encrypted=false", () => {
    expect(
      run(
        doc([infra("b", "service", "aws_s3_bucket", { encrypted: "false" })], []),
        "security.unencrypted_store",
      ),
    ).toHaveLength(1);
    expect(
      run(
        doc([infra("b", "service", "aws_instance", { encrypted: "false" })], []),
        "security.unencrypted_store",
      ),
    ).toEqual([]);
    expect(run(doc([node("db", "db")], []), "security.unencrypted_store")).toEqual([]);
  });
});
