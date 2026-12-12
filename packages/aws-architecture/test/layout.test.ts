import { describe, expect, it } from "vitest";
import { LIMITS, validateCanonical, type CanonicalDocument } from "@archflow/canonical-model";
import {
  AWS_FIXTURE_IDS,
  AWS_TILE,
  buildAwsFixture,
  createAwsHierarchy,
  layoutAws,
  validateAwsHierarchy,
} from "../src/index.ts";

const inside = (
  r: { x: number; y: number; w: number; h: number },
  f: { x: number; y: number; w: number; h: number },
): boolean => r.x >= f.x && r.y >= f.y && r.x + r.w <= f.x + f.w && r.y + r.h <= f.y + f.h;

/** Fixture with the geometry wiped, so the layout has to do all the work. */
const scrambled = (id: (typeof AWS_FIXTURE_IDS)[number]): CanonicalDocument => {
  const d = structuredClone(buildAwsFixture(id));
  d.diagram.nodes.forEach((n, i) => Object.assign(n, { x: i, y: 0, w: 50, h: 50 }));
  for (const g of d.diagram.groups) delete g.frame;
  for (const e of d.diagram.edges) {
    delete e.waypoints;
    e.routing = "curved";
  }
  return d;
};

describe.each(AWS_FIXTURE_IDS)("layoutAws on fixture %s", (id) => {
  const doc = layoutAws(scrambled(id));
  const h = createAwsHierarchy(doc);

  it("is deterministic and idempotent", () => {
    expect(JSON.stringify(layoutAws(scrambled(id)))).toBe(JSON.stringify(doc));
    expect(JSON.stringify(layoutAws(doc))).toBe(JSON.stringify(doc));
  });

  it("does not modify its input", () => {
    const input = scrambled(id);
    const before = JSON.stringify(input);
    layoutAws(input);
    expect(JSON.stringify(input)).toBe(before);
  });

  it("gives every group a frame and keeps children strictly inside their parent", () => {
    for (const g of doc.diagram.groups) {
      expect(g.frame, g.id).toBeDefined();
      const p = h.parentOf(g.id);
      if (p) {
        const pf = h.group(p)!.frame!;
        expect(inside(g.frame!, pf), `${g.id} in ${p}`).toBe(true);
        // strictly inside: the parent keeps its padding
        expect(g.frame!.x).toBeGreaterThan(pf.x);
        expect(g.frame!.y).toBeGreaterThan(pf.y);
      }
    }
    for (const n of doc.diagram.nodes) {
      if (n.groupId) expect(inside(n, h.group(n.groupId)!.frame!), n.id).toBe(true);
    }
  });

  it("has no overlapping nodes, integer coordinates within limits", () => {
    const ns = doc.diagram.nodes;
    for (let i = 0; i < ns.length; i++)
      for (let j = i + 1; j < ns.length; j++) {
        const a = ns[i]!;
        const b = ns[j]!;
        expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).toBe(
          false,
        );
      }
    const nums: number[] = [];
    for (const n of ns) nums.push(n.x, n.y, n.w, n.h);
    for (const g of doc.diagram.groups) nums.push(g.frame!.x, g.frame!.y, g.frame!.w, g.frame!.h);
    for (const e of doc.diagram.edges) for (const p of e.waypoints ?? []) nums.push(p.x, p.y);
    for (const v of nums) {
      expect(Number.isInteger(v)).toBe(true);
      expect(Math.abs(v)).toBeLessThanOrEqual(LIMITS.maxCoordinate);
    }
  });

  it("service nodes are icon tiles", () => {
    for (const n of doc.diagram.nodes) expect([n.w, n.h]).toEqual([AWS_TILE.w, AWS_TILE.h]);
  });

  it("routes every connector orthogonally within the waypoint limit, axis-aligned", () => {
    const nodes = new Map(doc.diagram.nodes.map((n) => [n.id, n]));
    for (const e of doc.diagram.edges) {
      expect(e.routing).toBe("orthogonal");
      const w = e.waypoints ?? [];
      expect(w.length).toBeLessThanOrEqual(LIMITS.maxWaypoints);
      const a = nodes.get(e.from)!;
      const b = nodes.get(e.to)!;
      const pts = [
        { x: a.x + a.w / 2, y: a.y + a.h / 2 },
        ...w,
        { x: b.x + b.w / 2, y: b.y + b.h / 2 },
      ];
      // consecutive inner waypoints are axis-aligned
      for (let i = 1; i < w.length; i++)
        expect(w[i]!.x === w[i - 1]!.x || w[i]!.y === w[i - 1]!.y).toBe(true);
      expect(pts.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("passes canonical and AWS validation without issues", () => {
    const v = validateCanonical(doc);
    expect(v.errors).toEqual([]);
    expect(v.warnings).toEqual([]);
    expect(validateAwsHierarchy(doc)).toEqual({ errors: [], warnings: [] });
  });
});

describe("layoutAws tiers and columns", () => {
  const doc = buildAwsFixture("B");
  const frame = (id: string) => doc.diagram.groups.find((g) => g.id === id)!.frame!;

  it("aligns subnet tiers across Availability Zones", () => {
    for (const tier of ["pub", "app", "data"]) {
      const a = frame(`${tier}-a`);
      const b = frame(`${tier}-b`);
      expect([a.y, a.h]).toEqual([b.y, b.h]);
    }
    expect(frame("pub-a").y).toBeLessThan(frame("app-a").y);
    expect(frame("app-a").y).toBeLessThan(frame("data-a").y);
  });

  it("puts Availability Zones side by side with equal size", () => {
    const a = frame("az-a");
    const b = frame("az-b");
    expect(a.x + a.w).toBeLessThan(b.x);
    expect([a.y, a.w, a.h]).toEqual([b.y, b.w, b.h]);
  });

  it("places actors and global services left of the Region", () => {
    const c = layoutAws(buildAwsFixture("C"));
    const region = c.diagram.groups.find((g) => g.id === "region")!.frame!;
    for (const id of ["users", "cloudfront"]) {
      const n = c.diagram.nodes.find((x) => x.id === id)!;
      expect(n.x + n.w).toBeLessThanOrEqual(region.x);
    }
  });

  it("places regional services beside the VPC", () => {
    const e = buildAwsFixture("E");
    const vpc = e.diagram.groups.find((g) => g.id === "vpc")!.frame!;
    const ecr = e.diagram.nodes.find((x) => x.id === "ecr")!;
    expect(ecr.x).toBeGreaterThanOrEqual(vpc.x + vpc.w);
  });

  it("lays replicas of one Auto Scaling group out in a row", () => {
    const a = buildAwsFixture("A");
    const [x, y] = ["ec2-a1", "ec2-a2"].map((id) => a.diagram.nodes.find((n) => n.id === id)!);
    expect(x!.y).toBe(y!.y);
    expect(x!.x).toBeLessThan(y!.x);
  });
});

describe("layoutAws keep option", () => {
  it("keeps the geometry of kept elements and places new nodes without overlap", () => {
    const base = buildAwsFixture("B");
    const kept = new Set([
      ...base.diagram.nodes.map((n) => n.id),
      ...base.diagram.groups.map((g) => g.id),
    ]);
    const edited = structuredClone(base);
    // user drags a node by hand and adds a new one into the app subnet
    edited.diagram.nodes.find((n) => n.id === "app-a")!.x += 8;
    edited.diagram.nodes.push({
      id: "cache",
      label: "Cache",
      kind: "cache",
      x: 0,
      y: 0,
      w: 120,
      h: 96,
      groupId: "app-a",
      service: "aws.elasticache",
    });
    const out = layoutAws(edited, { keep: kept });
    for (const n of base.diagram.nodes) {
      const o = out.diagram.nodes.find((x) => x.id === n.id)!;
      const e = edited.diagram.nodes.find((x) => x.id === n.id)!;
      expect([o.x, o.y]).toEqual([e.x, e.y]);
    }
    const added = out.diagram.nodes.find((n) => n.id === "cache")!;
    for (const n of out.diagram.nodes.filter((x) => x.id !== "cache"))
      expect(
        added.x < n.x + n.w &&
          n.x < added.x + added.w &&
          added.y < n.y + n.h &&
          n.y < added.y + added.h,
      ).toBe(false);
    const v = validateCanonical(out);
    expect(v.errors).toEqual([]);
    expect(v.warnings.filter((w) => w.code.startsWith("geometry."))).toEqual([]);
    for (const g of base.diagram.groups) {
      const o = out.diagram.groups.find((x) => x.id === g.id)!.frame!;
      expect(inside(g.frame!, o)).toBe(true); // frames only grow
    }
  });
});
