import { GROUP_KINDS, NODE_KINDS, ServiceIdSchema } from "@archflow/canonical-model";
import { describe, expect, it } from "vitest";
import {
  AWS_CATEGORY_ORDER,
  AWS_SERVICES,
  getService,
  listServicesByCategory,
  serviceForCloudFormation,
  serviceForTerraform,
} from "../src/catalog.ts";
import { REQUIRED_SERVICE_IDS } from "../src/contract.ts";
import { searchServices } from "../src/search.ts";

const ids = AWS_SERVICES.map((s) => s.id);

describe("AWS service catalogue", () => {
  it("contains every required service id", () => {
    const missing = REQUIRED_SERVICE_IDS.filter((id) => !getService(id));
    expect(missing).toEqual([]);
  });

  it("has unique ids that match the canonical ServiceIdSchema", () => {
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(ServiceIdSchema.safeParse(id).success, id).toBe(true);
    expect(AWS_SERVICES.length).toBeGreaterThanOrEqual(100);
  });

  it("has well-formed entries", () => {
    for (const s of AWS_SERVICES) {
      expect(s.name.length, s.id).toBeGreaterThan(0);
      expect(s.shortName.length, s.id).toBeGreaterThan(0);
      expect(AWS_CATEGORY_ORDER, s.id).toContain(s.category);
      expect(NODE_KINDS, s.id).toContain(s.kind);
      for (const p of s.parents) expect(GROUP_KINDS, s.id).toContain(p);
      for (const a of s.aliases) expect(a, s.id).toBe(a.toLowerCase());
      for (const t of s.terraform) expect(t, s.id).toMatch(/^aws_[a-z0-9_]+$/);
      for (const t of s.cloudformation)
        expect(t, s.id).toMatch(/^AWS::[A-Za-z0-9]+::[A-Za-z0-9]+$/);
      for (const k of Object.keys(s.configKeys)) expect(k, s.id).toMatch(/^[a-z][A-Za-z0-9]*$/);
    }
  });

  it("maps every Terraform and CloudFormation type to at most one entry", () => {
    const seen = new Map<string, string>();
    const dupes: string[] = [];
    for (const s of AWS_SERVICES)
      for (const t of [...s.terraform, ...s.cloudformation]) {
        const prev = seen.get(t);
        if (prev !== undefined) dupes.push(`${t}: ${prev} and ${s.id}`);
        seen.set(t, s.id);
      }
    expect(dupes).toEqual([]);
  });

  it("encodes the placement rules of key services", () => {
    const parents = (id: string) => getService(id)?.parents ?? [];
    for (const db of ["aws.rds", "aws.aurora", "aws.elasticache", "aws.redshift"]) {
      expect(parents(db)).toContain("aws.subnet.private");
      expect(parents(db)).toContain("aws.subnet.isolated");
      expect(parents(db)).not.toContain("aws.subnet.public");
    }
    expect(parents("aws.ec2")).toEqual(
      expect.arrayContaining([
        "aws.subnet.public",
        "aws.subnet.private",
        "aws.subnet.isolated",
        "aws.auto-scaling-group",
        "aws.security-group",
      ]),
    );
    for (const lb of ["aws.elb.alb", "aws.elb.nlb"])
      expect(parents(lb)).toEqual(
        expect.arrayContaining(["aws.subnet.public", "aws.vpc", "aws.availability-zone"]),
      );
    expect(parents("aws.vpc.nat-gateway")).toEqual(["aws.subnet.public"]);
    expect(parents("aws.vpc.internet-gateway")).toEqual(["aws.vpc"]);
    expect(getService("aws.lambda")?.placement).toBe("regional-or-vpc");
    expect(getService("aws.cloudfront")?.placement).toBe("global");
    expect(getService("aws.s3")?.placement).toBe("regional");
    expect(getService("aws.general.users")?.placement).toBe("any");
  });

  it("marks messaging services as asynchronous", () => {
    for (const id of ["aws.sqs", "aws.sns", "aws.eventbridge", "aws.kinesis", "aws.mq"])
      expect(getService(id)?.inbound, id).toBe("async_message");
    for (const id of ["aws.ec2", "aws.rds", "aws.api-gateway", "aws.elb.alb"])
      expect(getService(id)?.inbound, id).toBe("sync_request");
  });

  it("declares the documented config keys", () => {
    const keys = (id: string) => Object.keys(getService(id)?.configKeys ?? {});
    for (const id of ["aws.rds", "aws.aurora"])
      expect(keys(id)).toEqual(
        expect.arrayContaining(["multiAz", "engine", "instanceClass", "readReplicas"]),
      );
    expect(keys("aws.ec2")).toContain("instanceType");
    expect(keys("aws.ec2-auto-scaling")).toEqual(expect.arrayContaining(["min", "max", "desired"]));
    expect(keys("aws.dynamodb")).toEqual(expect.arrayContaining(["globalTable", "pitr"]));
    expect(keys("aws.s3")).toEqual(expect.arrayContaining(["versioning", "replication"]));
  });

  it("looks up services by Terraform and CloudFormation type", () => {
    expect(serviceForTerraform("aws_instance")?.id).toBe("aws.ec2");
    expect(serviceForTerraform("aws_db_instance")?.id).toBe("aws.rds");
    expect(serviceForTerraform("aws_nat_gateway")?.id).toBe("aws.vpc.nat-gateway");
    expect(serviceForTerraform("aws_vpc")).toBeUndefined();
    expect(serviceForTerraform("not_a_type")).toBeUndefined();
    expect(serviceForCloudFormation("AWS::SQS::Queue")?.id).toBe("aws.sqs");
    expect(serviceForCloudFormation("AWS::Serverless::Function")?.id).toBe("aws.lambda");
    expect(serviceForCloudFormation("AWS::EC2::VPC")).toBeUndefined();
  });

  it("refines load balancer, RDS cluster and ECS service types from attributes", () => {
    expect(serviceForTerraform("aws_lb")?.id).toBe("aws.elb.alb");
    expect(serviceForTerraform("aws_lb", { load_balancer_type: "network" })?.id).toBe(
      "aws.elb.nlb",
    );
    expect(serviceForTerraform("aws_lb", { load_balancer_type: "gateway" })?.id).toBe(
      "aws.elb.gwlb",
    );
    expect(
      serviceForCloudFormation("AWS::ElasticLoadBalancingV2::LoadBalancer", { Type: "network" })
        ?.id,
    ).toBe("aws.elb.nlb");
    expect(serviceForTerraform("aws_rds_cluster")?.id).toBe("aws.aurora");
    expect(serviceForTerraform("aws_rds_cluster", { engine: "aurora-postgresql" })?.id).toBe(
      "aws.aurora",
    );
    expect(serviceForTerraform("aws_rds_cluster", { engine: "postgres" })?.id).toBe("aws.rds");
    expect(serviceForCloudFormation("AWS::RDS::DBCluster", { Engine: "mysql" })?.id).toBe(
      "aws.rds",
    );
    expect(serviceForTerraform("aws_ecs_service", { launch_type: "FARGATE" })?.id).toBe(
      "aws.fargate",
    );
    expect(serviceForTerraform("aws_ecs_service")?.id).toBe("aws.ecs.service");
  });

  it("lists services by category in display order", () => {
    const groups = listServicesByCategory();
    expect(groups.map((g) => g.category)).toEqual(
      AWS_CATEGORY_ORDER.filter((c) => AWS_SERVICES.some((s) => s.category === c)),
    );
    expect(groups.reduce((n, g) => n + g.services.length, 0)).toBe(AWS_SERVICES.length);
  });
});

describe("searchServices", () => {
  const first = (q: string) => searchServices(q, 5)[0]?.id;

  it("finds load balancers by abbreviation and full name", () => {
    expect(first("alb")).toBe("aws.elb.alb");
    expect(first("application load balancer")).toBe("aws.elb.alb");
    expect(first("Application Load Balancer")).toBe("aws.elb.alb");
    expect(first("nlb")).toBe("aws.elb.nlb");
  });

  it("finds services by id, short name, name and alias", () => {
    expect(first("ec2")).toBe("aws.ec2");
    expect(first("aws.rds")).toBe("aws.rds");
    expect(first("postgres")).toBe("aws.rds");
    expect(first("queue")).toBe("aws.sqs");
    expect(first("kafka")).toBe("aws.msk");
    expect(first("nat")).toBe("aws.vpc.nat-gateway");
    expect(first("Amazon DynamoDB")).toBe("aws.dynamodb");
  });

  it("is deterministic and bounded", () => {
    expect(searchServices("data", 7)).toEqual(searchServices("data", 7));
    expect(searchServices("a", 3)).toHaveLength(3);
    expect(searchServices("", 4).map((s) => s.id)).toEqual(
      AWS_SERVICES.slice(0, 4).map((s) => s.id),
    );
    expect(searchServices("zzzz-no-such-service")).toEqual([]);
    expect(searchServices("ec2", 0)).toEqual([]);
  });
});
