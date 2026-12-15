import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { importKubernetes } from "@archflow/diagram-importers";
import { validateCanonical } from "@archflow/canonical-model";
import { validateAwsHierarchy } from "@archflow/aws-architecture";
import { MemoryProvider } from "../src/memory-provider.ts";
import { TEMPLATES, buildTemplate, createFromTemplate } from "../src/templates.ts";
import { detectArchitectureType } from "../src/documents.ts";
import { openWorkspace } from "../src/workspace.ts";
import { WorkspaceEvents } from "../src/events.ts";
import { testEnv } from "./test-env.ts";

describe("templates", () => {
  it("have unique ids and cover the documented categories", () => {
    expect(new Set(TEMPLATES.map((t) => t.id)).size).toBe(TEMPLATES.length);
    const cats = new Set(TEMPLATES.map((t) => t.category));
    for (const c of ["starter", "microservices", "event-driven", "serverless", "containers"])
      expect(cats.has(c as never), c).toBe(true);
  });

  for (const t of TEMPLATES)
    it(`${t.id} builds a valid, editable document of the declared type`, () => {
      const doc = buildTemplate(t.id);
      const r = validateCanonical(doc);
      expect(r.ok, JSON.stringify(r.errors.slice(0, 2))).toBe(true);
      expect(doc.schemaMinor).toBe(6);
      expect(detectArchitectureType(doc)).toBe(t.architectureType);
      if (t.architectureType === "aws" && (doc.diagram.groups ?? []).some((g) => g.kind)) {
        expect(validateAwsHierarchy(doc).errors).toEqual([]);
      }
      // a fresh copy each time: editing one never changes the template
      doc.diagram.nodes[0]!.label = "edited";
      expect(buildTemplate(t.id).diagram.nodes[0]!.label).not.toBe("edited");
    });

  it("kubernetes-shop is exactly the Kubernetes importer output for the fixture, without secrets", async () => {
    const yaml = readFileSync(
      fileURLToPath(new URL("../../../fixtures/infra/kubernetes/medium.yaml", import.meta.url)),
      "utf8",
    );
    const r = importKubernetes(yaml, {
      diagramId: "kubernetes-shop",
      name: "Kubernetes shop services",
    });
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    const committed = JSON.parse(
      readFileSync(
        fileURLToPath(new URL("../templates/kubernetes-shop.canonical.json", import.meta.url)),
        "utf8",
      ),
    ) as unknown;
    expect(committed).toEqual(JSON.parse(JSON.stringify(r.document)));
    expect(buildTemplate("kubernetes-shop")).toEqual(committed);
    // the fixture contains a Secret with a literal value; the importer redacts it
    expect(yaml).toContain("hunter2-SUPER-secret-value");
    expect(JSON.stringify(committed)).not.toContain("hunter2");
    const ws = await openWorkspace({
      provider: new MemoryProvider(),
      env: testEnv(4),
      events: new WorkspaceEvents({ channel: null }),
    });
    const pr = await ws.projects.create({ name: "K8s" });
    const doc = await createFromTemplate(ws, pr.id, "kubernetes-shop");
    expect(doc.sourceSummary).toEqual({ nodeCount: 12, edgeCount: 11 });
    expect(doc.architectureType).toBe("canonical");
    ws.close();
  });

  it("unknown template ids are not-found", () => {
    expect(() => buildTemplate("nope")).toThrow(/unknown template/);
  });

  it("createFromTemplate stores the document with an initial template version", async () => {
    const ws = await openWorkspace({
      provider: new MemoryProvider(),
      env: testEnv(3),
      events: new WorkspaceEvents({ channel: null }),
    });
    const pr = await ws.projects.create({ name: "From templates" });
    const doc = await createFromTemplate(ws, pr.id, "aws-serverless");
    expect(doc.architectureType).toBe("aws");
    expect(doc.currentVersionId).toMatch(/^v_/);
    const versions = await ws.versions.list(doc.id);
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ source: "template", documentId: doc.id });
    expect((await ws.projects.get(pr.id))?.documentCount).toBe(1);
    ws.close();
  });
});
