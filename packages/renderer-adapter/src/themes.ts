import {
  NODE_KINDS,
  PRESENTATION_THEMES,
  type PresentationThemeId,
} from "@archflow/canonical-model";
import { CONNECTOR_COLORS } from "./connector-style.ts";

/**
 * Visual themes, built on the engine's own design systems.
 *
 * The pinned engine (AnimatedDiagrams v2.2.0, `Model/Library.cpp` MakeDesignSystems) ships
 * built-in design systems with the ids used here. A document names one with its top-level
 * `designSystem`; the engine then resolves node, state and packet colours, edge style and font
 * from it when drawing. The scene colours (background, edges, text) are copied into the
 * document's `scene` exactly as the engine's own ApplyDesignSystem does, because the player
 * reads them from the scene.
 *
 * `default` adds nothing to the document: it is today's appearance, byte for byte.
 *
 * `blueprint`, `midnight` and `mono` are document-local design systems (`library`).
 *
 * `palette` repeats the engine colours ArchFlow relies on (from `Model/Library.cpp` and
 * `Model/Catalog.cpp` at the pinned revision) so contrast can be checked in tests; a browser test
 * confirms the engine really draws with them. Two values deliberately differ from the engine's
 * built-in look, both for contrast (see `overrides`).
 */

export const THEME_IDS = PRESENTATION_THEMES;
export type ThemeId = PresentationThemeId;

export interface ConnectorPalette {
  async: string;
  monitoring: string;
  monitoringLabel: string;
  response: string;
}

export interface StateColors {
  fill: string;
  ring: string;
}

export type PacketColorVariant = "request" | "response" | "retry" | "error" | "success" | "event";

export interface ThemeSpec {
  id: ThemeId;
  label: string;
  /** Engine design-system id; undefined for the default look. */
  designSystem?: string;
  /**
   * Document-local design system (engine `library.designSystems`), when a built-in one needs a
   * correction. Its id is ArchFlow's own, so it never shadows the engine's built-in.
   */
  library?: Record<string, unknown>;
  /** Written to the engine document's `scene` (undefined for the default look). */
  scene?: { background: string; edgeColor: string; textColor: string };
  /** Font family the engine uses for this theme ("" = the browser's default stack). */
  fontFamily: string;
  connectors: ConnectorPalette;
  /** Colours drawn by the engine with this theme (for contrast checks). */
  palette: {
    background: string;
    edge: string;
    text: string;
    edgeLabel: string;
    /** Second line of a node (subtitle or state name), drawn by the engine at 85 % opacity. */
    subtitle?: string;
    /** Packet and packet-label colour per variant. */
    variants?: Record<PacketColorVariant, string>;
    /** Node fill and ring per state. */
    states: Record<"ok" | "active" | "busy" | "warn" | "down" | "success", StateColors> & {
      disabled?: StateColors;
    };
  };
  /** Where ArchFlow deliberately departs from the engine's built-in design system, and why. */
  overrides: string[];
}

const CATALOG_STATES = {
  ok: { fill: "#3b4a63", ring: "#5a6b86" },
  active: { fill: "#1d4ed8", ring: "#60a5fa" },
  busy: { fill: "#a16207", ring: "#f59e0b" },
  warn: { fill: "#b45309", ring: "#fb923c" },
  down: { fill: "#7f1d1d", ring: "#ef4444" },
  success: { fill: "#166534", ring: "#22c55e" },
  disabled: { fill: "#1f2937", ring: "#4b5563" },
};

/** Engine packet colours when a design system names none (`Model/Catalog.cpp`). */
const CATALOG_VARIANTS: Record<PacketColorVariant, string> = {
  request: "#60a5fa",
  response: "#34d399",
  retry: "#fbbf24",
  error: "#f87171",
  success: "#4ade80",
  event: "#c084fc",
};

/** Engine subtitle colour when a design system names none (`Engine/Scene.cpp` kSubtitle). */
const ENGINE_SUBTITLE = "#b7c6e4";

const DARK_PALETTE = {
  background: "#0a111f",
  edge: "#5f7196",
  text: "#f2f6ff",
  edgeLabel: "#9fb3d6",
  subtitle: ENGINE_SUBTITLE,
  variants: CATALOG_VARIANTS,
  states: CATALOG_STATES,
};

/** Every colour of an ArchFlow-defined theme; its design system, scene and palette derive from it. */
interface ThemeTokens {
  background: string;
  surface: string;
  border: string;
  edge: string;
  edgeLabel: string;
  text: string;
  subtitle: string;
  primary: string;
  secondary: string;
  info: string;
  success: string;
  warning: string;
  danger: string;
  connectors: ConnectorPalette;
  variants: Record<PacketColorVariant, string>;
  states: Record<keyof typeof CATALOG_STATES, StateColors>;
  /** Replaces every element's accent bar colour (the engine's defaults are multicoloured). */
  accent?: string;
}

function localTheme(id: ThemeId, label: string, t: ThemeTokens): ThemeSpec {
  const designSystem = `archflow-${id}`;
  const scene = { background: t.background, edgeColor: t.edge, textColor: t.text };
  return {
    id,
    label,
    designSystem,
    library: {
      id: designSystem,
      label: `${label} (ArchFlow)`,
      ...scene,
      grid: false,
      subtitleColor: t.subtitle,
      colors: {
        surface: t.surface,
        "surface-alt": t.background,
        border: t.border,
        text: t.text,
        muted: t.subtitle,
        primary: t.primary,
        secondary: t.secondary,
        success: t.success,
        warning: t.warning,
        danger: t.danger,
        info: t.info,
        accent: t.primary,
      },
      states: t.states,
      variants: t.variants,
      node: { cornerRadius: 10, strokeWidth: 1.5, shadow: false },
      edge: { width: 2, labelColor: t.edgeLabel },
      ...(t.accent
        ? { elements: Object.fromEntries(NODE_KINDS.map((k) => [k, { accent: t.accent }])) }
        : {}),
    },
    scene,
    fontFamily: "",
    connectors: t.connectors,
    palette: {
      background: t.background,
      edge: t.edge,
      text: t.text,
      edgeLabel: t.edgeLabel,
      subtitle: t.subtitle,
      variants: t.variants,
      states: t.states,
    },
    overrides: [],
  };
}

const MIDNIGHT: ThemeTokens = {
  background: "#050816",
  surface: "#121a33",
  border: "#5d73ab",
  edge: "#7f93c4",
  edgeLabel: "#b6c6ee",
  text: "#f5f8ff",
  subtitle: "#c0ceee",
  primary: "#7aa2ff",
  secondary: "#c89bff",
  info: "#38bdf8",
  success: "#34d399",
  warning: "#fbbf24",
  danger: "#ff5c6c",
  connectors: {
    async: "#c89bff",
    monitoring: "#2dd4bf",
    monitoringLabel: "#5eead4",
    response: "#98a6c8",
  },
  variants: {
    request: "#7aa2ff",
    response: "#34d399",
    retry: "#fbbf24",
    error: "#ff7a85",
    success: "#4ade80",
    event: "#c89bff",
  },
  states: {
    ok: { fill: "#121a33", ring: "#5d73ab" },
    active: { fill: "#1e3f9e", ring: "#7aa2ff" },
    busy: { fill: "#4d3a0a", ring: "#fbbf24" },
    warn: { fill: "#6b2e06", ring: "#fb923c" },
    down: { fill: "#6e0f1f", ring: "#ff5c6c" },
    success: { fill: "#0c4a35", ring: "#34d399" },
    disabled: { fill: "#0b1022", ring: "#56628a" },
  },
};

/** Greys told apart by lightness; amber and red only where something is wrong or retried. */
const MONO: ThemeTokens = {
  background: "#0e0e10",
  surface: "#1c1c1f",
  border: "#75757c",
  edge: "#8e8e95",
  edgeLabel: "#c4c4ca",
  text: "#f4f4f5",
  subtitle: "#d4d4d8",
  primary: "#d4d4d8",
  secondary: "#a1a1aa",
  info: "#c4c4ca",
  success: "#e4e4e7",
  warning: "#f5b000",
  danger: "#ff5c5c",
  connectors: {
    async: "#d4d4d8",
    monitoring: "#a1a1aa",
    monitoringLabel: "#b4b4bb",
    response: "#7c7c84",
  },
  variants: {
    request: "#e4e4e7",
    response: "#a1a1aa",
    retry: "#f5b000",
    error: "#ff6b6b",
    success: "#ffffff",
    event: "#c4c4ca",
  },
  states: {
    ok: { fill: "#1c1c1f", ring: "#75757c" },
    active: { fill: "#47474e", ring: "#ffffff" },
    busy: { fill: "#36363c", ring: "#a8a8b0" },
    warn: { fill: "#4a3200", ring: "#f5b000" },
    down: { fill: "#5c1111", ring: "#ff5c5c" },
    success: { fill: "#2c2c31", ring: "#d4d4d8" },
    disabled: { fill: "#151517", ring: "#66666d" },
  },
  accent: "#8e8e95",
};

export const THEMES: Readonly<Record<ThemeId, ThemeSpec>> = {
  default: {
    id: "default",
    label: "Default",
    fontFamily: "",
    connectors: CONNECTOR_COLORS,
    palette: DARK_PALETTE,
    overrides: [],
  },
  dark: {
    id: "dark",
    label: "Dark",
    designSystem: "dark",
    scene: { background: "#0a111f", edgeColor: "#5f7196", textColor: "#f2f6ff" },
    fontFamily: "",
    connectors: CONNECTOR_COLORS,
    palette: DARK_PALETTE,
    overrides: [],
  },
  light: {
    id: "light",
    label: "Light",
    designSystem: "light",
    // engine edge colour #94a3b8 is 2.4:1 on the light canvas; #64748b reaches 4.5:1
    scene: { background: "#f6f8fc", edgeColor: "#64748b", textColor: "#0f172a" },
    fontFamily: "",
    connectors: {
      async: "#7c3aed",
      monitoring: "#0f766e",
      monitoringLabel: "#0f766e",
      response: "#475569",
    },
    palette: {
      background: "#f6f8fc",
      edge: "#64748b",
      text: "#0f172a",
      edgeLabel: "#475569",
      subtitle: "#64748b",
      variants: {
        request: "#2563eb",
        response: "#059669",
        retry: "#d97706",
        error: "#dc2626",
        success: "#16a34a",
        event: "#9333ea",
      },
      states: {
        ok: { fill: "#ffffff", ring: "#cbd5e1" },
        active: { fill: "#dbeafe", ring: "#3b82f6" },
        busy: { fill: "#fef3c7", ring: "#f59e0b" },
        warn: { fill: "#ffedd5", ring: "#f97316" },
        down: { fill: "#fee2e2", ring: "#ef4444" },
        success: { fill: "#dcfce7", ring: "#22c55e" },
        disabled: { fill: "#f1f5f9", ring: "#cbd5e1" },
      },
    },
    overrides: ["scene edge colour #64748b instead of #94a3b8 (contrast 2.4:1 -> 4.5:1)"],
  },
  blueprint: {
    id: "blueprint",
    label: "Blueprint",
    designSystem: "archflow-blueprint",
    // the engine's built-in "blueprint" (Model/Library.cpp), with a clearly red "down" state:
    // the built-in warn (#6b3a12/#fdba74) and down (#6b1d1d/#fca5a5) are hard to tell apart
    library: {
      id: "archflow-blueprint",
      label: "Blueprint (ArchFlow)",
      background: "#0b3a6e",
      edgeColor: "#cfe8ff",
      textColor: "#ffffff",
      grid: true,
      gridSize: 20,
      fontFamily: "DejaVu Sans Mono",
      subtitleColor: "#a9d1ff",
      colors: {
        surface: "#0f4c8a",
        "surface-alt": "#0b3a6e",
        border: "#e6f3ff",
        text: "#ffffff",
        muted: "#a9d1ff",
        primary: "#7cc4ff",
        secondary: "#c4b5fd",
        success: "#86efac",
        warning: "#fde68a",
        danger: "#fca5a5",
        info: "#7dd3fc",
        accent: "#ffffff",
      },
      states: {
        ok: { fill: "#0f4c8a", ring: "#e6f3ff" },
        active: { fill: "#1d6fbf", ring: "#ffffff" },
        busy: { fill: "#5b4a12", ring: "#fde68a" },
        warn: { fill: "#6b3a12", ring: "#fdba74" },
        down: { fill: "#8b1111", ring: "#ff6b6b" },
        success: { fill: "#14532d", ring: "#86efac" },
        disabled: { fill: "#0b3a6e", ring: "#7aa7d6" },
      },
      node: { cornerRadius: 2, strokeWidth: 1.5, shadow: false },
      edge: { width: 1.5, routing: "orthogonal", arrowEnd: "open", labelColor: "#cfe8ff" },
    },
    scene: { background: "#0b3a6e", edgeColor: "#cfe8ff", textColor: "#ffffff" },
    fontFamily: "DejaVu Sans Mono",
    connectors: {
      async: "#c4b5fd",
      monitoring: "#6ee7b7",
      monitoringLabel: "#a7f3d0",
      response: "#a9d1ff",
    },
    palette: {
      background: "#0b3a6e",
      edge: "#cfe8ff",
      text: "#ffffff",
      edgeLabel: "#cfe8ff",
      subtitle: "#a9d1ff",
      variants: CATALOG_VARIANTS,
      states: {
        ok: { fill: "#0f4c8a", ring: "#e6f3ff" },
        active: { fill: "#1d6fbf", ring: "#ffffff" },
        busy: { fill: "#5b4a12", ring: "#fde68a" },
        warn: { fill: "#6b3a12", ring: "#fdba74" },
        down: { fill: "#8b1111", ring: "#ff6b6b" },
        success: { fill: "#14532d", ring: "#86efac" },
        disabled: { fill: "#0b3a6e", ring: "#7aa7d6" },
      },
    },
    overrides: [
      "document-local copy of the built-in blueprint with down = #8b1111/#ff6b6b (built-in down and warn look alike)",
    ],
  },
  "high-contrast": {
    id: "high-contrast",
    label: "High contrast",
    designSystem: "high-contrast",
    scene: { background: "#000000", edgeColor: "#ffffff", textColor: "#ffffff" },
    fontFamily: "",
    connectors: {
      async: "#d08cff",
      monitoring: "#00ffff",
      monitoringLabel: "#00ffff",
      response: "#e5e5e5",
    },
    palette: {
      background: "#000000",
      edge: "#ffffff",
      text: "#ffffff",
      edgeLabel: "#ffffff",
      subtitle: "#e5e5e5",
      variants: {
        request: "#4da3ff",
        response: "#33ff77",
        retry: "#ffd400",
        error: "#ff3b3b",
        success: "#33ff77",
        event: "#d08cff",
      },
      states: {
        ok: { fill: "#000000", ring: "#ffffff" },
        active: { fill: "#003a8c", ring: "#4da3ff" },
        busy: { fill: "#5c4400", ring: "#ffd400" },
        warn: { fill: "#663300", ring: "#ff9900" },
        down: { fill: "#7a0000", ring: "#ff3b3b" },
        success: { fill: "#004d1a", ring: "#33ff77" },
        disabled: { fill: "#1a1a1a", ring: "#808080" },
      },
    },
    overrides: [],
  },
  midnight: localTheme("midnight", "Midnight", MIDNIGHT),
  mono: localTheme("mono", "Monochrome", MONO),
};

export const isThemeId = (v: unknown): v is ThemeId =>
  typeof v === "string" && (THEME_IDS as readonly string[]).includes(v);

/** WCAG 2 relative luminance of a #rrggbb colour. */
export function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const lin = c.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!;
}

/** WCAG 2 contrast ratio between two #rrggbb colours (1..21). */
export function contrastRatio(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
