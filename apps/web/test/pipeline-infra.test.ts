import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { validateCanonical } from "@archflow/canonical-model";
import {
  detectKind,
  joinTerraformFiles,
  prepare,
  splitTerraformFiles,
  type SourceKind,
} from "../src/pipeline.ts";
import type { Sample } from "../src/samples.ts";

/** Phase 4: infrastructure sources through the same pipeline as diagrams. */

const fixture = (p: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../fixtures/${p}`, import.meta.url)), "utf8");

async function samples(): Promise<Sample[]> {
  const out = await build({
    entryPoints: [fileURLToPath(new URL("../src/samples.ts", import.meta.url))],
    bundle: true,
    write: false,
    format: "esm",
    loader: { ".txt": "text", ".mmd": "text", ".drawio": "text", ".puml": "text" },
  });
  const url = `data:text/javascript;base64,${Buffer.from(out.outputFiles[0]!.text).toString("base64")}`;
  return ((await import(/* @vite-ignore */ url)) as { SAMPLES: Sample[] }).SAMPLES;
}

const TF = `resource "aws_lb" "web" {
  name = "web"
}
resource "aws_instance" "app" {
  ami = "ami-1"
}
resource "aws_lb_target_group_attachment" "a" {
  target_id = aws_instance.app.id
}
`;
const TF_JSON = JSON.stringify({ resource: { aws_s3_bucket: { logs: { bucket: "logs" } } } });
const OPENAPI_JSON = fixture("infra/openapi/petstore.json");
const COMPOSE = fixture("infra/compose/small.yml");
const K8S = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
spec:
  replicas: 2
  selector:
    matchLabels: { app: api }
  template:
    metadata:
      labels: { app: api }
    spec:
      containers:
        - name: api
          image: example/api:1
---
apiVersion: v1
kind: Service
metadata:
  name: api
spec:
  selector: { app: api }
  ports:
    - port: 80
`;

describe("detectKind: infrastructure first", () => {
  it.each<[string, string, string | undefined, SourceKind]>([
    ["terraform HCL by content", TF, undefined, "terraform"],
    ["terraform by .tf name", "# empty\n", "main.tf", "terraform"],
    [".tf.json is Terraform, not canonical JSON", TF_JSON, "main.tf.json", "terraform"],
    ["Terraform JSON by content", TF_JSON, undefined, "terraform"],
    ["OpenAPI JSON is not canonical JSON", OPENAPI_JSON, "petstore.json", "openapi"],
    ["OpenAPI YAML by content", fixture("infra/openapi/petstore.yaml"), undefined, "openapi"],
    ["compose.yaml by name", COMPOSE, "compose.yaml", "compose"],
    ["compose by content", COMPOSE, undefined, "compose"],
    ["kubernetes by content", K8S, "app.yaml", "kubernetes"],
  ])("%s", (_n, text, name, kind) => {
    expect(detectKind(text, name)).toBe(kind);
  });

  it("keeps canonical JSON, Mermaid and text as before", () => {
    const canonical = fixture("scenarios/order-flow.canonical.json");
    expect(detectKind(canonical, "order-flow.archflow.json")).toBe("json");
    expect(detectKind(canonical)).toBe("json");
    expect(detectKind("flowchart LR\n A --> B")).toBe("mermaid");
    expect(detectKind("User -> API -> DB")).toBe("text");
    expect(detectKind("<mxfile></mxfile>", "a.drawio")).toBe("drawio");
  });
});

describe("Terraform files in one editor", () => {
  it("joins several files with markers and splits them back", () => {
    const files = [
      { name: "main.tf", text: TF },
      { name: "s3.tf.json", text: TF_JSON },
    ];
    const joined = joinTerraformFiles(files);
    expect(detectKind(joined)).toBe("terraform");
    const back = splitTerraformFiles(joined)!;
    expect(back.map((f) => f.name)).toEqual(["main.tf", "s3.tf.json"]);
    expect(back[0]!.text.trim()).toBe(TF.trim());
    expect(back[1]!.text.trim()).toBe(TF_JSON);
    expect(joinTerraformFiles([files[0]!])).toBe(TF);
    expect(splitTerraformFiles(TF)).toBeUndefined();
  });
});

describe("prepare: infrastructure to engine JSON", () => {
  const cases: [SourceKind, string, string][] = [
    ["terraform", TF, "main.tf"],
    ["kubernetes", K8S, "app.yaml"],
    ["compose", COMPOSE, "compose.yaml"],
    ["openapi", OPENAPI_JSON, "petstore.json"],
  ];
  it.each(cases)("%s prepares with provenance", async (kind, text, fileName) => {
    const r = await prepare(kind, text, {}, undefined, {}, { fileName });
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    expect(r.issues.filter((i) => i.level === "error")).toEqual([]);
    expect(r.diagram.diagram.nodes.length).toBeGreaterThan(0);
    expect(r.diagram.diagram.nodes.every((n) => n.provenance?.format === kind)).toBe(true);
    expect(r.scenarioOrigin).toBe("generated");
    expect(JSON.parse(r.engineJson)).toBeTypeOf("object");
    // the saved document (Download JSON) reopens as ArchFlow JSON with its provenance
    const saved = JSON.stringify(r.document);
    expect(detectKind(saved, "x.archflow.json")).toBe("json");
    const again = await prepare("json", saved);
    if (!again.ok) throw new Error(JSON.stringify(again.issues));
    expect(again.document.diagram.nodes.map((n) => n.provenance)).toEqual(
      r.document.diagram.nodes.map((n) => n.provenance),
    );
    expect(validateCanonical(again.document).ok).toBe(true);
  });

  it("several Terraform files import as one configuration", async () => {
    const joined = joinTerraformFiles([
      { name: "main.tf", text: TF },
      { name: "s3.tf.json", text: TF_JSON },
    ]);
    const r = await prepare("terraform", joined);
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    const files = new Set(r.diagram.diagram.nodes.map((n) => n.provenance?.file));
    expect(files.has("main.tf")).toBe(true);
    expect(files.has("s3.tf.json")).toBe(true);
  });

  it("reports importer errors as issues (nothing animated)", async () => {
    const r = await prepare(
      "terraform",
      'resource "aws_instance" "x" {',
      {},
      undefined,
      {},
      {
        fileName: "bad.tf",
      },
    );
    expect(r.ok).toBe(false);
    expect(r.issues.some((i) => i.level === "error" && i.code.startsWith("terraform."))).toBe(true);
    const k = await prepare("kubernetes", "apiVersion: v1\nkind: [", {});
    expect(k.ok).toBe(false);
  });

  it("every bundled infrastructure example animates", async () => {
    const infra = (await samples()).filter((s) =>
      ["terraform", "kubernetes", "compose", "openapi"].includes(s.kind),
    );
    expect(infra.map((s) => s.kind).sort()).toEqual([
      "compose",
      "kubernetes",
      "openapi",
      "terraform",
    ]);
    for (const s of infra) {
      expect(detectKind(s.text, s.fileName), s.id).toBe(s.kind);
      const r = await prepare(s.kind, s.text, {}, undefined, {}, { fileName: s.fileName! });
      if (!r.ok) throw new Error(`${s.id}: ${JSON.stringify(r.issues)}`);
      expect(r.diagram.diagram.nodes.length, s.id).toBeGreaterThanOrEqual(3);
      expect(r.diagram.diagram.edges.length, s.id).toBeGreaterThanOrEqual(2);
      expect(
        r.issues.filter((i) => i.level === "error"),
        s.id,
      ).toEqual([]);
    }
  });
});
