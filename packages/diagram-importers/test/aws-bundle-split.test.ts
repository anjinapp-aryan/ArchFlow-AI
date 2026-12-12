import { beforeAll, describe, expect, it } from "vitest";
import { AWS_SERVICES } from "@archflow/aws-architecture/catalog";
import { ICON_KEYS } from "@archflow/aws-architecture";
import { measureBundles, type BundleReport } from "./bundles.ts";

/**
 * The AWS service catalogue and the official icon data must live only in the lazily loaded AWS
 * importer. This guards the split (docs/audits/AWS_BUNDLE_SPLIT.md): if a static import of
 * `@archflow/aws-architecture`, the catalogue or `kinds.ts` AWS tables creeps back into the diagram
 * or infrastructure importers, the always-loaded bundles grow and these checks fail.
 */
let report: BundleReport;
beforeAll(async () => {
  report = await measureBundles();
}, 120_000);

describe("AWS importer split", () => {
  it("keeps catalogue service ids out of the always-loaded importers", () => {
    // `aws.vpc`, `aws.region`, ... are canonical group kinds the Terraform importer emits; they are
    // not service entries. Every other catalogue id must be absent.
    const groupKinds = /^aws\.(vpc|region|availability-zone|subnet\.(public|private|isolated))$/;
    const leaked = AWS_SERVICES.map((s) => s.id).filter(
      (id) => !groupKinds.test(id) && report.baseText.includes(`"${id}"`),
    );
    expect(leaked).toEqual([]);
    // catalogue prose and CloudFormation resource types are catalogue data too
    expect(report.baseText).not.toContain("AWS::ElasticLoadBalancingV2");
    expect(report.baseText).not.toContain("serviceForCloudFormation");
  });

  it("keeps icon data out of the always-loaded importers and of the AWS chunk", () => {
    for (const text of [report.baseText, report.awsText]) {
      expect(text).not.toContain("<svg");
      expect(text).not.toContain("xmlns:xlink");
    }
    // icon keys are catalogue data (the AWS chunk names them, the icon SVGs are not in it)
    expect(ICON_KEYS.filter((k) => report.baseText.includes(`"${k}"`))).toEqual([]);
  });

  it("puts the catalogue, the CloudFormation importer and the AWS4 icon table in the AWS chunk", () => {
    expect(report.awsText).toContain("AWS::EC2::VPC");
    expect(report.awsText).toContain("aws.elb.alb");
    expect(report.awsText).toContain("aws4.");
    expect(report.aws).toBeGreaterThan(5_000);
    expect(report.baseText).not.toContain("aws4.");
  });
});
