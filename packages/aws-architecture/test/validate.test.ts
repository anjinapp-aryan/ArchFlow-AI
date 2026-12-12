import { describe, expect, it } from "vitest";
import type {
  CanonicalDocument,
  CanonicalGroup,
  CanonicalNode,
  GroupKind,
} from "@archflow/canonical-model";
import {
  AWS_ERROR_CODES,
  AWS_WARNING_CODES,
  validateAwsHierarchy,
  type AwsValidationOptions,
} from "../src/index.ts";

const frame = { x: 0, y: 0, w: 100, h: 100 };
const g = (
  id: string,
  kind: GroupKind | undefined,
  parentId?: string,
  withFrame = true,
): CanonicalGroup => ({
  id,
  label: id,
  ...(parentId ? { parentId } : {}),
  ...(kind ? { kind } : {}),
  ...(withFrame ? { frame } : {}),
});
const n = (id: string, service: string | undefined, groupId?: string): CanonicalNode => ({
  id,
  label: id,
  kind: "service",
  x: 0,
  y: 0,
  w: 120,
  h: 96,
  ...(groupId ? { groupId } : {}),
  ...(service ? { service } : {}),
});
const doc = (groups: CanonicalGroup[], nodes: CanonicalNode[] = []): CanonicalDocument => ({
  schema: "archflow/canonical@1",
  schemaMinor: 6,
  diagram: { id: "d", name: "d", nodes, edges: [], groups },
});
const codes = (d: CanonicalDocument, o?: AwsValidationOptions) => {
  const r = validateAwsHierarchy(d, o);
  return { errors: r.errors.map((i) => i.code), warnings: r.warnings.map((i) => i.code), r };
};

/** A valid skeleton: cloud > region > vpc > az-a, az-b > public/private subnets. */
const base = (): CanonicalGroup[] => [
  g("cloud", "aws.cloud"),
  g("region", "aws.region", "cloud"),
  g("vpc", "aws.vpc", "region"),
  g("az-a", "aws.availability-zone", "vpc"),
  g("az-b", "aws.availability-zone", "vpc"),
  g("pub-a", "aws.subnet.public", "az-a"),
  g("priv-a", "aws.subnet.private", "az-a"),
  g("priv-b", "aws.subnet.private", "az-b"),
];

describe("validateAwsHierarchy", () => {
  it("reports nothing for documents without typed groups or services", () => {
    const d = doc([g("plain", undefined)], [n("x", undefined, "plain")]);
    expect(validateAwsHierarchy(d)).toEqual({ errors: [], warnings: [] });
  });

  it("accepts a correct hierarchy", () => {
    const d = doc(base(), [
      n("db", "aws.rds", "priv-a"),
      n("web", "aws.ec2", "pub-a"),
      n("users", "aws.general.users"),
      n("cf", "aws.cloudfront", "cloud"),
    ]);
    expect(codes(d)).toMatchObject({ errors: [], warnings: [] });
  });

  it("never throws on malformed input", () => {
    expect(() => validateAwsHierarchy({} as CanonicalDocument)).not.toThrow();
    const cyc = doc([g("a", "aws.vpc", "b"), g("b", "aws.vpc", "a")]);
    expect(() => validateAwsHierarchy(cyc)).not.toThrow();
  });

  it("aws.unknown_service (error)", () => {
    const d = doc([], [n("x", "aws.does-not-exist")]);
    const r = validateAwsHierarchy(d);
    expect(r.errors).toEqual([
      expect.objectContaining({ code: "aws.unknown_service", path: "/diagram/nodes/0/service" }),
    ]);
  });

  it("aws.unknown_icon (error) when a service icon does not resolve", () => {
    const d = doc([], [n("x", "aws.ec2")]);
    const c = codes(d, { hasIcon: () => false });
    expect(c.errors).toEqual(["aws.unknown_icon"]);
    expect(codes(d).errors).toEqual([]);
  });

  it("aws.group_bad_parent (error), with the path of parentId", () => {
    const d = doc([
      ...base(),
      g("asg", "aws.auto-scaling-group", "az-a"),
      g("bad", "aws.availability-zone", "asg"),
    ]);
    const r = validateAwsHierarchy(d);
    const bad = r.errors.find((i) => i.path === "/diagram/groups/9/parentId");
    expect(bad?.code).toBe("aws.group_bad_parent");
  });

  it("aws.group_bad_parent: a top-level VPC-only kind such as an ASG inside a region", () => {
    const d = doc([g("region", "aws.region"), g("asg", "aws.auto-scaling-group", "region")]);
    expect(codes(d).errors).toEqual(["aws.group_bad_parent"]);
  });

  it("aws.subnet_outside_vpc (error) replaces the generic code", () => {
    const d = doc([g("region", "aws.region"), g("s", "aws.subnet.public", "region")]);
    expect(codes(d).errors).toEqual(["aws.subnet_outside_vpc"]);
    const top = doc([g("s", "aws.subnet.private")]);
    expect(codes(top).errors).toEqual(["aws.subnet_outside_vpc"]);
  });

  it("aws.az_outside_region (error)", () => {
    const d = doc([g("az", "aws.availability-zone")]);
    expect(codes(d).errors).toEqual(["aws.az_outside_region"]);
  });

  it("aws.vpc_outside_region (error)", () => {
    const d = doc([g("cloud", "aws.cloud"), g("vpc", "aws.vpc", "cloud")]);
    expect(codes(d).errors).toEqual(["aws.vpc_outside_region"]);
  });

  it("looks through untyped and aws.generic groups", () => {
    const d = doc([
      g("region", "aws.region"),
      g("plain", undefined, "region"),
      g("vpc", "aws.vpc", "plain"),
      g("gen", "aws.generic", "vpc"),
      g("az", "aws.availability-zone", "gen"),
      g("s", "aws.subnet.public", "az"),
    ]);
    expect(codes(d)).toMatchObject({ errors: [], warnings: ["aws.single_az"] });
  });

  it("aws.service_bad_parent (warning): RDS in a public subnet", () => {
    const d = doc(base(), [n("db", "aws.rds", "pub-a")]);
    const c = codes(d);
    expect(c.errors).toEqual([]);
    expect(c.warnings).toEqual(["aws.service_bad_parent"]);
    expect(c.r.warnings[0]!.path).toBe("/diagram/nodes/0/service");
  });

  it("aws.service_bad_parent (warning): service of a subnet at the top level", () => {
    const d = doc([], [n("cf", "aws.cloudfront")]);
    expect(codes(d).warnings).toEqual(["aws.service_bad_parent"]);
  });

  it("security groups do not hide the placement container", () => {
    const d = doc([...base(), g("sg", "aws.security-group", "priv-a")], [n("db", "aws.rds", "sg")]);
    expect(codes(d)).toMatchObject({ errors: [], warnings: [] });
    const bad = doc(
      [...base(), g("sg", "aws.security-group", "pub-a")],
      [n("db", "aws.rds", "sg")],
    );
    expect(codes(bad).warnings).toEqual(["aws.service_bad_parent"]);
  });

  it("aws.vpc_service_outside_vpc (warning)", () => {
    const d = doc([g("region", "aws.region")], [n("vm", "aws.ec2", "region")]);
    expect(codes(d).warnings).toEqual(["aws.vpc_service_outside_vpc"]);
  });

  it("aws.global_service_in_region (warning)", () => {
    const d = doc(
      [g("cloud", "aws.cloud"), g("region", "aws.region", "cloud")],
      [n("cf", "aws.cloudfront", "region")],
    );
    expect(codes(d).warnings).toEqual(["aws.global_service_in_region"]);
  });

  it("aws.regional_service_in_subnet (warning)", () => {
    const d = doc(base(), [n("bucket", "aws.s3", "priv-a")]);
    expect(codes(d).warnings).toEqual(["aws.regional_service_in_subnet"]);
  });

  it("aws.single_az (warning): subnets in one AZ only", () => {
    const d = doc([
      g("region", "aws.region"),
      g("vpc", "aws.vpc", "region"),
      g("az-a", "aws.availability-zone", "vpc"),
      g("az-b", "aws.availability-zone", "vpc"),
      g("s1", "aws.subnet.public", "az-a"),
      g("s2", "aws.subnet.private", "az-a"),
    ]);
    const r = validateAwsHierarchy(d);
    expect(r.warnings).toEqual([
      expect.objectContaining({ code: "aws.single_az", path: "/diagram/groups/1" }),
    ]);
  });

  it("aws.single_az is not reported for a VPC without AZ groups", () => {
    const d = doc([
      g("region", "aws.region"),
      g("vpc", "aws.vpc", "region"),
      g("s", "aws.subnet.public", "vpc"),
    ]);
    expect(codes(d).warnings).toEqual([]);
  });

  it("aws.typed_group_without_frame (warning)", () => {
    const d = doc([g("cloud", "aws.cloud", undefined, false)]);
    const r = validateAwsHierarchy(d);
    expect(r.warnings).toEqual([
      expect.objectContaining({
        code: "aws.typed_group_without_frame",
        path: "/diagram/groups/0/frame",
      }),
    ]);
  });

  it("only emits codes from the contract", () => {
    const d = doc(
      [g("az", "aws.availability-zone", undefined, false), g("s", "aws.subnet.public", "az")],
      [n("a", "aws.rds", "s"), n("b", "aws.nope")],
    );
    const r = validateAwsHierarchy(d);
    for (const i of r.errors) expect(AWS_ERROR_CODES).toContain(i.code);
    for (const i of r.warnings) expect(AWS_WARNING_CODES).toContain(i.code);
  });

  it("is deterministic", () => {
    const d = doc(base(), [n("db", "aws.rds", "pub-a"), n("x", "aws.nope")]);
    expect(validateAwsHierarchy(d)).toEqual(validateAwsHierarchy(structuredClone(d)));
  });

  it("semantically invalid but pretty: a laid-out RDS in a public subnet is a warning, a subnet outside a VPC an error", () => {
    const pretty = doc(
      [...base(), g("stray", "aws.subnet.public", "region")],
      [n("db", "aws.rds", "pub-a")],
    );
    const r = validateAwsHierarchy(pretty);
    expect(r.errors.map((i) => i.code)).toEqual(["aws.subnet_outside_vpc"]);
    expect(r.warnings.map((i) => i.code)).toContain("aws.service_bad_parent");
  });
});
