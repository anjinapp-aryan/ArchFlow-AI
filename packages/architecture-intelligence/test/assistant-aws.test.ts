import { describe, expect, it } from "vitest";
import { validateAwsHierarchy } from "@archflow/aws-architecture";
import { validateCanonical, type CanonicalDocument } from "@archflow/canonical-model";
import {
  ArchitectureProposalSchema,
  AssistantContextSchema,
  ChangeProposalSchema,
  applyChange,
  awsServiceIdsForPrompt,
  bindProposal,
  buildAssistantContext,
  checkAwsDocument,
  documentFingerprint,
  isAwsProposal,
  isKnownAwsService,
  previewChange,
  proposalToDocument,
  sanitizeAlternatives,
  sanitizeChangeProposal,
  sanitizeProposal,
  type AlternativeSet,
  type ChangeProposal,
} from "../src/index.ts";
import {
  AWS_SERVERLESS,
  AWS_SPEC,
  AWS_THREE_TIER,
  TWO_AZ_BOUNDARIES,
  withComponent,
} from "./assistant-aws-fixtures.ts";
import { STYLE_FIXTURES } from "./assistant-b-fixtures.ts";

/** AWS architecture generation and AWS change proposals (Phase 5 assistant, canonical minor 6). */

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function awsDoc(): CanonicalDocument {
  const r = proposalToDocument(AWS_THREE_TIER, { name: "Three-tier" });
  if (!r.ok) throw new Error(r.errors.join("; "));
  return r.document;
}

describe("AWS architecture proposal -> canonical document", () => {
  it("the three-tier reply maps to a valid minor-6 AWS document", () => {
    expect(ArchitectureProposalSchema.safeParse(AWS_THREE_TIER).success).toBe(true);
    const s = sanitizeProposal(AWS_THREE_TIER, AWS_SPEC);
    if (!s.ok) throw new Error(s.errors.join("; "));
    expect(isAwsProposal(s.proposal)).toBe(true);
    const doc = awsDoc();
    expect(doc.schemaMinor).toBe(6);
    expect(validateCanonical(doc).ok).toBe(true);
    expect(validateAwsHierarchy(doc).errors).toEqual([]);
    expect(checkAwsDocument(doc, true).errors).toEqual([]);

    const groups = doc.diagram.groups;
    const kinds = (k: string) => groups.filter((g) => g.kind === k).map((g) => g.id);
    expect(kinds("aws.availability-zone")).toEqual(["az-a", "az-b"]);
    expect(kinds("aws.subnet.public")).toEqual(["pub-a", "pub-b"]);
    expect(kinds("aws.subnet.private")).toEqual(["app-a", "app-b", "data-a", "data-b"]);
    expect(kinds("aws.auto-scaling-group")).toEqual(["asg-a", "asg-b"]);
    const node = (id: string) => doc.diagram.nodes.find((n) => n.id === id)!;
    expect(node("alb").service).toBe("aws.elb.alb");
    expect(node("web-a")).toMatchObject({ service: "aws.ec2", groupId: "asg-a" });
    expect(node("web-b")).toMatchObject({ service: "aws.ec2", groupId: "asg-b" });
    expect(node("db")).toMatchObject({
      service: "aws.rds",
      groupId: "data-a",
      config: { multiAz: "true", engine: "postgres", role: "primary" },
    });
    expect(doc.diagram.edges.find((e) => e.id === "r1")!.step).toBe(1);
    expect(doc.diagram.edges.find((e) => e.id === "r7")).toMatchObject({ stroke: "dotted" });
    // every AWS element carries a catalogue service id
    for (const n of doc.diagram.nodes) expect(isKnownAwsService(n.service!), n.id).toBe(true);
    // JSON round trip like the editor
    expect(validateCanonical(JSON.parse(JSON.stringify(doc))).ok).toBe(true);
  });

  it("is deterministic", () => {
    expect(JSON.stringify(awsDoc())).toBe(JSON.stringify(awsDoc()));
  });

  it("non-AWS proposals are mapped exactly as before (minor 5, no AWS fields)", () => {
    for (const p of Object.values(STYLE_FIXTURES)) {
      expect(isAwsProposal(p)).toBe(false);
      const r = proposalToDocument(p);
      if (!r.ok) throw new Error(r.errors.join());
      expect(r.document.schemaMinor).toBe(5);
      for (const n of r.document.diagram.nodes) expect("service" in n || "config" in n).toBe(false);
      for (const e of r.document.diagram.edges) expect("step" in e).toBe(false);
      for (const g of r.document.diagram.groups) expect("kind" in g).toBe(false);
    }
  });

  it("rejects a database in a public subnet", () => {
    const bad = withComponent(AWS_THREE_TIER, "db", { boundaryId: "pub-a" });
    const s = sanitizeProposal(bad, AWS_SPEC);
    expect(s.ok).toBe(false);
    if (s.ok) return;
    expect(s.errors.join(" ")).toMatch(/public subnet|service_bad_parent/);
    expect(proposalToDocument(bad).ok).toBe(false);
  });

  it("rejects an unknown service id (well-formed but not in the catalogue)", () => {
    const bad = withComponent(AWS_THREE_TIER, "web-a", { service: "aws.quantum-compute" });
    expect(ArchitectureProposalSchema.safeParse(bad).success).toBe(true);
    const s = sanitizeProposal(bad);
    expect(s.ok).toBe(false);
    if (!s.ok) expect(s.errors.join(" ")).toContain("aws.unknown_service");
    // a malformed id (URL, path) fails the closed schema itself
    for (const service of ["https://evil.example/x.svg", "../icons/ec2", "EC2"])
      expect(sanitizeProposal(withComponent(AWS_THREE_TIER, "web-a", { service })).ok).toBe(false);
  });

  it("rejects subnets outside a VPC, AZs outside a Region and global services in a Region", () => {
    const subnet = clone(AWS_THREE_TIER);
    subnet.boundaries.find((b) => b.id === "pub-a")!.parentId = "region";
    expect(sanitizeProposal(subnet).ok).toBe(false);

    const az = clone(AWS_THREE_TIER);
    az.boundaries = az.boundaries.map((b) =>
      b.id === "az-a" ? { id: b.id, label: b.label, kind: b.kind } : b,
    ) as typeof az.boundaries;
    expect(sanitizeProposal(az).ok).toBe(false);

    const cdn = clone(AWS_THREE_TIER);
    cdn.components.push({
      ...cdn.components[0]!,
      id: "cdn",
      label: "CloudFront",
      kind: "gateway",
      service: "aws.cloudfront",
      boundaryId: "vpc",
    });
    cdn.relationships.push({ id: "r12", from: "users", to: "cdn", interaction: "sync_request" });
    const s = sanitizeProposal(cdn);
    expect(s.ok).toBe(false);
    if (!s.ok) expect(s.errors.join(" ")).toMatch(/global/);
  });

  it("rejects a generic box standing in for an AWS service", () => {
    const bad = clone(AWS_THREE_TIER);
    delete (bad.components.find((c) => c.id === "web-a") as { service?: string }).service;
    const s = sanitizeProposal(bad);
    expect(s.ok).toBe(false);
    if (!s.ok) expect(s.errors.join(" ")).toContain("without_service");
  });

  it("control characters in labels and config are removed; config keys are closed", () => {
    const bad = withComponent(AWS_THREE_TIER, "alb", {
      label: "ALB\u0007\u0000",
      config: { scheme: "internet-facing\u0001" },
    });
    const s = sanitizeProposal(bad);
    if (!s.ok) throw new Error(s.errors.join());
    const alb = s.proposal.components.find((c) => c.id === "alb")!;
    expect(alb.label).toBe("ALB");
    expect(alb.config).toEqual({ scheme: "internet-facing" });
    // config keys are a closed vocabulary: markup in a key fails the schema
    const key = withComponent(AWS_THREE_TIER, "alb", { config: { "<script>": "x" } });
    expect(sanitizeProposal(key).ok).toBe(false);
  });

  it("offers the catalogue (or the required ids) as the allowed service vocabulary", () => {
    const ids = awsServiceIdsForPrompt();
    for (const id of ["aws.ec2", "aws.rds", "aws.elb.alb", "aws.lambda"]) expect(ids).toContain(id);
    expect(ids.length).toBeLessThanOrEqual(220);
  });
});

describe("AWS alternatives", () => {
  const set = (): AlternativeSet =>
    ({
      schema: "archflow.alternatives/1",
      alternatives: [clone(AWS_THREE_TIER), clone(AWS_SERVERLESS)],
      recommendation: {
        alternativeId: "ALT-A",
        why: "Meets the explicit EC2 and RDS requirements.",
        sacrifices: "Higher fixed cost than serverless.",
        keyAssumptions: ["Steady traffic"],
        betterAlternativeWhen: ["Traffic is spiky and the team prefers managed services"],
      },
    }) as AlternativeSet;

  it("both AWS alternatives survive and map to AWS documents", () => {
    const r = sanitizeAlternatives(set(), AWS_SPEC);
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.set.alternatives.map((a) => a.id)).toEqual(["ALT-A", "ALT-B"]);
    for (const a of r.set.alternatives) {
      const d = proposalToDocument(a);
      if (!d.ok) throw new Error(d.errors.join("; "));
      expect(d.document.schemaMinor).toBe(6);
      expect(checkAwsDocument(d.document, true).errors).toEqual([]);
    }
  });

  it("an alternative with an invalid placement is rejected, the others stay", () => {
    const s = set();
    s.alternatives[1] = withComponent(AWS_SERVERLESS, "table", { service: "aws.not-a-service" });
    const r = sanitizeAlternatives(s, AWS_SPEC);
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.set.alternatives.map((a) => a.id)).toEqual(["ALT-A"]);
    expect(r.issues.join(" ")).toContain("ALT-B rejected");
  });
});

describe("AWS change proposals", () => {
  const op = (o: Record<string, unknown>) => ({
    reason: "Cache hot reads",
    requirementIds: [],
    adrIds: [],
    ...o,
  });
  const change = (operations: Record<string, unknown>[]): ChangeProposal =>
    ({
      schema: "archflow.change/1",
      id: "CHG-1",
      summary: "Add a cache",
      operations,
      expectedBenefits: [],
      risks: [],
    }) as unknown as ChangeProposal;
  const addCache = change([
    op({
      opId: "op1",
      op: "add_node",
      node: {
        id: "cache",
        label: "ElastiCache",
        kind: "cache",
        groupId: "data-a",
        service: "aws.elasticache",
        config: { engine: "redis" },
      },
    }),
    op({
      opId: "op2",
      op: "add_edge",
      edge: {
        id: "r20",
        from: "web-a",
        to: "cache",
        label: "GET",
        interaction: "sync_request",
        step: 5,
      },
    }),
  ]);

  it("adds an AWS service; the service, config and step survive preview and apply", () => {
    expect(ChangeProposalSchema.safeParse(addCache).success).toBe(true);
    const doc = awsDoc();
    const bound = bindProposal(addCache, doc);
    const r = previewChange(doc, bound, "all");
    if (!r.ok) throw new Error(r.message);
    const cache = r.after.diagram.nodes.find((n) => n.id === "cache")!;
    expect(cache).toMatchObject({
      service: "aws.elasticache",
      config: { engine: "redis" },
      groupId: "data-a",
    });
    expect(r.after.diagram.edges.find((e) => e.id === "r20")!.step).toBe(5);
    expect(r.after.schemaMinor).toBe(6);
    expect(r.ops.map((o) => o.summary)[0]).toContain("aws.elasticache");
    expect(checkAwsDocument(r.after, true).errors).toEqual([]);
    const applied = applyChange(doc, bound, "all");
    expect(applied.ok && JSON.stringify(applied.after)).toBe(JSON.stringify(r.after));
    // the input document is never mutated
    expect(doc.diagram.nodes.some((n) => n.id === "cache")).toBe(false);
  });

  it("stale detection: any change of an AWS field invalidates a pending proposal", () => {
    const doc = awsDoc();
    const bound = bindProposal(addCache, doc);
    const edits: ((d: CanonicalDocument) => void)[] = [
      (d) => (d.diagram.nodes.find((n) => n.id === "db")!.config = { multiAz: "false" }),
      (d) => (d.diagram.nodes.find((n) => n.id === "web-a")!.service = "aws.ecs"),
      (d) => (d.diagram.edges.find((e) => e.id === "r1")!.step = 9),
      (d) => (d.diagram.groups.find((g) => g.id === "data-a")!.kind = "aws.subnet.isolated"),
    ];
    for (const edit of edits) {
      const changed = clone(doc);
      edit(changed);
      expect(documentFingerprint(changed)).not.toBe(documentFingerprint(doc));
      const r = previewChange(changed, bound, "all");
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe("change.stale");
    }
    // moving a node (geometry only) keeps the proposal valid
    const moved = clone(doc);
    moved.diagram.nodes[0]!.x += 50;
    expect(previewChange(moved, bound, "all").ok).toBe(true);
  });

  it("drops operations with unknown service ids", () => {
    const doc = awsDoc();
    const p = change([
      op({
        opId: "op1",
        op: "add_node",
        node: { id: "x", label: "X", kind: "service", groupId: "app-a", service: "aws.made-up" },
      }),
      op({ opId: "op2", op: "update_node", id: "web-a", set: { service: "aws.nope" } }),
    ]);
    const s = sanitizeChangeProposal(p, doc);
    expect(s.proposal.operations).toEqual([]);
    expect(s.issues.join(" ")).toContain("unknown AWS service");
  });

  it("refuses a change that puts a database in a public subnet", () => {
    const doc = awsDoc();
    const p = change([
      op({
        opId: "op1",
        op: "add_node",
        node: {
          id: "db2",
          label: "Reporting DB",
          kind: "db",
          groupId: "pub-a",
          service: "aws.rds",
        },
      }),
    ]);
    const r = previewChange(doc, bindProposal(p, doc), "all");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("change.invalid");
      expect(r.message).toMatch(/AWS/);
    }
  });

  it("adds a typed subnet with add_group", () => {
    const doc = awsDoc();
    const p = change([
      op({
        opId: "op1",
        op: "add_group",
        group: {
          id: "iso-a",
          label: "Isolated subnet A",
          parentId: "az-a",
          kind: "aws.subnet.isolated",
        },
      }),
      op({
        opId: "op2",
        op: "update_node",
        id: "db",
        set: { groupId: "iso-a" },
      }),
    ]);
    const r = previewChange(doc, bindProposal(p, doc), "all");
    if (!r.ok) throw new Error(r.message);
    expect(r.after.diagram.groups.find((g) => g.id === "iso-a")!.kind).toBe("aws.subnet.isolated");
    expect(r.after.diagram.nodes.find((n) => n.id === "db")!.groupId).toBe("iso-a");
  });
});

describe("assistant context of an AWS diagram", () => {
  it("carries service ids, container kinds and the full container hierarchy", () => {
    const doc = awsDoc();
    const ctx = buildAssistantContext(doc);
    expect(AssistantContextSchema.safeParse(ctx).success).toBe(true);
    expect(ctx.components.find((c) => c.id === "db")!.service).toBe("aws.rds");
    const ids = ctx.boundaries.map((b) => b.id);
    for (const [id] of TWO_AZ_BOUNDARIES) expect(ids).toContain(id);
    expect(ctx.boundaries.find((b) => b.id === "pub-a")).toMatchObject({
      kind: "aws.subnet.public",
      parentId: "az-a",
    });
  });

  it("a context without AWS typing is unchanged", () => {
    const r = proposalToDocument(STYLE_FIXTURES.cloud_native!);
    if (!r.ok) throw new Error(r.errors.join());
    const ctx = buildAssistantContext(r.document);
    for (const b of ctx.boundaries) expect(Object.keys(b).sort()).toEqual(["id", "label"]);
    for (const c of ctx.components) expect(c.service).toBeUndefined();
  });
});
