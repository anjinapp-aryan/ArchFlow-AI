import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  AWS_FIXTURE_IDS,
  AWS_ICON_ATTRIBUTION,
  AwsLayoutError,
  buildAwsFixture,
  layoutAws,
  MAX_LAYOUT_DEPTH,
  withAwsStory,
} from "@archflow/aws-architecture";
import type { CanonicalDocument } from "@archflow/canonical-model";
import { AWS_ATTRIBUTION_TEXT, AWS_NON_AFFILIATION_TEXT } from "../src/aws-attribution.ts";
import { checkConfigEntries, setConfig, starterDocument } from "../src/aws-editor-model.ts";
import { awsPresetOptions } from "../src/aws-story.ts";
import { renderSvg, safeHexColor, tilesSvg } from "../src/export-image.ts";
import { prepare, prepareAws } from "../src/pipeline.ts";

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const ROOT = new URL("../../../", import.meta.url);

describe("D1: AWS presets are reachable in the Simulate tab", () => {
  const html = readFileSync(new URL("apps/web/index.html", ROOT), "utf8");
  it("the Simulate pane has the AWS preset picker, labelled simulated", () => {
    const pane = html.slice(html.indexOf('id="pane-simulate"'));
    for (const id of [
      "aws-sim",
      "aws-sim-preset",
      "aws-sim-run",
      "aws-sim-exit",
      "aws-sim-results",
    ])
      expect(pane).toContain(`id="${id}"`);
    expect(pane).toContain("AWS presets (simulated)");
  });
  it("every AWS fixture offers at least one preset", () => {
    for (const id of AWS_FIXTURE_IDS)
      expect(awsPresetOptions(buildAwsFixture(id)).length, id).toBeGreaterThan(0);
  });
  it("zone-loss chapters say what the animation shows and point at the picker", () => {
    for (const id of ["A", "B"] as const) {
      const story = withAwsStory(buildAwsFixture(id)).story!;
      const chapter = story.chapters.find((c) => c.id === "az-loss")!;
      expect(chapter.description).toMatch(/only shows one/);
      const text = (chapter.captions ?? []).map((c) => c.text).join(" ");
      expect(text).toMatch(/AWS presets of the Simulate tab/);
    }
  });
});

describe("D2: placement errors block imported and pasted AWS documents", () => {
  const fixtureB = (mut: (d: CanonicalDocument) => void) => {
    const d = clone(buildAwsFixture("B"));
    mut(d);
    return d;
  };
  const codes = (d: CanonicalDocument) =>
    prepareAws(d)
      .issues.filter((i) => i.level === "error")
      .map((i) => i.code);

  it("a database in a public subnet blocks", async () => {
    const d = fixtureB((x) => {
      const rds = x.diagram.nodes.find((n) => n.service === "aws.rds")!;
      rds.groupId = x.diagram.groups.find((g) => g.kind === "aws.subnet.public")!.id;
    });
    expect(codes(d)).toContain("aws.service_bad_parent");
    const r = await prepare("json", JSON.stringify(d));
    expect(r.ok).toBe(false);
  });
  it("a global service in a Region blocks", () => {
    const d = fixtureB((x) => {
      const region = x.diagram.groups.find((g) => g.kind === "aws.region")!;
      const n = x.diagram.nodes[0]!;
      Object.assign(n, { service: "aws.cloudfront", groupId: region.id });
    });
    expect(codes(d)).toContain("aws.global_service_in_region");
  });
  it("a VPC service inside a Region but outside any VPC blocks", () => {
    const d = fixtureB((x) => {
      const region = x.diagram.groups.find((g) => g.kind === "aws.region")!;
      const rds = x.diagram.nodes.find((n) => n.service === "aws.rds")!;
      rds.groupId = region.id;
    });
    expect(codes(d)).toContain("aws.vpc_service_outside_vpc");
  });
  it("other warnings stay advisory and fixtures A to E still render", async () => {
    for (const id of AWS_FIXTURE_IDS) {
      const r = await prepare("json", JSON.stringify(buildAwsFixture(id)));
      expect(r.ok, id).toBe(true);
    }
  });
  it("a loose service without any AWS container only warns", () => {
    const d = fixtureB((x) => {
      const rds = x.diagram.nodes.find((n) => n.service === "aws.rds")!;
      delete rds.groupId;
    });
    const a = prepareAws(d);
    expect(a.issues.some((i) => i.level === "error" && i.code.startsWith("aws.vpc_service"))).toBe(
      false,
    );
  });
  it("a Terraform database in a public subnet imports, then is reported with a stable code", async () => {
    const tf = `provider "aws" { region = "us-east-1" }
resource "aws_vpc" "v" { cidr_block = "10.0.0.0/16" }
resource "aws_subnet" "pub" {
  vpc_id = aws_vpc.v.id
  map_public_ip_on_launch = true
}
resource "aws_db_subnet_group" "sg" { subnet_ids = [aws_subnet.pub.id] }
resource "aws_db_instance" "db" {
  engine = "postgres"
  db_subnet_group_name = aws_db_subnet_group.sg.name
}`;
    const r = await prepare("terraform", tf);
    expect(r.ok).toBe(false);
    expect(r.issues.some((i) => i.level === "error" && i.code === "aws.service_bad_parent")).toBe(
      true,
    );
  });
});

describe("D3: attribution and non-affiliation", () => {
  it("the web copy equals the package constant", () => {
    expect(AWS_ATTRIBUTION_TEXT).toBe(AWS_ICON_ATTRIBUTION);
    expect(AWS_NON_AFFILIATION_TEXT).toMatch(/not affiliated with/);
  });
  it("the footer has a placeholder filled with textContent", () => {
    const html = readFileSync(new URL("apps/web/index.html", ROOT), "utf8");
    expect(html).toContain('id="aws-notice"');
    const main = readFileSync(new URL("apps/web/src/main.ts", ROOT), "utf8");
    expect(main).toMatch(/\$\("aws-notice"\)\.textContent = AWS_NOTICE_TEXT/);
  });
  it("SVG exports with AWS content carry the notice as escaped metadata", () => {
    const aws = { doc: buildAwsFixture("A"), layout: { containers: [], tiles: [], badges: [] } };
    const text = { measure: () => 10, xHeight: () => 6, fontCss: () => "12px sans-serif" };
    const list = { data: Float64Array.of(1, 0), strings: new Uint8Array() };
    const svg = renderSvg(list as never, {
      bounds: [0, 0, 100, 100],
      width: 100,
      height: 100,
      background: "#ffffff",
      text,
      at: 0,
      aws: aws as never,
    });
    expect(svg).toContain("<metadata");
    expect(svg).toContain("are trademarks of Amazon.com, Inc. or its affiliates.");
    expect(svg).toContain("not affiliated with");
    const plain = renderSvg(list as never, {
      bounds: [0, 0, 100, 100],
      width: 100,
      height: 100,
      background: "#ffffff",
      text,
      at: 0,
    });
    expect(plain).not.toContain("<metadata");
  });
});

describe("D5: layoutAws fails with a typed error", () => {
  it("unknown group kind", () => {
    const d = clone(buildAwsFixture("A"));
    (d.diagram.groups[0] as { kind: string }).kind = "aws.nonsense";
    try {
      layoutAws(d);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(AwsLayoutError);
      expect((e as AwsLayoutError).code).toBe("aws.layout_unknown_group_kind");
    }
  });
  it("2000 nested groups", () => {
    const d = clone(buildAwsFixture("A"));
    const groups = [];
    for (let i = 0; i < 2000; i++)
      groups.push({
        id: `g${i}`,
        label: `g${i}`,
        ...(i > 0 ? { parentId: `g${i - 1}` } : {}),
      });
    d.diagram.groups = groups as never;
    d.diagram.nodes = [];
    d.diagram.edges = [];
    try {
      layoutAws(d);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(AwsLayoutError);
      expect((e as AwsLayoutError).code).toBe("aws.layout_too_deep");
    }
    expect(MAX_LAYOUT_DEPTH).toBeLessThan(2000);
  });
  it("the pipeline step reports the code instead of throwing", () => {
    const d = clone(buildAwsFixture("A"));
    (d.diagram.groups[0] as { kind: string }).kind = "aws.nonsense";
    d.diagram.groups.forEach((g) => delete (g as { frame?: unknown }).frame);
    const r = prepareAws(d);
    expect(r.ok).toBe(false);
    expect(r.issues[0]?.code).toBe("aws.layout_unknown_group_kind");
  });
  it("normal documents and the validated maximum still lay out", () => {
    for (const id of AWS_FIXTURE_IDS) expect(() => layoutAws(buildAwsFixture(id))).not.toThrow();
  });
});

describe("D6: tilesSvg background", () => {
  it("accepts only #rrggbb", () => {
    expect(safeHexColor("#12aBcd", "#000000")).toBe("#12aBcd");
    for (const bad of ['"/><script>', "red", "#fff", "#12345g", "#1234567", ""])
      expect(safeHexColor(bad, "#000000")).toBe("#000000");
  });
  it("a hostile background never reaches the markup", () => {
    const aws = { doc: buildAwsFixture("A"), layout: { containers: [], tiles: [], badges: [] } };
    const list = { data: Float64Array.of(1, 0), strings: new Uint8Array() };
    const out = tilesSvg(aws as never, list as never, 0, "light", '"/><script>alert(1)</script>');
    expect(out).not.toContain("<script");
    const withBadge = tilesSvg(
      { ...aws, layout: { ...aws.layout, badges: [{ x: 1, y: 1, r: 5, step: 1 }] } } as never,
      list as never,
      0,
      "light",
      '"/><script>',
    );
    expect(withBadge).not.toContain("<script");
    expect(withBadge).toContain('stroke="#FFFFFF"');
  });
});

describe("D7: reserved config keys", () => {
  it.each(["__proto__", "constructor", "prototype"])("%s is rejected with a message", (key) => {
    const c = checkConfigEntries([[key, "x"]]);
    expect(c.ok).toBe(false);
    expect(c.errors[0]).toContain("reserved");
    const doc = starterDocument();
    const node = doc.diagram.nodes[0];
    if (node) {
      const r = setConfig(doc, node.id, [[key, "x"]]);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message).toContain(key);
    }
  });
  it("ordinary keys still work", () => {
    expect(checkConfigEntries([["instance_type", "m5.large"]]).ok).toBe(true);
  });
});
