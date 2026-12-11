import type { CanonicalDocument, CanonicalNode, GroupKind } from "@archflow/canonical-model";
import type { EngineNodeStyle } from "./engine-document.ts";

/**
 * Typed infrastructure diagrams (canonical minor 6: `node.service`, `group.kind`).
 *
 * The engine has no image primitive and no containers. ArchFlow therefore draws typed containers
 * under the engine's frame and service icons, labels and step badges over it (apps/web
 * `aws-render.ts`). The engine still lays out, routes and animates everything: its node for a
 * service keeps the canonical rectangle (connectors and packets attach to it), but draws no
 * generic box, accent, glyph or title (see `serviceNodeStyle`). Documents without `service` and
 * `kind` are adapted exactly as before.
 */

/** Corner radius of a service node's engine box: unique, so the box is found in the display list. */
export const SERVICE_NODE_RADIUS = 7.25;

/** Does the document use typed services or typed containers? */
export const hasTypedContent = (doc: CanonicalDocument): boolean =>
  doc.diagram.nodes.some((n) => n.service !== undefined) ||
  doc.diagram.groups.some((g) => g.kind !== undefined);

/** Is this node drawn as a service tile (icon + label) instead of an engine box? */
export const isServiceNode = (n: CanonicalNode): boolean => n.service !== undefined;

/**
 * Engine style of a service node: a box in the colour it sits on (`surface`: the background or
 * the fill of its container), without shadow, glyph or visible border, so nothing generic shows
 * while the node is in its normal state. A state change (down, busy, ...) still tints the box and
 * rings it in the state colour, dimming and effects still fade or move it, and glow rings still
 * surround it: the icon tile painted over it follows all of these.
 */
export function serviceNodeStyle(surface: string): EngineNodeStyle {
  return {
    shape: "rounded",
    cornerRadius: SERVICE_NODE_RADIUS,
    fill: surface,
    stroke: surface,
    strokeWidth: 0,
    shadow: false,
    showIcon: false,
  };
}

/**
 * Text the engine draws for a service node: none. Its title is the tile label (drawn by ArchFlow)
 * and its second line (subtitle or state name) is a single space; a state's name is shown by the
 * tile's own state badge.
 */
export const SERVICE_NODE_TEXT = " ";

/** A typed container with a rectangle: drawn by ArchFlow under the engine frame. */
export interface ContainerFrame {
  id: string;
  label: string;
  kind: GroupKind;
  frame: { x: number; y: number; w: number; h: number };
  /** Nesting depth (0 = top level). */
  depth: number;
  /** Nearest typed ancestor container (through plain groups), if any. */
  parent?: string;
}

/**
 * Typed groups that have a frame, in drawing order: outer containers first (by depth), then
 * document order. Plain groups (no `kind`) are not included: they stay flattened as before.
 */
export function typedContainers(doc: CanonicalDocument): ContainerFrame[] {
  const byId = new Map(doc.diagram.groups.map((g) => [g.id, g]));
  const depth = (id: string): number => {
    let d = 0;
    const seen = new Set<string>([id]);
    let p = byId.get(id)?.parentId;
    while (p !== undefined && !seen.has(p) && byId.has(p)) {
      seen.add(p);
      d++;
      p = byId.get(p)!.parentId;
    }
    return d;
  };
  const typedParent = (id: string): string | undefined => {
    const seen = new Set<string>([id]);
    let p = byId.get(id)?.parentId;
    while (p !== undefined && !seen.has(p) && byId.has(p)) {
      if (byId.get(p)!.kind !== undefined) return p;
      seen.add(p);
      p = byId.get(p)!.parentId;
    }
    return undefined;
  };
  return doc.diagram.groups
    .map((g, index) => ({ g, index, depth: depth(g.id) }))
    .filter(({ g }) => g.kind !== undefined && g.frame !== undefined)
    .sort((a, b) => a.depth - b.depth || a.index - b.index)
    .map(({ g, depth: d }) => {
      const parent = typedParent(g.id);
      return {
        id: g.id,
        label: g.label,
        kind: g.kind!,
        frame: { x: g.frame!.x, y: g.frame!.y, w: g.frame!.w, h: g.frame!.h },
        depth: d,
        ...(parent !== undefined ? { parent } : {}),
      };
    });
}
