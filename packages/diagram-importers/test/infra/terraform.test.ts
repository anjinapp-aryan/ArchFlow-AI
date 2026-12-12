import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { CanonicalDocument } from "@archflow/canonical-model";
import type { ImportResult } from "../../src/common.ts";
import { loadAwsImporter } from "../../src/aws-loader.ts";
import { importTerraform, importTerraformFiles } from "../../src/infra/terraform.ts";

// the synchronous importer reads AWS service ids and plumbing types from the lazily loaded AWS
// importer (importDiagram loads it on demand)
await loadAwsImporter();

const DIR = new URL("../../../../fixtures/infra/terraform/", import.meta.url);
const fixture = (name: string): string => readFileSync(new URL(name, DIR), "utf8");

function doc(r: ImportResult): CanonicalDocument {
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.document;
}
const node = (d: CanonicalDocument, ref: string) => {
  const n = d.diagram.nodes.find((x) => x.provenance?.ref === ref);
  if (!n) throw new Error(`no node ${ref}`);
  return n;
};
const idOf = (d: CanonicalDocument, ref: string): string => node(d, ref).id;
const edge = (d: CanonicalDocument, from: string, to: string) =>
  d.diagram.edges.find((e) => e.from === idOf(d, from) && e.to === idOf(d, to));
const codes = (r: ImportResult): string[] => r.warnings.map((w) => w.code);

describe("Terraform importer: AWS three-tier", () => {
  const text = fixture("aws-three-tier.tf");
  const r = importTerraform(text, { fileName: "aws-three-tier.tf" });
  const d = doc(r);

  it("draws components with kinds and provenance, hides plumbing", () => {
    const refs = d.diagram.nodes.map((n) => n.provenance?.ref).sort();
    expect(refs).toEqual([
      "aws_autoscaling_group.app",
      "aws_db_instance.main",
      "aws_dynamodb_table.sessions",
      "aws_lb.web",
    ]);
    const lb = node(d, "aws_lb.web");
    expect(lb.kind).toBe("balancer");
    expect(lb.label).toBe("web-alb");
    expect(lb.provenance).toMatchObject({
      format: "terraform",
      type: "aws_lb",
      file: "aws-three-tier.tf",
      line: 88,
    });
    expect(node(d, "aws_db_instance.main")).toMatchObject({ kind: "db", label: "orders-db" });
    expect(codes(r)).toEqual(
      expect.arrayContaining(["terraform.providers", "terraform.plumbing_hidden"]),
    );
    expect(r.warnings.find((w) => w.code === "terraform.providers")!.message).toContain("aws");
  });

  it("fills standard attributes from what the source states", () => {
    expect(node(d, "aws_lb.web").provenance?.attrs).toMatchObject({
      public: "true",
      tls: "true",
      ports: "443",
      public_ports: "443",
      outputs: "lb_dns",
    });
    expect(node(d, "aws_db_instance.main").provenance?.attrs).toMatchObject({
      public: "false",
      encrypted: "true",
      multi_az: "true",
      engine: "postgres",
      instance_type: "db.t3.medium",
      secrets_inline: "true",
    });
    expect(node(d, "aws_autoscaling_group.app").provenance?.attrs).toMatchObject({
      replicas: "3",
      min_replicas: "2",
      max_replicas: "6",
      healthcheck: "true",
    });
    expect(node(d, "aws_autoscaling_group.app").provenance?.attrs?.public).toBeUndefined();
    expect(node(d, "aws_dynamodb_table.sessions").provenance?.attrs?.encrypted).toBe("true");
  });

  it("derives relationships: listener -> target group members, depends_on, references, SG ingress", () => {
    expect(edge(d, "aws_lb.web", "aws_autoscaling_group.app")?.provenance?.evidence).toBe(
      "aws_lb_listener.https",
    );
    expect(edge(d, "aws_autoscaling_group.app", "aws_db_instance.main")?.provenance?.evidence).toBe(
      "depends_on",
    );
    // user_data of the launch template references the table through a local
    expect(
      edge(d, "aws_autoscaling_group.app", "aws_dynamodb_table.sessions")?.provenance?.evidence,
    ).toBe("reference: launch_template.id via aws_launch_template.app");
    const inferred = edge(d, "aws_lb.web", "aws_db_instance.main");
    expect(inferred?.provenance?.inferred).toBe(true);
    expect(inferred?.stroke).toBe("dashed");
  });

  it("places components in VPC / subnet boundaries", () => {
    const groups = new Map(d.diagram.groups.map((g) => [g.id, g]));
    const asg = node(d, "aws_autoscaling_group.app");
    expect(groups.get(asg.groupId!)?.label).toBe("subnet private_a (10.0.10.0/24)");
    const lb = node(d, "aws_lb.web");
    expect(groups.get(lb.groupId!)?.label).toBe("network main (10.0.0.0/16)");
    expect(groups.get(asg.groupId!)?.parentId).toBe(lb.groupId);
  });

  it("never copies secret values", () => {
    const json = JSON.stringify(d);
    expect(json).not.toContain("hunter2-literal-secret");
    expect(json).not.toContain("Sup3rS3cretVarDefault");
    expect(d.diagram.description).toContain("db_password");
  });

  it("is deterministic", () => {
    expect(JSON.stringify(importTerraform(text, { fileName: "aws-three-tier.tf" }))).toBe(
      JSON.stringify(r),
    );
  });
});

describe("Terraform importer: Azure + GCP", () => {
  const r = importTerraform(fixture("azure-gcp.tf"), { fileName: "azure-gcp.tf" });
  const d = doc(r);

  it("maps Azure and GCP resource types", () => {
    const kinds = Object.fromEntries(d.diagram.nodes.map((n) => [n.provenance!.ref, n.kind]));
    expect(kinds).toMatchObject({
      "azurerm_linux_web_app.web": "service",
      "azurerm_mssql_server.sql": "db",
      "azurerm_redis_cache.cache": "cache",
      "azurerm_servicebus_queue.orders": "queue",
      "google_pubsub_topic.events": "queue",
      "google_cloud_run_v2_service.ingest": "service",
      "google_storage_bucket.archive": "document",
      "google_sql_database_instance.analytics": "db",
      "acme_widget_factory.mystery": "service",
    });
    expect(kinds["azurerm_service_plan.plan"]).toBeUndefined();
    expect(kinds["azurerm_role_assignment.web_bus"]).toBeUndefined();
    expect(kinds["google_project_iam_member.worker"]).toBeUndefined();
  });

  it("reports unknown types once with a count, and providers", () => {
    const unknown = r.warnings.filter((w) => w.code === "terraform.unknown_resource_type");
    expect(unknown).toHaveLength(1);
    expect(unknown[0]!.message).toMatch(/^1 resource.*acme_widget_factory/);
    expect(r.warnings.find((w) => w.code === "terraform.providers")!.message).toContain(
      "azurerm, google",
    );
  });

  it("connects through app settings and environment, async to queues", () => {
    expect(
      edge(d, "azurerm_linux_web_app.web", "azurerm_redis_cache.cache")?.provenance?.evidence,
    ).toBe("reference: app_settings.REDIS_HOST");
    expect(
      edge(d, "azurerm_linux_web_app.web", "azurerm_servicebus_queue.orders")?.interaction,
    ).toBe("async_message");
    expect(
      edge(d, "google_cloud_run_v2_service.ingest", "google_pubsub_topic.events"),
    ).toBeDefined();
  });

  it("nests subnet in VNet in resource group and fills attributes", () => {
    const groups = new Map(d.diagram.groups.map((g) => [g.id, g]));
    const web = node(d, "azurerm_linux_web_app.web");
    const subnet = groups.get(web.groupId!)!;
    expect(subnet.label).toBe("subnet app (10.1.1.0/24)");
    const vnet = groups.get(subnet.parentId!)!;
    expect(vnet.label).toBe("network shop-vnet (10.1.0.0/16)");
    expect(groups.get(vnet.parentId!)!.label).toBe("resource group shop-rg");
    expect(web.provenance?.attrs?.tls).toBe("true");
    expect(node(d, "azurerm_mssql_server.sql").provenance?.attrs).toMatchObject({
      public: "false",
      tls: "true",
    });
    expect(node(d, "google_sql_database_instance.analytics").provenance?.attrs?.public).toBe(
      "false",
    );
    expect(node(d, "google_storage_bucket.archive").provenance?.attrs?.encrypted).toBe("true");
  });
});

describe("Terraform importer: JSON syntax and multiple files", () => {
  it("imports .tf.json with connectors and depends_on strings", () => {
    const r = importTerraform(fixture("serverless.tf.json"), { fileName: "serverless.tf.json" });
    const d = doc(r);
    expect(node(d, "aws_apigatewayv2_api.http").kind).toBe("gateway");
    expect(
      edge(d, "aws_apigatewayv2_api.http", "aws_lambda_function.orders")?.provenance?.evidence,
    ).toBe("aws_apigatewayv2_integration.orders");
    const esm = edge(d, "aws_lambda_function.worker", "aws_sqs_queue.jobs");
    expect(esm?.interaction).toBe("async_message");
    expect(
      edge(d, "aws_lambda_function.worker", "aws_s3_bucket.reports")?.provenance?.evidence,
    ).toBe("depends_on");
    expect(edge(d, "aws_lambda_function.orders", "aws_dynamodb_table.orders")).toBeDefined();
    // API_TOKEN references a variable with a literal default: flagged, never copied
    expect(node(d, "aws_lambda_function.orders").provenance?.attrs?.secrets_inline).toBe("true");
    expect(JSON.stringify(d)).not.toContain("tok-should-never-appear");
    expect(node(d, "aws_sqs_queue.jobs").provenance?.line).toBeGreaterThan(1);
  });

  it("detects JSON by content when the file name says nothing", () => {
    const r = importTerraform('{"resource":{"aws_sqs_queue":{"q":{"name":"q"}}}}');
    expect(doc(r).diagram.nodes[0]!.kind).toBe("queue");
  });

  it("merges a module directory and is independent of file order", () => {
    const files = ["network.tf", "compute.tf"].map((n) => ({
      name: n,
      text: fixture(`multi/${n}`),
    }));
    const r = importTerraformFiles(files);
    const d = doc(r);
    expect(node(d, "aws_ecs_service.api").provenance).toMatchObject({
      file: "compute.tf",
      attrs: { replicas: "4", launch_type: "FARGATE" },
    });
    const mod = node(d, "module.dns");
    expect(mod.kind).toBe("cloud");
    expect(mod.provenance?.attrs).toMatchObject({
      source: "terraform-aws-modules/route53/aws",
      version: "2.10.0",
    });
    expect(codes(r)).toContain("terraform.modules_not_expanded");
    // referenced data source becomes a component; edge from the user_data reference
    expect(node(d, "data.aws_rds_cluster.legacy").kind).toBe("db");
    expect(edge(d, "aws_instance.batch", "data.aws_rds_cluster.legacy")).toBeDefined();
    expect(
      edge(d, "aws_elasticache_replication_group.cache", "module.dns")?.provenance?.evidence,
    ).toBe("depends_on");
    // cache reaches the subnet through its (hidden) subnet group
    expect(node(d, "aws_elasticache_replication_group.cache").groupId).toBe(
      node(d, "aws_instance.batch").groupId,
    );
    expect(JSON.stringify(importTerraformFiles([...files].reverse()))).toBe(JSON.stringify(r));
  });
});

describe("Terraform importer: references and errors", () => {
  it("warns about dangling references but not about unseen plumbing", () => {
    const r = importTerraform(`
resource "aws_instance" "a" {
  subnet_id  = aws_subnet.missing.id
  user_data  = aws_db_instance.ghost.address
  depends_on = [aws_sqs_queue.nope]
}`);
    const d = doc(r);
    expect(d.diagram.edges).toHaveLength(0);
    const dangling = r.warnings.filter((w) => w.code === "terraform.dangling_reference");
    expect(dangling.map((w) => w.message).join("\n")).toMatch(/aws_db_instance\.ghost/);
    expect(dangling.map((w) => w.message).join("\n")).toMatch(/aws_sqs_queue\.nope/);
    expect(dangling.map((w) => w.message).join("\n")).not.toMatch(/aws_subnet\.missing/);
  });

  it("reports security group 0.0.0.0/0 via standalone rules", () => {
    const d = doc(
      importTerraform(`
resource "aws_security_group" "web" { name = "web" }
resource "aws_security_group_rule" "http" {
  type              = "ingress"
  from_port         = 80
  to_port           = 80
  protocol          = "tcp"
  cidr_blocks       = ["0.0.0.0/0"]
  security_group_id = aws_security_group.web.id
}
resource "aws_instance" "web" {
  vpc_security_group_ids = [aws_security_group.web.id]
  count                  = 2
}`),
    );
    expect(node(d, "aws_instance.web").provenance?.attrs).toMatchObject({
      public: "true",
      public_ports: "80",
      replicas: "2",
    });
  });

  it("redacts literal secrets in any attribute and nested block", () => {
    const secret = "pl41n-t3xt-p4ssw0rd";
    const d = doc(
      importTerraform(`
resource "aws_rds_cluster" "c" {
  master_password = "${secret}"
  engine          = "aurora-postgresql"
}
resource "aws_mq_broker" "b" {
  user {
    username = "admin"
    password = "${secret}"
  }
}
resource "aws_instance" "i" {
  tags = { Name = "${secret}" }
}`),
    );
    expect(node(d, "aws_rds_cluster.c").provenance?.attrs?.secrets_inline).toBe("true");
    expect(node(d, "aws_mq_broker.b").provenance?.attrs?.secrets_inline).toBe("true");
    // a secret-looking string is not a secret unless its key says so; but it must still not leak
    // through any secret-named attribute
    const json = JSON.stringify({
      ...d,
      diagram: {
        ...d.diagram,
        nodes: d.diagram.nodes.filter((n) => n.provenance?.ref !== "aws_instance.i"),
      },
    });
    expect(json).not.toContain(secret);
  });

  it("reports syntax errors with file and line, never throws", () => {
    const cases = [
      'resource "aws_lb" "x" {\n  name = "unterminated\n}',
      'resource "aws_lb" "x" {\n  user_data = <<EOF\nnever\n',
      "resource {{{{",
      "\u0000\u0001garbage",
    ];
    for (const text of cases) {
      const r = importTerraform(text, { fileName: "bad.tf" });
      expect(r.ok).toBe(false);
      if (r.ok) continue;
      expect(r.errors[0]!.code).toBe("terraform.syntax_error");
      expect(r.errors[0]!.source).toMatch(/^bad\.tf:\d+$/);
    }
    const r = importTerraform('resource "a_b" "x" {\n  a = 1\n  b = "oops\n}', {
      fileName: "bad.tf",
    });
    expect(!r.ok && r.errors[0]!.source).toBe("bad.tf:3");
  });

  it("refuses too-deep nesting as too_complex", () => {
    const text =
      'resource "aws_instance" "x" {\n  a = ' + "[".repeat(200) + "]".repeat(200) + "\n}";
    const r = importTerraform(text);
    expect(!r.ok && r.errors[0]!.code).toBe("terraform.too_complex");
  });

  it("reports empty input and configurations without components", () => {
    expect(
      !importTerraform("").ok &&
        (importTerraform("") as { errors: { code: string }[] }).errors[0]!.code,
    ).toBe("terraform.empty");
    const r = importTerraform('variable "x" {}\nresource "aws_iam_role" "r" {}');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]!.code).toBe("terraform.no_components");
  });
});

describe("Terraform importer: scale", () => {
  it("imports ~400 resources quickly", { timeout: 30_000 }, () => {
    const parts: string[] = ['resource "aws_vpc" "v" {\n  cidr_block = "10.0.0.0/16"\n}'];
    for (let i = 0; i < 10; i++)
      parts.push(
        `resource "aws_subnet" "s${i}" {\n  vpc_id = aws_vpc.v.id\n  cidr_block = "10.0.${i}.0/24"\n}`,
      );
    for (let i = 0; i < 100; i++) {
      parts.push(`resource "aws_sqs_queue" "q${i}" {\n  name = "q${i}"\n}`);
      parts.push(`resource "aws_dynamodb_table" "t${i}" {\n  name = "t${i}"\n  hash_key = "id"\n}`);
      parts.push(`resource "aws_lambda_function" "f${i}" {
  function_name = "f${i}"
  runtime = "nodejs20.x"
  environment {
    variables = {
      QUEUE = aws_sqs_queue.q${i}.url
      TABLE = aws_dynamodb_table.t${i}.name
      NEXT  = aws_sqs_queue.q${(i + 1) % 100}.url
    }
  }
  vpc_config {
    subnet_ids = [aws_subnet.s${i % 10}.id]
  }
}`);
      parts.push(`resource "aws_iam_role" "r${i}" {\n  name = "r${i}"\n}`);
    }
    const text = parts.join("\n\n");
    const start = performance.now();
    const r = importTerraform(text, { fileName: "large.tf" });
    const ms = performance.now() - start;
    const d = doc(r);
    expect(d.diagram.nodes).toHaveLength(300);
    expect(d.diagram.edges).toHaveLength(300);
    expect(ms).toBeLessThan(2000);
  });
});
