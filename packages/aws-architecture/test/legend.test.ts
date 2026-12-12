import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { CanonicalDocument } from "@archflow/canonical-model";
import {
  AWS_CATEGORY_ORDER,
  AWS_FIXTURE_IDS,
  AWS_GROUP_STYLES,
  AWS_ICON_RELEASE,
  AWS_SERVICES,
  buildAwsFixture,
  buildAwsLegend,
  getService,
  groupIcon,
  iconAsset,
  layoutAws,
  layoutLegend,
  legendIssues,
  serviceIcon,
} from "../src/index.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
// deterministic metrics: a fixed advance per character
const measure = (text: string, px: number): number => text.length * px * 0.55;

/** Bounds of everything a document draws (nodes and container frames). */
const frameOf = (doc: CanonicalDocument): [number, number, number, number] => {
  const rects = [
    ...doc.diagram.nodes.map((n) => ({ x: n.x, y: n.y, w: n.w, h: n.h })),
    ...doc.diagram.groups.flatMap((g) => (g.frame ? [g.frame] : [])),
  ];
  const x0 = Math.min(...rects.map((r) => r.x));
  const y0 = Math.min(...rects.map((r) => r.y));
  const x1 = Math.max(...rects.map((r) => r.x + r.w));
  const y1 = Math.max(...rects.map((r) => r.y + r.h));
  return [x0, y0, x1 - x0, y1 - y0];
};

/** Fixture A plus `n` distinct services in its region. */
function large(n: number): CanonicalDocument {
  const doc = structuredClone(buildAwsFixture("A"));
  const region = doc.diagram.groups.find((g) => g.kind === "aws.region")!;
  const used = new Set(doc.diagram.nodes.map((x) => x.service));
  for (const s of AWS_SERVICES.filter((x) => !used.has(x.id)).slice(0, n))
    doc.diagram.nodes.push({
      id: `extra-${s.id}`,
      label: s.shortName,
      kind: s.kind,
      x: 0,
      y: 0,
      w: 120,
      h: 96,
      groupId: region.id,
      service: s.id,
    });
  return layoutAws(doc);
}

const fixtures = AWS_FIXTURE_IDS.map((id) => [id, buildAwsFixture(id)] as const);

describe.each(fixtures)("AWS legend of fixture %s", (_id, doc) => {
  const legend = buildAwsLegend(doc);

  it("is deterministic, with unique ids and no duplicate labels per kind", () => {
    expect(buildAwsLegend(structuredClone(doc))).toEqual(legend);
    const ids = legend.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const kind of ["service", "boundary", "security", "connection"] as const) {
      const labels = legend.filter((e) => e.kind === kind).map((e) => e.label);
      expect(new Set(labels).size).toBe(labels.length);
    }
  });

  it("lists exactly the services used, each with its official icon and category", () => {
    const used = new Set(doc.diagram.nodes.map((n) => n.service).filter((s) => s !== undefined));
    const listed = legend.filter((e) => e.kind === "service");
    expect(new Set(listed.map((e) => e.serviceId))).toEqual(used);
    for (const e of listed) {
      const s = getService(e.serviceId!)!;
      expect(e.label).toBe(s.name);
      expect(e.category).toBe(s.category);
      expect(e.iconKey).toBe(serviceIcon(s.id)!.key);
      expect(e.iconMissing).toBeUndefined();
      expect(e.count).toBe(doc.diagram.nodes.filter((n) => n.service === s.id).length);
    }
  });

  it("lists exactly the container kinds present, once, as boundary or security", () => {
    const kinds = new Set(doc.diagram.groups.map((g) => g.kind).filter((k) => k !== undefined));
    const listed = legend.filter((e) => e.kind === "boundary" || e.kind === "security");
    expect(new Set(listed.map((e) => e.groupKind))).toEqual(kinds);
    expect(listed.length).toBe(kinds.size);
    for (const e of listed) {
      const st = AWS_GROUP_STYLES[e.groupKind!];
      expect(e.label).toBe(st.name);
      expect(e.swatch?.stroke).toBe(st.stroke);
      expect(e.swatch?.line).toBe(st.line);
      if (st.icon) expect(e.iconKey).toBe(groupIcon(st.icon)!.key);
    }
    for (const e of legend.filter((x) => x.kind === "security"))
      expect(/subnet|security-group|network-acl/.test(e.groupKind!)).toBe(true);
  });

  it("lists only connection conventions that occur", () => {
    const conns = legend.filter((e) => e.kind === "connection").map((e) => e.connection);
    expect(conns.length).toBeGreaterThan(0);
    if (doc.diagram.edges.some((e) => e.step !== undefined)) expect(conns).toContain("step");
    else expect(conns).not.toContain("step");
    if (doc.diagram.edges.some((e) => e.interaction === "async_message"))
      expect(conns).toContain("secondary");
    else expect(conns).not.toContain("secondary");
    expect(conns).not.toContain("monitoring");
    expect(legendIssues(doc)).toEqual([]);
  });

  it("is placed below the architecture without overlapping it", () => {
    const frame = frameOf(doc);
    const l = layoutLegend(legend, frame, { measure })!;
    expect(l.rect.y).toBeGreaterThanOrEqual(frame[1] + frame[3]);
    for (const it of l.items) {
      expect(it.rect.x).toBeGreaterThanOrEqual(l.rect.x);
      expect(it.rect.x + it.rect.w).toBeLessThanOrEqual(l.rect.x + l.rect.w + 0.001);
      expect(it.rect.y + it.rect.h).toBeLessThanOrEqual(l.rect.y + l.rect.h + 0.001);
    }
    expect(l.items.length).toBe(legend.length);
  });
});

describe("AWS legend: edge cases and large diagrams", () => {
  it("is empty for a document without AWS content", () => {
    const doc = structuredClone(buildAwsFixture("A"));
    doc.diagram.nodes.forEach((n) => delete (n as { service?: string }).service);
    doc.diagram.groups.forEach((g) => delete (g as { kind?: string }).kind);
    expect(buildAwsLegend(doc)).toEqual([]);
    expect(layoutLegend([], [0, 0, 100, 100], { measure })).toBeUndefined();
  });

  it("follows removal and addition of services", () => {
    const doc = structuredClone(buildAwsFixture("C"));
    const before = buildAwsLegend(doc);
    const victim = doc.diagram.nodes.find((n) => n.service === "aws.lambda")!;
    const rest = doc.diagram.nodes.filter((n) => n.service === "aws.lambda").length;
    doc.diagram.nodes = doc.diagram.nodes.filter((n) => n.service !== "aws.lambda");
    doc.diagram.edges = doc.diagram.edges.filter((e) => e.from !== victim.id && e.to !== victim.id);
    const after = buildAwsLegend(doc);
    expect(rest).toBeGreaterThan(0);
    expect(before.some((e) => e.id === "service:aws.lambda")).toBe(true);
    expect(after.some((e) => e.id === "service:aws.lambda")).toBe(false);
  });

  it("classifies dead-letter, monitoring and response connectors", () => {
    const doc = structuredClone(buildAwsFixture("D"));
    const [a, b] = doc.diagram.nodes;
    doc.diagram.edges.push(
      { ...doc.diagram.edges[0]!, id: "x1", from: a!.id, to: b!.id, label: "to DLQ" },
      { ...doc.diagram.edges[0]!, id: "x2", interaction: "monitoring", label: "metrics" },
      { ...doc.diagram.edges[0]!, id: "x3", interaction: "response", label: "reply" },
    );
    const conns = buildAwsLegend(doc)
      .filter((e) => e.kind === "connection")
      .map((e) => e.connection);
    expect(conns).toEqual(expect.arrayContaining(["dlq", "monitoring", "response"]));
  });

  it("reports an unknown service and does not draw a placeholder for it", () => {
    const doc = structuredClone(buildAwsFixture("B"));
    (doc.diagram.nodes[0] as { service?: string }).service = "aws.not-a-service";
    expect(legendIssues(doc).map((i) => i.code)).toEqual(["aws.legend_unknown_service"]);
    expect(buildAwsLegend(doc).some((e) => e.serviceId === "aws.not-a-service")).toBe(false);
  });

  it("uses several columns or the compact form for a 60-service diagram, outside the diagram", () => {
    const doc = large(60);
    const legend = buildAwsLegend(doc);
    expect(legend.filter((e) => e.kind === "service").length).toBeGreaterThanOrEqual(60);
    const frame = frameOf(doc);
    const auto = layoutLegend(legend, frame, { measure })!;
    expect(auto.compact).toBe(true);
    expect(auto.columns).toBeGreaterThan(1);
    expect(auto.rect.y).toBeGreaterThanOrEqual(frame[1] + frame[3]);
    const limited = layoutLegend(legend, frame, { measure, compact: false, maxHeight: 420 })!;
    expect(limited.compact).toBe(false);
    expect(limited.columns).toBeGreaterThan(1);
    expect(limited.rect.h).toBeLessThanOrEqual(420);
    const fixed = layoutLegend(legend, frame, { measure, columns: 3 })!;
    expect(fixed.columns).toBeLessThanOrEqual(3);
    for (const l of [auto, limited, fixed]) {
      const rows = l.items.map((i) => i.rect);
      for (let i = 0; i < rows.length; i++)
        for (let j = i + 1; j < rows.length; j++) {
          const a = rows[i]!;
          const b = rows[j]!;
          const overlap =
            a.x < b.x + b.w - 0.01 &&
            b.x < a.x + a.w - 0.01 &&
            a.y < b.y + b.h - 0.01 &&
            b.y < a.y + a.h - 0.01;
          expect(overlap).toBe(false);
        }
      expect(l.items.length).toBe(legend.length);
    }
  });

  it("keeps a heading with the first entry after it", () => {
    const doc = large(30);
    const l = layoutLegend(buildAwsLegend(doc), frameOf(doc), { measure, columns: 4 })!;
    for (const h of l.headings) {
      const next = l.items.find(
        (i) => i.rect.x === h.box.x && i.rect.y >= h.box.y + h.box.h - 0.01,
      );
      expect(next).toBeDefined();
    }
  });
});

describe("AWS icon catalogue completeness", () => {
  it("gives every entry an id, name, category, asset reference, release and provenance", () => {
    expect(AWS_ICON_RELEASE).toMatch(/\S/);
    const missing: string[] = [];
    for (const s of AWS_SERVICES) {
      expect(s.id, s.id).toMatch(/^aws\.[a-z0-9.-]+$/);
      expect(s.name.length, s.id).toBeGreaterThan(0);
      expect(AWS_CATEGORY_ORDER, s.id).toContain(s.category);
      const a = iconAsset(s.icon);
      if (!a) {
        missing.push(`${s.id} -> ${s.icon}`);
        continue;
      }
      expect(a.sha256, s.id).toMatch(/^[0-9a-f]{64}$/);
      expect(a.source.length, s.id).toBeGreaterThan(0);
      expect(existsSync(join(root, a.file)), `${s.id}: ${a.file}`).toBe(true);
      expect(a.svg.startsWith("<"), s.id).toBe(true);
    }
    // a missing icon is reported (aws.unknown_icon, aws.legend_missing_icon), never replaced
    expect(missing).toEqual([]);
  });

  it("covers the required service categories", () => {
    const present = new Set(AWS_SERVICES.map((s) => s.category));
    for (const c of [
      "compute",
      "networking",
      "storage",
      "database",
      "security",
      "application-integration",
      "analytics",
      "management",
      "developer-tools",
      "ml",
    ] as const)
      expect(present.has(c), c).toBe(true);
  });

  it("uses an official group icon wherever the release has one; the rest are styled frames", () => {
    const withoutIcon = Object.values(AWS_GROUP_STYLES)
      .filter((s) => s.icon === null)
      .map((s) => s.kind)
      .sort();
    for (const s of Object.values(AWS_GROUP_STYLES))
      if (s.icon !== null) expect(groupIcon(s.icon), s.kind).toBeDefined();
    // documented in docs/architecture/AWS_ICONS.md: the toolkit has no icon for these containers
    expect(withoutIcon).toEqual([
      "aws.availability-zone",
      "aws.generic",
      "aws.network-acl",
      "aws.security-group",
    ]);
  });
});
