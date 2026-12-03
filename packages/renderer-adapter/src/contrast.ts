import {
  NODE_STATES,
  type CanonicalDocument,
  type CanonicalEdge,
  type PacketEvent,
} from "@archflow/canonical-model";
import { THEMES, contrastRatio, type ThemeId } from "./themes.ts";

/**
 * Contrast findings for one document in one theme (WCAG 2: 4.5:1 for text, 3:1 for non-text).
 *
 * Only what the document actually draws is checked, against the background the engine paints:
 * the theme's own, or for `default` the diagram's `background`. Translucent colours are
 * composited first, as the canvas does. Pure and deterministic; nothing is ever recoloured.
 *
 * Not covered: components faded by "dim inactive" (faded on purpose), and text or lines that
 * cross another component, connector or packet.
 */

export const CONTRAST_CODES = {
  title: "contrast.title",
  subtitle: "contrast.subtitle",
  edgeLabel: "contrast.edge_label",
  packetLabel: "contrast.packet_label",
  timerLabel: "contrast.timer_label",
  connector: "contrast.connector",
  arrowhead: "contrast.arrowhead",
  asyncLink: "contrast.async_link",
  stateRing: "contrast.state_ring",
  highlight: "contrast.highlight",
  nodeBoundary: "contrast.node_boundary",
} as const;

export type ContrastCode = (typeof CONTRAST_CODES)[keyof typeof CONTRAST_CODES];

export interface ContrastFinding {
  /** Stable for the same element kind and colour pair. */
  id: string;
  /** `contrast.*` (see CONTRAST_CODES). */
  code: string;
  severity: "warning" | "info";
  message: string;
  suggestion: string;
  nodes: string[];
  edges: string[];
}

const TEXT_MIN = 4.5;
const NON_TEXT_MIN = 3;

// colours and opacities the engine and the player fix, whatever the theme
/** `Engine/Scene.cpp`: backing of the packet label chip, at 82 % opacity. */
const CHIP_FILL = "#0b1220";
const CHIP_OPACITY = 0.82;
/** `Engine/Scene.cpp` _DrawTimer: the caption under the countdown ring. */
const TIMER_LABEL = "#cbd5e1";
/** `Engine/Scene.cpp` kArrowColor: arrowheads without a design system or an own edge colour. */
const PLAIN_ARROW = "#8aa0c0";
const SUBTITLE_OPACITY = 0.85;
/** `Engine/Scene.cpp` _DrawLink: the running dashes on an asynchronous connector. */
const LINK_OPACITY = 0.9;
/** apps/web player highlight: amber outline over a dark under-stroke. */
const HIGHLIGHT = "#ffc83d";
const HIGHLIGHT_UNDER = "#1b1400";
const HIGHLIGHT_UNDER_OPACITY = 0.9;

/** Themes proposed as a fix, in this order, if they have no finding of the same kind. */
const ALTERNATIVES: readonly ThemeId[] = ["high-contrast", "midnight", "dark", "light"];

/** `top` at `alpha` over `bottom`, blended in sRGB as the canvas does. */
function over(top: string, bottom: string, alpha: number): string {
  return (
    "#" +
    [1, 3, 5]
      .map((i) => {
        const a = parseInt(top.slice(i, i + 2), 16);
        const b = parseInt(bottom.slice(i, i + 2), 16);
        return Math.round(a * alpha + b * (1 - alpha))
          .toString(16)
          .padStart(2, "0");
      })
      .join("")
  );
}

interface Pair {
  code: ContrastCode;
  /** What is drawn, e.g. "Component title". */
  element: string;
  fg: string;
  bg: string;
  ratio: number;
  min: number;
  nodes: Set<string>;
  edges: Set<string>;
}

/** Every failing colour pair, one entry per element kind and pair. */
function failingPairs(theme: ThemeId, doc: CanonicalDocument): Pair[] {
  const spec = THEMES[theme];
  const p = spec.palette;
  const background = (
    spec.scene?.background ??
    doc.diagram.background ??
    p.background
  ).toLowerCase();
  const { nodes, edges } = doc.diagram;
  const events = doc.scenario?.events ?? [];
  const found = new Map<string, Pair>();

  const check = (
    code: ContrastCode,
    element: string,
    fg: string,
    bg: string,
    min: number,
    where: { nodes?: readonly string[]; edges?: readonly string[] },
    ratio = contrastRatio(fg, bg),
  ): void => {
    if (ratio >= min) return;
    const key = `${code}:${fg}:${bg}`;
    let pair = found.get(key);
    if (!pair) {
      pair = { code, element, fg, bg, ratio, min, nodes: new Set(), edges: new Set() };
      found.set(key, pair);
    }
    for (const id of where.nodes ?? []) pair.nodes.add(id);
    for (const id of where.edges ?? []) pair.edges.add(id);
  };

  // components: every one starts in `ok`; other states only where an event sets them
  for (const state of NODE_STATES) {
    const ids =
      state === "ok"
        ? nodes.map((n) => n.id)
        : events.flatMap((e) => (e.type === "node_state" && e.state === state ? [e.nodeId] : []));
    const colors = p.states[state];
    if (ids.length === 0 || !colors) continue;
    const where = { nodes: ids };
    check(
      CONTRAST_CODES.title,
      `Component title (${state} state)`,
      p.text,
      colors.fill,
      TEXT_MIN,
      where,
    );
    if (p.subtitle !== undefined)
      check(
        CONTRAST_CODES.subtitle,
        `Subtitle or state line (${state} state)`,
        over(p.subtitle, colors.fill, SUBTITLE_OPACITY),
        colors.fill,
        TEXT_MIN,
        where,
      );
    // either the outline or the fill is enough to see where a component is
    const best =
      contrastRatio(colors.ring, background) >= contrastRatio(colors.fill, background)
        ? colors.ring
        : colors.fill;
    check(
      CONTRAST_CODES.nodeBoundary,
      `Component outline (${state} state)`,
      best,
      background,
      NON_TEXT_MIN,
      where,
    );
    if (state === "warn" || state === "down")
      check(
        CONTRAST_CODES.stateRing,
        `Ring of the ${state} state`,
        colors.ring,
        background,
        NON_TEXT_MIN,
        where,
      );
  }

  for (const e of edges) {
    const where = { edges: [e.id] };
    const own =
      e.interaction === "monitoring"
        ? spec.connectors.monitoring
        : e.interaction === "response"
          ? spec.connectors.response
          : undefined;
    const line = own ?? p.edge;
    check(CONTRAST_CODES.connector, "Connector line", line, background, NON_TEXT_MIN, where);
    const arrow = own ?? (spec.designSystem ? p.edge : PLAIN_ARROW);
    // an arrowhead in the line's colour is already covered by the connector check
    if (arrow !== line && e.direction !== "none" && e.arrowHead !== "none")
      check(CONTRAST_CODES.arrowhead, "Arrowhead", arrow, background, NON_TEXT_MIN, where);
    if (e.label)
      check(
        CONTRAST_CODES.edgeLabel,
        "Connector label",
        e.interaction === "monitoring" ? spec.connectors.monitoringLabel : p.edgeLabel,
        background,
        TEXT_MIN,
        where,
      );
    // the highlight is visible if either of its two strokes stands out
    const under = over(HIGHLIGHT_UNDER, background, HIGHLIGHT_UNDER_OPACITY);
    check(
      CONTRAST_CODES.highlight,
      "Highlight outline",
      HIGHLIGHT,
      background,
      NON_TEXT_MIN,
      where,
      Math.max(contrastRatio(HIGHLIGHT, background), contrastRatio(under, background)),
    );
  }

  const edgeOf = (e: PacketEvent): CanonicalEdge | undefined =>
    edges.find((c) =>
      e.edgeId !== undefined
        ? c.id === e.edgeId
        : (c.from === e.from && c.to === e.to) || (c.from === e.to && c.to === e.from),
    );
  const chip = over(CHIP_FILL, background, CHIP_OPACITY);
  for (const e of events) {
    if (e.type === "timeout") {
      if ((e.label ?? "timeout") !== "")
        check(
          CONTRAST_CODES.timerLabel,
          "Timeout caption (fixed engine colour)",
          TIMER_LABEL,
          background,
          TEXT_MIN,
          { nodes: [e.nodeId] },
        );
      continue;
    }
    if (e.type !== "packet") continue;
    const edge = edgeOf(e);
    const where = { nodes: [e.from, e.to], edges: edge ? [edge.id] : [] };
    if (edge?.interaction === "async_message")
      check(
        CONTRAST_CODES.asyncLink,
        "Running dashes of an asynchronous connector",
        over(spec.connectors.async, background, LINK_OPACITY),
        background,
        NON_TEXT_MIN,
        { edges: [edge.id] },
      );
    const color = e.variant === "probe" ? spec.connectors.monitoring : p.variants?.[e.variant];
    if (e.label && color !== undefined)
      check(
        CONTRAST_CODES.packetLabel,
        `Packet label (${e.variant}) on the engine's dark chip`,
        color,
        chip,
        TEXT_MIN,
        where,
      );
  }

  const order = Object.values(CONTRAST_CODES);
  return [...found.values()].sort((a, b) => order.indexOf(a.code) - order.indexOf(b.code));
}

/** Contrast problems of `doc` drawn with `theme`. The document is not changed. */
export function checkContrast(theme: ThemeId, doc: CanonicalDocument): ContrastFinding[] {
  const pairs = failingPairs(theme, doc);
  const others = new Map<ThemeId, Set<ContrastCode>>();
  const codesOf = (id: ThemeId): Set<ContrastCode> => {
    let codes = others.get(id);
    if (!codes) {
      codes = new Set(failingPairs(id, doc).map((q) => q.code));
      others.set(id, codes);
    }
    return codes;
  };
  const replacesBackground = !THEMES[theme].scene && doc.diagram.background !== undefined;

  return pairs.map((q) => {
    const alternative = ALTERNATIVES.find((id) => id !== theme && !codesOf(id).has(q.code));
    const actions = [
      ...(replacesBackground ? ["remove diagram.background"] : []),
      ...(alternative ? [`switch to the ${THEMES[alternative].label} theme`] : []),
    ];
    const text = actions.join(" or ") || "try another theme";
    // rounded down, so a failing ratio never reads as the required minimum
    const shown = (Math.floor(q.ratio * 100) / 100).toFixed(2);
    return {
      id: `${q.code}:${q.fg}:${q.bg}`,
      code: q.code,
      severity: q.code === CONTRAST_CODES.nodeBoundary ? "info" : "warning",
      message: `${q.element}: ${q.fg} on ${q.bg} has a contrast of ${shown}:1; at least ${q.min}:1 is needed.`,
      suggestion: `${text[0]!.toUpperCase()}${text.slice(1)}.`,
      nodes: [...q.nodes],
      edges: [...q.edges],
    };
  });
}
