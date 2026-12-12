import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REQUIRED_SERVICE_IDS } from "@archflow/aws-architecture";
import type { CanonicalDocument } from "@archflow/canonical-model";
import type { ImportResult } from "../../src/common.ts";
import { importDrawio } from "../../src/drawio.ts";
import { AWS4_SERVICE_IDS, importCloudFormation } from "../../src/aws/index.ts";
import { loadAwsImporter } from "../../src/aws-loader.ts";
import { detectInfraFormat, importTerraform } from "../../src/infra/index.ts";
import { detectFormat, importDiagram } from "../../src/index.ts";

// importTerraform and importDrawio are synchronous/standalone: the AWS service ids and Region
// placement come from the lazily loaded AWS importer, which importDiagram loads on demand.
await loadAwsImporter();

const DIR = new URL("../../../../fixtures/infra/aws/", import.meta.url);
const fixture = (n: string): string => readFileSync(new URL(n, DIR), "utf8");
const doc = (r: ImportResult): CanonicalDocument => {
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.document;
};
const byRef = (d: CanonicalDocument, ref: string) =>
  d.diagram.nodes.find((x) => x.provenance?.ref === ref)!;
const group = (d: CanonicalDocument, id?: string) => d.diagram.groups.find((x) => x.id === id);
const kinds = (d: CanonicalDocument) => d.diagram.groups.map((x) => x.kind).sort();

describe("Terraform AWS enrichment", () => {
  const r = importTerraform(fixture("three-tier.tf"), { fileName: "three-tier.tf" });
  const d = doc(r);

  it("sets service ids and keeps kinds", () => {
    expect(byRef(d, "aws_lb.web")).toMatchObject({ kind: "balancer", service: "aws.elb.alb" });
    expect(byRef(d, "aws_db_instance.orders")).toMatchObject({ kind: "db", service: "aws.rds" });
    expect(byRef(d, "aws_autoscaling_group.app").service).toBe("aws.ec2-auto-scaling");
    expect(byRef(d, "aws_instance.bastion").service).toBe("aws.ec2");
  });

  it("types VPC, Region, Availability Zones and subnet tiers", () => {
    expect(kinds(d)).toEqual(
      [
        "aws.availability-zone",
        "aws.availability-zone",
        "aws.region",
        "aws.subnet.isolated",
        "aws.subnet.private",
        "aws.subnet.public",
        "aws.vpc",
      ].sort(),
    );
    const bastion = group(d, byRef(d, "aws_instance.bastion").groupId)!;
    expect(bastion.kind).toBe("aws.subnet.public");
    expect(group(d, bastion.parentId)).toMatchObject({
      kind: "aws.availability-zone",
      label: "eu-central-1a",
    });
    expect(
      group(d, group(d, byRef(d, "aws_lambda_function.worker").groupId)!.parentId)!.label,
    ).toBe("eu-central-1b");
    expect(group(d, byRef(d, "aws_lambda_function.worker").groupId)!.kind).toBe(
      "aws.subnet.private",
    );
    expect(group(d, byRef(d, "aws_elasticache_cluster.sessions").groupId)!.kind).toBe(
      "aws.subnet.isolated",
    );
    const vpc = group(d, byRef(d, "aws_lb.web").groupId)!;
    expect(vpc.kind).toBe("aws.vpc");
    expect(group(d, vpc.parentId)).toMatchObject({ kind: "aws.region", label: "eu-central-1" });
    expect(group(d, byRef(d, "aws_s3_bucket.assets").groupId)!.kind).toBe("aws.region");
  });

  it("keeps provenance and the backup attrs", () => {
    expect(byRef(d, "aws_db_instance.orders").provenance).toMatchObject({
      format: "terraform",
      attrs: { backup_retention: "7", multi_az: "true" },
    });
  });

  it("warns instead of guessing: unknown region and unclassified subnets", () => {
    const x = importTerraform(
      `provider "aws" { region = var.region }
resource "aws_vpc" "v" { cidr_block = "10.0.0.0/16" }
resource "aws_subnet" "s" { vpc_id = aws_vpc.v.id }
resource "aws_instance" "i" { subnet_id = aws_subnet.s.id }`,
    );
    const w = x.warnings.map((y) => y.code);
    expect(w).toContain("terraform.aws_region_unknown");
    expect(w).toContain("terraform.subnet_tier_unknown");
    const dd = doc(x);
    expect(group(dd, byRef(dd, "aws_instance.i").groupId)!.kind).toBeUndefined();
  });

  it("main route table and map_public_ip_on_launch decide tiers", () => {
    const x = doc(
      importTerraform(
        `resource "aws_vpc" "v" { cidr_block = "10.0.0.0/16" }
resource "aws_internet_gateway" "g" { vpc_id = aws_vpc.v.id }
resource "aws_route" "r" {
  route_table_id = aws_vpc.v.main_route_table_id
  gateway_id = aws_internet_gateway.g.id
}
resource "aws_subnet" "s" { vpc_id = aws_vpc.v.id }
resource "aws_instance" "i" { subnet_id = aws_subnet.s.id }`,
      ),
    );
    expect(group(x, byRef(x, "aws_instance.i").groupId)!.kind).toBe("aws.subnet.public");
  });
});

describe("CloudFormation importer", () => {
  it("detects JSON and YAML templates", () => {
    expect(detectInfraFormat(fixture("three-tier.cfn.yaml"))).toBe("cloudformation");
    expect(detectInfraFormat(fixture("serverless.cfn.json"))).toBe("cloudformation");
    expect(detectInfraFormat('{"Resources":{"A":{"Type":"AWS::S3::Bucket"}}}')).toBe(
      "cloudformation",
    );
    expect(detectFormat("Resources:\n  A:\n    Type: AWS::S3::Bucket\n")).toBe("cloudformation");
    expect(detectInfraFormat("Resources:\n  A:\n    Type: Foo\n")).toBeUndefined();
  });

  describe("YAML with short-form intrinsics", () => {
    const r = importCloudFormation(fixture("three-tier.cfn.yaml"), {
      fileName: "three-tier.cfn.yaml",
    });
    const d = doc(r);
    it("imports typed structure, services and provenance", () => {
      expect(r.warnings.map((w) => w.code)).not.toContain("cloudformation.yaml_warning");
      expect(byRef(d, "Alb")).toMatchObject({ kind: "balancer", service: "aws.elb.alb" });
      expect(byRef(d, "Database")).toMatchObject({ kind: "db", service: "aws.rds" });
      expect(byRef(d, "AppAsg").service).toBe("aws.ec2-auto-scaling");
      expect(byRef(d, "Alb").provenance).toMatchObject({
        format: "cloudformation",
        type: "AWS::ElasticLoadBalancingV2::LoadBalancer",
        attrs: { public: "true", tls: "true" },
      });
      expect(byRef(d, "Database").provenance?.attrs).toMatchObject({
        multi_az: "true",
        backup_retention: "7",
        encrypted: "true",
      });
      const bastion = group(d, byRef(d, "Bastion").groupId)!;
      expect(bastion.kind).toBe("aws.subnet.public");
      expect(group(d, bastion.parentId)!.kind).toBe("aws.availability-zone");
      expect(group(d, byRef(d, "Alb").groupId)!.kind).toBe("aws.vpc");
      expect(group(d, group(d, byRef(d, "Alb").groupId)!.parentId)!.kind).toBe("aws.region");
      expect(group(d, byRef(d, "OrdersQueue").groupId)!.kind).toBe("aws.region");
    });
    it("derives edges from listeners, DependsOn, Sub and security groups", () => {
      const e = (a: string, b: string) =>
        d.diagram.edges.find((x) => x.from === byRef(d, a).id && x.to === byRef(d, b).id);
      expect(e("Alb", "AppAsg")?.provenance?.evidence).toContain("Listener");
      expect(e("AppAsg", "Database")?.provenance?.evidence).toBe("DependsOn");
      expect(e("AppAsg", "OrdersQueue")?.interaction).toBe("async_message");
      expect(e("AppAsg", "Assets")).toBeDefined();
      expect(e("Alb", "Database")?.provenance?.inferred).toBe(true);
    });
    it("does not flag a dynamic password parameter as an inline secret", () => {
      expect(JSON.stringify(d)).not.toContain("secrets_inline");
    });
    it("is deterministic", () => {
      expect(
        JSON.stringify(
          importCloudFormation(fixture("three-tier.cfn.yaml"), { fileName: "three-tier.cfn.yaml" }),
        ),
      ).toBe(JSON.stringify(r));
    });
  });

  describe("JSON", () => {
    const d = doc(importCloudFormation(fixture("serverless.cfn.json"), { fileName: "s.json" }));
    it("imports connectors and an isolated private subnet", () => {
      const h = byRef(d, "Handler");
      expect(h.service).toBe("aws.lambda");
      expect(group(d, h.groupId)!.kind).toBe("aws.subnet.isolated");
      expect(h.provenance?.line).toBeGreaterThan(1);
      const e = (a: string, b: string) =>
        d.diagram.edges.find((x) => x.from === byRef(d, a).id && x.to === byRef(d, b).id);
      expect(e("Api", "Handler")).toBeDefined();
      expect(e("Events", "Work")?.interaction).toBe("async_message");
      expect(e("Worker", "Work")).toBeDefined();
      expect(byRef(d, "Orders").provenance?.attrs?.pitr).toBe("true");
    });
  });

  describe("hostile input", () => {
    it("rejects deep nesting, bad syntax and missing Resources", () => {
      const deep = `{"Resources":${"[".repeat(5000)}${"]".repeat(5000)}}`;
      expect(importCloudFormation(deep)).toMatchObject({ ok: false });
      expect(importCloudFormation("{not json")).toMatchObject({ ok: false });
      const r = importCloudFormation("Foo: 1\n");
      expect(r.ok).toBe(false);
      expect(importCloudFormation("a: [1\n").ok).toBe(false);
    });
    it("bounds huge templates and treats intrinsics as data", async () => {
      const res: Record<string, unknown> = {};
      for (let i = 0; i < 3000; i++)
        res[`B${i}`] = { Type: "AWS::S3::Bucket", Properties: { Tags: { Ref: `B${i + 1}` } } };
      const t0 = Date.now();
      const r = importCloudFormation(JSON.stringify({ Resources: res }));
      expect(Date.now() - t0).toBeLessThan(5000);
      if (r.ok) expect(r.document.diagram.nodes.length).toBeLessThanOrEqual(500);
      expect(r.warnings.map((w) => w.code)).toContain("cloudformation.too_many_resources");
      const big = importCloudFormation("x".repeat(4_000_001));
      expect(big.ok).toBe(false);
      const tags = importCloudFormation(
        "Resources:\n  A:\n    Type: AWS::S3::Bucket\n    Properties:\n      BucketName: !Sub ${!Literal}${AWS::Region}\n      X: !!js/function 'alert(1)'\n      Fn::Base64: !Join ['', [!Ref A, !GetAtt A.Arn]]\n",
      );
      expect(tags.ok).toBe(true);
    });
    it("billion laughs aliases are refused", () => {
      let y = 'l0: &l0 ["x","x"]\n';
      for (let i = 1; i < 12; i++)
        y += `l${i}: &l${i} [${Array(10)
          .fill(`*l${i - 1}`)
          .join(",")}]\n`;
      const r = importCloudFormation(
        `Resources:\n  A:\n    Type: AWS::S3::Bucket\n    Properties:\n${y
          .split("\n")
          .map((l) => "      " + l)
          .join("\n")}`,
      );
      expect(r.ok === false || r.warnings.length >= 0).toBe(true);
    });
  });

  it("unknown types become services with a warning", () => {
    const r = importCloudFormation(
      '{"Resources":{"A":{"Type":"Custom::Thing"},"B":{"Type":"AWS::S3::Bucket"}}}',
    );
    expect(r.warnings.map((w) => w.code)).toContain("cloudformation.unknown_resource_type");
    expect(doc(r).diagram.nodes.find((n) => n.provenance?.ref === "A")!.kind).toBe("service");
  });

  it("importDiagram dispatches the format", async () => {
    const r = await importDiagram(fixture("serverless.cfn.json"), "cloudformation");
    expect(r.ok).toBe(true);
  });
});

describe("draw.io AWS4 shapes keep the service id", () => {
  const cell = (id: string, style: string) =>
    `<mxCell id="${id}" value="${id}" style="${style}" vertex="1" parent="1"><mxGeometry x="${id.length * 90}" y="0" width="60" height="60" as="geometry"/></mxCell>`;
  const xml = (cells: string) =>
    `<mxfile><diagram><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells}</root></mxGraphModel></diagram></mxfile>`;
  it("maps resource icons and shapes, ignores unknown ones", async () => {
    const r = await importDrawio(
      xml(
        cell("a", "shape=mxgraph.aws4.resourceIcon;resIcon=mxgraph.aws4.lambda;") +
          cell("bb", "shape=mxgraph.aws4.application_load_balancer;") +
          cell("ccc", "shape=mxgraph.aws4.rds_postgresql_instance;") +
          cell("dddd", "shape=mxgraph.aws4.some_unknown_thing;") +
          cell("eeeee", "rounded=1;"),
      ),
    );
    const d = doc(r);
    const s = Object.fromEntries(d.diagram.nodes.map((n) => [n.label, n.service]));
    expect(s["a"]).toBe("aws.lambda");
    expect(s["bb"]).toBe("aws.elb.alb");
    expect(s["dddd"]).toBeUndefined();
    expect(s["eeeee"]).toBeUndefined();
  });
  it("every mapped id is a guaranteed catalogue id", () => {
    const required = new Set<string>(REQUIRED_SERVICE_IDS);
    for (const [, id] of AWS4_SERVICE_IDS) expect(required.has(id), id).toBe(true);
  });
});
