import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AWS_FIXTURE_IDS,
  AWS_GROUP_STYLES,
  AWS_SERVICES,
  ICON_KEYS,
  buildAwsFixture,
  createAwsHierarchy,
  iconAsset,
  layoutAws,
  serviceIcon,
  validateAwsHierarchy,
  type AwsFixtureId,
} from "../src/index.ts";
import {
  CANONICAL_SCHEMA_ID,
  CANONICAL_SCHEMA_MINOR,
  validateCanonical,
  type CanonicalDocument,
  type CanonicalGroup,
  type CanonicalNode,
  type GroupKind,
} from "@archflow/canonical-model";

const ROOT = new URL("../../../", import.meta.url);

// ---- helpers ---------------------------------------------------------------------------------
const doc = (groups: CanonicalGroup[], nodes: CanonicalNode[] = []): CanonicalDocument =>
  ({
    schema: CANONICAL_SCHEMA_ID,
    schemaMinor: CANONICAL_SCHEMA_MINOR,
    meta: { name: "qa" },
    diagram: { nodes, edges: [], groups },
  }) as unknown as CanonicalDocument;
const g = (id: string, kind: GroupKind | undefined, parentId?: string): CanonicalGroup => ({
  id,
  label: id,
  ...(kind ? { kind } : {}),
  ...(parentId ? { parentId } : {}),
  frame: { x: 0, y: 0, w: 300, h: 200 },
});
const n = (id: string, service: string, groupId?: string, kind = "service"): CanonicalNode =>
  ({
    id,
    label: id,
    kind,
    x: 0,
    y: 0,
    w: 120,
    h: 96,
    service,
    ...(groupId ? { groupId } : {}),
  }) as CanonicalNode;
const codes = (d: CanonicalDocument) => {
  const r = validateAwsHierarchy(d);
  return { e: r.errors.map((x) => x.code), w: r.warnings.map((x) => x.code) };
};

// ---- check 1: icons --------------------------------------------------------------------------
describe("QA 1: official icons, provenance, safety", () => {
  it("every catalogue service resolves to a real, non-placeholder icon", () => {
    const sizes = new Map<string, string[]>();
    for (const s of AWS_SERVICES) {
      const a = serviceIcon(s.id);
      expect(a, s.id).toBeDefined();
      expect(a!.svg.startsWith("<?xml") || a!.svg.trimStart().startsWith("<svg"), s.id).toBe(true);
      // real artwork: has drawing primitives and a viewBox
      expect(/<(path|rect|circle|polygon|g)\b/.test(a!.svg), s.id).toBe(true);
      expect(/viewBox=/.test(a!.svg), s.id).toBe(true);
      expect(a!.svg.length, s.id).toBeGreaterThan(300);
      const list = sizes.get(a!.key) ?? [];
      list.push(s.id);
      sizes.set(a!.key, list);
    }
    const shared = [...sizes.entries()].filter(([, v]) => v.length > 1);
    // report sharing (informational): printed in the QA report
    console.log("QA1 shared icon keys:", JSON.stringify(shared));
    console.log("QA1 catalogue", AWS_SERVICES.length, "icons", ICON_KEYS.length);
  });

  it("every group style icon resolves except AZ / security group / NACL (no official icon)", () => {
    const missing: string[] = [];
    for (const [k, s] of Object.entries(AWS_GROUP_STYLES)) {
      if (s.icon === null) missing.push(k);
      else expect(iconAsset(s.icon), k).toBeDefined();
    }
    console.log("QA1 groups without icon:", missing.join(","));
  });

  it("manifest agrees with disk: file exists, sha256 matches disk bytes and svg text", () => {
    let bad = 0;
    for (const k of ICON_KEYS) {
      const a = iconAsset(k)!;
      const p = new URL(a.file, ROOT);
      if (!existsSync(p)) {
        bad++;
        continue;
      }
      const bytes = readFileSync(p);
      const sha = createHash("sha256").update(bytes).digest("hex");
      expect(sha, k).toBe(a.sha256);
      expect(bytes.toString("utf8"), k).toBe(a.svg);
      expect(a.source, k).toMatch(/Architecture|Resource|Group/i);
    }
    expect(bad).toBe(0);
  });

  it("no SVG carries script, external references, handlers or entities", () => {
    for (const k of ICON_KEYS) {
      const s = iconAsset(k)!.svg;
      expect(s, k).not.toMatch(
        /<script|<foreignObject|<iframe|<object|<embed|<image|<style|<a[\s>]|<animate|<set\b/i,
      );
      expect(s, k).not.toMatch(/\son[a-z]+\s*=/i);
      expect(s, k).not.toMatch(/javascript:|data:|https?:\/\/(?!www\.w3\.org)/i);
      expect(s, k).not.toMatch(/<!DOCTYPE|<!ENTITY|@import/i);
      for (const m of s.matchAll(/(?:xlink:)?href\s*=\s*"([^"]*)"/g)) expect(m[1], k).toMatch(/^#/);
      for (const m of s.matchAll(/url\(([^)]*)\)/g))
        expect(m[1]!.replace(/['"]/g, ""), k).toMatch(/^#/);
    }
  });
});

// ---- check 2/3/4: hierarchy ------------------------------------------------------------------
describe("QA 2-4: hierarchy rules and rejections", () => {
  const good = () =>
    doc(
      [
        g("cloud", "aws.cloud"),
        g("acct", "aws.account", "cloud"),
        g("region", "aws.region", "acct"),
        g("vpc", "aws.vpc", "region"),
        g("az1", "aws.availability-zone", "vpc"),
        g("az2", "aws.availability-zone", "vpc"),
        g("pub1", "aws.subnet.public", "az1"),
        g("pub2", "aws.subnet.public", "az2"),
        g("prv1", "aws.subnet.private", "az1"),
        g("prv2", "aws.subnet.private", "az2"),
        g("iso1", "aws.subnet.isolated", "az1"),
      ],
      [
        n("web", "aws.ec2", "pub1"),
        n("app", "aws.ec2", "prv1"),
        n("db", "aws.rds", "iso1", "db"),
        n("alb", "aws.elb.alb", "vpc", "balancer"),
        n("s3", "aws.s3", "region"),
        n("cf", "aws.cloudfront", "cloud"),
      ],
    );

  it("full chain Cloud>Account>Region>VPC>AZ>Subnet>Service is clean", () => {
    expect(codes(good())).toEqual({ e: [], w: [] });
  });

  it("subnet outside VPC -> error", () => {
    const d = good();
    d.diagram.groups.push(g("rogue", "aws.subnet.public", "region"));
    expect(codes(d).e).toContain("aws.subnet_outside_vpc");
    const d2 = good();
    d2.diagram.groups.push(g("rogue", "aws.subnet.private"));
    expect(codes(d2).e).toContain("aws.subnet_outside_vpc");
  });
  it("AZ outside region -> error", () => {
    const d = good();
    d.diagram.groups.push(g("rogueaz", "aws.availability-zone", "cloud"));
    expect(codes(d).e).toContain("aws.az_outside_region");
    const d2 = good();
    d2.diagram.groups.push(g("rogueaz", "aws.availability-zone"));
    expect(codes(d2).e).toContain("aws.az_outside_region");
  });
  it("VPC outside region, region inside VPC, cloud inside region -> errors", () => {
    const d = good();
    d.diagram.groups.push(g("v2", "aws.vpc", "cloud"));
    expect(codes(d).e).toContain("aws.vpc_outside_region");
    const d2 = good();
    d2.diagram.groups.push(g("r2", "aws.region", "vpc"));
    expect(codes(d2).e).toContain("aws.group_bad_parent");
    const d3 = good();
    d3.diagram.groups.push(g("c2", "aws.cloud", "region"));
    expect(codes(d3).e).toContain("aws.group_bad_parent");
  });
  it("unknown service id -> error", () => {
    const d = good();
    d.diagram.nodes.push(n("x", "aws.not-a-service", "vpc"));
    expect(codes(d).e).toContain("aws.unknown_service");
  });
  it("DB in public subnet -> flagged (warning at the validator level)", () => {
    const d = good();
    d.diagram.nodes.push(n("baddb", "aws.rds", "pub1", "db"));
    const c = codes(d);
    console.log("QA2 db-in-public:", JSON.stringify(c));
    expect([...c.e, ...c.w]).toContain("aws.service_bad_parent");
  });
  it("global service in region -> flagged", () => {
    const d = good();
    d.diagram.nodes.push(n("cf2", "aws.cloudfront", "region"));
    const c = codes(d);
    console.log("QA2 global-in-region:", JSON.stringify(c));
    expect(c.w).toContain("aws.global_service_in_region");
  });
  it("VPC service outside VPC, regional service in subnet -> flagged", () => {
    const d = good();
    d.diagram.nodes.push(n("ec2x", "aws.ec2", "region"), n("s3x", "aws.s3", "prv1"));
    const c = codes(d);
    expect(c.w).toEqual(
      expect.arrayContaining(["aws.vpc_service_outside_vpc", "aws.regional_service_in_subnet"]),
    );
  });
  it("subnet kinds are distinguished by tier", () => {
    const h = createAwsHierarchy(good());
    expect(h.subnetTier("pub1")).toBe("public");
    expect(h.subnetTier("prv1")).toBe("app");
    expect(h.subnetTier("iso1")).toBe("data");
    expect(h.subnetTier("az1")).toBeUndefined();
    const sty = (k: GroupKind) => JSON.stringify(AWS_GROUP_STYLES[k]);
    expect(sty("aws.subnet.public")).not.toBe(sty("aws.subnet.private"));
    expect(AWS_GROUP_STYLES["aws.subnet.public"].stroke).not.toBe(
      AWS_GROUP_STYLES["aws.subnet.private"].stroke,
    );
    expect(AWS_GROUP_STYLES["aws.subnet.isolated"].stroke).toBeTruthy();
    console.log(
      "QA3 subnet strokes",
      ["public", "private", "isolated"]
        .map((t) => AWS_GROUP_STYLES[`aws.subnet.${t}` as GroupKind].stroke)
        .join(" "),
    );
  });
  it("Multi-AZ: single-AZ VPC warns; two AZs do not", () => {
    const d = good();
    expect(codes(d).w).not.toContain("aws.single_az");
    const one = doc([
      g("r", "aws.region"),
      g("v", "aws.vpc", "r"),
      g("a", "aws.availability-zone", "v"),
      g("s", "aws.subnet.private", "a"),
    ]);
    expect(codes(one).w).toContain("aws.single_az");
  });
  it("ASG in subnet ok; ASG in region -> error; LB in VPC ok", () => {
    const d = good();
    d.diagram.groups.push(g("asg", "aws.auto-scaling-group", "prv1"));
    expect(codes(d).e).toEqual([]);
    d.diagram.groups.push(g("asg2", "aws.auto-scaling-group", "region"));
    expect(codes(d).e).toContain("aws.group_bad_parent");
  });
});

// ---- check 5: fixtures -----------------------------------------------------------------------
describe("QA 5: fixtures A-E", () => {
  describe.each(AWS_FIXTURE_IDS.map((i) => [i as AwsFixtureId]))("fixture %s", (id) => {
    const d = buildAwsFixture(id);
    it("validates (canonical and hierarchy) with zero errors and zero warnings", () => {
      const v = validateCanonical(d);
      expect(v.ok, JSON.stringify(v.ok ? [] : v.errors.slice(0, 3))).toBe(true);
      expect(codes(d)).toEqual({ e: [], w: [] });
    });
    it("is the same as the committed fixtures/aws file", () => {
      const files = {
        A: "a-multi-az-ha",
        B: "b-three-tier",
        C: "c-serverless",
        D: "d-event-driven",
        E: "e-containers",
      } as const;
      const disk = JSON.parse(
        readFileSync(new URL(`fixtures/aws/${files[id]}.canonical.json`, ROOT), "utf8"),
      );
      expect(JSON.parse(JSON.stringify(d))).toEqual(disk);
    });
    it("every service node has a real icon", () => {
      for (const nn of d.diagram.nodes)
        if (nn.service) expect(serviceIcon(nn.service), nn.id).toBeDefined();
    });
  });

  const summarize = (id: AwsFixtureId) => {
    const d = buildAwsFixture(id);
    const h = createAwsHierarchy(d);
    const path = (gid: string | undefined) =>
      h
        .ancestors(gid)
        .map((x) => `${x.kind}:${x.label}`)
        .reverse()
        .join(" > ");
    return { d, h, path };
  };

  it("A: Cloud+Region, ELB, two AZs, EC2 ASGs across both", () => {
    const { d, h } = summarize("A");
    const kinds = d.diagram.groups.map((x) => x.kind);
    expect(kinds).toContain("aws.cloud");
    expect(kinds).toContain("aws.region");
    const azs = d.diagram.groups.filter((x) => x.kind === "aws.availability-zone");
    expect(azs).toHaveLength(2);
    expect(d.diagram.nodes.some((x) => x.service?.startsWith("aws.elb"))).toBe(true);
    const asgs = d.diagram.groups.filter((x) => x.kind === "aws.auto-scaling-group");
    expect(asgs.length).toBeGreaterThanOrEqual(2);
    const azOfAsg = new Set(asgs.map((a) => h.availabilityZoneOf(a.id)?.id));
    expect(azOfAsg.size).toBe(2);
    const ec2InAsg = d.diagram.nodes.filter(
      (x) =>
        x.service === "aws.ec2" &&
        h.ancestors(x.groupId).some((a) => a.kind === "aws.auto-scaling-group"),
    );
    expect(ec2InAsg.length).toBeGreaterThanOrEqual(2);
    console.log(
      "QA5A",
      d.diagram.groups.map((x) => `${x.kind}:${x.label}`).join(" | "),
      "||",
      d.diagram.nodes.map((x) => `${x.service}:${x.label}`).join(" | "),
    );
  });

  it("B: Cloud>Region>VPC, us-east-1a/1b, public web EC2, private app EC2, private DB subnets with RDS, separate ASGs, flows", () => {
    const { d, h, path } = summarize("B");
    const labels = d.diagram.groups.map((x) => x.label.toLowerCase()).join("|");
    expect(labels).toContain("us-east-1a");
    expect(labels).toContain("us-east-1b");
    const vpc = d.diagram.groups.find((x) => x.kind === "aws.vpc")!;
    expect(path(vpc.id)).toMatch(/aws\.cloud.*aws\.region.*aws\.vpc/);
    const web = d.diagram.nodes.filter(
      (x) => x.service === "aws.ec2" && h.subnetOf(x.groupId)?.kind === "aws.subnet.public",
    );
    const app = d.diagram.nodes.filter(
      (x) => x.service === "aws.ec2" && h.subnetOf(x.groupId)?.kind === "aws.subnet.private",
    );
    const rds = d.diagram.nodes.filter(
      (x) => x.service === "aws.rds" || x.service === "aws.aurora",
    );
    expect(web.length).toBeGreaterThanOrEqual(2);
    expect(app.length).toBeGreaterThanOrEqual(2);
    expect(rds.length).toBeGreaterThanOrEqual(2);
    for (const r of rds) {
      const k = h.subnetOf(r.groupId)?.kind;
      expect(["aws.subnet.private", "aws.subnet.isolated"]).toContain(k);
      expect(h.subnetOf(r.groupId)!.label.toLowerCase()).toMatch(/data|db|database/);
    }
    // web and app in different ASGs
    const asgOf = (x: CanonicalNode) => h.nearestOfKind(x.groupId, ["aws.auto-scaling-group"])?.id;
    const webAsg = new Set(web.map(asgOf));
    const appAsg = new Set(app.map(asgOf));
    expect(webAsg.has(undefined) || appAsg.has(undefined)).toBe(false);
    for (const a of webAsg) expect(appAsg.has(a)).toBe(false);
    // AZs of web/app/db include both
    const azs = (xs: CanonicalNode[]) =>
      new Set(xs.map((x) => h.availabilityZoneOf(x.groupId)?.label));
    expect(azs(web).size).toBe(2);
    expect(azs(app).size).toBe(2);
    expect(azs(rds).size).toBe(2);
    // flows: no edge from public web straight to RDS; app reaches db; internet -> LB -> web
    const nodeById = new Map(d.diagram.nodes.map((x) => [x.id, x]));
    const svc = (id: string) => nodeById.get(id)?.service;
    const flows = d.diagram.edges.map((e) => `${svc(e.from)}->${svc(e.to)}`);
    console.log("QA5B flows", flows.join(", "));
    const webIds = new Set(web.map((x) => x.id));
    const rdsIds = new Set(rds.map((x) => x.id));
    expect(d.diagram.edges.some((e) => webIds.has(e.from) && rdsIds.has(e.to))).toBe(false);
    expect(d.diagram.edges.some((e) => app.some((a) => a.id === e.from) && rdsIds.has(e.to))).toBe(
      true,
    );
    // web tier reaches the app tier through the internal load balancer (web -> ALB -> app)
    const albIds = new Set(
      d.diagram.nodes.filter((x) => x.service?.startsWith("aws.elb")).map((x) => x.id),
    );
    const viaAlb = d.diagram.edges.some(
      (e) =>
        webIds.has(e.from) &&
        albIds.has(e.to) &&
        d.diagram.edges.some((f) => f.from === e.to && app.some((a) => a.id === f.to)),
    );
    expect(viaAlb).toBe(true);
    console.log("QA5B groups", d.diagram.groups.map((x) => `${x.kind}:${x.label}`).join(" | "));
  });
});

// ---- check 15: determinism / edge cases ------------------------------------------------------
describe("QA 15 + edge cases", () => {
  it("layoutAws is deterministic and idempotent on fixtures", () => {
    for (const id of AWS_FIXTURE_IDS) {
      const raw = buildAwsFixture(id);
      const a = JSON.stringify(layoutAws(raw));
      const b = JSON.stringify(layoutAws(structuredClone(raw)));
      expect(a).toBe(b);
      expect(JSON.stringify(layoutAws(layoutAws(raw)))).toBe(a);
      expect(JSON.stringify(buildAwsFixture(id))).toBe(JSON.stringify(buildAwsFixture(id)));
    }
  });
  it("layout does not mutate its input", () => {
    const raw = buildAwsFixture("B");
    const before = JSON.stringify(raw);
    layoutAws(raw);
    expect(JSON.stringify(raw)).toBe(before);
  });
  it("empty document", () => {
    const d = doc([], []);
    expect(codes(d)).toEqual({ e: [], w: [] });
    expect(() => layoutAws(d)).not.toThrow();
  });
  it("duplicate ids, cyclic groups, unknown parents never throw (unknown kind is probed separately)", () => {
    const d = doc(
      [g("a", "aws.vpc", "b"), g("b", "aws.region", "a"), g("a", "aws.subnet.public", "zzz")],
      [n("x", "aws.ec2", "a"), n("x", "aws.s3", "nope"), n("y", "aws.nope", "b")],
    );
    expect(() => validateAwsHierarchy(d)).not.toThrow();
    expect(() => layoutAws(d)).not.toThrow();
  });
  it("PROBE unknown group kind in layoutAws (unvalidated input)", () => {
    const d = doc([g("c", "aws.bogus" as GroupKind)], []);
    const out = (() => {
      try {
        return layoutAws(d);
      } catch (e) {
        return e as Error;
      }
    })();
    console.log(
      "QA probe unknown-kind layout:",
      out instanceof Error ? `THROWS ${out.message}` : "ok",
    );
    expect(() => validateAwsHierarchy(d)).not.toThrow();
    expect(validateCanonical(d).ok).toBe(false); // the closed schema rejects it before layout in the pipeline
  });
  it("PROBE unknown service in layoutAws", () => {
    const d = doc([g("r", "aws.region")], [n("y", "aws.nope", "r")]);
    const out = (() => {
      try {
        return layoutAws(d);
      } catch (e) {
        return e as Error;
      }
    })();
    console.log(
      "QA probe unknown-service layout:",
      out instanceof Error ? `THROWS ${out.message}` : "ok",
    );
  });
  it("huge document (3000 nodes, 300 groups) lays out in bounded time", () => {
    const groups: CanonicalGroup[] = [g("r", "aws.region"), g("v", "aws.vpc", "r")];
    const nodes: CanonicalNode[] = [];
    for (let i = 0; i < 6; i++) groups.push(g(`az${i}`, "aws.availability-zone", "v"));
    for (let i = 0; i < 60; i++)
      groups.push(g(`s${i}`, i % 3 ? "aws.subnet.private" : "aws.subnet.public", `az${i % 6}`));
    for (let i = 0; i < 3000; i++) nodes.push(n(`n${i}`, "aws.ec2", `s${i % 60}`));
    const t = Date.now();
    const d = doc(groups, nodes);
    layoutAws(d);
    validateAwsHierarchy(d);
    const ms = Date.now() - t;
    console.log("QA huge layout ms", ms);
    expect(ms).toBeLessThan(20000);
  });
  it("deep chain of 2000 nested groups does not overflow the stack", () => {
    const groups: CanonicalGroup[] = [];
    for (let i = 0; i < 2000; i++) groups.push(g(`g${i}`, undefined, i ? `g${i - 1}` : undefined));
    const d = doc(groups, [n("leaf", "aws.ec2", "g1999")]);
    expect(() => validateAwsHierarchy(d)).not.toThrow();
    const out = (() => {
      try {
        return layoutAws(d);
      } catch (e) {
        return e;
      }
    })();
    console.log("QA deep nest layout:", out instanceof Error ? `THROWS ${out.message}` : "ok");
  });
  it("schema-limit document (100 nested groups, 500 nodes) lays out", () => {
    const groups: CanonicalGroup[] = [];
    for (let i = 0; i < 100; i++) groups.push(g(`g${i}`, undefined, i ? `g${i - 1}` : undefined));
    const nodes: CanonicalNode[] = [];
    for (let i = 0; i < 500; i++) nodes.push(n(`n${i}`, "aws.ec2", `g${i % 100}`));
    const t = Date.now();
    const out = layoutAws(doc(groups, nodes));
    console.log("QA limits layout ms", Date.now() - t);
    expect(out.diagram.nodes).toHaveLength(500);
  });
});
