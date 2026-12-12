import { readFileSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseCanonical } from "@archflow/canonical-model";
import {
  AWS_FIXTURE_FILES,
  AWS_FIXTURE_IDS,
  buildAwsFixture,
  getService,
  layoutAws,
  REQUIRED_SERVICE_IDS,
  validateAwsHierarchy,
} from "../src/index.ts";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "fixtures", "aws");

// `ARCHFLOW_WRITE_AWS_FIXTURES=1 npx vitest run packages/aws-architecture/test/fixtures.test.ts`
// rewrites fixtures/aws/*.canonical.json (then run prettier on them).
if (process.env.ARCHFLOW_WRITE_AWS_FIXTURES === "1")
  for (const id of AWS_FIXTURE_IDS)
    writeFileSync(
      join(dir, AWS_FIXTURE_FILES[id]),
      JSON.stringify(buildAwsFixture(id), null, 2) + "\n",
    );

describe.each(AWS_FIXTURE_IDS)("AWS fixture %s", (id) => {
  const doc = buildAwsFixture(id);

  it("parses and validates with zero errors and zero warnings", () => {
    const r = parseCanonical(doc);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it("is already in canonical form (parsing adds nothing)", () => {
    const r = parseCanonical(doc);
    expect(r.ok && r.value).toEqual(doc);
  });

  it("passes the AWS hierarchy checks without errors or warnings", () => {
    expect(validateAwsHierarchy(doc)).toEqual({ errors: [], warnings: [] });
  });

  it("is idempotent under layoutAws", () => {
    expect(JSON.stringify(layoutAws(doc))).toBe(JSON.stringify(doc));
  });

  it("uses only required catalogue ids, a light theme and a numbered main path", () => {
    for (const n of doc.diagram.nodes) {
      expect(REQUIRED_SERVICE_IDS as readonly string[]).toContain(n.service);
      expect(getService(n.service!)).toBeDefined();
    }
    expect(doc.presentation?.theme).toBe("light");
    const steps = doc.diagram.edges.map((e) => e.step).filter((s): s is number => s !== undefined);
    expect(steps.length).toBeGreaterThanOrEqual(2);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
    expect(new Set(steps).size).toBe(steps.length);
  });

  it("has a scenario with packets", () => {
    expect(doc.scenario!.events.some((e) => e.type === "packet")).toBe(true);
  });

  it("matches fixtures/aws/*.canonical.json", () => {
    const file = JSON.parse(readFileSync(join(dir, AWS_FIXTURE_FILES[id]), "utf8"));
    expect(file).toEqual(doc);
  });
});

describe("fixture content", () => {
  it("A has two AZs with two instances each", () => {
    const d = buildAwsFixture("A");
    expect(d.diagram.groups.filter((g) => g.kind === "aws.availability-zone")).toHaveLength(2);
    expect(d.diagram.nodes.filter((n) => n.service === "aws.ec2")).toHaveLength(4);
    expect(d.scenario!.events.some((e) => e.type === "packet" && e.fallbackOf)).toBe(true);
  });

  it("B has Multi-AZ RDS primary and standby and three subnet tiers per AZ", () => {
    const d = buildAwsFixture("B");
    const rds = d.diagram.nodes.filter((n) => n.service === "aws.rds");
    expect(rds.map((n) => n.config?.role).sort()).toEqual(["primary", "standby"]);
    expect(rds.every((n) => n.config?.multiAz === "true")).toBe(true);
    expect(d.diagram.groups.filter((g) => g.kind?.startsWith("aws.subnet"))).toHaveLength(6);
  });

  it("D uses asynchronous messages and a dashed dead-letter edge", () => {
    const d = buildAwsFixture("D");
    expect(d.diagram.edges.filter((e) => e.interaction === "async_message").length).toBeGreaterThan(
      5,
    );
    expect(d.diagram.edges.find((e) => e.to === "dlq")!.stroke).toBe("dashed");
  });

  it("E keeps ECR outside the VPC and RDS in a data subnet", () => {
    const d = buildAwsFixture("E");
    expect(d.diagram.nodes.find((n) => n.id === "ecr")!.groupId).toBe("region");
    expect(d.diagram.nodes.find((n) => n.id === "rds-a")!.groupId).toBe("data-a");
  });
});
