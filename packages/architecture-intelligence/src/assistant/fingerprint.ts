import type { CanonicalDocument } from "@archflow/canonical-model";

/**
 * Stable fingerprint of what a diagram means: node, edge and group ids plus their semantic
 * fields. Geometry (positions, sizes, waypoints, anchors, routing), the animation scenario, the
 * story and the presentation are deliberately ignored, so dragging a node or editing the
 * animation does not invalidate a pending change proposal, while any structural or semantic
 * edit (label, kind, group, endpoints, interaction, provenance identity) does.
 *
 * Not a security primitive: two interleaved 32-bit FNV-1a hashes, rendered as 16 hex characters.
 */
export function documentFingerprint(doc: CanonicalDocument): string {
  const d = doc.diagram;
  const rows: string[] = [];
  for (const n of d.nodes) {
    const p = n.provenance;
    rows.push(
      "n" +
        JSON.stringify([
          n.id,
          n.label,
          n.subtitle ?? "",
          n.kind,
          n.groupId ?? "",
          p ? [p.format, p.ref, p.type ?? ""] : null,
        ]),
    );
  }
  for (const e of d.edges) {
    rows.push(
      "e" +
        JSON.stringify([
          e.id,
          e.from,
          e.to,
          e.label ?? "",
          e.direction,
          e.stroke,
          e.interaction ?? "",
        ]),
    );
  }
  for (const g of d.groups) rows.push("g" + JSON.stringify([g.id, g.label, g.parentId ?? ""]));
  rows.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return hash16(rows.join("\n"));
}

function hash16(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    h2 ^= h2 >>> 13;
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 0x85ebca6b);
  h2 = Math.imul(h2 ^ (h2 >>> 15), 0xc2b2ae35);
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  return hex(h1) + hex(h2 ^ Math.imul(text.length, 0x9e3779b1));
}
