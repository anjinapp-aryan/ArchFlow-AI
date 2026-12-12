import { describe, expect, it } from "vitest";
import { buildAwsFixture, validateAwsHierarchy } from "@archflow/aws-architecture";
import {
  CONFIG_LIMITS,
  validateCanonical,
  type CanonicalDocument,
} from "@archflow/canonical-model";
import {
  addItem,
  autoLayout,
  checkConfigEntries,
  checkPlacement,
  connect,
  deleteElement,
  moveElement,
  moveToContainer,
  outline,
  setConfig,
  setPosition,
  starterDocument,
  subtreeIds,
  uniqueId,
  updateEdge,
  updateGroup,
  updateNode,
} from "../src/aws-editor-model.ts";
import { prepare } from "../src/pipeline.ts";

const must = (r: { ok: boolean } & Record<string, unknown>): CanonicalDocument => {
  if (!r.ok) throw new Error(String(r.message));
  return r.doc as CanonicalDocument;
};

const node = (doc: CanonicalDocument, id: string) => doc.diagram.nodes.find((n) => n.id === id)!;
const group = (doc: CanonicalDocument, id: string) => doc.diagram.groups.find((g) => g.id === id)!;
const inside = (
  inner: { x: number; y: number; w: number; h: number },
  outer: { x: number; y: number; w: number; h: number },
): boolean =>
  inner.x >= outer.x - 0.01 &&
  inner.y >= outer.y - 0.01 &&
  inner.x + inner.w <= outer.x + outer.w + 0.01 &&
  inner.y + inner.h <= outer.y + outer.h + 0.01;

describe("starter document", () => {
  it("is valid, AWS-clean and animates through the real pipeline", async () => {
    const doc = starterDocument();
    expect(validateCanonical(doc).ok).toBe(true);
    const v = validateAwsHierarchy(doc);
    expect(v.errors).toEqual([]);
    const r = await prepare("json", JSON.stringify(doc));
    expect(r.ok).toBe(true);
  });
});

describe("containers: hierarchy rules on drop", () => {
  const base = starterDocument();

  it("rejects a VPC at the top level and says what is allowed", () => {
    const r = addItem(base, { type: "group", kind: "aws.vpc" }, { at: { x: 0, y: 0 } });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toMatch(/VPC/);
      expect(r.message).toMatch(/Region/);
    }
  });

  it("accepts a VPC in a Region, then AZ in VPC, subnet in AZ, instance in subnet", () => {
    let d = must(addItem(base, { type: "group", kind: "aws.vpc" }, { parentId: "region" }));
    const vpc = d.diagram.groups.at(-1)!.id;
    d = must(addItem(d, { type: "group", kind: "aws.availability-zone" }, { parentId: vpc }));
    const az = d.diagram.groups.at(-1)!.id;
    d = must(addItem(d, { type: "group", kind: "aws.subnet.public" }, { parentId: az }));
    const sub = d.diagram.groups.at(-1)!.id;
    d = must(addItem(d, { type: "service", serviceId: "aws.ec2" }, { parentId: sub }));
    const ec2 = d.diagram.nodes.at(-1)!;
    expect(ec2.groupId).toBe(sub);
    expect(validateCanonical(d).ok).toBe(true);
    expect(validateAwsHierarchy(d).errors).toEqual([]);
    // geometry: every frame contains its children
    expect(inside(ec2, group(d, sub).frame!)).toBe(true);
    expect(inside(group(d, sub).frame!, group(d, az).frame!)).toBe(true);
    expect(inside(group(d, az).frame!, group(d, vpc).frame!)).toBe(true);
    expect(inside(group(d, vpc).frame!, group(d, "region").frame!)).toBe(true);
  });

  it("rejects a subnet in a Region and an AZ at the top level", () => {
    const a = addItem(base, { type: "group", kind: "aws.subnet.public" }, { parentId: "region" });
    expect(a.ok).toBe(false);
    const b = addItem(base, { type: "group", kind: "aws.availability-zone" });
    expect(b.ok).toBe(false);
  });

  it("rejects a VPC-only service outside a VPC but takes a regional one in the Region", () => {
    const bad = addItem(base, { type: "service", serviceId: "aws.ec2" }, { parentId: "region" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.message).toMatch(/VPC/);
    const good = addItem(
      base,
      { type: "service", serviceId: "aws.dynamodb" },
      { parentId: "region" },
    );
    expect(good.ok).toBe(true);
  });

  it("rejects a regional service in a subnet and a global service in a Region", () => {
    let d = must(addItem(base, { type: "group", kind: "aws.vpc" }, { parentId: "region" }));
    const vpc = d.diagram.groups.at(-1)!.id;
    d = must(addItem(d, { type: "group", kind: "aws.subnet.private" }, { parentId: vpc }));
    const sub = d.diagram.groups.at(-1)!.id;
    expect(addItem(d, { type: "service", serviceId: "aws.dynamodb" }, { parentId: sub }).ok).toBe(
      false,
    );
    expect(
      addItem(base, { type: "service", serviceId: "aws.route53" }, { parentId: "region" }).ok,
    ).toBe(false);
    expect(
      addItem(base, { type: "service", serviceId: "aws.route53" }, { parentId: "cloud" }).ok,
    ).toBe(true);
  });

  it("checkPlacement is a dry run: same verdict, document untouched", () => {
    const before = JSON.stringify(base);
    expect(checkPlacement(base, { type: "group", kind: "aws.vpc" }, undefined).ok).toBe(false);
    expect(checkPlacement(base, { type: "group", kind: "aws.vpc" }, "region").ok).toBe(true);
    expect(checkPlacement(base, { type: "service", serviceId: "aws.nope" }, undefined).ok).toBe(
      false,
    );
    expect(JSON.stringify(base)).toBe(before);
  });

  it("allows building a VPC one zone at a time (single-AZ is advisory)", () => {
    let d = must(addItem(base, { type: "group", kind: "aws.vpc" }, { parentId: "region" }));
    const vpc = d.diagram.groups.at(-1)!.id;
    d = must(addItem(d, { type: "group", kind: "aws.availability-zone" }, { parentId: vpc }));
    const az = d.diagram.groups.at(-1)!.id;
    d = must(addItem(d, { type: "group", kind: "aws.subnet.private" }, { parentId: az }));
    expect(validateAwsHierarchy(d).warnings.some((w) => w.code === "aws.single_az")).toBe(true);
  });

  it("does not modify the input document", () => {
    const before = JSON.stringify(base);
    addItem(base, { type: "service", serviceId: "aws.sqs" }, { parentId: "region" });
    expect(JSON.stringify(base)).toBe(before);
  });
});

describe("placement and ids", () => {
  it("places a drop at the pointer, never on top of another component", () => {
    const base = starterDocument();
    const s3 = node(base, "s3");
    const at = { x: s3.x + s3.w / 2, y: s3.y + s3.h / 2 };
    const d = must(
      addItem(base, { type: "service", serviceId: "aws.dynamodb" }, { parentId: "region", at }),
    );
    const added = d.diagram.nodes.at(-1)!;
    const old = node(d, "s3");
    const apart =
      added.x + added.w <= old.x ||
      old.x + old.w <= added.x ||
      added.y + added.h <= old.y ||
      old.y + old.h <= added.y;
    expect(apart).toBe(true);
    expect(inside(added, group(d, "region").frame!)).toBe(true);
  });

  it("is deterministic and numbers ids", () => {
    const base = starterDocument();
    const opts = { parentId: "region", at: { x: 300, y: 200 } };
    const a = addItem(base, { type: "service", serviceId: "aws.sqs" }, opts);
    const b = addItem(base, { type: "service", serviceId: "aws.sqs" }, opts);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const two = must(addItem(must(a), { type: "service", serviceId: "aws.sqs" }, opts));
    expect(two.diagram.nodes.filter((n) => n.service === "aws.sqs").map((n) => n.id)).toEqual([
      "sqs-1",
      "sqs-2",
    ]);
    expect(uniqueId(two, "aws.elb.alb")).toBe("elb-alb-1");
  });

  it("grows a container that is too small for what is dropped into it", () => {
    let d = starterDocument();
    d = must(addItem(d, { type: "group", kind: "aws.vpc" }, { parentId: "region" }));
    const vpc = d.diagram.groups.at(-1)!.id;
    for (let i = 0; i < 8; i++)
      d = must(addItem(d, { type: "service", serviceId: "aws.efs" }, { parentId: vpc }));
    const frame = group(d, vpc).frame!;
    for (const n of d.diagram.nodes.filter((x) => x.groupId === vpc))
      expect(inside(n, frame)).toBe(true);
    expect(inside(frame, group(d, "region").frame!)).toBe(true);
  });
});

describe("move, re-parent, position", () => {
  const fixture = buildAwsFixture("A");

  it("moves a node and keeps the document valid", () => {
    const n = fixture.diagram.nodes.find((x) => x.service)!;
    const r = moveElement(fixture, n.id, 24, 16);
    const d = must(r);
    expect(node(d, n.id).x).toBe(n.x + 24);
    expect(node(d, n.id).y).toBe(n.y + 16);
  });

  it("moving a container moves its whole subtree", () => {
    const g =
      fixture.diagram.groups.find((x) => x.kind === "aws.vpc") ?? fixture.diagram.groups[0]!;
    const ids = subtreeIds(fixture, g.id);
    const d = must(moveElement(fixture, g.id, 40, 0));
    for (const id of ids) {
      const a = fixture.diagram.nodes.find((n) => n.id === id);
      if (a) expect(node(d, id).x).toBe(a.x + 40);
    }
  });

  it("rejects moving a container into its own subtree", () => {
    const g = fixture.diagram.groups.find((x) => x.kind === "aws.vpc")!;
    const child = fixture.diagram.groups.find((x) => x.parentId === g.id)!;
    const r = moveElement(fixture, g.id, 0, 0, { parentId: child.id });
    expect(r.ok).toBe(false);
  });

  it("moveToContainer applies the hierarchy rules", () => {
    const base = starterDocument();
    const toRegion = moveToContainer(base, "users", "region");
    expect(toRegion.ok).toBe(true);
    const ec2 = must(
      addItem(base, { type: "service", serviceId: "aws.dynamodb" }, { parentId: "region" }),
    );
    const id = ec2.diagram.nodes.at(-1)!.id;
    const withVpc = must(addItem(ec2, { type: "group", kind: "aws.vpc" }, { parentId: "region" }));
    const vpc = withVpc.diagram.groups.at(-1)!.id;
    const withSub = must(
      addItem(withVpc, { type: "group", kind: "aws.subnet.private" }, { parentId: vpc }),
    );
    const sub = withSub.diagram.groups.at(-1)!.id;
    expect(moveToContainer(withSub, id, sub).ok).toBe(false); // regional service in a subnet
    const ok = must(moveToContainer(withSub, "users", sub));
    expect(node(ok, "users").groupId).toBe(sub);
    expect(inside(node(ok, "users"), group(ok, sub).frame!)).toBe(true);
  });

  it("setPosition moves to an absolute position and rejects non-numbers", () => {
    const base = starterDocument();
    const d = must(setPosition(base, "users", 10, 20));
    expect(node(d, "users").x).toBe(10);
    expect(setPosition(base, "users", Number.NaN, 0).ok).toBe(false);
    expect(setPosition(base, "nope", 0, 0).ok).toBe(false);
  });
});

describe("properties", () => {
  const base = starterDocument();

  it("edits label and subtitle, refuses an empty label", () => {
    const d = must(updateNode(base, "s3", { label: "  Assets  ", subtitle: "images" }));
    expect(node(d, "s3").label).toBe("Assets");
    expect(node(d, "s3").subtitle).toBe("images");
    expect(node(must(updateNode(d, "s3", { subtitle: "" })), "s3").subtitle).toBeUndefined();
    expect(updateNode(base, "s3", { label: "  " }).ok).toBe(false);
  });

  it("changes the service only to a known one that fits the container", () => {
    expect(updateNode(base, "s3", { service: "aws.nope" }).ok).toBe(false);
    expect(updateNode(base, "s3", { service: "aws.ec2" }).ok).toBe(false); // VPC service in a Region
    expect(node(must(updateNode(base, "s3", { service: "aws.dynamodb" })), "s3").service).toBe(
      "aws.dynamodb",
    );
  });

  it("changes container kind only when parent and children still fit", () => {
    expect(updateGroup(base, "region", { label: "us-east-1" }).ok).toBe(true);
    expect(updateGroup(base, "region", { kind: "aws.vpc" }).ok).toBe(false); // VPC not allowed in the Cloud
  });

  it("validates settings against CONFIG_LIMITS", () => {
    expect(checkConfigEntries([["instance_type", "t3.micro"]]).ok).toBe(true);
    expect(checkConfigEntries([["bad key", "x"]]).ok).toBe(false);
    expect(
      checkConfigEntries([
        ["a", "1"],
        ["a", "2"],
      ]).ok,
    ).toBe(false);
    expect(checkConfigEntries([["k".repeat(CONFIG_LIMITS.maxKey + 1), "x"]]).ok).toBe(false);
    expect(checkConfigEntries([["k", "v".repeat(CONFIG_LIMITS.maxValue + 1)]]).ok).toBe(false);
    const many = Array.from(
      { length: CONFIG_LIMITS.maxEntries + 1 },
      (_, i) => [`k${i}`, "v"] as const,
    );
    expect(checkConfigEntries(many).ok).toBe(false);
    expect(checkConfigEntries(many.slice(0, CONFIG_LIMITS.maxEntries)).ok).toBe(true);
    expect(checkConfigEntries([["", ""]]).config).toEqual({});
    expect(checkConfigEntries([["", "v"]]).ok).toBe(false);
  });

  it("stores and clears settings on a node", () => {
    const d = must(setConfig(base, "s3", [["versioning", "enabled"]]));
    expect(node(d, "s3").config).toEqual({ versioning: "enabled" });
    expect(node(must(setConfig(d, "s3", [])), "s3").config).toBeUndefined();
    expect(setConfig(base, "s3", [["bad key", "x"]]).ok).toBe(false);
  });

  it("edits connector label and step", () => {
    const e = base.diagram.edges[0]!;
    const d = must(updateEdge(base, e.id, { label: "GET", step: 3 }));
    expect(d.diagram.edges[0]!.label).toBe("GET");
    expect(d.diagram.edges[0]!.step).toBe(3);
    expect(updateEdge(base, e.id, { step: 100 }).ok).toBe(false);
    expect(updateEdge(base, e.id, { step: 1.5 }).ok).toBe(false);
    expect(must(updateEdge(d, e.id, { step: null })).diagram.edges[0]!.step).toBeUndefined();
  });
});

describe("connectors and deletion", () => {
  const base = starterDocument();
  const withQueue = must(
    addItem(base, { type: "service", serviceId: "aws.sqs" }, { parentId: "region" }),
  );
  const q = withQueue.diagram.nodes.at(-1)!.id;

  it("connects two components; queues are asynchronous; no duplicates or self loops", () => {
    const d = must(connect(withQueue, "users", q));
    const e = d.diagram.edges.at(-1)!;
    expect(e.interaction).toBe("async_message");
    expect(connect(d, "users", q).ok).toBe(false);
    expect(connect(d, q, q).ok).toBe(false);
    expect(connect(d, "users", "nope").ok).toBe(false);
  });

  it("deleting a component removes its connectors", () => {
    const d = must(deleteElement(base, "s3"));
    expect(d.diagram.nodes.some((n) => n.id === "s3")).toBe(false);
    expect(d.diagram.edges).toHaveLength(0);
  });

  it("deleting a container keeps its contents and hands them to the parent", () => {
    const d = must(deleteElement(base, "region"));
    expect(d.diagram.groups.some((g) => g.id === "region")).toBe(false);
    expect(node(d, "s3").groupId).toBe("cloud");
    expect(deleteElement(base, "nothing").ok).toBe(false);
  });
});

describe("layout and outline", () => {
  it("keeps pinned geometry through auto-layout and moves the rest", () => {
    const base = starterDocument();
    let d = must(
      addItem(
        base,
        { type: "service", serviceId: "aws.sqs" },
        { parentId: "region", at: { x: 400, y: 300 } },
      ),
    );
    d = must(setPosition(d, "s3", 333, 222));
    const kept = must(autoLayout(d, new Set(["s3"])));
    expect(node(kept, "s3").x).toBe(333);
    expect(node(kept, "s3").y).toBe(222);
    const free = must(autoLayout(d, new Set()));
    expect(validateCanonical(free).ok).toBe(true);
    expect(autoLayout(d, new Set(["gone"])).ok).toBe(true);
  });

  it("lists elements in container order with edges last", () => {
    const o = outline(starterDocument());
    expect(o[0]).toMatchObject({ type: "group", id: "cloud", depth: 0 });
    expect(o.find((e) => e.id === "region")?.depth).toBe(1);
    expect(o.at(-1)?.type).toBe("edge");
  });
});
