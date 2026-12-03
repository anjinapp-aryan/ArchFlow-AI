import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { validateCanonical, type CanonicalDocument } from "@archflow/canonical-model";
import {
  CONTRAST_CODES,
  THEMES,
  THEME_IDS,
  checkContrast,
  contrastRatio,
  type ContrastFinding,
} from "../src/index.ts";

const load = (name: string): CanonicalDocument => {
  const url = new URL(`../../../fixtures/scenarios/${name}.canonical.json`, import.meta.url);
  const r = validateCanonical(JSON.parse(readFileSync(url, "utf8")));
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.value;
};

/** A document that draws everything the checker looks at. */
const full = (background?: string): CanonicalDocument => {
  const r = validateCanonical({
    schema: "archflow/canonical@1",
    schemaMinor: 4,
    diagram: {
      id: "d",
      name: "d",
      ...(background ? { background } : {}),
      nodes: [
        { id: "a", label: "A", x: 0, y: 0, w: 120, h: 60 },
        { id: "b", label: "B", subtitle: "sub", x: 300, y: 0, w: 120, h: 60 },
      ],
      edges: [
        { id: "call", from: "a", to: "b", label: "call", interaction: "sync_request" },
        { id: "bus", from: "a", to: "b", interaction: "async_message" },
        { id: "check", from: "b", to: "a", label: "health", interaction: "monitoring" },
      ],
    },
    scenario: {
      id: "s",
      durationMs: 5000,
      events: [
        {
          type: "packet",
          id: "p1",
          t: 0,
          durationMs: 500,
          from: "a",
          to: "b",
          edgeId: "call",
          variant: "request",
          label: "GET",
        },
        {
          type: "packet",
          id: "p2",
          t: 600,
          durationMs: 500,
          from: "a",
          to: "b",
          edgeId: "bus",
          variant: "event",
        },
        { type: "node_state", id: "n1", t: 0, durationMs: 500, nodeId: "b", state: "down" },
        { type: "timeout", id: "t1", t: 1200, durationMs: 1000, nodeId: "a" },
      ],
    },
  });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.value;
};

const codes = (f: ContrastFinding[]): Set<string> => new Set(f.map((x) => x.code));
const byCode = (f: ContrastFinding[], code: string): ContrastFinding[] =>
  f.filter((x) => x.code === code);

describe("contrast ratio", () => {
  it("matches known WCAG values", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrastRatio("#ffffff", "#ffffff")).toBe(1);
    expect(contrastRatio("#808080", "#ffffff")).toBeCloseTo(3.95, 2);
    expect(contrastRatio("#808080", "#000000")).toBeCloseTo(5.32, 2);
  });
});

describe("checkContrast", () => {
  it.each(["high-contrast", "midnight", "mono"] as const)(
    "%s: nothing to report on a document that uses every element",
    (theme) => {
      expect(checkContrast(theme, full())).toEqual([]);
    },
  );

  it("reports the engine's own subtitle colour where it is too faint", () => {
    const f = checkContrast("dark", full());
    expect(codes(f)).toEqual(new Set([CONTRAST_CODES.subtitle]));
    expect(f[0]!.message).toContain("4.24:1");
  });

  it("reports text, lines and rings lost on a diagram's own light background", () => {
    const f = checkContrast("default", full("#ffffff"));
    expect(codes(f)).toEqual(
      new Set([
        CONTRAST_CODES.subtitle,
        CONTRAST_CODES.edgeLabel,
        CONTRAST_CODES.packetLabel,
        CONTRAST_CODES.timerLabel,
        CONTRAST_CODES.connector,
        CONTRAST_CODES.arrowhead,
        CONTRAST_CODES.asyncLink,
      ]) as Set<string>,
    );
    for (const x of f) {
      expect(x.severity).toBe("warning");
      expect(x.message).toMatch(/#[0-9a-f]{6} on #[0-9a-f]{6} .*:1; at least (3|4\.5):1/);
      expect(x.suggestion).toMatch(/^Remove diagram\.background or switch to the .+ theme\.$/);
    }
    expect(byCode(f, CONTRAST_CODES.timerLabel)[0]!.nodes).toEqual(["a"]);
    expect(byCode(f, CONTRAST_CODES.asyncLink)[0]!.edges).toEqual(["bus"]);
  });

  it("composites subtitle opacity and lists every component sharing a colour pair", () => {
    const f = checkContrast("light", full());
    const subtitles = byCode(f, CONTRAST_CODES.subtitle);
    const ok = subtitles.find((x) => x.message.includes("(ok state)"))!;
    expect(ok.nodes).toEqual(["a", "b"]);
    // #64748b alone is 4.76:1 on white; at the engine's 85 % opacity it fails
    expect(contrastRatio("#64748b", "#ffffff")).toBeGreaterThan(4.5);
    expect(ok.message).toContain("on #ffffff");
    expect(ok.suggestion).toBe("Switch to the High contrast theme.");
    expect(new Set(f.map((x) => x.id)).size).toBe(f.length);
  });

  it("component outlines are information, warn and down rings are warnings", () => {
    const f = checkContrast("light", full());
    const outline = byCode(f, CONTRAST_CODES.nodeBoundary);
    expect(outline.length).toBeGreaterThan(0);
    expect(outline.every((x) => x.severity === "info")).toBe(true);
    // red ring #ef4444 passes on white-ish, and is lost on a red background
    expect(byCode(f, CONTRAST_CODES.stateRing)).toEqual([]);
    const red = byCode(checkContrast("default", full("#c03030")), CONTRAST_CODES.stateRing);
    expect(red).toHaveLength(1);
    expect(red[0]).toMatchObject({ severity: "warning", nodes: ["b"] });
  });

  it("reports titles on a state fill that is too light for the text", () => {
    // no shipped theme fails this, so prove the check with a temporary palette change
    const fill = THEMES.dark.palette.states.down;
    const before = fill.fill;
    fill.fill = "#eeeeee";
    try {
      const f = byCode(checkContrast("dark", full()), CONTRAST_CODES.title);
      expect(f).toHaveLength(1);
      expect(f[0]!.nodes).toEqual(["b"]);
    } finally {
      fill.fill = before;
    }
  });

  it("the highlight's two strokes stand out on every background", () => {
    for (let v = 0; v < 256; v += 3) {
      const h = v.toString(16).padStart(2, "0");
      const f = checkContrast("default", full(`#${h}${h}${h}`));
      expect(byCode(f, CONTRAST_CODES.highlight), h).toEqual([]);
    }
  });

  it("only checks what the document uses", () => {
    const doc = full("#ffffff");
    doc.diagram.edges = [];
    doc.scenario!.events = [];
    // no connectors, packets or timeouts: only the line under each component's title is left
    expect(codes(checkContrast("default", doc))).toEqual(new Set([CONTRAST_CODES.subtitle]));
  });

  it("themed documents ignore diagram.background", () => {
    expect(checkContrast("midnight", full("#ffffff"))).toEqual([]);
  });

  it("is deterministic and does not change the document", () => {
    for (const theme of THEME_IDS) {
      const doc = full("#777777");
      const copy = structuredClone(doc);
      expect(checkContrast(theme, doc)).toEqual(checkContrast(theme, doc));
      expect(doc).toEqual(copy);
    }
  });

  it("uses only declared codes", () => {
    const declared = new Set<string>(Object.values(CONTRAST_CODES));
    for (const theme of THEME_IDS)
      for (const x of checkContrast(theme, load("aws-alb")))
        expect(declared.has(x.code)).toBe(true);
  });
});
