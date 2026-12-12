import { describe, expect, it } from "vitest";
import type { CanonicalDocument, CanonicalGroup, CanonicalNode } from "@archflow/canonical-model";
import { validateArchitecture } from "../src/validate.ts";
import { understandArchitecture } from "../src/understand.ts";
import { doc, edge, node, threeTierDoc } from "./fixtures.ts";

const g = (id: string, kind: CanonicalGroup["kind"], parentId?: string): CanonicalGroup => ({
  id,
  label: id,
  ...(kind ? { kind } : {}),
  ...(parentId ? { parentId } : {}),
});
const n = (
  id: string,
  service: string,
  groupId?: string,
  extra: Partial<CanonicalNode> = {},
): CanonicalNode => node(id, "service", { service, ...(groupId ? { groupId } : {}), ...extra });
const ids = (d: CanonicalDocument, rule: string) =>
  validateArchitecture(d)
    .findings.filter((f) => f.ruleId === rule)
    .map((f) => f.nodeIds.join(","));

/** Region > VPC > two AZs, each with public / private / data subnets. */
const base = (): CanonicalGroup[] => [
  g("region", "aws.region"),
  g("vpc", "aws.vpc", "region"),
  g("az1", "aws.availability-zone", "vpc"),
  g("az2", "aws.availability-zone", "vpc"),
  g("pub1", "aws.subnet.public", "az1"),
  g("pub2", "aws.subnet.public", "az2"),
  g("app1", "aws.subnet.private", "az1"),
  g("app2", "aws.subnet.private", "az2"),
  g("db1", "aws.subnet.isolated", "az1"),
  g("db2", "aws.subnet.isolated", "az2"),
];

describe("AWS rule pack", () => {
  it("is silent on non-AWS documents and every finding has a nature", () => {
    expect(validateArchitecture(threeTierDoc()).findings).toEqual([]);
    const d = doc(
      [
        n("users", "aws.general.users"),
        n("db", "aws.rds", "pub1", { kind: "db" }),
        n("ec2", "aws.ec2", "pub1"),
      ],
      [edge("users", "db"), edge("users", "ec2")],
      base(),
    );
    const r = validateArchitecture(d);
    expect(r.findings.length).toBeGreaterThan(2);
    for (const f of r.findings)
      expect(["fact", "check", "advisory", "unknown"]).toContain(f.nature);
    expect(r.disclaimer).toContain("not a complete security audit");
  });

  it("aws.hierarchy surfaces hierarchy errors as facts", () => {
    const d = doc([n("x", "aws.ec2", "s")], [], [g("s", "aws.subnet.private")]);
    const f = validateArchitecture(d).findings.filter((x) => x.ruleId === "aws.hierarchy");
    expect(f.length).toBeGreaterThan(0);
    expect(f[0]!.severity).toBe("error");
    expect(f[0]!.nature).toBe("fact");
    const ok = validateArchitecture(doc([n("x", "aws.ec2", "app1")], [], base()));
    expect(
      ok.findings.filter((x) => x.ruleId === "aws.hierarchy" && x.severity === "error"),
    ).toEqual([]);
  });

  it("aws.subnet_placement: database and unfronted compute in a public subnet", () => {
    const d = doc(
      [
        n("db", "aws.rds", "pub1", { kind: "db" }),
        n("web", "aws.ec2", "pub1"),
        n("users", "aws.general.users"),
      ],
      [edge("users", "web")],
      base(),
    );
    expect(ids(d, "aws.subnet_placement").sort()).toEqual(["db", "web"]);
    const ok = doc(
      [
        n("db", "aws.rds", "db1", { kind: "db" }),
        n("alb", "aws.elb.alb", "pub1"),
        n("web", "aws.ec2", "pub1"),
      ],
      [edge("alb", "web")],
      base(),
    );
    expect(ids(ok, "aws.subnet_placement")).toEqual([]);
  });

  it("aws.load_balancer_placement: internet-facing LB in a private subnet, targets in one AZ", () => {
    const d = doc(
      [
        n("alb", "aws.elb.alb", "app1", { config: { scheme: "internet-facing" } }),
        n("a", "aws.ec2", "app1"),
        n("b", "aws.ec2", "app1"),
      ],
      [edge("alb", "a"), edge("alb", "b")],
      base(),
    );
    const r = validateArchitecture(d).findings.filter(
      (f) => f.ruleId === "aws.load_balancer_placement",
    );
    expect(r).toHaveLength(2);
    const ok = doc(
      [
        n("alb", "aws.elb.alb", "pub1", { config: { scheme: "internet-facing" } }),
        n("a", "aws.ec2", "app1"),
        n("b", "aws.ec2", "app2"),
      ],
      [edge("alb", "a"), edge("alb", "b")],
      base(),
    );
    expect(ids(ok, "aws.load_balancer_placement")).toEqual([]);
  });

  it("aws.auto_scaling_single_az", () => {
    const one = doc(
      [n("i", "aws.ec2", "asg")],
      [],
      [...base(), g("asg", "aws.auto-scaling-group", "app1")],
    );
    expect(ids(one, "aws.auto_scaling_single_az")).toEqual(["i"]);
    const two = doc(
      [n("i", "aws.ec2", "asg1"), n("j", "aws.ec2", "asg2")],
      [],
      [
        ...base(),
        g("asg1", "aws.auto-scaling-group", "app1"),
        g("asg2", "aws.auto-scaling-group", "app2"),
      ].map((x) => (x.id.startsWith("asg") ? { ...x, label: "web" } : x)),
    );
    expect(ids(two, "aws.auto_scaling_single_az")).toEqual([]);
    const spanning = doc(
      [n("i", "aws.ec2", "asg")],
      [],
      [...base(), g("asg", "aws.auto-scaling-group", "vpc")],
    );
    expect(ids(spanning, "aws.auto_scaling_single_az")).toEqual([]);
    const node1 = doc([n("asg", "aws.ec2-auto-scaling", "app1")], [], base());
    expect(ids(node1, "aws.auto_scaling_single_az")).toEqual(["asg"]);
  });

  it("aws.database_multi_az: advisory when unstated, check when false, silent with standby", () => {
    const unstated = doc([n("db", "aws.rds", "db1", { kind: "db" })], [], base());
    const f = validateArchitecture(unstated).findings.find(
      (x) => x.ruleId === "aws.database_multi_az",
    )!;
    expect(f.nature).toBe("advisory");
    const off = doc([n("db", "aws.rds", "db1", { config: { multiAz: "false" } })], [], base());
    expect(
      validateArchitecture(off).findings.find((x) => x.ruleId === "aws.database_multi_az")!.nature,
    ).toBe("check");
    const on = doc([n("db", "aws.rds", "db1", { config: { multiAz: "true" } })], [], base());
    expect(ids(on, "aws.database_multi_az")).toEqual([]);
    const pair = doc(
      [n("p", "aws.rds", "db1"), n("s", "aws.rds", "db2", { label: "standby" })],
      [edge("p", "s")],
      base(),
    );
    expect(ids(pair, "aws.database_multi_az")).toEqual([]);
  });

  it("aws.network_boundary and aws.traffic_flow", () => {
    const d = doc(
      [
        n("users", "aws.general.users"),
        n("app", "aws.ec2", "app1"),
        n("db", "aws.rds", "db1", { kind: "db" }),
        n("alb", "aws.elb.alb", "pub1"),
      ],
      [edge("users", "app"), edge("users", "db"), edge("users", "alb")],
      base(),
    );
    expect(ids(d, "aws.network_boundary").sort()).toEqual(
      ["users,app", "users,db"].map((s) => s.split(",").sort().join(",")),
    );
    expect(ids(d, "aws.traffic_flow")).toEqual(["db,users"]);
    const outside = doc(
      [
        n("fn", "aws.lambda"),
        n("app", "aws.ec2", "app1"),
        n("nat", "aws.vpc.nat-gateway", "pub1"),
        n("x", "aws.ec2", "app2"),
      ],
      [edge("fn", "app"), edge("nat", "x")],
      base(),
    );
    expect(ids(outside, "aws.traffic_flow")).toEqual(["app,fn"]);
  });

  it("aws.single_az_workload", () => {
    const d = doc([n("a", "aws.ec2", "app1"), n("b", "aws.rds", "db1")], [], base());
    expect(ids(d, "aws.single_az_workload")).toEqual(["a,b"]);
    const two = doc([n("a", "aws.ec2", "app1"), n("b", "aws.ec2", "app2")], [], base());
    expect(ids(two, "aws.single_az_workload")).toEqual([]);
    const single = doc(
      [n("u", "aws.general.users"), n("w", "aws.ec2", "app1")],
      [edge("u", "w")],
      base(),
    );
    expect(ids(single, "aws.single_az_workload")).toContain("w");
  });

  it("aws.backup_recovery: unknown when unstated, check when disabled, silent with AWS Backup", () => {
    const d = doc([n("db", "aws.rds", "db1"), n("t", "aws.dynamodb")], [], base());
    const f = validateArchitecture(d).findings.find((x) => x.ruleId === "aws.backup_recovery")!;
    expect(f.nature).toBe("unknown");
    expect(f.nodeIds).toEqual(["db", "t"]);
    const off = doc([n("db", "aws.rds", "db1", { config: { backupRetention: "0" } })], [], base());
    expect(
      validateArchitecture(off).findings.find((x) => x.ruleId === "aws.backup_recovery")!.nature,
    ).toBe("check");
    const ok = doc([n("db", "aws.rds", "db1"), n("bk", "aws.backup")], [edge("bk", "db")], base());
    expect(ids(ok, "aws.backup_recovery")).toEqual([]);
  });

  it("aws.security_group_unverified lists flows into a security group as unknown", () => {
    const groups = [...base(), g("sg", "aws.security-group", "app1")];
    const d = doc(
      [n("alb", "aws.elb.alb", "pub1"), n("app", "aws.ec2", "sg")],
      [edge("alb", "app")],
      groups,
    );
    const f = validateArchitecture(d).findings.find(
      (x) => x.ruleId === "aws.security_group_unverified",
    )!;
    expect(f.nature).toBe("unknown");
    expect(f.category).not.toBe("security");
    expect(f.edgeIds).toHaveLength(1);
  });

  it("typed groups decide boundary kinds and service ids decide roles", () => {
    const d = doc([n("db", "aws.rds", "db1"), n("q", "aws.sqs")], [], base());
    const u = understandArchitecture(d);
    expect(u.boundaries.find((b) => b.id === "db1")).toMatchObject({
      kind: "subnet",
      security: true,
    });
    expect(u.boundaries.find((b) => b.id === "vpc")!.kind).toBe("network");
    expect(u.components.find((c) => c.id === "db")!.role).toBe("data_store");
    expect(u.components.find((c) => c.id === "q")!.role).toBe("queue");
  });

  it("is deterministic and never mutates the document", () => {
    const d = doc(
      [n("db", "aws.rds", "pub1"), n("u", "aws.general.users")],
      [edge("u", "db")],
      base(),
    );
    const before = JSON.stringify(d);
    const a = JSON.stringify(validateArchitecture(d));
    expect(JSON.stringify(validateArchitecture(d))).toBe(a);
    expect(JSON.stringify(d)).toBe(before);
  });
});
