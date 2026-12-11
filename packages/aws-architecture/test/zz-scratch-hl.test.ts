import { test } from "vitest";
import { writeFileSync } from "node:fs";
import { parseCanonical } from "@archflow/canonical-model";
import { AWS_FIXTURE_IDS, buildAwsFixture, validateAwsHierarchy, layoutAws } from "../src/index.ts";
const S = "C:/Users/Anjinappa N/AppData/Local/Temp/claude/s/429768495678/scratchpad/";
test("x", () => {
  const out: string[] = [];
  for (const id of AWS_FIXTURE_IDS) {
    const d = buildAwsFixture(id);
    const v = parseCanonical(d);
    const a = validateAwsHierarchy(d);
    const again = JSON.stringify(layoutAws(d)) === JSON.stringify(d);
    out.push(`${id}: canon errors ${JSON.stringify(v.errors)} warnings ${JSON.stringify(v.warnings)} aws ${JSON.stringify(a)} idem ${again}`);
    // svg
    const parts: string[] = [];
    let W = 0, H = 0;
    for (const g of d.diagram.groups) { const f = g.frame!; W = Math.max(W, f.x+f.w); H = Math.max(H, f.y+f.h);
      parts.push(`<rect x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}" fill="none" stroke="#888" stroke-dasharray="${g.kind?.includes("availability")?"6 4":""}"/><text x="${f.x+6}" y="${f.y+16}" font-size="12">${g.label} [${g.kind}]</text>`); }
    const nm = new Map(d.diagram.nodes.map(n => [n.id, n]));
    for (const n of d.diagram.nodes) { W = Math.max(W, n.x+n.w); H = Math.max(H, n.y+n.h);
      parts.push(`<rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" fill="#eef" stroke="#33a"/><text x="${n.x+4}" y="${n.y+50}" font-size="11">${n.label}</text>`); }
    for (const e of d.diagram.edges) { const a = nm.get(e.from)!, b = nm.get(e.to)!;
      const w = e.waypoints ?? [];
      const pts = [w[0] ? port(a, w[0]) : {x:a.x+a.w/2,y:a.y+a.h/2}, ...w, w.length ? port(b, w[w.length-1]!) : {x:b.x+b.w/2,y:b.y+b.h/2}];
      parts.push(`<polyline points="${pts.map(p=>p.x+","+p.y).join(" ")}" fill="none" stroke="${e.stroke==="dashed"?"#c33":"#000"}" stroke-width="1.5" marker-end="url(#m)"/>`);
      if (e.label) { const p = pts[Math.floor(pts.length/2)]!; parts.push(`<text x="${p.x+3}" y="${p.y-3}" font-size="10" fill="#a50">${e.label}</text>`); }
    }
    writeFileSync(S + `fx-${id}.svg`, `<svg xmlns="http://www.w3.org/2000/svg" width="${W+40}" height="${H+40}" style="background:#fff"><defs><marker id="m" markerWidth="8" markerHeight="8" refX="8" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 z"/></marker></defs>${parts.join("")}</svg>`);
  }
  writeFileSync(S + "fx.txt", out.join("\n"));
});
function port(r: {x:number;y:number;w:number;h:number}, p: {x:number;y:number}) {
  if (p.y >= r.y && p.y <= r.y + r.h) { if (p.x >= r.x + r.w) return { x: r.x + r.w, y: p.y }; if (p.x <= r.x) return { x: r.x, y: p.y }; }
  if (p.x >= r.x && p.x <= r.x + r.w) { if (p.y >= r.y + r.h) return { x: p.x, y: r.y + r.h }; if (p.y <= r.y) return { x: p.x, y: r.y }; }
  return { x: r.x + r.w/2, y: r.y + r.h/2 };
}
