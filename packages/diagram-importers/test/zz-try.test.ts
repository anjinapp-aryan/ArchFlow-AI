import { readFileSync } from "node:fs";
import { it } from "vitest";
import { importDiagram, detectFormat } from "@archflow/diagram-importers";
it("dump", async () => {
  for (const f of ["three-tier.tf", "three-tier.cfn.yaml", "serverless.cfn.json"]) {
    const t = readFileSync(`G:/CLAUDE_WORK_SPACE/ArchFlow AI/fixtures/infra/aws/${f}`, "utf8");
    const fmt = detectFormat(t, f)!;
    const r = await importDiagram(t, fmt, { fileName: f });
    console.log("=====", f, fmt, r.ok, JSON.stringify(r.warnings.map((w) => w.code + ": " + w.message)));
    if (!r.ok) { console.log(JSON.stringify(r.errors)); continue; }
    const d = r.document.diagram;
    for (const g of d.groups) console.log("G", g.id, g.kind, JSON.stringify(g.label), "<", g.parentId);
    for (const n of d.nodes) console.log("N", n.id, n.kind, n.service, JSON.stringify(n.label), "in", n.groupId, JSON.stringify(n.provenance?.attrs));
    for (const e of d.edges) console.log("E", e.from, "->", e.to, e.interaction, e.provenance?.evidence, e.provenance?.inferred ? "INF" : "");
  }
});
