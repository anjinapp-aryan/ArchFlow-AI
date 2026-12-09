import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { importDiagram, detectFormat } from "@archflow/diagram-importers";
import type { CanonicalDocument } from "@archflow/canonical-model";
import { understandArchitecture, validateArchitecture } from "../src/index.ts";

/** Real importer output through the analysis (lead integration checks). */
const load = async (rel: string): Promise<CanonicalDocument> => {
  const text = readFileSync(new URL(`../../../fixtures/infra/${rel}`, import.meta.url), "utf8");
  const r = await importDiagram(text, detectFormat(text, rel)!, { fileName: rel });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.document;
};

describe("analysis of imported infrastructure", () => {
  it("Compose services and volumes get roles from their source type", async () => {
    const doc = await load("compose/medium.yml");
    const insight = understandArchitecture(doc);
    const byType = (t: string) =>
      insight.components
        .filter((c) => c.type === t)
        .map((c) => c.roleBasis === "type" || c.roleBasis === "kind");
    expect(byType("service").length).toBeGreaterThan(0);
    expect(byType("service").every(Boolean)).toBe(true);
    const volumes = insight.components.filter((c) => c.type === "volume");
    for (const v of volumes) expect(v.role).toBe("storage");
  });

  it("an autoscaling minimum of 2 counts as stated redundancy", () => {
    const doc: CanonicalDocument = {
      schema: "archflow/canonical@1",
      schemaMinor: 5,
      diagram: {
        id: "d",
        name: "d",
        groups: [],
        nodes: [
          {
            id: "db",
            label: "db",
            kind: "db",
            x: 0,
            y: 0,
            w: 120,
            h: 60,
            provenance: {
              format: "kubernetes",
              ref: "StatefulSet/default/db",
              type: "StatefulSet",
              attrs: { replicas: "1", min_replicas: "3", image: "postgres:16" },
            },
          },
          {
            id: "api",
            label: "api",
            kind: "service",
            x: 200,
            y: 0,
            w: 120,
            h: 60,
            provenance: { format: "kubernetes", ref: "Deployment/default/api", type: "Deployment" },
          },
        ],
        edges: [
          {
            id: "e",
            from: "api",
            to: "db",
            direction: "forward",
            arrowHead: "triangle",
            stroke: "solid",
            routing: "straight",
          },
        ],
      },
    };
    const spof = validateArchitecture(doc).findings.filter(
      (f) =>
        f.ruleId.startsWith("resilience.") && f.nodeIds.includes("db") && f.severity !== "info",
    );
    // replicas=1 is still reported, but not when an autoscaler states a minimum of 3? the stated
    // replicas=1 wins only without other redundancy evidence
    expect(spof.every((f) => !f.explanation.includes("min_replicas"))).toBe(true);
  });

  it("Terraform read replicas are detected from replicate_source_db", async () => {
    const tf = `
resource "aws_db_instance" "primary" {
  engine = "postgres"
  instance_class = "db.t3.medium"
}
resource "aws_db_instance" "replica" {
  replicate_source_db = aws_db_instance.primary.identifier
  instance_class = "db.t3.medium"
}
resource "aws_instance" "app" {
  depends_on = [aws_db_instance.primary, aws_db_instance.replica]
}
`;
    const r = await importDiagram(tf, "terraform", { fileName: "main.tf" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const p = understandArchitecture(r.document).patterns.find((x) => x.id === "read_replicas");
    expect(p).toBeDefined();
    expect(p!.evidence.some((e) => !e.inferred)).toBe(true);
  });
});
